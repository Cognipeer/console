import type { IncomingMessage, ServerResponse } from 'node:http';
import { getConfig, type AppConfig } from '@/lib/core/config';
import { registerShutdownHandler } from '@/lib/core/lifecycle';
import { drainAgentRunsBeforeHttpClose } from './httpShutdown';
import { createLogger } from '@/lib/core/logger';
import { isPortalHostApiPath, matchPortalHost, requestHostOf } from '@/lib/portalHost/host';
import { canonicalizeRequestPathname, hasAmbiguousPathSegment } from '@/lib/security/requestPath';
import cookie from '@fastify/cookie';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import next from 'next';
import { fastifyApiPlugin } from './api/plugin';
import { bootstrapApplication } from './bootstrap';
import { rewriteTenantQualifiedUrl } from './tenantQualifiedUrl';
import { registerWellKnownRoutes } from './wellKnown';

const logger = createLogger('server');

/**
 * Refuses a request whose path holds a dot segment or a backslash (see `hasAmbiguousPathSegment`) with 400, before
 * any other hook: every gate then sees the path the router matched.
 */
export async function ambiguousPathGuard(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
  if (!hasAmbiguousPathSegment(request.raw.url)) return undefined;
  return reply.code(400).send({ error: 'Invalid request path', type: 'bad_request', code: 'invalid_request_path' });
}

/**
 * A portal host (see `@/lib/portalHost/host`) serves the portal and nothing else. Of the API only the
 * portal runtime and its own sign-in answer there (the middleware does the same for the pages), so a
 * Console API reached through a portal host's name is a 404, whatever credentials the request carries.
 * The embed's frame (`/api-embed/...`, which the middleware does not see) is the Console host's too.
 */
export async function portalHostApiGuard(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
  const header = (name: string) => {
    const value = request.headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  if (!matchPortalHost(requestHostOf(header))) return undefined;
  const path = canonicalizeRequestPathname(request.raw.url);
  if ((path === '/api' || path.startsWith('/api/') || path.startsWith('/api-embed/')) && !isPortalHostApiPath(path)) {
    return reply.code(404).send({ error: `No route ${request.method} ${path}`, type: 'not_found', code: 'route_not_found' });
  }
  return undefined;
}

/**
 * Fastify's `trustProxy` accepts a boolean or an IP/CIDR list.
 * Empty config (the default) preserves the existing `trustProxy: true`
 * behaviour -- trust every hop, unchanged for anyone who hasn't opted in to
 * hardening this. Numeric hop counts fail closed because they cannot
 * authenticate the immediate peer. Non-numeric entries are IPs/CIDRs of the
 * actual trusted proxy/load balancer, and everything else falls back to the raw socket
 * address instead of a client-controlled header.
 */
export function resolveTrustProxyOption(trustedProxies: string[]): boolean | string[] {
  if (trustedProxies.length === 0) return true;
  if (trustedProxies.length === 1 && /^\d+$/.test(trustedProxies[0])) {
    return false;
  }
  return trustedProxies;
}

/**
 * Settings that keep a legacy or permissive behaviour for compatibility, one message each. Logged once at
 * startup (`createServer`) so an operator sees what to set.
 */
export function startupSettingWarnings(config: AppConfig): string[] {
  const warnings: string[] = [];
  if (config.nodeEnv === 'production' && config.network.trustedProxies.length === 0) {
    warnings.push(
      'TRUSTED_PROXIES is not set: sign-in (including single sign-on and native app), registration, password reset '
      + 'and session rate limits use the direct connection address, so behind a reverse proxy or load balancer every '
      + 'client shares the proxy\'s limits, and the default per-address limit of the client and public APIs on a '
      + 'hosted deployment stays off; other rate limits and audit logs read the client address from X-Forwarded-For '
      + 'as received. Set TRUSTED_PROXIES to the address of the reverse proxy or load balancer in front of Cognipeer.',
    );
  }
  if (config.auth.passwordChangeEndsSessions === false) {
    warnings.push(
      'AUTH_PASSWORD_CHANGE_ENDS_SESSIONS is false: sessions issued before a password change or reset stay valid '
      + 'until they expire.',
    );
  }
  if (config.auth.loginTenantScan) {
    warnings.push(
      'Legacy sign-in lookup is on (AUTH_LOGIN_TENANT_SCAN): a sign-in is also looked up in every tenant '
      + 'database the user directory does not list for the address, and found accounts are added to the directory. '
      + 'It will default to off in a later release once the directory is complete; set '
      + 'AUTH_LOGIN_TENANT_SCAN=false to turn it off now.',
    );
  }
  return warnings;
}

function parseBodySize(input: string): number {
  const normalized = input.trim().toLowerCase();
  const match = normalized.match(/^(\d+)(kb|mb|gb|b)?$/);

  if (!match) {
    return 10 * 1024 * 1024;
  }

  const value = Number.parseInt(match[1], 10);
  const unit = match[2] ?? 'b';

  switch (unit) {
    case 'kb':
      return value * 1024;
    case 'mb':
      return value * 1024 * 1024;
    case 'gb':
      return value * 1024 * 1024 * 1024;
    default:
      return value;
  }
}

export function registerBodyParsers(app: FastifyInstance): void {
  if (app.hasContentTypeParser('application/json')) {
    app.removeContentTypeParser('application/json');
  }

  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (_request, body, done) => done(null, body),
  );

  app.addContentTypeParser(
    /^application\/[\w.+-]+\+json$/,
    { parseAs: 'string' },
    (_request, body, done) => done(null, body),
  );

  // Multipart and arbitrary binary payloads (audio uploads, OCR documents).
  app.addContentTypeParser(
    /^multipart\/form-data/i,
    { parseAs: 'buffer' },
    (_request, body, done) => done(null, body),
  );

  app.addContentTypeParser(
    /^application\/octet-stream$/i,
    { parseAs: 'buffer' },
    (_request, body, done) => done(null, body),
  );

  app.addContentTypeParser(
    /^audio\//i,
    { parseAs: 'buffer' },
    (_request, body, done) => done(null, body),
  );

  app.addContentTypeParser(
    /^image\//i,
    { parseAs: 'buffer' },
    (_request, body, done) => done(null, body),
  );

  app.addContentTypeParser(
    /^application\/pdf$/i,
    { parseAs: 'buffer' },
    (_request, body, done) => done(null, body),
  );
}

/**
 * Hand every request no Fastify route claimed — the UI pages, Next's own assets
 * and the middleware that guards them — over to Next.js.
 *
 * Next reads the request body itself (its middleware layer clones the stream and
 * waits for it to end), so Fastify must not read it first: a body that has
 * already been consumed does not end a second time and the request never
 * completes. The hand-off therefore lives in its own scope, whose only content
 * type parser leaves the stream alone. The API plugin keeps the parsers
 * registered on the root instance.
 */
export async function registerNextHandoff(
  app: FastifyInstance,
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
): Promise<void> {
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, _payload, done) => done(null));

    scope.all('/*', async (request, reply) => {
      // Next serves pages and assets only: it has no API routes, so a path under /api that no Fastify route
      // claimed (or claimed for another method) would come back as an HTML 404 page. Answer it as JSON.
      const path = request.raw.url?.split('?')[0] ?? '';
      if (path === '/api' || path.startsWith('/api/')) {
        return reply.code(404).send({
          error: `No route ${request.method} ${path}`,
          type: 'not_found',
          code: 'route_not_found',
        });
      }
      await handle(request.raw, reply.raw);
      reply.hijack();
    });
  });
}

/**
 * The longest URL parameter the router takes, counted as it is written in the URL (percent-encoded). Fastify's own
 * default of 100 characters refuses anything longer (414), and the client Files API addresses a file by its key as one
 * parameter (`/objects/:objectKey`): a key may be 1024 characters, and a character outside ASCII takes up to nine in
 * the URL (`%E6%97%A5`), so a file stored through the Document Store could not be read back.
 * The request line itself is bounded by Node's header limit (16 KB), which is the real ceiling.
 */
export const MAX_URL_PARAM_LENGTH = 12_288;

/** The Fastify instance with the server's own options: body limit, proxy trust and the URL parameter length. */
export function createFastifyInstance(config = getConfig()): FastifyInstance {
  return Fastify({
    bodyLimit: parseBodySize(config.limits.bodySize),
    logger: false,
    routerOptions: { maxParamLength: MAX_URL_PARAM_LENGTH },
    trustProxy: resolveTrustProxyOption(config.network.trustedProxies),
    // `/api/t/<tenantId>/client/v1/...` is the client API with its workspace in the URL (tenantQualifiedUrl.ts).
    rewriteUrl: rewriteTenantQualifiedUrl,
  });
}

export async function createServer(dev: boolean): Promise<FastifyInstance> {
  const nextApp = next({
    dev,
    dir: process.cwd(),
  });

  // Don't gate the server's ability to accept connections on the full
  // bootstrap chain (cache/queue/cluster + tenant reconciliation +
  // schedulers can take a while, especially with many tenants). Fire it in
  // the background and let `isApplicationReady()` — checked by the global
  // API `onRequest` hook and `/health/ready` — return 503 for requests that
  // land before it's done, instead of either blocking every response on it
  // or running them against half-initialized providers. Still need to catch
  // here: nothing else awaits this particular call, so an unhandled
  // rejection would otherwise crash the process.
  const bootstrap = bootstrapApplication();
  bootstrap.catch((error) => {
    logger.error('Bootstrap failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  });

  await nextApp.prepare();

  for (const warning of startupSettingWarnings(getConfig())) {
    logger.warn(warning);
  }

  const app = createFastifyInstance();

  app.addHook('onRequest', ambiguousPathGuard);
  app.addHook('onRequest', portalHostApiGuard);
  await app.register(cookie);
  registerBodyParsers(app);
  await app.register(fastifyApiPlugin, { prefix: '/api' });
  // OAuth discovery at the root of the host (RFC 8414 / RFC 9728): workload authorization grants.
  await app.register(async (scope) => registerWellKnownRoutes(scope));

  await registerNextHandoff(app, nextApp.getRequestHandler());

  if (dev) {
    // Next's Fast Refresh pushes recompiled-module notifications to the
    // browser over a WebSocket (/_next/webpack-hmr). A custom server (this
    // Fastify wrapper) doesn't forward HTTP upgrade requests to Next by
    // default, so without this the dev server still compiles changes fine
    // but the browser never gets told to hot-swap — it just shows stale
    // content until you manually refresh. `getUpgradeHandler()` is Next's
    // documented hook for exactly this case.
    const upgradeHandler = nextApp.getUpgradeHandler();

    // `@fastify/websocket` (registered by enterprise plugins — sandbox/GPU
    // terminal, realtime) attaches its own 'upgrade' listener on this same
    // server that unconditionally routes EVERY upgrade request through
    // Fastify's normal HTTP router, then destroys the socket once a
    // response is sent (its `onResponse` hook). Since no Fastify route
    // matches `/_next/webpack-hmr`, that request falls through to the Next
    // catch-all route as a plain GET, 404s, and the socket gets torn down —
    // breaking HMR and logging "GET /_next/webpack-hmr 404" whenever those
    // plugins are active. Node has no way to stop a later 'upgrade'
    // listener from also running, so we replace the listener set entirely:
    // claim Next-internal paths ourselves and forward every other upgrade
    // to whatever listener(s) were already registered.
    const existingUpgradeListeners = app.server.listeners('upgrade');
    app.server.removeAllListeners('upgrade');
    app.server.on('upgrade', (req, socket, head) => {
      if (req.url?.startsWith('/_next/')) {
        upgradeHandler(req, socket, head);
        return;
      }
      for (const listener of existingUpgradeListeners) {
        listener.apply(app.server, [req, socket, head]);
      }
    });
  }

  // Agent runs are drained before the server waits for open streams (see httpShutdown.ts).
  drainAgentRunsBeforeHttpClose(app);

  registerShutdownHandler('http-server', async () => {
    logger.info('Closing Fastify server');
    await app.close();
  });

  return app;
}
