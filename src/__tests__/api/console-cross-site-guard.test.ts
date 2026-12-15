/**
 * The console API refuses a state-changing request that only the session cookie vouches for when the browser says it
 * comes from another site (a cross-site form post rides on the cookie). Everything else behaves as before: a request
 * with another credential, without a cookie, without Origin / Sec-Fetch-Site, a read, and the routes that need no
 * session (sign-in, single sign-on, webhooks, the client API) never meet the guard.
 *
 * Runs the real global hook (fastifyApiPlugin onRequest) on a bare Fastify instance; only the JWT verification, the
 * readiness flag and the account-state lookup are stubbed (as in session-hook-account-state.test.ts). The routes of
 * the licensed modules (single sign-on, the Device Center agents) are checked in the module tests
 * sso-cross-site-guard.test.ts and device-center-agent-cross-site-guard.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';

const h = vi.hoisted(() => ({
  verifyToken: vi.fn(),
  getUserAuthState: vi.fn(),
  getUserIdentity: vi.fn(),
}));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  const { createMockDb } = await import('../helpers/db.mock');
  const db = createMockDb();
  return { ...actual, getDatabase: vi.fn(async () => db) };
});
vi.mock('@/server/bootstrap', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/bootstrap')>();
  return { ...actual, isApplicationReady: () => true };
});
vi.mock('@/lib/license/token-manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/license/token-manager')>();
  return { ...actual, TokenManager: { ...actual.TokenManager, verifyToken: h.verifyToken } };
});
vi.mock('@/lib/services/users/userAuthState', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/users/userAuthState')>();
  return { ...actual, getUserAuthState: h.getUserAuthState, getUserIdentity: h.getUserIdentity };
});

import { reloadConfig } from '@/lib/core/config';
import { fastifyApiPlugin } from '@/server/api/plugin';

const payload = {
  userId: 'user-1',
  email: 'a@acme.com',
  tenantId: 'tenant-1',
  tenantSlug: 'acme',
  tenantDbName: 'tenant_acme',
  role: 'admin',
  licenseId: 'FREE',
  licenseType: 'FREE',
  features: [],
};

const HOST = 'console.example';
const OWN = `https://${HOST}`;
const SESSION = 'token=jwt; active_project_id=p1';

type Method = 'POST' | 'PUT' | 'PATCH' | 'DELETE';
// Console routes that exist (the hook only runs for routes that exist; unknown URLs 404 before it).
const CONSOLE_WRITES: Array<[method: Method, url: string]> = [
  ['POST', '/api/projects'],
  ['PATCH', '/api/projects/p1'],
  ['PUT', '/api/projects/p1/tokens/t1'],
  ['DELETE', '/api/projects/p1'],
  ['POST', '/api/auth/logout'],
  ['POST', '/api/auth/change-password'],
];

let app: FastifyInstance;

beforeAll(async () => {
  reloadConfig();
  app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(fastifyApiPlugin, { prefix: '/api' });
  await app.ready();
}, 60_000);

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  vi.clearAllMocks();
  h.verifyToken.mockResolvedValue(payload);
  h.getUserAuthState.mockResolvedValue('active');
  h.getUserIdentity.mockResolvedValue({ state: 'active', role: 'admin' });
});

function send(method: string, url: string, headers: Record<string, string> = {}, body: string | undefined = method === 'GET' ? undefined : '{}') {
  return app.inject({
    method: method as 'GET',
    url,
    headers: { host: HOST, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { payload: body }),
  });
}

function bodyOf(res: { body: string }): Record<string, unknown> {
  try {
    return JSON.parse(res.body) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * The request got past the cross-site check and was read as a session: with the account stubbed as disabled the global
 * hook answers it right there, so no route handler (and no database) is involved.
 */
function reachedSessionCheck(res: { statusCode: number; body: string }): boolean {
  return res.statusCode === 401 && bodyOf(res).code === 'account_disabled' && h.verifyToken.mock.calls.length > 0;
}

/** Refused by the cross-site guard (and not by anything else). */
function refusedAsCrossSite(res: { statusCode: number; body: string }): boolean {
  return res.statusCode === 403 && bodyOf(res).code === 'cross_site_request';
}

describe('a cookie-only state-changing request from another site', () => {
  it.each(CONSOLE_WRITES)('is refused on %s %s (a foreign Origin), before the session is even read', async (method, url) => {
    const res = await send(method, url, { cookie: SESSION, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' });
    expect(res.statusCode).toBe(403);
    expect(bodyOf(res)).toEqual({ error: 'Forbidden', message: 'Cross-site requests are not allowed', code: 'cross_site_request' });
    expect(h.verifyToken).not.toHaveBeenCalled();
    expect(h.getUserAuthState).not.toHaveBeenCalled();
  });

  it.each([
    ['a foreign Origin alone (an older browser)', { origin: 'https://evil.example' }],
    ['Sec-Fetch-Site: cross-site alone', { 'sec-fetch-site': 'cross-site' }],
    ['the opaque Origin of a sandboxed page', { origin: 'null' }],
    ['a same-site sibling', { origin: 'https://evil.console.example', 'sec-fetch-site': 'same-site' }],
    ['the browser saying cross-site next to an Origin that looks right', { origin: OWN, 'sec-fetch-site': 'cross-site' }],
  ])('is refused with %s', async (_name, headers) => {
    const res = await send('POST', '/api/projects', { cookie: SESSION, ...headers });
    expect(refusedAsCrossSite(res)).toBe(true);
    expect(h.verifyToken).not.toHaveBeenCalled();
  });

  it('is refused for the form post that makes JSON travel as text/plain (a body Fastify parses as a string)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { host: HOST, cookie: SESSION, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', 'content-type': 'text/plain;charset=UTF-8' },
      payload: '{"name":"mine","padding":"="}',
    });
    expect(refusedAsCrossSite(res)).toBe(true);
    expect(h.verifyToken).not.toHaveBeenCalled();
  });

  it('is refused with a stale or invalid cookie too (nothing is read first)', async () => {
    h.verifyToken.mockResolvedValue(null);
    const res = await send('POST', '/api/projects', { cookie: 'token=expired', origin: 'https://evil.example' });
    expect(refusedAsCrossSite(res)).toBe(true);
  });
});

describe('what the guard lets through, as before', () => {
  beforeEach(() => {
    h.getUserAuthState.mockResolvedValue('disabled');
  });

  it.each(CONSOLE_WRITES)('a same-origin %s %s reaches the session check and the route', async (method, url) => {
    for (const headers of [
      { origin: OWN, 'sec-fetch-site': 'same-origin' },
      { origin: OWN },
      { 'sec-fetch-site': 'same-origin' },
    ] as Array<Record<string, string>>) {
      h.verifyToken.mockClear();
      const res = await send(method, url, { cookie: SESSION, ...headers });
      expect(reachedSessionCheck(res), JSON.stringify(headers)).toBe(true);
      expect(h.verifyToken).toHaveBeenCalledWith('jwt');
    }
  });

  it.each(CONSOLE_WRITES)('a %s %s without Origin and Sec-Fetch-Site (curl, a server) reaches the session check', async (method, url) => {
    const res = await send(method, url, { cookie: SESSION });
    expect(reachedSessionCheck(res)).toBe(true);
    expect(h.verifyToken).toHaveBeenCalledWith('jwt');
  });

  it.each([
    ['Authorization: Bearer', { authorization: 'Bearer tok' }],
    ['an API key header', { 'x-api-key': 'key' }],
  ])('a state-changing request that carries %s is not refused, whatever its Origin', async (_name, credential) => {
    const res = await send('POST', '/api/projects', { cookie: SESSION, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', ...credential });
    expect(reachedSessionCheck(res)).toBe(true);
    expect(h.verifyToken).toHaveBeenCalledWith('jwt');
  });

  it('a bearer POST on the client API from a foreign Origin is not touched (CORS decides there, not this guard)', async () => {
    const res = await send('POST', '/api/client/v1/chat/completions', {
      authorization: 'Bearer cp_not_a_real_token', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site',
    }, '{"model":"m","messages":[]}');
    expect(refusedAsCrossSite(res)).toBe(false);
    expect(h.verifyToken).not.toHaveBeenCalled();
  });

  it.each(['/api/dashboard', '/api/auth/session', '/api/projects'])('a GET %s from another site is never refused', async (url) => {
    const res = await send('GET', url, { cookie: SESSION, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' });
    expect(reachedSessionCheck(res)).toBe(true);
    expect(h.verifyToken).toHaveBeenCalledWith('jwt');
  });

  it('a cross-site OPTIONS is never refused by it', async () => {
    const res = await app.inject({
      method: 'OPTIONS', url: '/api/projects', headers: { host: HOST, cookie: SESSION, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    });
    expect(refusedAsCrossSite(res)).toBe(false);
  });

  it('a state-changing request without a session cookie is answered as before (401), not by the guard', async () => {
    const res = await send('POST', '/api/projects', { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' });
    expect(res.statusCode).toBe(401);
    expect(bodyOf(res)).toMatchObject({ code: 'unauthenticated' });
  });
});

describe('routes that need no session meet no guard, even with a session cookie and a foreign site', () => {
  // The cookie is there on purpose: these routes are classified by path, before any cookie is looked at.
  const foreign = { cookie: SESSION, origin: 'https://idp.example', 'sec-fetch-site': 'cross-site' };

  /** Fastify's own answer for a URL no route claims: the hook never ran, so the case would prove nothing. */
  function noSuchRoute(res: { body: string }): boolean {
    return /^Route \S+ not found$/.test(String(bodyOf(res).message ?? ''));
  }

  it.each([
    ['sign-in', 'POST', '/api/auth/login'],
    ['sign-up', 'POST', '/api/auth/register'],
    ['forgot password', 'POST', '/api/auth/forgot-password'],
    ['reset password', 'POST', '/api/auth/reset-password'],
    ['an incoming trigger webhook', 'POST', '/api/public/hooks/t1/hook-1'],
    ['a public MCP endpoint', 'POST', '/api/public/mcp/t1/some-slug/message'],
    ['a public A2A endpoint', 'POST', '/api/public/a2a/t1/some-slug'],
  ])('%s: %s %s', async (_name, method, url) => {
    const res = await send(method, url, foreign);
    expect(noSuchRoute(res), `no route for ${method} ${url}`).toBe(false);
    expect(refusedAsCrossSite(res)).toBe(false);
    expect(h.verifyToken).not.toHaveBeenCalled();
  });

  it('control: the route check above does notice a URL that no route claims', async () => {
    const res = await send('POST', '/api/public/hooks/only-one-segment', foreign);
    expect(noSuchRoute(res)).toBe(true);
  });
});
