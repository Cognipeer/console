/**
 * A portal embed session token (`cp_es_...`, what a host application's chat holds) belongs to ONE portal's runtime and to nothing
 * else. The person it stands for is an external account: it must never open the console's API or the client API, however
 * the token is offered. The real global hook and the real API-token authentication run; only the JWT verification, the
 * readiness flag and the account-state lookup are stubbed (as in session-hook-account-state.test.ts).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';

const h = vi.hoisted(() => ({
  verifyToken: vi.fn(),
  getUserAuthState: vi.fn(),
  getUserIdentity: vi.fn(),
  findApiTokenByHash: vi.fn(async (_hash: string) => null),
}));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  const { createMockDb } = await import('../helpers/db.mock');
  const db = createMockDb();
  db.findApiTokenByHash.mockImplementation(h.findApiTokenByHash as never);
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
import { ApiTokenAuthError, requireApiTokenFromHeader } from '@/lib/services/apiTokenAuth';
import { fastifyApiPlugin } from '@/server/api/plugin';

/** The shape of a portal embed session token (sessionToken.ts): the prefix, then a long random part. */
const EMBED_BEARER = `Bearer cp_es_${'a1B2c3D4'.repeat(8)}`;

// Console routes that exist (the hook only runs for routes that exist; unknown URLs 404 before it).
const CONSOLE_ROUTES: Array<[method: 'GET' | 'POST', url: string]> = [
  ['GET', '/api/dashboard'],
  ['GET', '/api/auth/session'],
  ['GET', '/api/users'],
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
  h.findApiTokenByHash.mockResolvedValue(null);
  h.getUserAuthState.mockResolvedValue('active');
  h.getUserIdentity.mockResolvedValue({ state: 'active', role: 'user' });
});

describe('an embed session token on the console API', () => {
  it.each(CONSOLE_ROUTES)('is nobody on %s %s: 401, and no session is even looked up', async (method, url) => {
    const res = await app.inject({ method, url, headers: { authorization: EMBED_BEARER, 'content-type': 'application/json' }, ...(method === 'POST' ? { payload: '{}' } : {}) });
    expect(res.statusCode).toBe(401);
    expect(h.verifyToken).not.toHaveBeenCalled();
    expect(h.getUserAuthState).not.toHaveBeenCalled();
  });

  it('does not stand in for a session cookie the person does not have, nor add to one that is not theirs', async () => {
    // (a console cookie that does not verify is nobody either: the bearer next to it changes nothing)
    h.verifyToken.mockResolvedValue(null);
    const res = await app.inject({ method: 'GET', url: '/api/dashboard', headers: { authorization: EMBED_BEARER, cookie: 'token=not-a-session' } });
    expect(res.statusCode).toBe(401);
  });
});

describe('an embed session token on the client API', () => {
  it('is not an API token: refused as invalid, with nothing resolved for it', async () => {
    const error = await requireApiTokenFromHeader(EMBED_BEARER).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ApiTokenAuthError);
    expect((error as ApiTokenAuthError).status).toBe(401);
    expect(h.findApiTokenByHash).toHaveBeenCalledTimes(1);
  });
});
