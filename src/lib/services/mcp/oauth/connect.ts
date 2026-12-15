/**
 * Connecting an `oauth2` MCP server: signing in with its OAuth app (Settings → OAuth apps), connecting a
 * client-credentials app, disconnecting, and what MCP Hub and a person see of the connections.
 *
 * The sign-in itself is the registry's (lib/services/oauth/flow.ts: sealed state, browser binding cookie, the same
 * person at the callback, a nonce spent once, PKCE, RFC 8707 resource). This module decides whose connection it is
 * from the server's connection mode, and which grant: the server's resource picks the owner's grant of the app, so two
 * servers signing in with one app keep separate grants.
 *
 * Tokens are never returned, logged or audited.
 */
import { createLogger } from '@/lib/core/logger';
import {
  runWithTenantScope,
  type DatabaseProvider,
  type IMcpServer,
  type IOAuthApp,
  type IOAuthConnection,
  type McpOAuthConnectionMode,
} from '@/lib/database';
import {
  accountKeyOf,
  connectWithClientCredentials,
  detachConnections,
  disconnectOAuthConnection,
  isOAuthAppError,
  oauthRedirectUri,
  sharedOwnerOf,
  startOAuthConnect,
  type OAuthOwner,
  type OAuthPortalReturn,
} from '@/lib/services/oauth';
import { openCredential } from '@/lib/services/oauth/seal';
import { McpOAuthRequiredError } from '../errors';
import { remoteListTools } from '../remoteMcpClient';
import { resolveSourceType } from '../serverView';
import type { McpAuditContext } from '../types';
import { usesMcpOAuth } from './config';
import { mcpOAuthConnectionModeOf, mcpOAuthHubOwnerOf, type McpOAuthOwner } from './owner';
import { mcpOAuthAuthProvider } from './resolver';

const logger = createLogger('mcp-oauth');

/** A step of the connection flow failed; `code` goes back to the UI (`?oauth=error&code=`), the message is safe to show. */
export class McpOAuthFlowError extends Error {
  constructor(message: string, readonly code: string, readonly status = 400) {
    super(message);
    this.name = 'McpOAuthFlowError';
  }
}

export function isMcpOAuthFlowError(error: unknown): error is McpOAuthFlowError {
  return error instanceof McpOAuthFlowError;
}

export interface McpOAuthActor {
  tenantId: string;
  tenantDbName: string;
  userId: string;
  audit?: McpAuditContext;
}

/**
 * Where a sign-in was started: MCP Hub (an administrator; the tools are refreshed after it), a person's own
 * connections in the console (`self`), or a portal (`portal`: the person's own connection, started from a signed
 * connect link and bound to the browser that opened it).
 */
export type McpOAuthOrigin = 'hub' | 'self' | 'portal';

export type McpOAuthPortalReturn = OAuthPortalReturn;

/** A registry refusal as an MCP flow error (same code and status, so the UI reads one shape). */
function flowError(error: unknown): unknown {
  return isOAuthAppError(error) ? new McpOAuthFlowError(error.message, error.code, error.status) : error;
}

async function withFlowErrors<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw flowError(error);
  }
}

async function oauthServer(db: DatabaseProvider, serverId: string): Promise<IMcpServer> {
  const server = typeof serverId === 'string' && serverId.length <= 64 ? await db.findMcpServerById(serverId) : null;
  if (!server) throw new McpOAuthFlowError('MCP server not found', 'server_not_found', 404);
  if (resolveSourceType(server) !== 'remote' || !usesMcpOAuth(server)) {
    throw new McpOAuthFlowError('This MCP server does not use OAuth', 'oauth_not_configured', 409);
  }
  return server;
}

/** The server's OAuth app (the server names it; the registry checks again what it allows at every use). */
async function serverApp(db: DatabaseProvider, server: IMcpServer): Promise<IOAuthApp> {
  const appId = server.upstreamAuth?.oauth?.appId;
  const app = appId ? await db.findOAuthAppById(appId) : null;
  if (!app) throw new McpOAuthFlowError('Choose the OAuth app this server signs in with', 'oauth_not_configured', 409);
  return app;
}

/** The registry owner of an MCP owner: a person's own, or the shared one of the server's project (or workspace). */
function registryOwnerOf(app: IOAuthApp, server: IMcpServer, owner: McpOAuthOwner): OAuthOwner {
  return owner.ownerType === 'user' ? { ownerType: 'user', ownerId: owner.ownerId } : sharedOwnerOf(app, server.projectId);
}

/** The server's grant of `owner` with its app (the one its calls use), or null. */
async function findServerConnection(db: DatabaseProvider, app: IOAuthApp, server: IMcpServer, owner: McpOAuthOwner): Promise<IOAuthConnection | null> {
  const who = registryOwnerOf(app, server, owner);
  return db.findOAuthConnection(String(app._id), who.ownerType, who.ownerId, accountKeyOf(server.upstreamAuth.oauth?.resource));
}

/**
 * Whether `owner` may hold a connection of `server` under its connection mode, connected by `actor`: the shared one
 * only on a server that uses it, a person's own only on a server that uses those, and only by that person.
 */
function assertOwnerFits(server: IMcpServer, owner: McpOAuthOwner, actor: { userId: string }): void {
  const mode = mcpOAuthConnectionModeOf(server);
  if (owner.ownerType === 'tenant' && mode === 'user') {
    throw new McpOAuthFlowError('This server uses each person\'s own connection; connect your own account', 'oauth_owner_mismatch', 409);
  }
  if (owner.ownerType === 'user') {
    if (mode === 'tenant') {
      throw new McpOAuthFlowError('This server uses one shared connection that an administrator connects', 'oauth_owner_mismatch', 409);
    }
    if (owner.ownerId !== actor.userId) {
      throw new McpOAuthFlowError('A person connects only their own account', 'oauth_owner_mismatch', 403);
    }
  }
}

function audit(
  db: DatabaseProvider,
  server: IMcpServer,
  action: 'oauth_connect' | 'oauth_disconnect' | 'oauth_revoke',
  actor: { userId: string; audit?: McpAuditContext },
  metadata: Record<string, unknown>,
): Promise<void> {
  return db.createMcpAuditLog({
    tenantId: server.tenantId,
    ...(server.projectId ? { projectId: server.projectId } : {}),
    serverId: String(server._id),
    serverKey: server.key,
    action,
    performedBy: actor.audit?.performedBy ?? actor.userId,
    ...(actor.audit?.ipAddress ? { ipAddress: actor.audit.ipAddress } : {}),
    ...(actor.audit?.userAgent ? { userAgent: actor.audit.userAgent } : {}),
    metadata,
  }).then(() => undefined, (error: unknown) => {
    logger.warn('Could not write the MCP OAuth audit entry', { action, error: error instanceof Error ? error.message : String(error) });
  });
}

const ownerFields = (owner: McpOAuthOwner) => ({ ownerType: owner.ownerType, ...(owner.ownerType === 'user' ? { ownerId: owner.ownerId } : {}) });

const oauthActorOf = (actor: McpOAuthActor) => ({
  tenantId: actor.tenantId,
  tenantDbName: actor.tenantDbName,
  userId: actor.userId,
  ...(actor.audit?.ipAddress ? { ipAddress: actor.audit.ipAddress } : {}),
  ...(actor.audit?.userAgent ? { userAgent: actor.audit.userAgent } : {}),
});

export interface McpOAuthStartOptions {
  /** Whose connection (default: the one `actor` manages in MCP Hub: the shared one, or their own on a per-user server). */
  owner?: McpOAuthOwner;
  origin?: McpOAuthOrigin;
  /** The hash of the browser binding cookie the route set (`newOAuthBinding`). */
  binding: string;
  /** A `portal` sign-in: where it comes back to (the caller checked it against the workspace's portal addresses). */
  returnTo?: McpOAuthPortalReturn;
}

/**
 * Starts the sign-in of an owner to an authorization-code upstream: returns the address to send the browser to. The
 * caller has checked that `actor` may manage the server (MCP Hub) or use it (their own).
 */
export async function startMcpOAuthConnect(actor: McpOAuthActor, serverId: string, options: McpOAuthStartOptions): Promise<{ authorizationUrl: string }> {
  const origin = options.origin ?? 'hub';
  if (origin === 'portal' && options.owner?.ownerType !== 'user') {
    throw new McpOAuthFlowError('A portal sign-in connects the person\'s own account', 'oauth_owner_mismatch', 400);
  }
  if (origin !== 'portal' && options.returnTo !== undefined) {
    throw new McpOAuthFlowError('Only a portal sign-in goes back to a page', 'invalid_return_url', 400);
  }
  const { server, app, who } = await runWithTenantScope(actor.tenantDbName, async (db) => {
    const found = await oauthServer(db, serverId);
    const owner = options.owner ?? mcpOAuthHubOwnerOf(found, actor.userId).owner;
    assertOwnerFits(found, owner, actor);
    return { server: found, app: await serverApp(db, found), who: owner };
  });
  const oauth = server.upstreamAuth.oauth!;
  if (oauth.grant !== 'authorization_code') {
    throw new McpOAuthFlowError('This server uses the client credentials grant; connect it without a sign-in', 'oauth_grant_mismatch', 409);
  }
  const owner = registryOwnerOf(app, server, who);
  return withFlowErrors(() => startOAuthConnect(oauthActorOf(actor), String(app._id), {
    owner,
    ...(oauth.scopes?.length ? { scopes: oauth.scopes } : {}),
    ...(oauth.resource ? { resource: oauth.resource } : {}),
    // MCP Hub; a person's own connected accounts; a portal.
    origin: origin === 'portal' ? 'portal' : origin === 'self' ? 'account' : 'mcp',
    consumer: { kind: 'mcp', id: String(server._id) },
    ...(options.returnTo ? { returnTo: options.returnTo } : {}),
    binding: options.binding,
  }));
}

/** Connects a client-credentials upstream (the shared connection; no sign-in). The caller checked the actor is an MCP admin. */
export async function connectMcpOAuthClientCredentials(actor: McpOAuthActor, serverId: string): Promise<IOAuthConnection> {
  const { server, app } = await runWithTenantScope(actor.tenantDbName, async (db) => {
    const found = await oauthServer(db, serverId);
    return { server: found, app: await serverApp(db, found) };
  });
  const oauth = server.upstreamAuth.oauth!;
  if (oauth.grant !== 'client_credentials') {
    throw new McpOAuthFlowError('This server signs in with the authorization code flow; use Connect', 'oauth_grant_mismatch', 409);
  }
  const connection = await withFlowErrors(() => connectWithClientCredentials(oauthActorOf(actor), String(app._id), {
    owner: registryOwnerOf(app, server, { ownerType: 'tenant', ownerId: server.tenantId }),
    ...(oauth.scopes?.length ? { scopes: oauth.scopes } : {}),
    ...(oauth.resource ? { resource: oauth.resource } : {}),
  }));
  await runWithTenantScope(actor.tenantDbName, (db) => audit(db, server, 'oauth_connect', actor, {
    ownerType: 'tenant', grant: 'client_credentials', appKey: app.key, ...(connection.scopes?.length ? { scopes: connection.scopes } : {}),
  }));
  return connection;
}

/** Notes a finished sign-in on the server's audit log (the registry wrote its own entry). */
export async function auditMcpOAuthConnected(
  tenantDbName: string,
  serverId: string,
  actor: { userId: string; audit?: McpAuditContext },
  details: { ownerType: OAuthOwner['ownerType']; ownerId: string; appId: string },
): Promise<void> {
  await runWithTenantScope(tenantDbName, async (db) => {
    const server = await db.findMcpServerById(serverId).catch(() => null);
    if (!server) return;
    await audit(db, server, 'oauth_connect', actor, {
      ownerType: details.ownerType === 'user' ? 'user' : 'tenant',
      ...(details.ownerType === 'user' ? { ownerId: details.ownerId } : {}),
      grant: 'authorization_code',
      appId: details.appId,
    });
  });
}

/**
 * Disconnects `owner` (default: the connection `actor` manages in MCP Hub): removed, revoked where offered, audited.
 * The caller has checked that `actor` may (an MCP admin for the shared one or someone else's, the person for their own).
 * The grant belongs to the app: another server signing in with the same app for the same address loses it too.
 */
export async function disconnectMcpOAuth(
  actor: McpOAuthActor,
  serverId: string,
  owner?: McpOAuthOwner,
): Promise<{ disconnected: boolean; revoked: boolean }> {
  const found = await runWithTenantScope(actor.tenantDbName, async (db) => {
    const server = await db.findMcpServerById(serverId);
    if (!server) throw new McpOAuthFlowError('MCP server not found', 'server_not_found', 404);
    const who = owner ?? mcpOAuthHubOwnerOf(server, actor.userId).owner;
    const appId = server.upstreamAuth?.oauth?.appId;
    const app = appId ? await db.findOAuthAppById(appId) : null;
    const connection = app ? await findServerConnection(db, app, server, who) : null;
    return { server, who, app, connection };
  });
  if (!found.app || !found.connection) return { disconnected: false, revoked: false };
  let revoked = false;
  try {
    ({ revoked } = await disconnectOAuthConnection(oauthActorOf(actor), String(found.app._id), String(found.connection._id), () => true));
  } catch (error) {
    // Removed or replaced meanwhile: nothing of this sign-in is left to disconnect.
    if (isOAuthAppError(error) && (error.code === 'connection_not_found' || error.code === 'connection_changed')) return { disconnected: false, revoked: false };
    throw flowError(error);
  }
  await runWithTenantScope(actor.tenantDbName, async (db) => {
    if (revoked) await audit(db, found.server, 'oauth_revoke', actor, ownerFields(found.who));
    await audit(db, found.server, 'oauth_disconnect', actor, { ...ownerFields(found.who), revoked });
  });
  return { disconnected: true, revoked };
}

/**
 * Drops the people's own grants for a server (`userId`: one person's; absent: everyone's), revoking them where the
 * authorization server offers it. MCP Hub's "remove" for connections of people; the caller checked the actor is an admin.
 */
export async function removeMcpOAuthUserConnections(
  actor: McpOAuthActor,
  serverId: string,
  userId?: string,
): Promise<{ removed: number }> {
  return runWithTenantScope(actor.tenantDbName, async (db) => {
    const server = await db.findMcpServerById(serverId);
    if (!server) throw new McpOAuthFlowError('MCP server not found', 'server_not_found', 404);
    const appId = server.upstreamAuth?.oauth?.appId;
    const app = appId ? await db.findOAuthAppById(appId) : null;
    if (!app) return { removed: 0 };
    const accountKey = accountKeyOf(server.upstreamAuth.oauth?.resource);
    const connections = (await db.listOAuthConnections({ appId: String(app._id), ownerType: 'user', ...(userId ? { ownerId: userId } : {}) }))
      .filter((c) => c.accountKey === accountKey);
    const removed = await detachConnections(db, app, connections);
    if (removed) {
      await audit(db, server, 'oauth_disconnect', actor, {
        ownerType: 'user', ...(userId ? { ownerId: userId } : { connections: removed }), reason: 'removed_by_admin',
      });
    }
    return { removed };
  });
}

export interface McpOAuthConnectionView {
  connected: boolean;
  ownerType: McpOAuthOwner['ownerType'];
  /** The OAuth app the server signs in with; absent: none chosen. */
  app?: { id: string; name: string; automatic: boolean };
  status?: IOAuthConnection['status'];
  grant?: IOAuthConnection['grant'];
  account?: IOAuthConnection['account'];
  scopes?: string[];
  expiresAt?: string;
  expirySource?: IOAuthConnection['expirySource'];
  hasRefreshToken?: boolean;
  hint?: string;
  connectedAt?: string;
  connectedBy?: string;
  lastRefreshedAt?: string;
  lastError?: { message: string; code?: string; at: string };
  redirectUri: string;
}

const iso = (value: Date | string | undefined) => (value ? new Date(value).toISOString() : undefined);

function connectionView(
  app: IOAuthApp | null,
  ownerType: McpOAuthOwner['ownerType'],
  connection: IOAuthConnection | null,
): McpOAuthConnectionView {
  const base = {
    ownerType,
    ...(app ? { app: { id: String(app._id), name: app.name, automatic: app.registration === 'dynamic' } } : {}),
    redirectUri: oauthRedirectUri(),
  };
  // One issued to another client of the app is never used (the resolver refuses it): not connected.
  if (!app || !connection || connection.clientRevision !== app.clientRevision) return { connected: false, ...base };
  return {
    connected: true,
    ...base,
    status: connection.status,
    grant: connection.grant,
    ...(connection.account ? { account: connection.account } : {}),
    ...(connection.scopes ? { scopes: connection.scopes } : {}),
    ...(connection.expiresAt ? { expiresAt: iso(connection.expiresAt) } : {}),
    ...(connection.expirySource ? { expirySource: connection.expirySource } : {}),
    hasRefreshToken: Boolean(openCredential(connection)?.refreshToken),
    ...(connection.hint ? { hint: connection.hint } : {}),
    connectedAt: iso(connection.connectedAt),
    connectedBy: connection.connectedBy,
    ...(connection.lastRefreshedAt ? { lastRefreshedAt: iso(connection.lastRefreshedAt) } : {}),
    ...(connection.lastError
      ? { lastError: { message: connection.lastError.message, ...(connection.lastError.code ? { code: connection.lastError.code } : {}), at: iso(connection.lastError.at)! } }
      : {}),
  };
}

export async function getMcpOAuthConnectionView(tenantDbName: string, server: IMcpServer, owner: McpOAuthOwner): Promise<McpOAuthConnectionView> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const appId = server.upstreamAuth?.oauth?.appId;
    const app = appId ? await db.findOAuthAppById(appId) : null;
    const connection = app ? await findServerConnection(db, app, server, owner) : null;
    return connectionView(app, owner.ownerType, connection);
  });
}

/** A person's own connection as MCP Hub shows it to an administrator: who, the account they signed in with; never a token. */
export interface McpOAuthUserConnectionView extends McpOAuthConnectionView {
  userId: string;
  userName?: string;
  userEmail?: string;
}

const MAX_LISTED_CONNECTIONS = 500;

/** The people's own grants for a server, for MCP Hub (at most 500). */
export async function listMcpOAuthUserConnections(tenantDbName: string, server: IMcpServer): Promise<McpOAuthUserConnectionView[]> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const appId = server.upstreamAuth?.oauth?.appId;
    const app = appId ? await db.findOAuthAppById(appId) : null;
    if (!app) return [];
    const accountKey = accountKeyOf(server.upstreamAuth.oauth?.resource);
    const connections = (await db.listOAuthConnections({ appId: String(app._id), ownerType: 'user' }))
      .filter((c) => c.accountKey === accountKey)
      .slice(0, MAX_LISTED_CONNECTIONS);
    const views: McpOAuthUserConnectionView[] = [];
    for (const connection of connections) {
      const found = await db.findUserById(connection.ownerId).catch(() => null);
      const user = found && String(found.tenantId) === String(server.tenantId) ? found : null;
      views.push({
        ...connectionView(app, 'user', connection),
        userId: connection.ownerId,
        ...(user?.name ? { userName: user.name } : {}),
        ...(user?.email ? { userEmail: user.email } : {}),
      });
    }
    return views;
  });
}

/** One server on a person's "My connections": their own connection to it (or none yet). */
export interface McpOAuthMyConnectionView {
  serverId: string;
  serverKey: string;
  serverName: string;
  connectionMode: McpOAuthConnectionMode;
  /** The person's own connection. */
  connection: McpOAuthConnectionView;
  /** The server uses people's own connections (false: it was switched to the shared one; a stored one is unused). */
  personal: boolean;
}

/**
 * A person's "My connections" in a project: every OAuth server of the project (or of the whole workspace) that uses
 * people's own connections and that `mayUse` lets them use, with their own connection; and every server they hold a
 * grant for, so they can always disconnect it.
 */
export async function listMyMcpOAuthConnections(
  tenantDbName: string,
  userId: string,
  projectId: string,
  mayUse: (server: IMcpServer) => Promise<boolean>,
): Promise<McpOAuthMyConnectionView[]> {
  return runWithTenantScope(tenantDbName, async (db) => {
    const mine = await db.listOAuthConnections({ ownerType: 'user', ownerId: userId });
    const byGrant = new Map(mine.map((connection) => [`${connection.appId}|${connection.accountKey}`, connection]));
    const apps = new Map<string, IOAuthApp | null>();
    const appOf = async (id: string) => {
      if (!apps.has(id)) apps.set(id, await db.findOAuthAppById(id));
      return apps.get(id) ?? null;
    };
    const servers = (await db.listMcpServers()).filter((server) => resolveSourceType(server) === 'remote' && usesMcpOAuth(server));
    const views: McpOAuthMyConnectionView[] = [];
    for (const server of servers) {
      const oauth = server.upstreamAuth.oauth;
      const app = oauth?.appId ? await appOf(oauth.appId) : null;
      const connection = app ? byGrant.get(`${String(app._id)}|${accountKeyOf(oauth?.resource)}`) ?? null : null;
      const mode = mcpOAuthConnectionModeOf(server);
      const personal = mode !== 'tenant';
      if (!connection) {
        const inProject = !server.projectId || String(server.projectId) === String(projectId);
        if (!app || !personal || !inProject || server.status !== 'active' || !(await mayUse(server))) continue;
      }
      views.push({
        serverId: String(server._id),
        serverKey: server.key,
        serverName: server.name,
        connectionMode: mode,
        connection: connectionView(app, 'user', connection),
        personal,
      });
    }
    return views;
  });
}

export type McpOAuthTestResult =
  | { ok: true; toolCount: number; latencyMs: number }
  | { ok: false; code: string; message: string; latencyMs: number };

/** Lists the upstream's tools with the stored connection of `who` (renewing it if needed); stores nothing but the renewal. */
export async function testMcpOAuthConnection(
  tenantDbName: string,
  server: IMcpServer,
  who: { owner: McpOAuthOwner; fallback?: McpOAuthOwner },
): Promise<McpOAuthTestResult> {
  const started = Date.now();
  return runWithTenantScope(tenantDbName, async () => {
    const provider = mcpOAuthAuthProvider(server, who.owner, who.fallback ? { fallback: who.fallback } : {});
    try {
      const tools = await remoteListTools({
        url: server.remoteConfig!.url,
        transport: server.remoteConfig!.transport,
        authProvider: provider,
        ...(server.owner?.kind === 'person' ? { forceBlock: true } : {}),
      });
      return { ok: true as const, toolCount: tools.length, latencyMs: Date.now() - started };
    } catch (error) {
      const code = error instanceof McpOAuthRequiredError ? error.code : 'upstream_error';
      const message = error instanceof Error ? error.message.slice(0, 500) : 'The call failed';
      return { ok: false as const, code, message, latencyMs: Date.now() - started };
    }
  });
}

/** Whether `userId` holds an active grant for `server` with its app now (what a resumed agent turn will use). */
export async function hasMcpOAuthUserConnection(db: DatabaseProvider, server: IMcpServer, userId: string): Promise<boolean> {
  const appId = server.upstreamAuth?.oauth?.appId;
  const app = appId ? await db.findOAuthAppById(appId) : null;
  if (!app) return false;
  const connection = await findServerConnection(db, app, server, { ownerType: 'user', ownerId: userId });
  return Boolean(connection && connection.status === 'active' && connection.clientRevision === app.clientRevision);
}
