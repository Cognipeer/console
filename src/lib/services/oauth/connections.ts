/**
 * What is done with stored connections outside a sign-in: who can see them, revoking their grant, removing them when
 * their app's client changes or the app goes. Tokens are never returned, logged or audited.
 */
import { createHash } from 'node:crypto';
import { createLogger } from '@/lib/core/logger';
import type { DatabaseProvider, IOAuthApp, IOAuthConnection, OAuthConnectionOwnerType } from '@/lib/database';
import { revokeOAuthToken, type RevocationSpec } from '@/lib/oauth';
import { outboundOf } from './credential';
import { endpointsOf, providerOf } from './providers';
import { appSecretOf } from './deployment';
import { openCredential } from './seal';

const logger = createLogger('oauth-apps:connections');

export const DEFAULT_ACCOUNT_KEY = 'default';

/**
 * The account key of a grant: `default`, or one per RFC 8707 resource (`r-` and 16 hex characters of its SHA-256), so
 * the grant one MCP server got is never sent to another that signs in with the same app.
 */
export function accountKeyOf(resource?: string): string {
  return resource ? `r-${createHash('sha256').update(resource).digest('hex').slice(0, 16)}` : DEFAULT_ACCOUNT_KEY;
}

/**
 * The account key of one connector's own grant (`c-` and 16 hex characters of the SHA-256 of its id): each connector
 * signs in as its own account, so two connectors of a project never share a token.
 */
export function connectorAccountKeyOf(connectorId: string): string {
  return `c-${createHash('sha256').update(`connector:${connectorId}`).digest('hex').slice(0, 16)}`;
}

/** The account key of a sign-in: a connector's own, else by its resource ({@link accountKeyOf}). */
export function grantKeyOf(resource: string | undefined, consumer?: { kind: string; id: string }): string {
  return consumer?.kind === 'connector' ? connectorAccountKeyOf(consumer.id) : accountKeyOf(resource);
}

export interface OAuthOwner {
  ownerType: OAuthConnectionOwnerType;
  ownerId: string;
}

/**
 * Whose shared connection a use in `projectId` takes: the project's own when the app is limited to some projects, the
 * workspace's when the app may be used in all of them (or the use belongs to no project).
 */
export function sharedOwnerOf(app: Pick<IOAuthApp, 'tenantId' | 'usage'>, projectId: string | undefined): OAuthOwner {
  return app.usage.projects === 'all' || !projectId
    ? { ownerType: 'tenant', ownerId: app.tenantId }
    : { ownerType: 'project', ownerId: projectId };
}

export interface OAuthConnectionView {
  id: string;
  appId: string;
  ownerType: OAuthConnectionOwnerType;
  ownerId: string;
  /** A person's name or e-mail, a project's name; absent when it could not be read. */
  ownerLabel?: string;
  accountKey: string;
  /** The resource (an MCP server's address) the grant is for. */
  resource?: string;
  status: IOAuthConnection['status'];
  grant: IOAuthConnection['grant'];
  /** False when the app's client changed since: the connection is not used and is removed. */
  current: boolean;
  hint?: string;
  scopes?: string[];
  account?: IOAuthConnection['account'];
  expiresAt?: Date;
  connectedAt: Date;
  connectedBy: string;
  lastRefreshedAt?: Date;
  lastError?: { message: string; code?: string; at: Date };
}

export function connectionView(connection: IOAuthConnection, app: Pick<IOAuthApp, 'clientRevision'> | null, ownerLabel?: string): OAuthConnectionView {
  return {
    id: String(connection._id),
    appId: connection.appId,
    ownerType: connection.ownerType,
    ownerId: connection.ownerId,
    ...(ownerLabel ? { ownerLabel } : {}),
    accountKey: connection.accountKey,
    ...(connection.resource ? { resource: connection.resource } : {}),
    status: connection.status,
    grant: connection.grant,
    current: Boolean(app && app.clientRevision === connection.clientRevision),
    ...(connection.hint ? { hint: connection.hint } : {}),
    ...(connection.scopes ? { scopes: connection.scopes } : {}),
    ...(connection.account ? { account: connection.account } : {}),
    ...(connection.expiresAt ? { expiresAt: connection.expiresAt } : {}),
    connectedAt: connection.connectedAt,
    connectedBy: connection.connectedBy,
    ...(connection.lastRefreshedAt ? { lastRefreshedAt: connection.lastRefreshedAt } : {}),
    ...(connection.lastError ? { lastError: connection.lastError } : {}),
  };
}

/** Names of the owners of `connections`, read once per kind (people by id, projects of the workspace). */
export async function ownerLabels(db: DatabaseProvider, tenantId: string, connections: IOAuthConnection[]): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  if (connections.some((c) => c.ownerType === 'project')) {
    const projects = await db.listProjects(tenantId).catch(() => []);
    for (const project of projects) labels.set(`project:${String(project._id)}`, project.name);
  }
  const people = [...new Set(connections.filter((c) => c.ownerType === 'user').map((c) => c.ownerId))];
  await Promise.all(people.map(async (userId) => {
    const user = await db.findUserById(userId).catch(() => null);
    if (user) labels.set(`user:${userId}`, user.name || user.email);
  }));
  return labels;
}

export const labelKey = (c: Pick<IOAuthConnection, 'ownerType' | 'ownerId'>) => `${c.ownerType}:${c.ownerId}`;

/**
 * Revokes a connection's grant where the app's server offers revocation (the refresh token, which takes the access
 * tokens with it, else the access token). Best effort: true when the server confirmed it. Only with the client the
 * tokens were issued to (`app` as it was then): a token is never sent to another server or client.
 */
export async function revokeConnection(app: IOAuthApp, connection: IOAuthConnection): Promise<boolean> {
  if (app.clientRevision !== connection.clientRevision) return false;
  const template = providerOf(app);
  const endpoints = endpointsOf(app);
  if (!endpoints.revocation || !template.revocation) return false;
  const credential = openCredential(connection);
  if (!credential) return false;
  const secret = appSecretOf(app);
  const useRefresh = template.revocation.tokenHint === 'refresh_token' && Boolean(credential.refreshToken);
  const token = useRefresh ? credential.refreshToken! : credential.accessToken;
  const url = endpoints.revocation.replace('{clientId}', encodeURIComponent(app.clientId));
  // The client authenticates at the revocation endpoint as it does at the token endpoint (RFC 7009 §2.1), unless the
  // provider's revocation is its own (GitHub's takes Basic).
  const clientAuth = app.clientAuth === 'client_secret_basic' ? 'basic' : app.clientAuth === 'none' ? 'none' : 'body';
  const spec: RevocationSpec = { clientAuth, ...template.revocation };
  delete (spec as { tokenHint?: unknown }).tokenHint;
  try {
    return await revokeOAuthToken(
      url,
      { clientId: app.clientId, ...(secret ? { clientSecret: secret.clientSecret } : {}) },
      token,
      { ...spec, ...(app.provider === 'generic' ? { tokenTypeHint: useRefresh ? 'refresh_token' : 'access_token' } : {}) },
      outboundOf(app),
    );
  } catch {
    return false;
  }
}

/**
 * Removes the connections of `snapshot` that are still the sign-in that was read (by revision: a newer sign-in that
 * replaced one meanwhile stays), then revokes them with `app` as it was when they were issued. Returns how many were
 * removed. Never throws for a revocation.
 */
export async function detachConnections(db: DatabaseProvider, app: IOAuthApp, snapshot: IOAuthConnection[]): Promise<number> {
  let removed = 0;
  for (const connection of snapshot) {
    if (!(await db.deleteOAuthConnection(String(connection._id), { revision: connection.revision }))) continue;
    removed += 1;
    await revokeConnection(app, connection).catch((error: unknown) => {
      logger.warn('Could not revoke a removed OAuth connection', { appKey: app.key, error: error instanceof Error ? error.message : String(error) });
      return false;
    });
  }
  return removed;
}

/** Passes over a deleted person's connections: a sign-in that finished while one ran is taken by the next. */
const REMOVE_PASSES = 3;

/**
 * A person was deleted: their own connections with every app go, revoked where the servers offer it, each only while it
 * is the sign-in that was read. Runs in the caller's tenant scope; never throws (the deletion does not wait on an
 * authorization server). Returns how many were removed.
 */
export async function removeOAuthConnectionsOfUser(db: DatabaseProvider, userId: string): Promise<number> {
  let removed = 0;
  try {
    const apps = new Map<string, IOAuthApp | null>();
    for (let pass = 0; pass < REMOVE_PASSES; pass += 1) {
      const left = await db.listOAuthConnections({ ownerType: 'user', ownerId: userId });
      if (!left.length) break;
      for (const connection of left) {
        if (!apps.has(connection.appId)) apps.set(connection.appId, await db.findOAuthAppById(connection.appId));
        const app = apps.get(connection.appId);
        if (app) {
          removed += await detachConnections(db, app, [connection]);
        } else if (await db.deleteOAuthConnection(String(connection._id), { revision: connection.revision })) {
          removed += 1;
        }
      }
    }
  } catch (error) {
    logger.warn('The OAuth connections of a deleted person were not all removed', { error: error instanceof Error ? error.message : String(error) });
  }
  return removed;
}
