/**
 * The per-address limits of sign-in, sign-up, password reset and session issuance, and the per-account limit of
 * password-reset requests, are counted through the shared counter (RATE_LIMIT_PROVIDER=redis), so they hold across
 * replicas instead of multiplying by their number. Through the real routes, the real limiter and a stand-in for
 * the shared store.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { createMockDb } from '../helpers/db.mock';

const h = vi.hoisted(() => ({
  /** What the shared store holds, by key (what other replicas have already counted). */
  counts: new Map<string, number>(),
  incrementCounter: vi.fn(),
  cacheName: 'redis',
}));

vi.mock('@/lib/database', () => {
  const getDatabase = vi.fn();
  return {
    getDatabase,
    runWithTenantScope: vi.fn(async (name: string, fn: (db: unknown) => unknown) => {
      const db = (await getDatabase()) as {
        runWithTenant?: (n: string, f: () => unknown) => unknown;
        switchToTenant: (n: string) => unknown;
      };
      if (typeof db.runWithTenant === 'function') return db.runWithTenant(name, () => fn(db));
      await db.switchToTenant(name);
      return fn(db);
    }),
  };
});
vi.mock('bcryptjs', () => ({
  default: { compare: vi.fn(), hash: vi.fn().mockResolvedValue('$2a$10$hashed') },
  compare: vi.fn(),
  hash: vi.fn().mockResolvedValue('$2a$10$hashed'),
}));
vi.mock('@/lib/license/token-manager', () => ({
  TokenManager: { generateToken: vi.fn().mockResolvedValue('mock-jwt-token') },
}));
vi.mock('@/lib/license/license-manager', () => ({
  LicenseManager: { getFeaturesForLicense: vi.fn().mockReturnValue(['LLM_CHAT']) },
  LicenseType: {},
}));
vi.mock('@/lib/email/mailer', () => ({ sendEmail: vi.fn().mockResolvedValue(true) }));
vi.mock('@/lib/services/projects/projectService', () => ({
  ensureDefaultProject: vi.fn().mockResolvedValue({ _id: 'proj-1', key: '__default__' }),
}));
vi.mock('@/lib/core/cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/cache')>()),
  getCache: vi.fn(async () => ({ name: h.cacheName, incrementCounter: h.incrementCounter })),
}));

import { getDatabase } from '@/lib/database';
import { getConfigSource, setConfigSource } from '@/lib/core/config';
import { sendEmail } from '@/lib/email/mailer';
import {
  LOGIN_RATE_LIMIT,
  PASSWORD_RESET_RATE_LIMIT,
  REGISTER_RATE_LIMIT,
  SESSION_ISSUANCE_RATE_LIMIT,
  resetRateLimitStore,
  type RateLimitConfig,
} from '@/lib/services/auth/rateLimiter';
import { resetSharedCounterState } from '@/lib/services/auth/sharedRateCounter';
import {
  FORGOT_PASSWORD_ACCOUNT_RATE_LIMIT,
  authApiPlugin,
  issueSessionForAuthenticatedUser,
} from '@/server/api/plugins/auth';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import type { ITenant, IUser } from '@/lib/database';

const originalSource = getConfigSource();

function useConfig(values: Record<string, string> = {}) {
  setConfigSource({ name: 'test', get: (key) => values[key] ?? process.env[key] });
}
const SHARED = { RATE_LIMIT_PROVIDER: 'redis', CACHE_PROVIDER: 'redis', REDIS_URL: 'redis://localhost:6379' };

const ADDRESS = '203.0.113.9';

describe('auth rate limits through the shared counter', () => {
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
  let db: ReturnType<typeof createMockDb>;

  beforeEach(async () => {
    vi.clearAllMocks();
    resetRateLimitStore();
    resetSharedCounterState();
    h.counts.clear();
    h.cacheName = 'redis';
    h.incrementCounter.mockReset();
    h.incrementCounter.mockImplementation(async (key: string, ttlSeconds: number, amount = 1) => {
      const count = (h.counts.get(key) ?? 0) + amount;
      h.counts.set(key, count);
      return { count, resetAt: new Date(Date.now() + ttlSeconds * 1000) };
    });
    useConfig(SHARED);
    db = createMockDb();
    (getDatabase as Mock).mockResolvedValue(db);
    app = await createFastifyApiTestApp(authApiPlugin);
  });

  afterEach(async () => {
    await app.close();
    setConfigSource(originalSource);
  });

  const post = (url: string, body: unknown, remoteAddress = ADDRESS) =>
    app.inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify(body),
      remoteAddress,
    });

  const addressRoutes: Array<{ name: string; url: string; scope: string; limit: RateLimitConfig; body: unknown; passes: number }> = [
    { name: 'login', url: '/api/auth/login', scope: 'login', limit: LOGIN_RATE_LIMIT, body: {}, passes: 400 },
    { name: 'register', url: '/api/auth/register', scope: 'register', limit: REGISTER_RATE_LIMIT, body: {}, passes: 400 },
    {
      name: 'forgot-password',
      url: '/api/auth/forgot-password',
      scope: 'forgot-password',
      limit: PASSWORD_RESET_RATE_LIMIT,
      body: { email: 'jane@example.com' },
      passes: 200,
    },
    { name: 'reset-password', url: '/api/auth/reset-password', scope: 'reset-password', limit: PASSWORD_RESET_RATE_LIMIT, body: {}, passes: 400 },
  ];

  describe.each(addressRoutes)('$name', ({ url, scope, limit, body, passes }) => {
    it('counts the address in the shared store, with the limit\'s own window', async () => {
      const response = await post(url, body);

      expect(response.statusCode).toBe(passes);
      expect(h.incrementCounter).toHaveBeenCalledWith(`${scope}:${ADDRESS}`, limit.windowSeconds, 1);
    });

    it('is refused once the replicas together have used up the limit', async () => {
      // Other replicas already counted every attempt the limit allows; this replica has seen none.
      h.counts.set(`${scope}:${ADDRESS}`, limit.maxAttempts);

      const refused = await post(url, body);

      expect(refused.statusCode).toBe(429);
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
      // Another address has its own count.
      expect((await post(url, body, '198.51.100.7')).statusCode).toBe(passes);
    });

    it('keeps the per-replica limit when the shared store is not in use', async () => {
      useConfig({ RATE_LIMIT_PROVIDER: 'memory' });
      resetRateLimitStore();

      for (let i = 0; i < limit.maxAttempts; i += 1) expect((await post(url, body)).statusCode).toBe(passes);
      expect((await post(url, body)).statusCode).toBe(429);
      expect(h.incrementCounter).not.toHaveBeenCalled();
    });
  });

  describe('session issuance', () => {
    const tenant = { _id: 'tenant-1', dbName: 'tenant_acme', slug: 'acme', companyName: 'Acme' } as ITenant;
    const user = { _id: 'user-1', email: 'a@acme.com', role: 'admin' } as unknown as IUser;
    const request = {
      ip: ADDRESS,
      raw: { socket: { remoteAddress: ADDRESS } },
      cookies: {},
    } as unknown as FastifyRequest;
    const untouchableDb = new Proxy({}, {
      get(_t, prop) {
        throw new Error(`db.${String(prop)} should not be called when the request is rate-limited`);
      },
    }) as Parameters<typeof issueSessionForAuthenticatedUser>[0];

    function reply() {
      const r = {
        header: vi.fn().mockReturnThis(),
        code: vi.fn().mockReturnThis(),
        send: vi.fn().mockReturnThis(),
      };
      return r as unknown as FastifyReply & typeof r;
    }

    it('is refused once the replicas together have used up the limit, before any database work', async () => {
      h.counts.set(`session:${ADDRESS}`, SESSION_ISSUANCE_RATE_LIMIT.maxAttempts);
      const res = reply();

      await issueSessionForAuthenticatedUser(untouchableDb, tenant, user, request, res);

      expect(res.code).toHaveBeenCalledWith(429);
      expect(h.incrementCounter).toHaveBeenCalledWith(
        `session:${ADDRESS}`,
        SESSION_ISSUANCE_RATE_LIMIT.windowSeconds,
        1,
      );
    });
  });

  describe('forgot-password: one account, whatever the address', () => {
    const acme = { _id: 'tenant-1', companyName: 'Acme', slug: 'acme-corp', dbName: 'tenant_acme-corp', licenseType: 'FREE' };
    const jane = {
      _id: 'user-1',
      email: 'jane@example.com',
      name: 'Jane',
      role: 'user' as const,
      tenantId: acme._id,
      password: '$2a$12$hash',
      licenseId: 'FREE',
      features: [],
    };
    const accountKey = (email: string) =>
      `forgot-account:${createHash('sha256').update(email).digest('base64url')}`;

    beforeEach(() => {
      db.listTenantsForUser.mockResolvedValue([
        { email: jane.email, tenantId: acme._id, tenantSlug: acme.slug, tenantDbName: acme.dbName, tenantCompanyName: acme.companyName },
      ]);
      db.findTenantById.mockResolvedValue(acme as never);
      db.findUserByEmail.mockImplementation(async (email: string) => (email.trim().toLowerCase() === jane.email ? jane : null) as never);
      useConfig({ RATE_LIMIT_PROVIDER: 'memory' });
    });

    // A new connection address for each request, so only the per-account limit can refuse.
    let n = 0;
    const forgot = (email: string) => post('/api/auth/forgot-password', { email }, `198.51.100.${(n += 1)}`);

    it('mails the first requests and answers the rest the same way without a mail', async () => {
      const answers = [];
      for (let i = 0; i < FORGOT_PASSWORD_ACCOUNT_RATE_LIMIT.maxAttempts + 2; i += 1) {
        answers.push(await forgot(jane.email));
      }

      expect(answers.map((r) => r.statusCode)).toEqual(answers.map(() => 200));
      expect(new Set(answers.map((r) => r.body)).size).toBe(1);
      expect(sendEmail).toHaveBeenCalledTimes(FORGOT_PASSWORD_ACCOUNT_RATE_LIMIT.maxAttempts);
    });

    it('answers an unknown address exactly as a known one past the limit', async () => {
      for (let i = 0; i < FORGOT_PASSWORD_ACCOUNT_RATE_LIMIT.maxAttempts; i += 1) await forgot(jane.email);
      const known = await forgot(jane.email);
      const unknown = await forgot('nobody@example.com');

      expect(known.statusCode).toBe(200);
      expect(unknown.statusCode).toBe(200);
      expect(unknown.body).toBe(known.body);
      expect(parseJsonBody<{ message: string }>(known.body).message).toMatch(/^If that email exists/);
    });

    it('counts one account under every spelling of its address, and leaves other accounts alone', async () => {
      for (let i = 0; i < FORGOT_PASSWORD_ACCOUNT_RATE_LIMIT.maxAttempts; i += 1) {
        await forgot(i % 2 === 0 ? ' Jane@Example.com ' : jane.email);
      }
      expect(sendEmail).toHaveBeenCalledTimes(FORGOT_PASSWORD_ACCOUNT_RATE_LIMIT.maxAttempts);

      await forgot('JANE@example.com');
      expect(sendEmail).toHaveBeenCalledTimes(FORGOT_PASSWORD_ACCOUNT_RATE_LIMIT.maxAttempts);

      // Another account is not affected.
      db.listTenantsForUser.mockResolvedValue([]);
      await forgot('someone-else@example.com');
      expect(db.listTenantsForUser).toHaveBeenLastCalledWith('someone-else@example.com');
    });

    it('does not look the address up once it is over the limit', async () => {
      for (let i = 0; i < FORGOT_PASSWORD_ACCOUNT_RATE_LIMIT.maxAttempts; i += 1) await forgot(jane.email);
      db.listTenantsForUser.mockClear();

      await forgot(jane.email);

      expect(db.listTenantsForUser).not.toHaveBeenCalled();
    });

    it('holds across replicas with the shared counter', async () => {
      useConfig(SHARED);
      resetRateLimitStore();
      // Other replicas already sent the reset mails this account gets in the window.
      h.counts.set(accountKey(jane.email), FORGOT_PASSWORD_ACCOUNT_RATE_LIMIT.maxAttempts);

      const answer = await forgot(jane.email);

      expect(answer.statusCode).toBe(200);
      expect(sendEmail).not.toHaveBeenCalled();
      expect(h.incrementCounter).toHaveBeenCalledWith(
        accountKey(jane.email),
        FORGOT_PASSWORD_ACCOUNT_RATE_LIMIT.windowSeconds,
        1,
      );
    });
  });
});
