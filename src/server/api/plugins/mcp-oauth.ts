/**
 * OAuth 2.0 connections of remote MCP servers (`upstreamAuth.type: 'oauth2'`), for the console:
 *
 *   POST   /mcp/oauth/discover                          finds a server's authorization server (RFC 9728 / RFC 8414)
 *   GET    /mcp/oauth/apps                              the workspace OAuth apps a server of this project may sign in with
 *   GET    /mcp/oauth/done                              where a portal sign-in ends when its state names no portal page
 *                                                       to go back to (fixed page, public); otherwise it goes back there
 *   GET    /mcp/:id/oauth/connection                    the connection's status (never a token)
 *   POST   /mcp/:id/oauth/connect                       authorization code: where to sign in; client credentials: connects
 *   DELETE /mcp/:id/oauth/connection                    disconnects (revokes where the server offers it)
 *   POST   /mcp/:id/oauth/test                          lists the upstream's tools with the connection
 *   GET    /mcp/:id/oauth/user-connections              the people's own connections of a server (MCP admins)
 *   DELETE /mcp/:id/oauth/user-connections[/:userId]    removes them (everyone's, or one person's)
 *   GET    /users/me/mcp-connections                    "My connections": the caller's own, per server
 *   POST   /users/me/mcp-connections/:serverId/connect  where the caller signs in with their own account
 *   DELETE /users/me/mcp-connections/:serverId          disconnects the caller's own
 *
 * Whose connection: a server shares one (`tenant`, connected by an MCP admin) or uses each person's own (`user`).
 * MCP Hub (`/mcp/:id/oauth/*`) acts for the connection an admin manages: the shared one, or on a per-user server
 * their own (`?owner=shared` picks the shared one of a `user_then_tenant` server). `/users/me/mcp-connections*` is
 * any signed-in person, for their own connection only; it also holds their own accounts of another module that takes
 * each person's account (`@/enterprise/personal-accounts`), by that module's ids.
 *
 * A server signs in with a workspace OAuth app (Settings → OAuth apps). Every sign-in comes back to the one OAuth
 * callback, `GET /api/oauth/callback` (plugins/oauth-apps.ts), bound to the browser that started it; what follows for
 * an MCP server (who may finish it, its tools, its audit log, where the browser lands) is `mcpOAuthCallback` here.
 */
import { randomBytes } from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { createLogger } from '@/lib/core/logger';
import { getConfig } from '@/lib/core/config';
import { authz } from '@/lib/iam/routeAuthz';
import type { IMcpServer } from '@/lib/database';
import { mayUseSharedResource } from '@/lib/services/agents/sharedResourceAccess';
import { serviceOffReason } from '@/lib/services/availability/serviceAvailability';
import { personalAccountLandingUrl } from '@/lib/services/oauth/personalLanding';
import { getPersonalAccountProvider, type PersonalAccountEntry } from '@/enterprise/personal-accounts';
import {
  auditMcpOAuthConnected,
  connectMcpOAuthClientCredentials,
  disconnectMcpOAuth,
  discoverMcpOAuth,
  getMcpOAuthConnectionView,
  getMcpServer,
  isMcpOAuthFlowError,
  isMcpServerConfigError,
  listMcpOAuthAppChoices,
  listMcpOAuthUserConnections,
  listMyMcpOAuthConnections,
  McpOAuthFlowError,
  mcpOAuthConnectionModeOf,
  mcpOAuthHubOwnerOf,
  openAuthConfig,
  refreshMcpServerTools,
  removeMcpOAuthUserConnections,
  resolveSourceType,
  startMcpOAuthConnect,
  testMcpOAuthConnection,
  usesMcpOAuth,
  type McpOAuthPortalReturn,
  type McpOAuthOwner,
} from '@/lib/services/mcp';
import {
  newOAuthBinding,
  OAuthAppError,
  type OAuthConnectDone,
  type OAuthConnectOrigin,
  type OAuthConnectState,
} from '@/lib/services/oauth';
import {
  authorizeServiceForRequest,
  getSessionContext,
  readJsonObjectBody,
  requireProjectContextForRequest,
  sendProjectContextError,
  serviceOffRefusal,
  serviceRefusalError,
  withApiRequestContext,
} from '../fastify-utils';
import { RbacAuthorizationError } from '../utils/rbacError';
import { auditContextFor } from './mcp-shared';
import { setOAuthBindingCookie } from '../utils/oauthBinding';

const logger = createLogger('api:mcp-oauth');

/**
 * After a person connected their account to an MCP server THEY added in a portal (`IPersonResourceOwner`): its tools
 * come from that account, so they are discovered now (a server signed in with OAuth has none before). Any other server
 * is left as it is. Never fails the sign-in: a refresh that does not work is logged and can be retried in the portal.
 */
async function refreshOwnServerAfterConnect(
  done: { serverId: string; userId: string; tenantDbName: string },
  audit: ReturnType<typeof auditContextFor>,
): Promise<void> {
  try {
    const server = await getMcpServer(done.tenantDbName, done.serverId);
    if (server?.owner?.kind !== 'person' || server.owner.userId !== done.userId) return;
    await refreshMcpServerTools(done.tenantDbName, done.serverId, done.userId, audit, { afterOAuthConnect: true });
  } catch (error) {
    logger.warn('MCP server connected; its tools were not refreshed', { serverId: done.serverId, error: error instanceof Error ? error.message : String(error) });
  }
}

const READ = authz.service('mcp', 'read');
const WRITE = authz.service('mcp', 'write');
const ADMIN = authz.service('mcp', 'admin');
/** A person's own connections: any signed-in person of the tenant (the handler keeps them to their own). */
const SELF = authz.authenticated();
/** The page a portal sign-in ends on: fixed text, the outcome, nothing else. */
const DONE = authz.public();

/**
 * A server of the caller's project (or a tenant-wide one), like the other MCP routes; null hides another project's,
 * and a server a person added in a portal (connected and managed there only).
 */
async function serverInScope(request: FastifyRequest, id?: string): Promise<{
  server: IMcpServer | null;
  projectId: string;
  tenantDbName: string;
  tenantId: string;
  userId: string;
}> {
  const { projectId, session } = await requireProjectContextForRequest(request);
  const serverId = id ?? (request.params as { id: string }).id;
  const server = await getMcpServer(session.tenantDbName, serverId);
  const inScope = server && server.owner?.kind !== 'person' && (!server.projectId || String(server.projectId) === String(projectId))
    ? server
    : null;
  return { server: inScope, projectId: String(projectId), tenantDbName: session.tenantDbName, tenantId: session.tenantId, userId: session.userId };
}

function sendError(reply: FastifyReply, error: unknown, what: string) {
  // A permission refusal is the request context's to answer (403 / 503 with its decision).
  if (error instanceof RbacAuthorizationError) throw error;
  if (isMcpOAuthFlowError(error)) return reply.code(error.status).send({ error: error.message, code: error.code });
  // A personal account of another module refuses with the registry's error (`@/enterprise/personal-accounts`).
  if (error instanceof OAuthAppError) return reply.code(error.status).send({ error: error.message, code: error.code });
  if (isMcpServerConfigError(error)) return reply.code(400).send({ error: error.message, code: 'oauth_config_invalid' });
  const sent = sendProjectContextError(reply, error);
  if (sent) return sent;
  logger.error(`${what} error`, { error: error instanceof Error ? error.message : String(error) });
  return reply.code(500).send({ error: 'Internal server error' });
}

const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'MCP server not found' });

/** A person's own account of another module, as a row of "My connections" (the same fields as a server's row). */
function personalAccountRow(entry: PersonalAccountEntry) {
  return {
    serverId: entry.id,
    serverKey: entry.key,
    serverName: entry.name,
    connectionMode: 'user' as const,
    connection: { ...entry.connection, ownerType: 'user' as const },
    personal: true,
  };
}

const isOAuthServer = (server: IMcpServer) => resolveSourceType(server) === 'remote' && usesMcpOAuth(server);

/**
 * The connection an MCP admin acts for in MCP Hub: the one the server's mode gives them (`mcpOAuthHubOwnerOf`), or
 * with `?owner=shared` the shared one (on a `user_then_tenant` server, which has both).
 */
function hubOwnerOf(request: FastifyRequest, server: IMcpServer, userId: string): { owner: McpOAuthOwner; fallback?: McpOAuthOwner } {
  const wanted = (request.query as { owner?: unknown } | undefined)?.owner;
  if (wanted === 'shared') return { owner: { ownerType: 'tenant', ownerId: server.tenantId } };
  return mcpOAuthHubOwnerOf(server, userId);
}

type Outcome = { ok: true } | { ok: false; code: string };

/**
 * Where the browser lands after the sign-in of an MCP server: on this deployment, with the outcome in the query; never
 * an address a request names. MCP Hub (`mcp`) on the server's page; a person's own connection (`account`) on their
 * connected accounts; a portal sign-in back on the portal page it was started on (from the sealed state), or, when the
 * state names none, on the fixed "done" page (`/api/mcp/oauth/done`), which tells nothing but the outcome.
 */
function landingUrl(origin: OAuthConnectOrigin, serverId: string | null, back: McpOAuthPortalReturn | undefined, outcome: Outcome): string {
  if (origin === 'portal' || origin === 'account') return personalAccountLandingUrl(origin, serverId, back, outcome);
  const base = getConfig().app.url.replace(/\/+$/, '');
  const url = new URL(`${base}/dashboard/mcp${serverId ? `/${encodeURIComponent(serverId)}` : ''}`);
  url.searchParams.set('oauth', outcome.ok ? 'connected' : 'error');
  if (!outcome.ok) url.searchParams.set('code', outcome.code);
  return url.toString();
}

const SERVER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ERROR_CODE = /^[a-z0-9_]{1,64}$/;
/** The channel the console's own pages listen on (components/mcp/mcpOAuthPopup.ts `MCP_OAUTH_CHANNEL`). */
const POPUP_CHANNEL = 'cognipeer-mcp-oauth';

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The "done" page of a portal sign-in. Every value in it is fixed text or checked against a strict pattern. */
function donePage(input: { ok: boolean; serverId: string | null; code: string | null; turkish: boolean; nonce: string }): string {
  const tr = input.turkish;
  const title = input.ok
    ? (tr ? 'Hesabınız bağlandı' : 'Your account is connected')
    : (tr ? 'Hesap bağlanamadı' : 'The account was not connected');
  const body = input.ok
    ? (tr ? 'Bu pencereyi kapatıp sohbete dönebilirsiniz; sohbet kaldığı yerden devam eder.' : 'You can close this window and go back to the chat; it carries on where it stopped.')
    : (tr ? 'Bu pencereyi kapatın ve sohbetteki karttan yeniden deneyin.' : 'Close this window and try again from the card in the chat.');
  const detail = input.code ? `<p style="color:#666;font-size:.85rem">${tr ? 'Kod' : 'Code'}: ${escapeHtml(input.code)}</p>` : '';
  // JSON in a script: `<` is escaped so no value can end the script element.
  const message = JSON.stringify({ serverId: input.serverId, ok: input.ok }).replace(/</g, '\\u003c');
  const script = input.serverId
    ? `<script nonce="${input.nonce}">try{var c=new BroadcastChannel(${JSON.stringify(POPUP_CHANNEL)});c.postMessage(${message});c.close();}catch(e){}`
      + `${input.ok ? 'setTimeout(function(){window.close();},1500);' : ''}</script>`
    : '';
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + `<meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title></head>`
    + '<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;line-height:1.5">'
    + `<h1 style="font-size:1.25rem">${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p>${detail}${script}</body></html>`;
}

const serviceOff = () => new OAuthAppError('MCP is turned off for this workspace', 'service_disabled', 403);

/**
 * The MCP side of the one OAuth callback (`GET /api/oauth/callback`, plugins/oauth-apps.ts), for a sign-in started for
 * an MCP server (its sealed state names the server as its consumer): who may finish it, what follows, where the
 * browser lands.
 */
export const mcpOAuthCallback = {
  /**
   * Before the sign-in is finished; throws an `OAuthAppError` to refuse it. One started in MCP Hub needs an MCP
   * administrator (the shared connection, or their own with a tool refresh after it); a person's own needs MCP on.
   * A portal sign-in has no Console session to ask: MCP must be on for the workspace of its state (the registry proves
   * the browser and that the person is still active).
   */
  async gate(request: FastifyRequest, state: OAuthConnectState): Promise<void> {
    if (state.origin === 'portal') {
      if (await serviceOffReason({ tenantId: state.tenantId }, 'mcp')) throw serviceOff();
      return;
    }
    // No session: the registry refuses it (`session_missing`) without looking anything up.
    if (!getSessionContext(request)) return;
    if (state.origin === 'mcp') {
      const allowed = await authorizeServiceForRequest(request, 'mcp', { level: 'admin' });
      if (!allowed.allowed) throw new OAuthAppError('Only an MCP administrator can finish this sign-in', 'forbidden', 403);
      return;
    }
    if (await serviceOffRefusal(request, 'mcp', { level: 'read' })) throw serviceOff();
  },

  /**
   * After it: the sign-in is noted on the server's audit log; one from MCP Hub reads the server's tools again, and one
   * from a portal those of a server the person added there. Never fails the sign-in (a refresh can be retried).
   * Returns where the browser lands.
   */
  async finish(request: FastifyRequest, done: OAuthConnectDone): Promise<string> {
    const serverId = done.consumer?.id ?? null;
    if (serverId) {
      const { tenantDbName, userId } = done.actor;
      const audit = auditContextFor(request, userId);
      try {
        await auditMcpOAuthConnected(tenantDbName, serverId, { userId, audit }, { ownerType: done.ownerType, ownerId: done.ownerId, appId: done.appId });
      } catch (error) {
        logger.warn('MCP server connected; its audit entry was not written', { serverId, error: error instanceof Error ? error.message : String(error) });
      }
      if (done.origin === 'mcp') {
        try {
          await refreshMcpServerTools(tenantDbName, serverId, userId, audit, { afterOAuthConnect: true });
        } catch (error) {
          logger.warn('MCP server connected; its tools were not refreshed', { serverId, error: error instanceof Error ? error.message : String(error) });
        }
      } else if (done.origin === 'portal') {
        await refreshOwnServerAfterConnect({ serverId, userId, tenantDbName }, audit);
      }
    }
    return landingUrl(done.origin, serverId, done.returnTo, { ok: true });
  },

  /** Where a refused sign-in lands (its state could be opened). */
  failureLanding(state: OAuthConnectState, code: string): string {
    return landingUrl(state.origin, state.consumer?.id ?? null, state.returnTo, { ok: false, code });
  },
};

/** MCP must be on for the tenant: the person's own routes are not gated by an MCP permission, but by the service. */
async function assertMcpOn(request: FastifyRequest): Promise<void> {
  const off = await serviceOffRefusal(request, 'mcp', { level: 'read' });
  if (off) throw serviceRefusalError(request, off);
}

export const mcpOAuthApiPlugin: FastifyPluginAsync = async (app) => {
  app.post('/mcp/oauth/discover', { config: WRITE }, withApiRequestContext(async (request, reply) => {
    try {
      await requireProjectContextForRequest(request);
      // The app's JSON parser hands the body over as the raw string: read it like every other route does.
      let body: { url?: unknown };
      try {
        body = readJsonObjectBody<{ url?: unknown }>(request);
      } catch {
        return reply.code(400).send({ error: 'The body must be a JSON object with the MCP server URL: {"url": "https://..."}', code: 'VALIDATION_ERROR' });
      }
      if (typeof body.url !== 'string' || !body.url.trim() || body.url.length > 2048) {
        return reply.code(400).send({ error: 'Enter the MCP server URL first (url is required)', code: 'VALIDATION_ERROR' });
      }
      return reply.code(200).send({ discovery: await discoverMcpOAuth(body.url.trim()) });
    } catch (error) {
      return sendError(reply, error, 'MCP OAuth discovery');
    }
  }));

  // The workspace OAuth apps a server of the caller's project may sign in with (for the server's editor: no secrets).
  app.get('/mcp/oauth/apps', { config: WRITE }, withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      return reply.code(200).header('Cache-Control', 'no-store').send({
        apps: await listMcpOAuthAppChoices({ tenantDbName: session.tenantDbName, tenantId: session.tenantId }, String(projectId)),
      });
    } catch (error) {
      return sendError(reply, error, 'List MCP OAuth apps');
    }
  }));

  // The end of a portal sign-in, in its popup: a fixed page. It reads only the outcome and the server's id (an id is
  // not a secret, and is checked to be one), tells the console's own tabs of this origin on a BroadcastChannel, and
  // closes. It posts nothing to another window: the start page dropped the opener before the authorization server.
  app.get('/mcp/oauth/done', { config: DONE }, async (request, reply) => {
    const query = (request.query ?? {}) as Record<string, unknown>;
    const ok = query.oauth === 'connected';
    const serverId = typeof query.server === 'string' && SERVER_ID.test(query.server) ? query.server : null;
    const code = !ok && typeof query.code === 'string' && ERROR_CODE.test(query.code) ? query.code : null;
    const turkish = /^tr\b/i.test(String(request.headers['accept-language'] ?? ''));
    const nonce = randomBytes(16).toString('base64');
    return reply
      .code(200)
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('Cache-Control', 'no-store')
      .header('Referrer-Policy', 'no-referrer')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`)
      .send(donePage({ ok, serverId, code, turkish, nonce }));
  });

  app.get('/mcp/:id/oauth/connection', { config: READ }, withApiRequestContext(async (request, reply) => {
    try {
      const { server, tenantDbName, userId } = await serverInScope(request);
      if (!server) return notFound(reply);
      if (!isOAuthServer(server)) return reply.code(200).send({ oauth: false });
      const oauth = openAuthConfig(server.upstreamAuth).oauth;
      const mode = mcpOAuthConnectionModeOf(server);
      const { owner } = mcpOAuthHubOwnerOf(server, userId);
      const tenant: McpOAuthOwner = { ownerType: 'tenant', ownerId: server.tenantId };
      return reply.code(200).send({
        oauth: true,
        grant: oauth?.grant ?? 'authorization_code',
        connectionMode: mode,
        tenantFallbackAllowed: getConfig().mcp.oauth.tenantFallback,
        // The connection the viewer acts for here: the shared one, or on a per-user server their own.
        connection: await getMcpOAuthConnectionView(tenantDbName, server, owner),
        ...(mode === 'user_then_tenant' ? { shared: await getMcpOAuthConnectionView(tenantDbName, server, tenant) } : {}),
      });
    } catch (error) {
      return sendError(reply, error, 'Get MCP OAuth connection');
    }
  }));

  app.post('/mcp/:id/oauth/connect', { config: ADMIN }, withApiRequestContext(async (request, reply) => {
    try {
      const { server, tenantDbName, tenantId, userId } = await serverInScope(request);
      if (!server) return notFound(reply);
      const actor = { tenantId, tenantDbName, userId, audit: auditContextFor(request, userId) };
      if (openAuthConfig(server.upstreamAuth).oauth?.grant === 'client_credentials') {
        await connectMcpOAuthClientCredentials(actor, String(server._id));
        let toolsRefreshed = true;
        try {
          await refreshMcpServerTools(tenantDbName, String(server._id), userId, actor.audit, { afterOAuthConnect: true });
        } catch {
          toolsRefreshed = false;
        }
        return reply.code(200).send({
          connected: true,
          toolsRefreshed,
          connection: await getMcpOAuthConnectionView(tenantDbName, server, { ownerType: 'tenant', ownerId: server.tenantId }),
        });
      }
      const { owner } = hubOwnerOf(request, server, userId);
      const binding = newOAuthBinding();
      const { authorizationUrl } = await startMcpOAuthConnect(actor, String(server._id), { owner, origin: 'hub', binding: binding.hash });
      setOAuthBindingCookie(reply, binding.value);
      return reply.code(200).header('Cache-Control', 'no-store').send({ authorizationUrl });
    } catch (error) {
      return sendError(reply, error, 'Start MCP OAuth connect');
    }
  }));

  app.delete('/mcp/:id/oauth/connection', { config: ADMIN }, withApiRequestContext(async (request, reply) => {
    try {
      const { server, tenantDbName, tenantId, userId } = await serverInScope(request);
      if (!server) return notFound(reply);
      const { owner } = hubOwnerOf(request, server, userId);
      const result = await disconnectMcpOAuth({ tenantId, tenantDbName, userId, audit: auditContextFor(request, userId) }, String(server._id), owner);
      return reply.code(200).send(result);
    } catch (error) {
      return sendError(reply, error, 'Disconnect MCP OAuth');
    }
  }));

  app.post('/mcp/:id/oauth/test', { config: WRITE }, withApiRequestContext(async (request, reply) => {
    try {
      const { server, tenantDbName, userId } = await serverInScope(request);
      if (!server) return notFound(reply);
      if (!isOAuthServer(server)) {
        throw new McpOAuthFlowError('This MCP server does not use OAuth', 'oauth_not_configured', 409);
      }
      return reply.code(200).send(await testMcpOAuthConnection(tenantDbName, server, hubOwnerOf(request, server, userId)));
    } catch (error) {
      return sendError(reply, error, 'Test MCP OAuth connection');
    }
  }));

  // ── The people's own connections of a server (MCP admins) ──

  app.get('/mcp/:id/oauth/user-connections', { config: ADMIN }, withApiRequestContext(async (request, reply) => {
    try {
      const { server, tenantDbName } = await serverInScope(request);
      if (!server) return notFound(reply);
      if (!isOAuthServer(server)) return reply.code(200).send({ connections: [] });
      return reply.code(200).send({ connections: await listMcpOAuthUserConnections(tenantDbName, server) });
    } catch (error) {
      return sendError(reply, error, 'List MCP OAuth user connections');
    }
  }));

  const removeUserConnections = withApiRequestContext(async (request, reply) => {
    try {
      const { server, tenantDbName, tenantId, userId } = await serverInScope(request);
      if (!server) return notFound(reply);
      const person = (request.params as { userId?: string }).userId;
      const result = await removeMcpOAuthUserConnections(
        { tenantId, tenantDbName, userId, audit: auditContextFor(request, userId) },
        String(server._id),
        person,
      );
      return reply.code(200).send(result);
    } catch (error) {
      return sendError(reply, error, 'Remove MCP OAuth user connections');
    }
  });
  app.delete('/mcp/:id/oauth/user-connections', { config: ADMIN }, removeUserConnections);
  app.delete('/mcp/:id/oauth/user-connections/:userId', { config: ADMIN }, removeUserConnections);

  // ── A person's own connections ("My connections") ──
  // Under /users/me (not gated by a service, lib/security/rbac.ts): a person may connect their own account to a server
  // they may use without any MCP Hub permission. MCP must be on for the tenant (`assertMcpOn`).

  /** A server the caller may connect their own account to: of their project, OAuth, per-user, usable by them. */
  const usableBy = (tenant: { tenantDbName: string; tenantId: string }, userId: string) =>
    (server: IMcpServer) => mayUseSharedResource(
      { tenantDbName: tenant.tenantDbName, tenantId: tenant.tenantId, caller: { userId, source: 'console' }, source: 'console' },
      { type: 'mcp-server', id: String(server._id ?? ''), key: server.key, projectId: server.projectId, access: server.access },
    );

  // The person's own accounts of another module (`@/enterprise/personal-accounts`: a connector that takes each person's
  // own account) are rows of the same list, by their own ids, so every page and app that connects a server connects
  // them too. They need that module on, not MCP: with MCP off the list holds them alone.

  app.get('/users/me/mcp-connections', { config: SELF }, withApiRequestContext(async (request, reply) => {
    try {
      const mcpOff = await serviceOffRefusal(request, 'mcp', { level: 'read' });
      const provider = getPersonalAccountProvider();
      if (mcpOff && !provider) throw serviceRefusalError(request, mcpOff);
      const { projectId, session } = await requireProjectContextForRequest(request);
      const others = provider
        ? (await provider.listMine({ tenantId: session.tenantId, tenantDbName: session.tenantDbName, userId: session.userId, projectId: String(projectId) })).map(personalAccountRow)
        : [];
      // MCP off and nothing else to list: refused as before.
      if (mcpOff && !others.length) throw serviceRefusalError(request, mcpOff);
      const servers = mcpOff ? [] : await listMyMcpOAuthConnections(
        session.tenantDbName,
        session.userId,
        String(projectId),
        usableBy(session, session.userId),
      );
      return reply.code(200).send({ connections: [...servers, ...others] });
    } catch (error) {
      return sendError(reply, error, 'List my MCP connections');
    }
  }));

  app.post('/users/me/mcp-connections/:serverId/connect', { config: SELF }, withApiRequestContext(async (request, reply) => {
    try {
      const { serverId } = request.params as { serverId: string };
      const provider = getPersonalAccountProvider();
      if (provider?.owns(serverId)) {
        const { projectId, session } = await requireProjectContextForRequest(request);
        const binding = newOAuthBinding();
        const started = await provider.start(
          { tenantId: session.tenantId, tenantDbName: session.tenantDbName, userId: session.userId, projectId: String(projectId) },
          serverId,
          { origin: 'account', binding: binding.hash },
        );
        if (!started) return notFound(reply);
        setOAuthBindingCookie(reply, binding.value);
        return reply.code(200).header('Cache-Control', 'no-store').send({ authorizationUrl: started.authorizationUrl });
      }
      await assertMcpOn(request);
      const { server, tenantDbName, tenantId, userId } = await serverInScope(request, serverId);
      if (!server || !isOAuthServer(server) || server.status !== 'active') return notFound(reply);
      if (!(await usableBy({ tenantDbName, tenantId }, userId)(server))) return notFound(reply);
      const binding = newOAuthBinding();
      const { authorizationUrl } = await startMcpOAuthConnect(
        { tenantId, tenantDbName, userId, audit: auditContextFor(request, userId) },
        String(server._id),
        { owner: { ownerType: 'user', ownerId: userId }, origin: 'self', binding: binding.hash },
      );
      setOAuthBindingCookie(reply, binding.value);
      return reply.code(200).header('Cache-Control', 'no-store').send({ authorizationUrl });
    } catch (error) {
      return sendError(reply, error, 'Connect my MCP account');
    }
  }));

  app.delete('/users/me/mcp-connections/:serverId', { config: SELF }, withApiRequestContext(async (request, reply) => {
    try {
      const { serverId } = request.params as { serverId: string };
      const provider = getPersonalAccountProvider();
      if (provider?.owns(serverId)) {
        const session = getSessionContext(request);
        if (!session) return reply.code(401).send({ error: 'Unauthorized' });
        // Their own account only, wherever the connector is (it may have left their project since).
        const result = await provider.disconnect({ tenantId: session.tenantId, tenantDbName: session.tenantDbName, userId: session.userId }, serverId);
        if (!result) return notFound(reply);
        return reply.code(200).send(result);
      }
      await assertMcpOn(request);
      const session = getSessionContext(request);
      if (!session) return reply.code(401).send({ error: 'Unauthorized' });
      // Their own connection only; any server they hold one to (it may have left their project since).
      const server = await getMcpServer(session.tenantDbName, serverId);
      if (!server) return notFound(reply);
      const result = await disconnectMcpOAuth(
        { tenantId: session.tenantId, tenantDbName: session.tenantDbName, userId: session.userId, audit: auditContextFor(request, session.userId) },
        String(server._id),
        { ownerType: 'user', ownerId: session.userId },
      );
      return reply.code(200).send(result);
    } catch (error) {
      return sendError(reply, error, 'Disconnect my MCP account');
    }
  }));
};
