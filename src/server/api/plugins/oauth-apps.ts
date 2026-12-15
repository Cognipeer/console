/**
 * Workspace OAuth apps (Settings → OAuth apps) and their shared connections:
 *
 *   GET    /oauth-apps/providers                         the providers Console knows (templates; no secrets)
 *   GET    /oauth-apps                                   the workspace's apps (never a secret)
 *   POST   /oauth-apps                                   adds an app
 *   POST   /oauth-apps/discover                          a generic server's endpoints from its metadata (stores nothing)
 *   GET    /oauth-apps/:id                               one app
 *   PATCH  /oauth-apps/:id                               changes it (`revision` it was read at; confirmations)
 *   PUT    /oauth-apps/:id/secret                        replaces its client secret
 *   DELETE /oauth-apps/:id                               removes it and its connections
 *   GET    /oauth-apps/:id/connections                   its connections (never a token)
 *   POST   /oauth-apps/:id/connections                   connects the workspace or a project: a sign-in address, or
 *                                                        with the client credentials grant the connection itself
 *   DELETE /oauth-apps/:id/connections/:connectionId     disconnects (revokes where the server offers it)
 *   GET    /oauth/callback                               the authorization servers send the browser back here
 *
 * Everything but the callback needs the `oauth-apps` permission (owner/admin by default): reads `read`, changes
 * `admin`. The callback proves the sign-in itself (see lib/services/oauth/flow.ts).
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import { runWithTenantScope } from '@/lib/database';
import { authz } from '@/lib/iam/routeAuthz';
import {
  completeOAuthConnect,
  connectWithClientCredentials,
  connectionView,
  createOAuthApp,
  deleteOAuthApp,
  disconnectOAuthConnection,
  discoverOAuthEndpoints,
  getOAuthAppView,
  isOAuthAppError,
  OAuthAppError,
  labelKey,
  listOAuthAppViews,
  newOAuthBinding,
  oauthRedirectUri,
  openOAuthConnectState,
  ownerLabels,
  providerViews,
  rotateOAuthAppSecret,
  startOAuthConnect,
  updateOAuthApp,
  workspaceApp,
  type OAuthActor,
  type OAuthAppInput,
  type OAuthConnectConsumer,
  type OAuthConnectOrigin,
  type OAuthRequestContext,
  type OAuthStagedSignIn,
} from '@/lib/services/oauth';
import {
  authorizeServiceForRequest,
  getClientIp,
  getSessionContext,
  readOptionalJsonObjectBody,
  withApiRequestContext,
} from '../fastify-utils';
import { RbacAuthorizationError } from '../utils/rbacError';
import { getOAuthCallbackConsumer, type OAuthCallbackConsumer } from '@/enterprise/oauth-consumers';
import { mcpOAuthCallback } from './mcp-oauth';
import { setOAuthBindingCookie, takeOAuthBindingCookie } from '../utils/oauthBinding';

const logger = createLogger('api:oauth-apps');

const READ = authz.service('oauth-apps', 'read');
const ADMIN = authz.service('oauth-apps', 'admin');
const CALLBACK = authz.self('OAuth sign-in callback: the sealed state must come back to the browser holding its binding cookie, and its nonce is spent once; one started in the Console needs the session that started it (a workspace administrator for a shared connection, an MCP administrator for one started in MCP Hub), one started at a portal a person still active in the workspace with MCP on');

class Refused extends Error {
  constructor(readonly status: number, readonly body: Record<string, unknown>) {
    super(String(body.error));
  }
}

/**
 * The signed-in administrator acting here. The gate checks the permission before the handler runs; it is asked again
 * here so a handler never acts without it (the tests mount the plugin without the gate).
 */
async function actorFor(request: FastifyRequest, level: 'read' | 'admin'): Promise<OAuthActor> {
  const session = getSessionContext(request);
  if (!session) throw new Refused(401, { error: 'Unauthorized' });
  const decision = await authorizeServiceForRequest(request, 'oauth-apps', { level });
  if (!decision.allowed) throw new Refused(403, { error: 'Only a workspace administrator manages OAuth apps', code: 'forbidden' });
  return actorOf(request, session);
}

function actorOf(request: FastifyRequest, session: NonNullable<ReturnType<typeof getSessionContext>>): OAuthActor {
  const ua = request.headers['user-agent'];
  return {
    tenantId: session.tenantId,
    tenantDbName: session.tenantDbName,
    userId: session.userId,
    ...(session.userEmail ? { email: session.userEmail } : {}),
    role: session.userRole,
    ipAddress: getClientIp(request),
    ...(typeof ua === 'string' ? { userAgent: ua.slice(0, 300) } : {}),
    requestId: session.requestId,
  };
}

function body(request: FastifyRequest): Record<string, unknown> {
  try {
    return readOptionalJsonObjectBody<Record<string, unknown>>(request) ?? {};
  } catch {
    throw new Refused(400, { error: 'The body must be a JSON object', code: 'invalid_input' });
  }
}

function send(reply: FastifyReply, error: unknown, what: string) {
  // A permission outage is the request context's to answer (503 with its decision).
  if (error instanceof RbacAuthorizationError) throw error;
  if (error instanceof Refused) return reply.code(error.status).send(error.body);
  if (isOAuthAppError(error)) {
    return reply.code(error.status).send({
      error: error.message,
      code: error.code,
      ...(error.field ? { field: error.field } : {}),
      ...(error.details ? { details: error.details } : {}),
    });
  }
  logger.error(`${what} failed`, { error: error instanceof Error ? error.message : String(error) });
  return reply.code(500).send({ error: 'Internal server error' });
}

const noStore = (reply: FastifyReply) => reply.header('Cache-Control', 'no-store');

const idOf = (request: FastifyRequest) => String((request.params as { id?: string }).id ?? '');

/**
 * Where the browser lands after the sign-in: a fixed Console page with the outcome in the query; never an address a
 * request names.
 */
function landingUrl(target: { appId: string | null; origin: OAuthConnectOrigin }, outcome: { ok: true } | { ok: false; code: string }): string {
  const base = getConfig().app.url.replace(/\/+$/, '');
  const url = target.origin === 'account'
    ? new URL(`${base}/dashboard/account/connections`)
    : new URL(`${base}/dashboard/oauth-apps${target.appId ? `/${encodeURIComponent(target.appId)}` : ''}`);
  if (target.origin === 'account' && target.appId) url.searchParams.set('app', target.appId);
  url.searchParams.set('oauth', outcome.ok ? 'connected' : 'error');
  if (!outcome.ok) url.searchParams.set('code', outcome.code);
  return url.toString();
}

const UPSTREAM_ERROR = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * The hook of what a sign-in was started for (the sealed state names it): MCP servers' own, a connector's from the
 * enterprise Connectors module (`@/enterprise/oauth-consumers`). Null for a consumer with no hook here (the community
 * edition has no connectors): such a sign-in is refused.
 */
function consumerHookOf(consumer: OAuthConnectConsumer): OAuthCallbackConsumer | null {
  return consumer.kind === 'mcp' ? mcpOAuthCallback : getOAuthCallbackConsumer(consumer.kind);
}

/** Where a sign-in for a consumer without a hook here lands: Settings, refused. */
const noHook = (): OAuthCallbackConsumer => ({
  async gate() {
    throw new OAuthAppError('This sign-in is for something this edition does not have', 'service_disabled', 403);
  },
  async finish() {
    return landingUrl({ appId: null, origin: 'settings' }, { ok: false, code: 'service_disabled' });
  },
  failureLanding: (state, code) => landingUrl({ appId: state.appId, origin: 'settings' }, { ok: false, code }),
});

/** This request, for the audit entry of a sign-in finished without a Console session (a portal's). */
function requestContextOf(request: FastifyRequest): OAuthRequestContext {
  const ua = request.headers['user-agent'];
  return { ipAddress: getClientIp(request), ...(typeof ua === 'string' ? { userAgent: ua.slice(0, 300) } : {}) };
}

export const oauthAppsApiPlugin: FastifyPluginAsync = async (app) => {
  app.get('/oauth-apps/providers', { config: READ }, withApiRequestContext(async (request, reply) => {
    try {
      await actorFor(request, 'read');
      // The redirect URI is the deployment's, the same for every app: the form shows it before the app exists.
      return noStore(reply).code(200).send({ providers: providerViews(), redirectUri: oauthRedirectUri() });
    } catch (error) {
      return send(reply, error, 'List OAuth providers');
    }
  }));

  app.get('/oauth-apps', { config: READ }, withApiRequestContext(async (request, reply) => {
    try {
      const actor = await actorFor(request, 'read');
      return noStore(reply).code(200).send({ apps: await listOAuthAppViews(actor) });
    } catch (error) {
      return send(reply, error, 'List OAuth apps');
    }
  }));

  app.post('/oauth-apps', { config: ADMIN }, withApiRequestContext(async (request, reply) => {
    try {
      const actor = await actorFor(request, 'admin');
      return noStore(reply).code(201).send({ app: await createOAuthApp(actor, body(request) as OAuthAppInput) });
    } catch (error) {
      return send(reply, error, 'Create OAuth app');
    }
  }));

  app.post('/oauth-apps/discover', { config: ADMIN }, withApiRequestContext(async (request, reply) => {
    try {
      await actorFor(request, 'admin');
      return noStore(reply).code(200).send({ discovery: await discoverOAuthEndpoints(body(request).issuer) });
    } catch (error) {
      return send(reply, error, 'Discover OAuth endpoints');
    }
  }));

  app.get('/oauth-apps/:id', { config: READ }, withApiRequestContext(async (request, reply) => {
    try {
      const actor = await actorFor(request, 'read');
      return noStore(reply).code(200).send({ app: await getOAuthAppView(actor, idOf(request)) });
    } catch (error) {
      return send(reply, error, 'Get OAuth app');
    }
  }));

  app.patch('/oauth-apps/:id', { config: ADMIN }, withApiRequestContext(async (request, reply) => {
    try {
      const actor = await actorFor(request, 'admin');
      const { revision, ...input } = body(request);
      return noStore(reply).code(200).send({ app: await updateOAuthApp(actor, idOf(request), revision, input as OAuthAppInput) });
    } catch (error) {
      return send(reply, error, 'Update OAuth app');
    }
  }));

  app.put('/oauth-apps/:id/secret', { config: ADMIN }, withApiRequestContext(async (request, reply) => {
    try {
      const actor = await actorFor(request, 'admin');
      return noStore(reply).code(200).send({ app: await rotateOAuthAppSecret(actor, idOf(request), body(request)) });
    } catch (error) {
      return send(reply, error, 'Replace OAuth app secret');
    }
  }));

  app.delete('/oauth-apps/:id', { config: ADMIN }, withApiRequestContext(async (request, reply) => {
    try {
      const actor = await actorFor(request, 'admin');
      // The key typed to confirm comes in the query (a DELETE body is not sent by every client).
      const key = (request.query as { confirmKey?: unknown } | undefined)?.confirmKey;
      return noStore(reply).code(200).send(await deleteOAuthApp(actor, idOf(request), typeof key === 'string' ? { key } : {}));
    } catch (error) {
      return send(reply, error, 'Delete OAuth app');
    }
  }));

  app.get('/oauth-apps/:id/connections', { config: READ }, withApiRequestContext(async (request, reply) => {
    try {
      const actor = await actorFor(request, 'read');
      const connections = await runWithTenantScope(actor.tenantDbName, async (db) => {
        const found = await workspaceApp(db, idOf(request));
        const list = await db.listOAuthConnections({ appId: String(found._id) });
        const labels = await ownerLabels(db, actor.tenantId, list);
        return list.map((c) => connectionView(c, found, labels.get(labelKey(c))));
      });
      return noStore(reply).code(200).send({ connections });
    } catch (error) {
      return send(reply, error, 'List OAuth connections');
    }
  }));

  app.post('/oauth-apps/:id/connections', { config: ADMIN }, withApiRequestContext(async (request, reply) => {
    try {
      const actor = await actorFor(request, 'admin');
      const input = body(request);
      const owner = input.projectId === undefined || input.projectId === null || input.projectId === ''
        ? { ownerType: 'tenant' as const }
        : { ownerType: 'project' as const, ownerId: typeof input.projectId === 'string' ? input.projectId : '' };
      if (input.grant === 'client_credentials') {
        const connection = await connectWithClientCredentials(actor, idOf(request), { owner, scopes: input.scopes });
        return noStore(reply).code(200).send({ connected: true, connectionId: String(connection._id) });
      }
      const binding = newOAuthBinding();
      const { authorizationUrl } = await startOAuthConnect(actor, idOf(request), {
        owner,
        scopes: input.scopes,
        origin: 'settings',
        binding: binding.hash,
      });
      setOAuthBindingCookie(reply, binding.value);
      return noStore(reply).code(200).send({ authorizationUrl });
    } catch (error) {
      return send(reply, error, 'Connect OAuth app');
    }
  }));

  app.delete('/oauth-apps/:id/connections/:connectionId', { config: ADMIN }, withApiRequestContext(async (request, reply) => {
    try {
      const actor = await actorFor(request, 'admin');
      const { connectionId } = request.params as { connectionId: string };
      // An administrator removes any connection of the app (a person's own included: offboarding).
      return noStore(reply).code(200).send(await disconnectOAuthConnection(actor, idOf(request), connectionId, () => true));
    } catch (error) {
      return send(reply, error, 'Disconnect OAuth connection');
    }
  }));

  // Not gated by a permission service (an unmapped path): the handler checks the session, the binding and, for a
  // shared connection, the administrator permission itself. A sign-in for a consumer (an MCP server) leaves who may
  // finish it, what follows and where the browser lands to that consumer.
  app.get('/oauth/callback', { config: CALLBACK }, withApiRequestContext(async (request, reply) => {
    const query = (request.query ?? {}) as Record<string, unknown>;
    const state = openOAuthConnectState(query.state);
    const consumer = state?.consumer ? consumerHookOf(state.consumer) ?? noHook() : undefined;
    const target = { appId: state?.appId ?? null, origin: state?.origin ?? 'settings' } as const;
    const bindingValue = takeOAuthBindingCookie(request, reply);
    void reply.header('Referrer-Policy', 'no-referrer');
    try {
      const session = getSessionContext(request);
      if (state && consumer) {
        await consumer.gate(request, state);
      } else if (session && state && state.ownerType !== 'user') {
        const allowed = await authorizeServiceForRequest(request, 'oauth-apps', { level: 'admin' });
        if (!allowed.allowed) throw new Refused(403, { error: 'forbidden', code: 'forbidden' });
      }
      const check = consumer?.check ? (staged: OAuthStagedSignIn) => consumer.check!(request, staged) : undefined;
      const done = await completeOAuthConnect(session ? actorOf(request, session) : null, query, bindingValue, requestContextOf(request), check);
      logger.info('OAuth app sign-in finished', {
        origin: done.origin, appId: done.appId, ownerType: done.ownerType,
        ...(done.consumer ? { consumer: done.consumer.kind, consumerId: done.consumer.id } : {}),
      });
      const location = consumer ? await consumer.finish(request, done) : landingUrl({ appId: done.appId, origin: done.origin }, { ok: true });
      return reply.redirect(location, 303);
    } catch (error) {
      if (error instanceof RbacAuthorizationError) throw error;
      const code = isOAuthAppError(error) ? error.code : error instanceof Refused ? String(error.body.code ?? 'forbidden') : 'failed';
      if (!isOAuthAppError(error) && !(error instanceof Refused)) {
        logger.error('OAuth app callback error', { error: error instanceof Error ? error.message : String(error) });
      }
      const upstreamError = typeof query.error === 'string' && UPSTREAM_ERROR.test(query.error) ? query.error : undefined;
      // Never the state, the code or a token: the refusal, where it was started, the authorization server's own code.
      logger.warn('OAuth app sign-in refused', {
        origin: state ? state.origin : 'unknown',
        ...(state ? { appId: state.appId } : {}),
        ...(state?.consumer ? { consumer: state.consumer.kind, consumerId: state.consumer.id } : {}),
        code,
        ...(upstreamError ? { upstreamError } : {}),
      });
      return reply.redirect(state && consumer ? consumer.failureLanding(state, code) : landingUrl(target, { ok: false, code }), 303);
    }
  }));
};
