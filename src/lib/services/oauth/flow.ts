/**
 * Connecting with an OAuth app: the sign-in (authorization code, PKCE where the server takes it), the client
 * credentials grant, and disconnecting.
 *
 * Every sign-in is proved four ways at the callback, so a link or an answer cannot be used by anyone else:
 * - the `state` is sealed (AES-256-GCM) and ends after ten minutes; it names the workspace, the person who started
 *   the sign-in, the app and its client revision, and whose connection it makes;
 * - the browser that started it holds an HttpOnly binding cookie whose hash the state carries;
 * - the person signed in at the callback is the one who started it;
 * - its nonce is spent once: an answer replayed in the same browser is refused.
 * The redirect URI is the deployment's one fixed address; after the callback the browser goes to a Console page fixed
 * by the state's origin, never to an address a request names. Tokens are never returned, logged or audited.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { getConfig } from '@/lib/core/config';
import {
  getDatabase,
  runWithTenantScope,
  type DatabaseProvider,
  type IOAuthApp,
  type IOAuthConnection,
  type OAuthConnectionOwnerType,
} from '@/lib/database';
import {
  exchangeAuthorizationCode,
  isOAuthTokenError,
  openOAuthState,
  pkcePair,
  requestClientCredentialsToken,
  sealOAuthState,
  type OAuthTokenSet,
} from '@/lib/oauth';
import { getUserAuthState } from '@/lib/services/users/userAuthState';
import { oauthRedirectUri, workspaceApp } from './apps';
import { auditOAuth, type OAuthActor } from './audit';
import { accountKeyOf, grantKeyOf, revokeConnection, type OAuthOwner } from './connections';
import { clientOf, connectionFieldsOf, outboundOf, tokenStyleOf } from './credential';
import { appUsable } from './deployment';
import { OAuthAppError } from './errors';
import { endpointsOf, providerOf } from './providers';
import { cleanScopes, scopesAllowed, scopesOutside, unionScopes } from './scopes';

const STATE_PURPOSE = 'oauth-connect';
const BINDING_HASH = /^[0-9a-f]{64}$/;
const NONCE = /^[A-Za-z0-9_-]{22,64}$/;

/**
 * Where a sign-in was started: Settings → OAuth apps (an administrator), a person's own connected accounts, an MCP
 * server in Console (an MCP administrator for its shared connection, or a person for their own), a portal (a person,
 * for their own: the callback needs no Console session, the binding cookie proves the browser), or a connector (a
 * connectors administrator, for the connector's own account).
 */
export type OAuthConnectOrigin = 'settings' | 'account' | 'mcp' | 'portal' | 'connectors';

const ORIGINS: readonly OAuthConnectOrigin[] = ['settings', 'account', 'mcp', 'portal', 'connectors'];
/** The origins a shared (workspace or project) connection may be made from. */
const SHARED_ORIGINS: readonly OAuthConnectOrigin[] = ['settings', 'mcp', 'connectors'];

/**
 * What the sign-in is for beyond the app: the MCP server whose tools are read again once it is connected, or the
 * connector whose account it is (its grant is its own: {@link grantKeyOf}).
 */
export interface OAuthConnectConsumer {
  kind: 'mcp' | 'connector';
  id: string;
  /** A connector's sign-in method the grant is for (its scopes); the account key stays the connector's. */
  method?: string;
}

export interface OAuthConnectState {
  purpose: typeof STATE_PURPOSE;
  v: 1;
  tenantId: string;
  appId: string;
  /** The app's client when the sign-in started: a change during it refuses the callback. */
  clientRevision: string;
  userId: string;
  ownerType: OAuthConnectionOwnerType;
  ownerId: string;
  accountKey: string;
  /** RFC 8707: sent with the authorization and the token requests; the account key is derived from it. */
  resource?: string;
  /** What the sign-in asked for (a server that does not say what it granted granted this). */
  scopes: string[];
  verifier?: string;
  /** Spent at the callback (once). */
  nonce: string;
  /** SHA-256 (hex) of the browser binding cookie's value. */
  binding: string;
  origin: OAuthConnectOrigin;
  consumer?: OAuthConnectConsumer;
  /**
   * `portal` only: the portal page the browser goes back to (checked against the workspace's own portal addresses
   * before the sign-in started; sealed here, so never taken from a request), and whether the sign-in runs in a small
   * window (`popup`: the page there tells the portal's tab and closes) or in the portal's own tab (`page`).
   */
  returnTo?: OAuthPortalReturn;
}

export interface OAuthPortalReturn {
  url: string;
  mode: 'popup' | 'page';
}

/** A portal return address as the state may carry it: an absolute http(s) URL with no credentials in it. */
export function isPortalReturn(value: unknown): value is OAuthPortalReturn {
  if (!value || typeof value !== 'object') return false;
  const { url, mode } = value as Record<string, unknown>;
  if (mode !== 'popup' && mode !== 'page') return false;
  if (typeof url !== 'string' || url.length > 2048) return false;
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

const MAX_RESOURCE = 2048;

/** The binding cookie lives as long as the sealed state: a sign-in that slow is started again. */
export const OAUTH_BINDING_MAX_AGE_SECONDS = 10 * 60;

/**
 * The browser binding cookie. HttpOnly, SameSite=Lax (the authorization server sends the browser back with a
 * top-level GET, which Lax lets through), Secure with the `__Host-` prefix in production (no Domain, path `/`).
 */
export function oauthBindingCookie(): { name: string; secure: boolean } {
  const secure = getConfig().nodeEnv === 'production';
  return { name: secure ? '__Host-cp_oauth_bind' : 'cp_oauth_bind', secure };
}

/** A new random binding value (for the cookie) and its hash (for the state). */
export function newOAuthBinding(): { value: string; hash: string } {
  const value = randomBytes(32).toString('base64url');
  return { value, hash: oauthBindingHash(value) };
}

export function oauthBindingHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function matchesBinding(state: Pick<OAuthConnectState, 'binding'>, cookieValue: string | undefined): boolean {
  if (!state.binding || !cookieValue || cookieValue.length > 256) return false;
  const expected = Buffer.from(state.binding, 'hex');
  const actual = Buffer.from(oauthBindingHash(cookieValue), 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

const expired = () => new OAuthAppError('The sign-in link has expired or is not valid; start it again', 'state_invalid', 400);

/** Opens a callback's `state`; null when it is not one of ours, has ended or was changed. */
export function openOAuthConnectState(raw: unknown): (OAuthConnectState & { exp: number }) | null {
  const state = openOAuthState<OAuthConnectState>(raw);
  if (!state || state.purpose !== STATE_PURPOSE || state.v !== 1) return null;
  if (!state.tenantId || !state.appId || !state.clientRevision || !state.userId || !state.ownerId || !state.accountKey) return null;
  if (state.ownerType !== 'tenant' && state.ownerType !== 'project' && state.ownerType !== 'user') return null;
  // A person's own connection is only ever started by that person; a shared one only from Settings or an MCP server.
  if (state.ownerType === 'user' && state.ownerId !== state.userId) return null;
  const origin = state.origin;
  if (!origin || !ORIGINS.includes(origin)) return null;
  if (state.ownerType !== 'user' && !SHARED_ORIGINS.includes(origin)) return null;
  if (typeof state.binding !== 'string' || !BINDING_HASH.test(state.binding)) return null;
  if (typeof state.nonce !== 'string' || !NONCE.test(state.nonce)) return null;
  if (!Array.isArray(state.scopes) || state.scopes.some((s) => typeof s !== 'string')) return null;
  if (state.verifier !== undefined && typeof state.verifier !== 'string') return null;
  if (state.resource !== undefined && (typeof state.resource !== 'string' || !state.resource || state.resource.length > MAX_RESOURCE)) return null;
  if (state.consumer !== undefined && !consumerOk(state.consumer)) return null;
  if (!originFits(origin, state.consumer, state.ownerType, state.resource)) return null;
  if (state.accountKey !== grantKeyOf(state.resource, state.consumer)) return null;
  if (state.returnTo !== undefined && (state.origin !== 'portal' || !isPortalReturn(state.returnTo))) return null;
  return state as OAuthConnectState & { exp: number };
}

function consumerOk(consumer: unknown): consumer is OAuthConnectConsumer {
  const c = consumer as Partial<OAuthConnectConsumer> | null;
  if (!c || (c.kind !== 'mcp' && c.kind !== 'connector') || typeof c.id !== 'string' || !c.id || c.id.length > 64) return false;
  return c.method === undefined || (c.kind === 'connector' && typeof c.method === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(c.method));
}

/**
 * Whether a sign-in's origin fits what it is for: an MCP Hub sign-in is for an MCP server; a portal one is a person's
 * own, for an MCP server or a connector; a connector page's is for that connector, a shared account, never for a
 * resource; a person's own accounts may be for an MCP server or a connector they use; Settings is for no consumer.
 */
function originFits(origin: OAuthConnectOrigin, consumer: OAuthConnectConsumer | undefined, ownerType: OAuthConnectionOwnerType, resource: string | undefined): boolean {
  // A connector's grant is its own account (no resource); a person connects their own one from their connected
  // accounts (`account`) or a portal, an administrator the shared one from the connector's page (`connectors`).
  const personalConnector = consumer?.kind === 'connector' && ownerType === 'user' && !resource;
  if (origin === 'mcp') return consumer?.kind === 'mcp';
  if (origin === 'portal') return ownerType === 'user' && (consumer?.kind === 'mcp' || personalConnector);
  if (origin === 'connectors') return consumer?.kind === 'connector' && ownerType !== 'user' && !resource;
  if (origin === 'account') return consumer === undefined || consumer.kind === 'mcp' || personalConnector;
  return consumer === undefined;
}

/** The workspace's id of the owner: the workspace itself, a project of it, or a person. */
export function ownerKeyOf(tenantId: string, owner: { ownerType: OAuthConnectionOwnerType; ownerId?: string }, userId: string): OAuthOwner {
  if (owner.ownerType === 'tenant') return { ownerType: 'tenant', ownerId: tenantId };
  if (owner.ownerType === 'user') return { ownerType: 'user', ownerId: userId };
  if (typeof owner.ownerId !== 'string' || !owner.ownerId || owner.ownerId.length > 64) {
    throw new OAuthAppError('Choose the project the connection is for', 'invalid_input', 400, 'projectId');
  }
  return { ownerType: 'project', ownerId: owner.ownerId };
}

/**
 * Whether `owner` may hold a connection of `app`: the app is active, a project's connection only for a project the
 * app may be used in (and that exists), a person's own only for that person.
 */
async function assertOwnerFits(db: DatabaseProvider, app: IOAuthApp, owner: OAuthOwner, actor: { tenantId: string; userId: string }): Promise<void> {
  if (!appUsable(app)) throw new OAuthAppError('The app is turned off or no longer offered', 'app_disabled', 409);
  if (owner.ownerType === 'tenant' && owner.ownerId !== actor.tenantId) throw new OAuthAppError('Not this workspace', 'owner_mismatch', 403);
  if (owner.ownerType === 'user' && owner.ownerId !== actor.userId) throw new OAuthAppError('A person connects only their own account', 'owner_mismatch', 403);
  if (owner.ownerType === 'project') {
    if (app.usage.projects !== 'all' && !app.usage.projects.includes(owner.ownerId)) {
      throw new OAuthAppError('The app may not be used in this project', 'project_not_allowed', 409, 'projectId');
    }
    const project = await db.findProjectById(owner.ownerId).catch(() => null);
    if (!project || String(project.tenantId) !== actor.tenantId) throw new OAuthAppError('Project not found', 'project_not_found', 404, 'projectId');
  }
  // A person's own app (a dynamically registered one) is connected only by that person.
  if (app.owner && (owner.ownerType !== 'user' || app.owner.userId !== actor.userId)) {
    throw new OAuthAppError('OAuth app not found', 'app_not_found', 404);
  }
}

/** An Entra ID resource's app-only scope (`https://graph.microsoft.com/.default`, `api://<id>/.default`). */
const isResourceDefaultScope = (scope: string) => /^\S+\/\.default$/.test(scope);

/** What a sign-in asks for: the requested scopes (or what the app allows), within its ceiling, plus the template's. */
function scopesToAsk(app: IOAuthApp, requested: unknown, current: IOAuthConnection | null): string[] {
  const template = providerOf(app);
  let scopes: string[];
  if (requested === undefined || requested === null) {
    scopes = app.allowedScopes ?? template.suggestedScopes;
    // A ceiling that also allows an app-only `/.default` (for the client credentials grant) does not put it into a
    // sign-in: Entra ID refuses it next to the resource's other scopes.
    if (template.clientCredentialsScope === 'resource-default') {
      const delegated = scopes.filter((scope) => !isResourceDefaultScope(scope));
      if (delegated.length) scopes = delegated;
    }
  } else {
    const clean = cleanScopes(requested);
    if (!clean) throw new OAuthAppError('The scopes are not valid', 'invalid_input', 400, 'scopes');
    scopes = clean;
  }
  if (!scopesAllowed(app.allowedScopes, scopes, template.alwaysScopes)) {
    throw new OAuthAppError(`The app does not allow ${scopesOutside(app.allowedScopes, scopes, template.alwaysScopes).join(', ')}`, 'scope_not_allowed', 400, 'scopes');
  }
  const resourceDefault = template.clientCredentialsScope === 'resource-default';
  // A new sign-in keeps what the connection's earlier sign-in had (still allowed): what used it keeps working. Never
  // what an app-only (client credentials) token of the same owner had, and with Entra ID only scopes of the same kind
  // as this sign-in's (a `/.default` and the resource's other scopes never go in one request).
  if (current && current.clientRevision === app.clientRevision && current.grant === 'authorization_code' && current.scopes?.length) {
    const staticConsent = scopes.some(isResourceDefaultScope);
    scopes = unionScopes(scopes, current.scopes.filter((s) => scopesAllowed(app.allowedScopes, [s], template.alwaysScopes)
      && (!resourceDefault || (!staticConsent && !isResourceDefaultScope(s)))));
  }
  const asked = unionScopes(scopes, template.alwaysScopes);
  if (resourceDefault) {
    const defaults = asked.filter(isResourceDefaultScope);
    if (defaults.length > 1 || (defaults.length && asked.some((s) => !isResourceDefaultScope(s) && !OIDC_SCOPES.has(s)))) {
      throw new OAuthAppError(
        `${template.name} takes a resource's /.default scope alone (with openid, profile, email and offline_access at most) in one sign-in`,
        'scope_default_mixed',
        400,
        'scopes',
      );
    }
  }
  return asked;
}

/** The OpenID Connect scopes Entra ID takes next to a `/.default` scope. */
const OIDC_SCOPES = new Set(['openid', 'profile', 'email', 'offline_access']);

/**
 * What a client credentials token asks for: the requested scopes, else the app's own; never a sign-in's defaults or
 * the template's always-asked scopes (they are delegated: `offline_access` has no meaning for an app-only token).
 * Entra ID takes exactly one `<resource>/.default`; anything else is refused here, before Entra ID is asked.
 */
function clientCredentialsScopes(app: IOAuthApp, requested: unknown, current: IOAuthConnection | null): string[] {
  const template = providerOf(app);
  const resourceDefault = template.clientCredentialsScope === 'resource-default';
  let scopes: string[];
  if (requested === undefined || requested === null) {
    scopes = app.allowedScopes ?? [];
    if (resourceDefault) scopes = scopes.filter(isResourceDefaultScope);
  } else {
    const clean = cleanScopes(requested);
    if (!clean) throw new OAuthAppError('The scopes are not valid', 'invalid_input', 400, 'scopes');
    scopes = clean;
  }
  if (!scopesAllowed(app.allowedScopes, scopes, [])) {
    throw new OAuthAppError(`The app does not allow ${scopesOutside(app.allowedScopes, scopes, []).join(', ')}`, 'scope_not_allowed', 400, 'scopes');
  }
  if (resourceDefault) {
    if (scopes.length !== 1 || !isResourceDefaultScope(scopes[0])) {
      throw new OAuthAppError(
        `${template.name} gives an app-only token for one resource: ask for its /.default scope alone (for Microsoft Graph, https://graph.microsoft.com/.default)`,
        'scope_resource_default',
        400,
        'scopes',
      );
    }
    return scopes;
  }
  // Elsewhere a new token keeps what the connection already had (still allowed): what used it keeps working.
  if (current && current.clientRevision === app.clientRevision && current.grant === 'client_credentials' && current.scopes?.length) {
    scopes = unionScopes(scopes, current.scopes.filter((s) => scopesAllowed(app.allowedScopes, [s], [])));
  }
  return scopes;
}

export interface OAuthConnectStart {
  owner: { ownerType: OAuthConnectionOwnerType; ownerId?: string };
  scopes?: unknown;
  /** RFC 8707 (an MCP server's address): the grant is for it alone. */
  resource?: string;
  origin: OAuthConnectOrigin;
  consumer?: OAuthConnectConsumer;
  /** `portal` only (see {@link OAuthConnectState.returnTo}). */
  returnTo?: OAuthPortalReturn;
  /** The hash of the browser binding cookie the route set ({@link newOAuthBinding}). */
  binding: string;
}

/**
 * Starts a sign-in with `appId` for an owner: returns the address to send the browser to. The caller has checked that
 * `actor` may manage the owner's connection (an administrator for a shared one, the person for their own) and, for
 * an MCP server, that the server uses this app with this resource.
 */
export async function startOAuthConnect(actor: OAuthActor, appId: string, options: OAuthConnectStart): Promise<{ authorizationUrl: string }> {
  if (!BINDING_HASH.test(options.binding)) throw new OAuthAppError('The sign-in needs a browser binding', 'binding_missing', 400);
  const owner = ownerKeyOf(actor.tenantId, options.owner, actor.userId);
  if (owner.ownerType !== 'user' && !SHARED_ORIGINS.includes(options.origin)) {
    throw new OAuthAppError('A shared connection is made by an administrator', 'owner_mismatch', 403);
  }
  if (options.origin === 'portal' && owner.ownerType !== 'user') throw new OAuthAppError('A portal connects a person\'s own account', 'owner_mismatch', 403);
  if (options.consumer !== undefined && !consumerOk(options.consumer)) throw new OAuthAppError('The sign-in is not for anything known', 'invalid_input', 400);
  const resource = options.resource || undefined;
  if (resource && resource.length > MAX_RESOURCE) throw new OAuthAppError('The resource is too long', 'invalid_input', 400);
  if (!originFits(options.origin, options.consumer, owner.ownerType, resource)) {
    throw new OAuthAppError('The sign-in needs what it is for (an MCP server, a connector)', 'invalid_input', 400);
  }
  if (options.returnTo !== undefined && options.origin !== 'portal') {
    throw new OAuthAppError('Only a portal sign-in goes back to a page', 'invalid_input', 400);
  }
  if (options.returnTo !== undefined && !isPortalReturn(options.returnTo)) {
    throw new OAuthAppError('The portal address to come back to is not valid', 'invalid_return_url', 400);
  }
  const accountKey = grantKeyOf(resource, options.consumer);
  return runWithTenantScope(actor.tenantDbName, async (db) => {
    const app = await (options.owner.ownerType === 'user' ? findApp(db, appId) : workspaceApp(db, appId));
    await assertOwnerFits(db, app, owner, actor);
    if (!app.grants.includes('authorization_code')) {
      throw new OAuthAppError('This app uses the client credentials grant; connect it without a sign-in', 'grant_mismatch', 409);
    }
    const endpoints = endpointsOf(app);
    if (!endpoints.authorization) throw new OAuthAppError('The app has no authorization endpoint', 'app_incomplete', 409);
    clientOf(app); // a missing secret fails now, not after the person signed in
    const current = await db.findOAuthConnection(String(app._id), owner.ownerType, owner.ownerId, accountKey);
    const scopes = scopesToAsk(app, options.scopes, current);
    const pkce = app.pkce ? pkcePair() : null;
    const state = sealOAuthState<OAuthConnectState>({
      purpose: STATE_PURPOSE,
      v: 1,
      tenantId: actor.tenantId,
      appId: String(app._id),
      clientRevision: app.clientRevision,
      userId: actor.userId,
      ownerType: owner.ownerType,
      ownerId: owner.ownerId,
      accountKey,
      ...(resource ? { resource } : {}),
      scopes,
      ...(pkce ? { verifier: pkce.verifier } : {}),
      nonce: randomBytes(24).toString('base64url'),
      binding: options.binding,
      origin: options.origin,
      ...(options.consumer ? { consumer: { kind: options.consumer.kind, id: options.consumer.id, ...(options.consumer.method ? { method: options.consumer.method } : {}) } } : {}),
      ...(options.returnTo !== undefined ? { returnTo: { url: options.returnTo.url, mode: options.returnTo.mode } } : {}),
    });
    const url = new URL(endpoints.authorization);
    // The app's own parameters first: the template's, then the OAuth ones, are set over them.
    for (const [name, value] of Object.entries({ ...(app.authorizeParams ?? {}), ...providerOf(app).authorizeParams })) {
      url.searchParams.set(name, value);
    }
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', app.clientId);
    url.searchParams.set('redirect_uri', oauthRedirectUri());
    if (scopes.length) url.searchParams.set('scope', scopes.join(' '));
    if (resource) url.searchParams.set('resource', resource);
    url.searchParams.set('state', state);
    if (pkce) {
      url.searchParams.set('code_challenge', pkce.challenge);
      url.searchParams.set('code_challenge_method', 'S256');
    }
    return { authorizationUrl: url.toString() };
  });
}

async function findApp(db: DatabaseProvider, appId: string): Promise<IOAuthApp> {
  const app = typeof appId === 'string' && appId.length <= 64 ? await db.findOAuthAppById(appId) : null;
  if (!app) throw new OAuthAppError('OAuth app not found', 'app_not_found', 404);
  return app;
}

const changedDuringSignIn = () =>
  new OAuthAppError('The app was changed during the sign-in; start it again', 'app_changed', 409);

const superseded = () =>
  new OAuthAppError('Another sign-in was stored while this one finished; start it again if you still need it', 'superseded', 409);

/**
 * Stores the tokens a sign-in (or a client-credentials request) got with `app` as it was then. `read` is the owner's
 * connection as it was before the awaited work. The write is a compare-and-set on `read`: a connection stored
 * meanwhile is kept and this one refused. The app is read again before and after the write: a changed client or a
 * turned-off app takes this one back out.
 */
async function storeConnection(
  db: DatabaseProvider,
  app: IOAuthApp,
  owner: OAuthOwner,
  grantOf: { accountKey: string; resource?: string },
  tokens: OAuthTokenSet,
  grant: IOAuthConnection['grant'],
  userId: string,
  read: IOAuthConnection | null,
  asked: string[],
): Promise<IOAuthConnection> {
  const appId = String(app._id);
  const before = await db.findOAuthAppById(appId);
  if (!before || before.clientRevision !== app.clientRevision || !appUsable(before)) throw changedDuringSignIn();
  const now = Date.now();
  const revision = randomUUID();
  const { resource } = grantOf;
  const key = {
    tenantId: app.tenantId, appId, ownerType: owner.ownerType, ownerId: owner.ownerId, accountKey: grantOf.accountKey, clientRevision: app.clientRevision,
  };
  const { fields } = connectionFieldsOf(key, tokens, grant, now, { asked });
  const stored = await db.putOAuthConnectionIfUnchanged({
    ...key,
    ...(resource ? { resource } : {}),
    status: 'active',
    grant,
    ...fields,
    connectedAt: new Date(now),
    connectedBy: userId,
    revision,
  }, read ? { _id: String(read._id), revision: read.revision } : null);
  if (!stored) throw superseded();
  const after = await db.findOAuthAppById(appId);
  if (!after || after.clientRevision !== app.clientRevision || !appUsable(after)) {
    if (await db.deleteOAuthConnection(String(stored._id), { revision })) await revokeConnection(app, stored).catch(() => false);
    throw changedDuringSignIn();
  }
  return stored;
}

function tokenFailure(error: unknown, name: string): OAuthAppError {
  if (isOAuthTokenError(error)) {
    return error.kind === 'refused'
      ? new OAuthAppError(`${name} refused the sign-in (${error.reason || `HTTP ${error.httpStatus}`})`, 'exchange_refused', 400)
      : new OAuthAppError(`${name} could not be reached; try again`, 'exchange_failed', 502);
  }
  if (error instanceof OAuthAppError) return error;
  return new OAuthAppError('No token was issued', 'exchange_failed', 502);
}

export interface OAuthConnectDone {
  appId: string;
  connectionId: string;
  ownerType: OAuthConnectionOwnerType;
  ownerId: string;
  origin: OAuthConnectOrigin;
  consumer?: OAuthConnectConsumer;
  returnTo?: OAuthPortalReturn;
  /** Who finished it, in which workspace (for what the consumer does next, such as reading an MCP server's tools). */
  actor: OAuthActor;
  /**
   * The token answer's other fields, none of them a secret (a connector package reads its workspace id there). Never
   * stored by the registry.
   */
  extra: Record<string, string>;
  /** What the consumer's check of the new grant answered ({@link OAuthSignInCheck}); in-process only. */
  validated?: unknown;
  /** What {@link undoOAuthConnect} needs: the revision this sign-in stored, and whether it replaced a connection. */
  rollback: { revision: string; replacedOne: boolean };
}

/**
 * A sign-in's new grant before it is stored, as its consumer checks it (a connector's account check). In-process only:
 * the token is never logged or sent anywhere but where the consumer's check sends it.
 */
export interface OAuthStagedSignIn {
  appId: string;
  consumer?: OAuthConnectConsumer;
  actor: OAuthActor;
  accessToken: string;
  tokenType?: string;
  /** What the server granted (what was asked, when it does not say). */
  scopes?: string[];
  extra: Record<string, string>;
}

/**
 * The consumer's check of a new grant, run after the code exchange and before the grant is stored. It throws to refuse
 * the sign-in: nothing is stored then, so the connection the sign-in would replace (renewed meanwhile or not) stays
 * exactly as it is. What it returns reaches the consumer's finish as `done.validated`.
 */
export type OAuthSignInCheck = (staged: OAuthStagedSignIn) => Promise<unknown>;

/**
 * Takes out the connection of a first sign-in (one that replaced none) when its consumer could not finish it, so no
 * grant stays behind that nothing uses; its grant is revoked. Only while it is still this sign-in's (same revision). A
 * sign-in that replaced a connection is left alone: its grant passed the consumer's check before it was stored, and
 * putting an older copy back could undo a renewal made meanwhile. True when it was taken out. Never throws.
 */
export async function undoOAuthConnect(done: OAuthConnectDone): Promise<boolean> {
  if (done.rollback.replacedOne) return false;
  try {
    return await runWithTenantScope(done.actor.tenantDbName, async (db) => {
      const { revision } = done.rollback;
      const current = await db.findOAuthConnectionById(done.connectionId);
      if (!current || current.revision !== revision || !(await db.deleteOAuthConnection(done.connectionId, { revision }))) return false;
      const app = await db.findOAuthAppById(done.appId);
      if (app) await revokeConnection(app, current).catch(() => false);
      await auditOAuth(db, done.actor, 'oauth-connection.connect-undone', { type: 'oauth-connection', id: done.connectionId }, {
        ownerType: done.ownerType, ownerId: done.ownerId,
        ...(done.consumer ? { consumer: done.consumer.kind, consumerId: done.consumer.id } : {}),
      });
      return true;
    });
  } catch {
    return false;
  }
}

/**
 * The person a portal sign-in is for, without a Console session: the browser holding the binding cookie proves it is
 * the one that started it; the person must still be active in the workspace.
 */
async function portalActor(state: OAuthConnectState, request: OAuthRequestContext): Promise<OAuthActor> {
  const tenant = await (await getDatabase()).findTenantById(state.tenantId).catch(() => null);
  if (!tenant?.dbName) throw expired();
  return { ...request, tenantId: state.tenantId, tenantDbName: tenant.dbName, userId: state.userId };
}

/** The request a session-less callback came in, for the audit entry. */
export type OAuthRequestContext = Pick<OAuthActor, 'ipAddress' | 'userAgent' | 'requestId'>;

/**
 * The callback of a sign-in. `session` is the signed-in person the request carries (null: none), `bindingCookie` the
 * value of the browser binding cookie. The caller has opened the state first ({@link openOAuthConnectState}) to check
 * that the session may still manage the owner's connection (an administrator for a shared one) and, for an MCP server,
 * that its service is on. A `portal` sign-in ignores the session: the person may not have one on this host. `check` is
 * the consumer's check of the new grant ({@link OAuthSignInCheck}), run before anything is stored.
 */
export async function completeOAuthConnect(
  session: OAuthActor | null,
  query: Record<string, unknown>,
  bindingCookie: string | undefined,
  request: OAuthRequestContext = {},
  check?: OAuthSignInCheck,
): Promise<OAuthConnectDone> {
  const state = openOAuthConnectState(query.state);
  if (!state) throw expired();
  if (!matchesBinding(state, bindingCookie)) {
    throw new OAuthAppError('This sign-in was started in another browser or window; start it again', 'binding_mismatch', 403);
  }
  let actor: OAuthActor;
  if (state.origin === 'portal') {
    actor = await portalActor(state, request);
  } else {
    if (!session) throw new OAuthAppError('Sign in to Console, then start the connection again', 'session_missing', 401);
    // Whose sign-in it is comes first: someone else's answer is refused before anything is looked up.
    if (state.userId !== session.userId || state.tenantId !== session.tenantId) {
      throw new OAuthAppError('This sign-in was started by someone else; start it again', 'state_invalid', 403);
    }
    actor = session;
  }
  if (typeof query.error === 'string' && query.error) {
    throw new OAuthAppError(
      query.error === 'access_denied' ? 'The sign-in was cancelled or access was denied' : 'The authorization server refused the sign-in',
      query.error === 'access_denied' ? 'denied' : 'refused',
    );
  }
  const code = typeof query.code === 'string' && query.code.length <= 4096 ? query.code : '';
  if (!code) throw new OAuthAppError('The authorization server sent no code', 'code_missing');

  return runWithTenantScope(actor.tenantDbName, async (db) => {
    // Once: an answer replayed (even in this browser, by this person) is refused.
    if (!(await db.spendOAuthStateNonce(state.nonce, new Date(state.exp)))) {
      throw new OAuthAppError('This sign-in answer was used already; start it again', 'state_used', 409);
    }
    if ((await getUserAuthState(actor.tenantDbName, actor.tenantId, actor.userId)) !== 'active') {
      throw new OAuthAppError('This account cannot connect here', 'forbidden', 403);
    }
    const app = await findApp(db, state.appId);
    if (app.clientRevision !== state.clientRevision) throw changedDuringSignIn();
    const owner: OAuthOwner = { ownerType: state.ownerType, ownerId: state.ownerId };
    await assertOwnerFits(db, app, owner, actor);
    const endpoints = endpointsOf(app);
    // RFC 9207: an `iss` in the answer must be the server the sign-in was sent to (mix-up defence).
    if (typeof query.iss === 'string' && query.iss && endpoints.issuer
      && query.iss.replace(/\/+$/, '') !== endpoints.issuer.replace(/\/+$/, '')) {
      throw new OAuthAppError('The sign-in answer came from another authorization server', 'issuer_mismatch');
    }
    const read = await db.findOAuthConnection(state.appId, owner.ownerType, owner.ownerId, state.accountKey);
    let tokens: OAuthTokenSet;
    try {
      tokens = await exchangeAuthorizationCode(
        endpoints.token,
        clientOf(app),
        {
          code,
          redirectUri: oauthRedirectUri(),
          ...(state.verifier ? { verifier: state.verifier } : {}),
          ...(state.resource ? { resource: state.resource } : {}),
        },
        tokenStyleOf(app),
        { name: providerOf(app).name, ...outboundOf(app) },
      );
    } catch (error) {
      throw tokenFailure(error, providerOf(app).name);
    }
    // The consumer checks the new grant first: one it refuses is never stored (and not revoked either: a vendor may end
    // the whole grant on a revocation, the connection this sign-in would have replaced with it).
    const granted = tokens.scopes ?? state.scopes;
    const validated = check
      ? await check({
        appId: state.appId,
        ...(state.consumer ? { consumer: state.consumer } : {}),
        actor,
        accessToken: tokens.accessToken,
        ...(tokens.tokenType ? { tokenType: tokens.tokenType } : {}),
        ...(granted ? { scopes: granted } : {}),
        extra: { ...tokens.extra },
      })
      : undefined;
    const stored = await storeConnection(
      db, app, owner, { accountKey: state.accountKey, ...(state.resource ? { resource: state.resource } : {}) },
      tokens, 'authorization_code', actor.userId, read, state.scopes,
    );
    await auditOAuth(db, actor, 'oauth-connection.connect', { type: 'oauth-connection', id: String(stored._id) }, {
      appKey: app.key, ownerType: owner.ownerType, ownerId: owner.ownerId, grant: 'authorization_code', scopes: stored.scopes ?? [],
      replaced: Boolean(read), ...(state.consumer ? { consumer: state.consumer.kind, consumerId: state.consumer.id } : {}),
    });
    return {
      appId: state.appId,
      connectionId: String(stored._id),
      ownerType: owner.ownerType,
      ownerId: owner.ownerId,
      origin: state.origin,
      ...(state.consumer ? { consumer: state.consumer } : {}),
      ...(state.returnTo !== undefined ? { returnTo: state.returnTo } : {}),
      actor,
      extra: { ...tokens.extra },
      ...(validated !== undefined ? { validated } : {}),
      rollback: { revision: stored.revision, replacedOne: Boolean(read) },
    };
  });
}

/** Connects an owner with the client credentials grant (no sign-in: the app's own token). */
export async function connectWithClientCredentials(
  actor: OAuthActor,
  appId: string,
  options: { owner: { ownerType: OAuthConnectionOwnerType; ownerId?: string }; scopes?: unknown; resource?: string },
): Promise<IOAuthConnection> {
  const owner = ownerKeyOf(actor.tenantId, options.owner, actor.userId);
  if (owner.ownerType === 'user') throw new OAuthAppError('The client credentials grant makes a shared connection', 'owner_mismatch', 400);
  const resource = options.resource || undefined;
  if (resource && resource.length > MAX_RESOURCE) throw new OAuthAppError('The resource is too long', 'invalid_input', 400);
  return runWithTenantScope(actor.tenantDbName, async (db) => {
    const app = await workspaceApp(db, appId);
    await assertOwnerFits(db, app, owner, actor);
    if (!app.grants.includes('client_credentials')) throw new OAuthAppError('This app does not use the client credentials grant', 'grant_mismatch', 409);
    const client = clientOf(app);
    if (!client.clientSecret) throw new OAuthAppError('The client credentials grant needs a client secret', 'secret_missing', 409);
    const read = await db.findOAuthConnection(String(app._id), owner.ownerType, owner.ownerId, accountKeyOf(resource));
    const scopes = clientCredentialsScopes(app, options.scopes, read);
    let tokens: OAuthTokenSet;
    try {
      tokens = await requestClientCredentialsToken(
        endpointsOf(app).token,
        { clientId: client.clientId, clientSecret: client.clientSecret },
        { ...(scopes.length ? { scope: scopes.join(' ') } : {}), ...(resource ? { resource } : {}) },
        tokenStyleOf(app),
        { name: providerOf(app).name, ...outboundOf(app) },
      );
    } catch (error) {
      throw tokenFailure(error, providerOf(app).name);
    }
    const stored = await storeConnection(
      db, app, owner, { accountKey: accountKeyOf(resource), ...(resource ? { resource } : {}) },
      tokens, 'client_credentials', actor.userId, read, scopes,
    );
    await auditOAuth(db, actor, 'oauth-connection.connect', { type: 'oauth-connection', id: String(stored._id) }, {
      appKey: app.key, ownerType: owner.ownerType, ownerId: owner.ownerId, grant: 'client_credentials', scopes: stored.scopes ?? [],
      replaced: Boolean(read),
    });
    return stored;
  });
}

/**
 * Removes a connection of `appId` and revokes its grant where the server offers it. `allowed` decides whether the
 * actor may remove this one (the route: an administrator any, a person their own).
 */
export async function disconnectOAuthConnection(
  actor: OAuthActor,
  appId: string,
  connectionId: string,
  allowed: (connection: IOAuthConnection) => boolean,
): Promise<{ revoked: boolean }> {
  return runWithTenantScope(actor.tenantDbName, async (db) => {
    const connection = typeof connectionId === 'string' && connectionId.length <= 64 ? await db.findOAuthConnectionById(connectionId) : null;
    if (!connection || connection.appId !== appId || !allowed(connection)) {
      throw new OAuthAppError('Connection not found', 'connection_not_found', 404);
    }
    if (!(await db.deleteOAuthConnection(String(connection._id), { revision: connection.revision }))) {
      throw new OAuthAppError('The connection was changed meanwhile; open it again', 'connection_changed', 409);
    }
    const app = await db.findOAuthAppById(appId);
    const revoked = app ? await revokeConnection(app, connection).catch(() => false) : false;
    await auditOAuth(db, actor, 'oauth-connection.disconnect', { type: 'oauth-connection', id: String(connection._id) }, {
      ...(app ? { appKey: app.key } : { appId }), ownerType: connection.ownerType, ownerId: connection.ownerId, revoked,
    });
    return { revoked };
  });
}
