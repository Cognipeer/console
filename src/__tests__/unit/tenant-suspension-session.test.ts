/**
 * The global cookie-session hook (fastifyApiPlugin onRequest): once the session is verified, a suspended tenant gets 403
 * with the suspended body on every console route, before the account lookup; /api/auth/logout is still allowed.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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

import { registerTenantSuspensionCheck, tenantSuspendedBody } from '@/enterprise/tenant-access';
import { fastifyApiPlugin } from '@/server/api/plugin';

const payloadFor = (tenantId: string) => ({
  userId: 'user-1',
  email: 'a@acme.com',
  tenantId,
  tenantSlug: 'acme',
  tenantDbName: `db_${tenantId}`,
  role: 'admin',
  licenseId: 'FREE',
  licenseType: 'FREE',
  features: [],
});

let app: FastifyInstance;

beforeAll(async () => {
  app = Fastify({ logger: false });
  await app.register(cookie);
  await app.register(fastifyApiPlugin, { prefix: '/api' });
  await app.ready();
}, 60_000);
afterAll(async () => { await app.close(); });

beforeEach(() => {
  vi.clearAllMocks();
  h.getUserAuthState.mockResolvedValue('active');
  h.getUserIdentity.mockResolvedValue({ state: 'active', role: 'admin' });
  registerTenantSuspensionCheck((id) => id === 'tenant-x');
});
afterEach(() => registerTenantSuspensionCheck(null));

const call = (url: string, method: 'GET' | 'POST' = 'GET') => app.inject({
  method,
  url,
  headers: { cookie: 'token=jwt; active_project_id=p1' },
});

describe('cookie session hook: tenant suspension', () => {
  it.each([['GET', '/api/dashboard'], ['GET', '/api/auth/session'], ['GET', '/api/users']] as const)(
    '403 with the suspended body on %s %s, before the account lookup', async (method, url) => {
      h.verifyToken.mockResolvedValue(payloadFor('tenant-x'));
      const res = await call(url, method);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual(tenantSuspendedBody());
      expect(h.getUserAuthState).not.toHaveBeenCalled();
    },
  );

  it('still lets /api/auth/logout through for a suspended tenant', async () => {
    h.verifyToken.mockResolvedValue(payloadFor('tenant-x'));
    const res = await call('/api/auth/logout', 'POST');
    expect(res.statusCode).not.toBe(403);
    expect(res.body).not.toContain('tenant_suspended');
  });

  it('does not refuse a tenant that is not suspended', async () => {
    h.verifyToken.mockResolvedValue(payloadFor('tenant-1'));
    const res = await call('/api/auth/session');
    expect(res.statusCode).not.toBe(403);
    expect(h.getUserAuthState).toHaveBeenCalledTimes(1);
  });
});
