/**
 * The unauthenticated sign-in routes carry a few short fields, so each has a body limit of its own (64 KB) instead of
 * the server-wide one (10 MB by default): login, sign-up, forgot-password and reset-password. A larger body is refused
 * with 413 before it is parsed, in the error shape every oversize body has; a normal body reaches the handler. A route
 * that is not limited keeps the server-wide limit (a legitimately larger body is not refused there).
 *
 * The app below is built with the production server-wide limit (10 MB), so a 413 can only come from the route's own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockDb } from '../helpers/db.mock';

vi.mock('@/lib/database', () => {
  const getDatabase = vi.fn();
  return {
    getDatabase,
    runWithTenantScope: vi.fn(async (_name: string, fn: (db: unknown) => unknown) => fn(await getDatabase())),
  };
});
vi.mock('bcryptjs', () => ({
  default: { compare: vi.fn(), hash: vi.fn() },
  compare: vi.fn(),
  hash: vi.fn(),
}));
vi.mock('@/lib/license/token-manager', () => ({
  TokenManager: { generateToken: vi.fn().mockResolvedValue('mock-jwt-token') },
}));
vi.mock('@/lib/services/projects/projectService', () => ({
  ensureDefaultProject: vi.fn().mockResolvedValue({ _id: 'proj-1', key: '__default__' }),
  DEFAULT_PROJECT_KEY: '__default__',
}));

import type { FastifyInstance } from 'fastify';
import { getDatabase } from '@/lib/database';
import { resetRateLimitStore } from '@/lib/services/auth/rateLimiter';
import { PUBLIC_AUTH_BODY_LIMIT_BYTES } from '@/server/api/bodyLimits';
import { authApiPlugin } from '@/server/api/plugins/auth';
import { createFastifyApiTestApp } from '../helpers/fastify-api';

const SERVER_WIDE_LIMIT = 10 * 1024 * 1024;
const JSON_HEADERS = { 'content-type': 'application/json' };

/** A JSON object of roughly `bytes` bytes, with the padding in a field the handlers do not read. */
const padded = (fields: Record<string, unknown>, bytes: number) => JSON.stringify({ ...fields, padding: 'x'.repeat(bytes) });

let app: FastifyInstance;

beforeEach(async () => {
  vi.clearAllMocks();
  resetRateLimitStore();
  (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(createMockDb());
  app = await createFastifyApiTestApp(authApiPlugin, { bodyLimit: SERVER_WIDE_LIMIT });
});

afterEach(async () => {
  await app.close();
});

const post = (url: string, payload: string) => app.inject({ method: 'POST', url, headers: JSON_HEADERS, payload });

/** Each limited route, with the answer a normal body that reaches its handler gets (a required field is missing). */
const LIMITED: Array<[route: string, answer: { status: number; error: RegExp }]> = [
  ['/api/auth/login', { status: 400, error: /Email and password are required/ }],
  ['/api/auth/register', { status: 400, error: /./ }],
  ['/api/auth/forgot-password', { status: 400, error: /Email is required/ }],
  ['/api/auth/reset-password', { status: 400, error: /Token and new password are required/ }],
];

describe('the limit is 64 KB', () => {
  it('is the limit of the shared constant', () => {
    expect(PUBLIC_AUTH_BODY_LIMIT_BYTES).toBe(64 * 1024);
  });
});

describe.each(LIMITED)('POST %s', (route, answer) => {
  it('refuses a body over the limit with 413, in the usual error shape, without running the handler', async () => {
    const res = await post(route, padded({ email: 'a@b.test' }, PUBLIC_AUTH_BODY_LIMIT_BYTES + 1024));
    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({ statusCode: 413, code: 'FST_ERR_CTP_BODY_TOO_LARGE', error: 'Payload Too Large' });
    expect(getDatabase).not.toHaveBeenCalled();
  });

  it('refuses a body the server-wide limit would take (1 MB)', async () => {
    const res = await post(route, padded({}, 1024 * 1024));
    expect(res.statusCode).toBe(413);
  });

  it('refuses on the declared length alone, before the body is read', async () => {
    const res = await app.inject({
      method: 'POST',
      url: route,
      headers: { ...JSON_HEADERS, 'content-length': String(SERVER_WIDE_LIMIT) },
      payload: '{}',
    });
    expect(res.statusCode).toBe(413);
  });

  it('answers a normal body as before', async () => {
    const res = await post(route, JSON.stringify({}));
    expect(res.statusCode).toBe(answer.status);
    expect(res.json().error).toMatch(answer.error);
  });

  it('takes a body just under the limit', async () => {
    const res = await post(route, padded({}, PUBLIC_AUTH_BODY_LIMIT_BYTES - 1024));
    expect(res.statusCode).not.toBe(413);
  });
});

describe('a route that is not limited keeps the server-wide limit', () => {
  it('takes a legitimately larger body on an authenticated auth route (no 413; the missing session decides)', async () => {
    const res = await post('/api/auth/change-password', padded({ currentPassword: 'a', newPassword: 'b' }, 512 * 1024));
    expect(res.statusCode).not.toBe(413);
  });

  it('still refuses what exceeds the server-wide limit there', async () => {
    const res = await post('/api/auth/change-password', padded({}, SERVER_WIDE_LIMIT + 1024));
    expect(res.statusCode).toBe(413);
  });
});
