/**
 * The access token of a connection, for one call: what MCP servers and connectors use. The app's settings are checked
 * on every call, not only when they were saved: the app is active, this kind of use and this project may use it, the
 * call's address is one of its hosts, the scopes are within its ceiling and the connection was granted them. A token
 * that is about to end is renewed once across nodes (`renewUnderLease`); a grant the server no longer takes marks the
 * connection `needs_reauth`.
 */
import {
  runWithTenantScope,
  type DatabaseProvider,
  type IOAuthApp,
  type IOAuthConnection,
  type OAuthConnectionOwnerType,
  type OAuthConsumerKind,
} from '@/lib/database';
import {
  OAuthTokenError,
  grantRejected,
  isOAuthTokenError,
  refreshAccessToken,
  renewUnderLease,
  requestClientCredentialsToken,
  type OAuthTokenSet,
  type RenewalOptions,
} from '@/lib/oauth';
import { auditOAuth } from './audit';
import { accountKeyOf, connectorAccountKeyOf, sharedOwnerOf } from './connections';
import { clientOf, connectionFieldsOf, outboundOf, tokenStyleOf } from './credential';
import { appUsable } from './deployment';
import { OAuthUseError, isOAuthAppError, isOAuthUseError } from './errors';
import { tokenMayGoTo } from './hosts';
import { endpointsOf, providerOf } from './providers';
import { scopesAllowed, scopesCover, scopesOutside } from './scopes';
import { openCredential, type OAuthCredential } from './seal';

/** A token this close to its end is renewed before use. */
export const RENEW_BEFORE_MS = 60_000;

export interface OAuthTokenRequest {
  appId: string;
  consumer: OAuthConsumerKind;
  /** The project the use belongs to (its MCP server, its connector); absent: a workspace-wide use. */
  projectId?: string;
  /** Whose connection: an owner, or `shared` (the project's or the workspace's, by the app: {@link sharedOwnerOf}). */
  owner: { ownerType: OAuthConnectionOwnerType; ownerId: string } | 'shared';
  /** RFC 8707: the resource the grant must be for (an MCP server's address); it picks the owner's grant. */
  resource?: string;
  /** A connector's own account: picks that connector's grant ({@link connectorAccountKeyOf}); never with `resource`. */
  connectorId?: string;
  /** What the call needs; checked against the app's ceiling and what the connection was granted. */
  scopes?: string[];
  /** Where the token goes (the request's URL); every one of a list (a connector sends it to its API and its MCP server). */
  target: string | URL | ReadonlyArray<string | URL>;
  /**
   * The resource server answered 401: that access token (or, `true`, the one stored now) is never handed out again,
   * and it is renewed even if it has not ended. A token another node renewed meanwhile is used as it is.
   */
  rejectedToken?: boolean | string;
}

export interface OAuthAccessToken {
  accessToken: string;
  tokenType: string;
  expiresAt?: Date;
  connectionId: string;
}

const refuse = (reason: OAuthUseError['reason'], message: string) => new OAuthUseError(message, reason);

/** Checks the app allows this use; throws {@link OAuthUseError}. */
export function assertAppAllows(app: IOAuthApp | null, request: Pick<OAuthTokenRequest, 'consumer' | 'projectId' | 'scopes' | 'target'>): asserts app is IOAuthApp {
  if (!app) throw refuse('app_missing', 'The OAuth app this uses was removed');
  if (!appUsable(app)) throw refuse('app_disabled', `The OAuth app ${app.name} is turned off or no longer offered`);
  if (!app.usage.consumers.includes(request.consumer)) throw refuse('consumer_not_allowed', `The OAuth app ${app.name} may not be used here`);
  if (request.projectId && app.usage.projects !== 'all' && !app.usage.projects.includes(request.projectId)) {
    throw refuse('project_not_allowed', `The OAuth app ${app.name} may not be used in this project`);
  }
  const targets: ReadonlyArray<string | URL> = Array.isArray(request.target) ? request.target : [request.target as string | URL];
  if (!targets.length || targets.some((target) => !tokenMayGoTo(app.allowedHosts, target))) {
    throw refuse('host_not_allowed', `Tokens of the OAuth app ${app.name} are not sent to this address`);
  }
  const scopes = request.scopes ?? [];
  const always = providerOf(app).alwaysScopes;
  if (!scopesAllowed(app.allowedScopes, scopes, always)) {
    throw refuse('scope_not_allowed', `The OAuth app ${app.name} does not allow ${scopesOutside(app.allowedScopes, scopes, always).join(', ')}`);
  }
}

/** A connection that can be used for this request as it is stored (whether or not its token has ended). */
function assertConnectionFits(app: IOAuthApp, connection: IOAuthConnection | null, scopes: string[], resource: string | undefined): asserts connection is IOAuthConnection {
  // One made with another client is never used: it is removed with that change. One made for another resource is
  // another grant (its account key differs too); this is the second lock.
  if (!connection || connection.clientRevision !== app.clientRevision || (connection.resource ?? undefined) !== resource) {
    throw refuse('not_connected', `Connect ${app.name} first`);
  }
  if (connection.status === 'needs_reauth') throw refuse('needs_reauth', `Sign in to ${app.name} again`);
  if (!scopesCover(connection.scopes, scopes)) throw refuse('scope_missing', `Sign in to ${app.name} again to grant what this needs`);
}

interface Usable {
  connection: IOAuthConnection;
  credential: OAuthCredential;
}

const fresh = (connection: IOAuthConnection, now: number) =>
  !connection.expiresAt || new Date(connection.expiresAt).getTime() - now > RENEW_BEFORE_MS;

async function renew(
  db: DatabaseProvider,
  app: IOAuthApp,
  current: Usable | null,
  connectionId: string,
  leaseOwner: string,
): Promise<Usable> {
  if (!current) throw refuse('not_connected', `Connect ${app.name} first`);
  const { connection, credential } = current;
  const name = providerOf(app).name;
  const markReauth = async (message: string, code?: string) => {
    await db.updateOAuthConnection(connectionId, { status: 'needs_reauth', lastError: { message, ...(code ? { code } : {}), at: new Date() } }, [], { leaseOwner });
    await auditOAuth(db, { tenantId: app.tenantId, system: true }, 'oauth-connection.renew-failed', { type: 'oauth-connection', id: connectionId }, {
      appKey: app.key, ownerType: connection.ownerType, ownerId: connection.ownerId, ...(code ? { code } : {}),
    });
  };
  if (connection.grant === 'authorization_code' && !credential.refreshToken) {
    await markReauth('The token ended and there is no refresh token');
    throw refuse('needs_reauth', `Sign in to ${app.name} again`);
  }
  let tokens: OAuthTokenSet;
  try {
    const client = clientOf(app);
    const token = endpointsOf(app).token;
    const resource = connection.resource ? { resource: connection.resource } : {};
    tokens = connection.grant === 'client_credentials'
      ? await requestClientCredentialsToken(
        token,
        { clientId: client.clientId, clientSecret: client.clientSecret ?? '' },
        { ...(connection.scopes?.length ? { scope: connection.scopes.join(' ') } : {}), ...resource },
        tokenStyleOf(app),
        { name, ...outboundOf(app) },
      )
      : await refreshAccessToken(token, client, { refreshToken: credential.refreshToken!, ...resource }, tokenStyleOf(app), { name, ...outboundOf(app) });
  } catch (error) {
    if (isOAuthAppError(error)) {
      // The app's secret is gone: nothing the owner can fix by signing in; recorded, the connection stays.
      await db.updateOAuthConnection(connectionId, { lastError: { message: error.message, code: error.code, at: new Date() } }, [], { leaseOwner });
      throw error;
    }
    if (grantRejected(error)) {
      const reason = isOAuthTokenError(error) ? error.reason : undefined;
      await markReauth(`${name} no longer accepts the grant`, reason || undefined);
      throw refuse('needs_reauth', `Sign in to ${app.name} again`);
    }
    const message = isOAuthTokenError(error) ? error.message : `${name} could not renew the token`;
    await db.updateOAuthConnection(connectionId, { lastError: { message, at: new Date() } }, [], { leaseOwner });
    throw isOAuthTokenError(error) ? error : new OAuthTokenError(message, 'unavailable', '', 0);
  }
  const key = {
    tenantId: connection.tenantId, appId: connection.appId, ownerType: connection.ownerType,
    ownerId: connection.ownerId, accountKey: connection.accountKey, clientRevision: connection.clientRevision,
  };
  // A refresh answer that names no scopes keeps the ones granted at the sign-in.
  const { fields, unset } = connectionFieldsOf(key, tokens, connection.grant, Date.now(), { previous: credential, asked: connection.scopes });
  const updated = await db.updateOAuthConnection(connectionId, {
    ...fields,
    status: 'active',
    lastRefreshedAt: new Date(),
  }, [...unset, 'lastError'], { leaseOwner });
  // The lease ended while the server was slow (or a new sign-in replaced the connection): the token is still good
  // for this call; what is stored is the other writer's.
  const credentialNow: OAuthCredential = {
    accessToken: tokens.accessToken,
    ...(tokens.refreshToken ?? credential.refreshToken ? { refreshToken: tokens.refreshToken ?? credential.refreshToken } : {}),
    ...(tokens.tokenType ? { tokenType: tokens.tokenType } : {}),
  };
  return { connection: updated ?? { ...connection, ...fields }, credential: credentialNow };
}

/**
 * The access token for one call. Throws {@link OAuthUseError} when the app or the connection does not allow it
 * (`needsConnect`: the owner can fix it by signing in), or an `OAuthTokenError` (`unavailable`) when the
 * authorization server could not renew it now.
 */
export async function resolveOAuthAccessToken(
  scope: { tenantDbName: string },
  request: OAuthTokenRequest,
  options: RenewalOptions = {},
): Promise<OAuthAccessToken> {
  return runWithTenantScope(scope.tenantDbName, (db) => resolveOAuthAccessTokenIn(db, request, options));
}

/** {@link resolveOAuthAccessToken} with a provider the caller already scoped to the workspace. */
export async function resolveOAuthAccessTokenIn(
  db: DatabaseProvider,
  request: OAuthTokenRequest,
  options: RenewalOptions = {},
): Promise<OAuthAccessToken> {
  const app = typeof request.appId === 'string' && request.appId.length <= 64 ? await db.findOAuthAppById(request.appId) : null;
  assertAppAllows(app, request);
  const scopes = request.scopes ?? [];
  const resource = request.resource || undefined;
  const owner = request.owner === 'shared' ? sharedOwnerOf(app, request.projectId) : request.owner;
  const accountKey = request.connectorId && !resource ? connectorAccountKeyOf(request.connectorId) : accountKeyOf(resource);
  const connection = await db.findOAuthConnection(String(app._id), owner.ownerType, owner.ownerId, accountKey);
  assertConnectionFits(app, connection, scopes, resource);
  const credential = openCredential(connection);
  if (!credential) throw refuse('needs_reauth', `Sign in to ${app.name} again`);
  const clock = () => options.now?.() ?? Date.now();
  const rejected = request.rejectedToken === true
    ? credential.accessToken
    : typeof request.rejectedToken === 'string' && request.rejectedToken ? request.rejectedToken : null;
  if (credential.accessToken !== rejected && fresh(connection, clock())) return tokenOf({ connection, credential });
  const notEnded = (c: IOAuthConnection) => !c.expiresAt || new Date(c.expiresAt).getTime() > clock();
  // Signed in without a refresh token: used to its end; then (or once refused) only a new sign-in helps.
  if (credential.accessToken !== rejected && connection.grant === 'authorization_code' && !credential.refreshToken && notEnded(connection)) {
    return tokenOf({ connection, credential });
  }

  const connectionId = String(connection._id);
  const readStored = async (): Promise<Usable | null> => {
    const stored = await db.findOAuthConnectionById(connectionId);
    // Another sign-in or another client since: not this connection any more.
    if (!stored || stored.revision !== connection.revision || stored.clientRevision !== app.clientRevision) return null;
    const opened = openCredential(stored);
    return opened ? { connection: stored, credential: opened } : null;
  };
  /**
   * The stored token when no new one could be had now (the server could not be reached, or another node is still
   * renewing): read again, and only while it has not ended, was not just refused and still covers the call.
   */
  const storedStillValid = async (): Promise<OAuthAccessToken | null> => {
    const stored = await readStored().catch(() => null);
    if (!stored || stored.connection.status !== 'active' || !notEnded(stored.connection) || stored.credential.accessToken === rejected) return null;
    if (!scopesCover(stored.connection.scopes, scopes)) return null;
    return tokenOf(stored);
  };
  let outcome;
  try {
    outcome = await renewUnderLease<Usable>(
      {
        claim: (leaseOwner, at, until) => db.claimOAuthConnectionRefresh(connectionId, leaseOwner, at, until),
        release: (leaseOwner) => db.releaseOAuthConnectionRefresh(connectionId, leaseOwner),
        read: readStored,
      },
      (value) => value.connection.status === 'active'
        && value.credential.accessToken !== rejected
        && fresh(value.connection, clock()),
      (current, leaseOwner) => renew(db, app, current, connectionId, leaseOwner),
      options,
    );
  } catch (error) {
    // A refusal (a revoked grant, a missing secret) stands; a server that could not renew now leaves the stored token.
    if (isOAuthUseError(error) || isOAuthAppError(error)) throw error;
    const stored = await storedStillValid();
    if (stored) return stored;
    throw error;
  }
  if (!outcome.value) {
    const stored = await storedStillValid();
    if (stored) return stored;
    throw new OAuthTokenError(`The ${app.name} connection is being renewed; try again`, 'unavailable', '', 0);
  }
  // A renewal may grant less than the sign-in did (this one's or another node's): what it granted must still cover
  // the call, or the call is refused and asks for a new sign-in.
  assertConnectionFits(app, outcome.value.connection, scopes, resource);
  return tokenOf(outcome.value);
}

function tokenOf({ connection, credential }: Usable): OAuthAccessToken {
  return {
    accessToken: credential.accessToken,
    tokenType: credential.tokenType && /^bearer$/i.test(credential.tokenType) ? 'Bearer' : credential.tokenType ?? 'Bearer',
    ...(connection.expiresAt ? { expiresAt: new Date(connection.expiresAt) } : {}),
    connectionId: String(connection._id),
  };
}
