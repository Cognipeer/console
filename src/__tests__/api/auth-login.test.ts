import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockDb } from '../helpers/db.mock';

/** What the auth routes' own logger was asked to write (the real logger still writes it). */
const logs = vi.hoisted(() => ({ calls: [] as Array<{ level: string; message: unknown; meta: unknown }> }));
vi.mock('@/lib/core/logger', async (importActual) => {
  const actual = await importActual<typeof import('@/lib/core/logger')>();
  return {
    ...actual,
    createLogger: (scope: string) => {
      const logger = actual.createLogger(scope);
      if (scope !== 'api:auth') return logger;
      return new Proxy(logger, {
        get(target, prop: string) {
          const value = (target as unknown as Record<string, unknown>)[prop];
          if (typeof value !== 'function' || !['info', 'warn', 'error'].includes(prop)) return value;
          return (message: unknown, meta?: unknown) => {
            logs.calls.push({ level: prop, message, meta });
            return (value as (m: unknown, x?: unknown) => unknown)(message, meta);
          };
        },
      });
    },
  };
});

vi.mock('@/lib/database', () => {
  const getDatabase = vi.fn();
  return {
    getDatabase,
    // Same contract as the real wrapper: bind through the provider's runWithTenant, else switch.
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
  default: {
    compare: vi.fn(),
    hash: vi.fn(),
  },
  compare: vi.fn(),
  hash: vi.fn(),
}));
vi.mock('@/lib/license/token-manager', () => ({
  TokenManager: {
    generateToken: vi.fn().mockResolvedValue('mock-jwt-token'),
  },
}));
vi.mock('@/lib/services/projects/projectService', () => ({
  ensureDefaultProject: vi.fn().mockResolvedValue({ _id: 'proj-1', key: '__default__' }),
  DEFAULT_PROJECT_KEY: '__default__',
}));

import bcrypt from 'bcryptjs';
import { getDatabase } from '@/lib/database';
import { getConfig, reloadConfig } from '@/lib/core/config';
import { TokenManager } from '@/lib/license/token-manager';
import { ensureDefaultProject } from '@/lib/services/projects/projectService';
import { authApiPlugin } from '@/server/api/plugins/auth';
import {
  createFastifyApiTestApp,
  hasSetCookie,
  parseJsonBody,
} from '../helpers/fastify-api';

function buildCookieHeader(cookies: Record<string, string>) {
  const entries = Object.entries(cookies);
  if (entries.length === 0) {
    return undefined;
  }
  return entries.map(([key, value]) => `${key}=${value}`).join('; ');
}

describe('POST /api/auth/login', () => {
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
  let db: ReturnType<typeof createMockDb>;

  const mockTenant = {
    _id: 'tenant-1',
    companyName: 'Acme Corp',
    slug: 'acme-corp',
    dbName: 'tenant_acme-corp',
    licenseType: 'FREE',
    ownerId: 'user-1',
  };

  const mockUser = {
    _id: 'user-1',
    email: 'admin@acme.com',
    password: '$2a$10$hashedpassword',
    name: 'Admin User',
    role: 'owner' as const,
    licenseId: 'FREE',
    features: ['LLM_CHAT'],
    tenantId: 'tenant-1',
    invitedBy: undefined,
    inviteAcceptedAt: undefined,
    mustChangePassword: false,
    projectIds: [],
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    logs.calls.length = 0;
    db = createMockDb();
    (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
    db.findTenantBySlug.mockResolvedValue(mockTenant);
    db.findUserByEmail.mockResolvedValue(mockUser);
    db.listProjects.mockResolvedValue([]);
    db.updateUser.mockResolvedValue(mockUser);
    (bcrypt.compare as ReturnType<typeof vi.fn>).mockResolvedValue(true);
    (ensureDefaultProject as ReturnType<typeof vi.fn>).mockResolvedValue({ _id: 'proj-1', key: '__default__' });
    app = await createFastifyApiTestApp(authApiPlugin);
  });

  afterEach(async () => {
    await app.close();
  });

  async function login(
    body: Record<string, unknown>,
    cookies: Record<string, string> = {},
    remoteAddress?: string,
  ) {
    const cookieHeader = buildCookieHeader(cookies);
    return app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: {
        'content-type': 'application/json',
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
      },
      ...(remoteAddress ? { remoteAddress } : {}),
      payload: JSON.stringify(body),
    });
  }

  /** Runs `fn` with AUTH_LOGIN_TENANT_SCAN set to `value` (default 'true'), then restores the default. */
  async function withTenantScan(fn: () => Promise<void>, value = 'true') {
    process.env.AUTH_LOGIN_TENANT_SCAN = value;
    reloadConfig();
    try {
      await fn();
    } finally {
      delete process.env.AUTH_LOGIN_TENANT_SCAN;
      reloadConfig();
    }
  }

  describe('validation', () => {
    it('returns 400 when email is missing', async () => {
      const res = await login({ password: 'secret', slug: 'acme-corp' });
      expect(res.statusCode).toBe(400);
      const body = parseJsonBody<{ error: string }>(res.body);
      expect(body.error).toMatch(/required/i);
    });

    it('returns 400 when password is missing', async () => {
      const res = await login({ email: 'admin@acme.com', slug: 'acme-corp' });
      expect(res.statusCode).toBe(400);
      const body = parseJsonBody<{ error: string }>(res.body);
      expect(body.error).toMatch(/required/i);
    });

    it('accepts only string values for the slug and workspace, and looks nothing up otherwise', async () => {
      for (const field of ['slug', 'workspace'] as const) {
        for (const value of [{ $ne: null }, { $regex: '^a' }, ['acme-corp'], 42, true]) {
          const res = await login({ email: 'admin@acme.com', password: 'password123', [field]: value });
          expect(res.statusCode).toBe(400);
          expect(parseJsonBody<{ code: string }>(res.body).code).toBe('invalid_body');
        }
      }
      expect(db.findTenantBySlug).not.toHaveBeenCalled();
      expect(db.listTenantsForUser).not.toHaveBeenCalled();
    });

    it('accepts only string values for the email and password', async () => {
      for (const body of [
        { email: { $ne: null }, password: 'password123', slug: 'acme-corp' },
        { email: 'admin@acme.com', password: { $gt: '' }, slug: 'acme-corp' },
        { email: ['admin@acme.com'], password: 'password123' },
        { email: 'admin@acme.com', password: 'x'.repeat(5000), slug: 'acme-corp' },
      ]) {
        const res = await login(body);
        expect(res.statusCode).toBe(400);
        expect(parseJsonBody<{ code: string }>(res.body).code).toBe('invalid_body');
      }
      expect(db.findUserByEmail).not.toHaveBeenCalled();
      expect(bcrypt.compare).not.toHaveBeenCalled();
    });

    async function withAccountLimit(max: string, fn: () => Promise<void>) {
      process.env.AUTH_LOGIN_ACCOUNT_MAX_ATTEMPTS = max;
      reloadConfig();
      try {
        await fn();
      } finally {
        delete process.env.AUTH_LOGIN_ACCOUNT_MAX_ATTEMPTS;
        reloadConfig();
      }
    }

    it('limits failed sign-ins per account and client address', async () => {
      await withAccountLimit('3', async () => {
        const credentials = { email: 'admin@acme.com', slug: 'acme-corp' };
        (bcrypt.compare as ReturnType<typeof vi.fn>).mockResolvedValue(false);
        for (let i = 0; i < 3; i++) {
          const res = await login({ ...credentials, password: `guess-${i}` }, {}, '198.51.100.7');
          expect(res.statusCode, `attempt ${i + 1}`).toBe(401);
        }
        const refused = await login({ ...credentials, email: ' ADMIN@acme.com ', password: 'guess-last' }, {}, '198.51.100.7');
        expect(refused.statusCode).toBe(429);
        expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);

        // The same account from another address, and another account from this one, are not affected.
        (bcrypt.compare as ReturnType<typeof vi.fn>).mockResolvedValue(true);
        const elsewhere = await login({ ...credentials, password: 'password123' }, {}, '198.51.100.8');
        expect(elsewhere.statusCode).toBe(200);
        (bcrypt.compare as ReturnType<typeof vi.fn>).mockResolvedValue(false);
        const other = await login({ email: 'someone@acme.com', slug: 'acme-corp', password: 'guess' }, {}, '198.51.100.7');
        expect(other.statusCode).toBe(401);
      });
    });

    it('does not count successful sign-ins against the per-account limit', async () => {
      await withAccountLimit('3', async () => {
        const credentials = { email: 'admin@acme.com', slug: 'acme-corp' };
        for (let i = 0; i < 6; i++) {
          const res = await login({ ...credentials, password: 'password123' }, {}, '198.51.100.20');
          expect(res.statusCode, `sign-in ${i + 1}`).toBe(200);
        }
        (bcrypt.compare as ReturnType<typeof vi.fn>).mockResolvedValue(false);
        const failed = await login({ ...credentials, password: 'guess' }, {}, '198.51.100.20');
        expect(failed.statusCode).toBe(401);
      });
    });

    it('does not limit per account when AUTH_LOGIN_ACCOUNT_MAX_ATTEMPTS is 0', async () => {
      process.env.AUTH_LOGIN_ACCOUNT_MAX_ATTEMPTS = '0';
      reloadConfig();
      try {
        (bcrypt.compare as ReturnType<typeof vi.fn>).mockResolvedValue(false);
        for (let i = 0; i < 25; i++) {
          const res = await login(
            { email: 'admin@acme.com', password: `guess-${i}`, slug: 'acme-corp' },
            {},
            `198.51.100.${i + 1}`,
          );
          expect(res.statusCode, `attempt ${i + 1}`).toBe(401);
        }
      } finally {
        delete process.env.AUTH_LOGIN_ACCOUNT_MAX_ATTEMPTS;
        reloadConfig();
      }
    });
  });

  describe('login with slug', () => {
    it('returns 200 on successful login', async () => {
      const res = await login({
        email: 'admin@acme.com',
        password: 'password123',
        slug: 'acme-corp',
      });
      expect(res.statusCode).toBe(200);
      const body = parseJsonBody<{
        message: string;
        tenant: { slug: string };
        user: { email: string };
      }>(res.body);
      expect(body.message).toBe('Login successful');
      expect(body.user.email).toBe('admin@acme.com');
      expect(body.tenant.slug).toBe('acme-corp');
    });

    it('returns 401 when slug does not exist', async () => {
      db.findTenantBySlug.mockResolvedValue(null);
      const res = await login({
        email: 'admin@acme.com',
        password: 'password123',
        slug: 'unknown',
      });
      expect(res.statusCode).toBe(401);
      const body = parseJsonBody<{ error: string }>(res.body);
      expect(body.error).toMatch(/invalid company/i);
    });

    it('returns 401 when user not found in tenant', async () => {
      db.findUserByEmail.mockResolvedValue(null);
      const res = await login({
        email: 'noone@acme.com',
        password: 'password123',
        slug: 'acme-corp',
      });
      expect(res.statusCode).toBe(401);
      const body = parseJsonBody<{ error: string }>(res.body);
      expect(body.error).toMatch(/invalid email or password/i);
    });

    it('returns 401 when password is wrong', async () => {
      (bcrypt.compare as ReturnType<typeof vi.fn>).mockResolvedValue(false);
      const res = await login({
        email: 'admin@acme.com',
        password: 'wrongpass',
        slug: 'acme-corp',
      });
      expect(res.statusCode).toBe(401);
      const body = parseJsonBody<{ error: string }>(res.body);
      expect(body.error).toMatch(/invalid email or password/i);
    });

    it('binds the tenant database via runWithTenant before user lookup', async () => {
      await login({
        email: 'admin@acme.com',
        password: 'password123',
        slug: 'acme-corp',
      });
      // Must be bound via a real AsyncLocalStorage scope (runWithTenant), not
      // the process-global switchToTenant fallback, so a concurrent request
      // for another tenant can't clobber this request's tenant binding.
      expect(db.runWithTenant).toHaveBeenCalledWith(
        'tenant_acme-corp',
        expect.any(Function),
      );
    });

    it('generates JWT token on successful login', async () => {
      await login({
        email: 'admin@acme.com',
        password: 'password123',
        slug: 'acme-corp',
      });
      expect(TokenManager.generateToken).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          email: 'admin@acme.com',
          tenantId: 'tenant-1',
          tenantSlug: 'acme-corp',
        }),
      );
    });

    it('sets token cookie on successful login', async () => {
      const res = await login({
        email: 'admin@acme.com',
        password: 'password123',
        slug: 'acme-corp',
      });
      expect(hasSetCookie(res.headers['set-cookie'], 'token')).toBe(true);
    });

    it('returns mustChangePassword flag', async () => {
      db.findUserByEmail.mockResolvedValue({ ...mockUser, mustChangePassword: true });
      const res = await login({
        email: 'admin@acme.com',
        password: 'password123',
        slug: 'acme-corp',
      });
      const body = parseJsonBody<{ mustChangePassword: boolean }>(res.body);
      expect(body.mustChangePassword).toBe(true);
    });

    it('normalizes email before lookup', async () => {
      await login({
        email: '  Admin@ACME.com  ',
        password: 'password123',
        slug: 'acme-corp',
      });
      expect(db.findUserByEmail).toHaveBeenCalledWith('admin@acme.com');
    });

    it('marks invite as accepted on first login', async () => {
      db.findUserByEmail.mockResolvedValue({
        ...mockUser,
        invitedBy: 'owner-user',
        inviteAcceptedAt: undefined,
      });
      await login({
        email: 'admin@acme.com',
        password: 'password123',
        slug: 'acme-corp',
      });
      expect(db.updateUser).toHaveBeenCalledWith(
        'user-1',
        { inviteAcceptedAt: expect.any(Date) },
      );
    });

    it('returns 401 without checking the password when the account has canLogin=false', async () => {
      db.findUserByEmail.mockResolvedValue({ ...mockUser, canLogin: false });
      const res = await login({
        email: 'admin@acme.com',
        password: 'password123',
        slug: 'acme-corp',
      });
      expect(res.statusCode).toBe(401);
      const body = parseJsonBody<{ error: string }>(res.body);
      // Same generic message as "not found" / "wrong password" — never leak
      // that a login-disabled ("Programmatic User") account exists.
      expect(body.error).toMatch(/invalid email or password/i);
      // One comparison runs against a dummy hash (so timing matches), never the stored one.
      expect(bcrypt.compare).not.toHaveBeenCalledWith(expect.anything(), mockUser.password);
    });

    it('costs one password comparison when the account does not exist', async () => {
      db.findUserByEmail.mockResolvedValue(null);
      const res = await login({ email: 'nobody@acme.com', password: 'password123', slug: 'acme-corp' });
      expect(res.statusCode).toBe(401);
      expect(bcrypt.compare).toHaveBeenCalledTimes(1);
    });
  });

  describe('login without slug (directory search)', () => {
    beforeEach(() => {
      db.listTenantsForUser.mockResolvedValue([
        {
          tenantId: 'tenant-1',
          tenantSlug: 'acme-corp',
          tenantDbName: 'tenant_acme-corp',
          tenantCompanyName: 'Acme Corp',
          email: 'admin@acme.com',
        },
      ]);
      db.findTenantById.mockResolvedValue(mockTenant);
    });

    describe.each([['false'], ['true']])('a refusal for an address with no usable account (AUTH_LOGIN_TENANT_SCAN=%s)', (scan) => {
      const second = { ...mockTenant, _id: 'tenant-2', slug: 'beta', dbName: 'tenant_beta', companyName: 'Beta' };

      beforeEach(() => {
        db.listTenants.mockResolvedValue([mockTenant, second]);
      });

      it('costs exactly one comparison for an unknown address', async () => {
        db.listTenantsForUser.mockResolvedValue([]);
        db.findUserByEmail.mockResolvedValue(null);
        await withTenantScan(async () => {
          const res = await login({ email: 'nobody@acme.com', password: 'password123' });
          expect(res.statusCode).toBe(401);
          expect(bcrypt.compare).toHaveBeenCalledTimes(1);
        }, scan);
      });

      it('costs exactly one comparison for an address blocked in several workspaces', async () => {
        db.listTenantsForUser.mockResolvedValue([
          { tenantId: 'tenant-1', tenantSlug: 'acme-corp', tenantDbName: 'tenant_acme-corp', tenantCompanyName: 'Acme Corp', email: 'admin@acme.com' },
          { tenantId: 'tenant-2', tenantSlug: 'beta', tenantDbName: 'tenant_beta', tenantCompanyName: 'Beta', email: 'admin@acme.com' },
        ]);
        db.findTenantById.mockImplementation(async (id: string) => (id === 'tenant-2' ? second : mockTenant));
        db.findUserByEmail.mockResolvedValue({ ...mockUser, canLogin: false });
        await withTenantScan(async () => {
          const res = await login({ email: 'admin@acme.com', password: 'password123' });
          expect(res.statusCode).toBe(401);
          expect(bcrypt.compare).toHaveBeenCalledTimes(1);
          expect(bcrypt.compare).not.toHaveBeenCalledWith(expect.anything(), mockUser.password);
        }, scan);
      });
    });

    it('returns 200 when user found via directory', async () => {
      const res = await login({ email: 'admin@acme.com', password: 'password123' });
      expect(res.statusCode).toBe(200);
      const body = parseJsonBody<{ message: string }>(res.body);
      expect(body.message).toBe('Login successful');
    });

    it('tries the workspace a portal address names first, with the password and nothing else', async () => {
      const beta = { ...mockTenant, _id: 'tenant-2', slug: 'beta', dbName: 'tenant_beta', companyName: 'Beta' };
      db.listTenantsForUser.mockResolvedValue([
        { tenantId: 'tenant-1', tenantSlug: 'acme-corp', tenantDbName: 'tenant_acme-corp', tenantCompanyName: 'Acme Corp', email: 'admin@acme.com' },
        { tenantId: 'tenant-2', tenantSlug: 'beta', tenantDbName: 'tenant_beta', tenantCompanyName: 'Beta', email: 'admin@acme.com' },
      ]);
      db.findTenantBySlug.mockResolvedValue(beta);
      db.findTenantById.mockImplementation(async (id: string) => (id === 'tenant-2' ? beta : mockTenant));
      db.findUserByEmail.mockResolvedValue({ ...mockUser, tenantId: 'tenant-2' });

      const res = await login({ email: 'admin@acme.com', password: 'password123', workspace: 'beta' });
      expect(res.statusCode).toBe(200);
      // The directory search ran (no slug sign-in, so no external authenticator), the hinted workspace first.
      expect(db.findTenantById.mock.calls[0]?.[0]).toBe('tenant-2');
      expect(TokenManager.generateToken).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-2', tenantSlug: 'beta' }));
    });

    it('keeps the usual order for a hint that names no workspace of the person', async () => {
      db.findTenantBySlug.mockResolvedValue(null);
      const res = await login({ email: 'admin@acme.com', password: 'password123', workspace: 'nowhere' });
      expect(res.statusCode).toBe(200);
      expect(TokenManager.generateToken).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-1' }));
    });

    it('returns 401 when user not found in any tenant', async () => {
      db.listTenantsForUser.mockResolvedValue([]);
      db.listTenants.mockResolvedValue([]);
      const res = await login({ email: 'nobody@nowhere.com', password: 'password123' });
      expect(res.statusCode).toBe(401);
    });

    it('defaults AUTH_LOGIN_TENANT_SCAN to on for this release', () => {
      delete process.env.AUTH_LOGIN_TENANT_SCAN;
      reloadConfig();
      expect(getConfig().auth.loginTenantScan).toBe(true);
    });

    it('with AUTH_LOGIN_TENANT_SCAN=false, answers an address the directory does not know without reading other tenants, after one password comparison', async () => {
      await withTenantScan(async () => {
        db.listTenantsForUser.mockResolvedValue([]);
        db.listTenants.mockResolvedValue([mockTenant]);
        const res = await login({ email: 'nobody@nowhere.com', password: 'password123' });
        expect(res.statusCode).toBe(401);
        expect(parseJsonBody<{ error: string }>(res.body).error).toMatch(/invalid email or password/i);
        expect(db.listTenants).not.toHaveBeenCalled();
        expect(db.findUserByEmail).not.toHaveBeenCalled();
        expect(db.registerUserInDirectory).not.toHaveBeenCalled();
        expect(bcrypt.compare).toHaveBeenCalledTimes(1);
        expect(TokenManager.generateToken).not.toHaveBeenCalled();
      }, 'false');
    });

    it('by default, finds the account in another tenant and registers it in the directory', async () => {
      delete process.env.AUTH_LOGIN_TENANT_SCAN;
      reloadConfig();
      db.listTenantsForUser.mockResolvedValue([]);
      db.listTenants.mockResolvedValue([mockTenant]);
      const res = await login({ email: 'admin@acme.com', password: 'password123' });
      expect(res.statusCode).toBe(200);
      expect(db.listTenants).toHaveBeenCalled();
      expect(db.registerUserInDirectory).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-1' }));
    });

    it('continues to next tenant when password is invalid', async () => {
      (bcrypt.compare as ReturnType<typeof vi.fn>).mockResolvedValue(false);
      db.listTenants.mockResolvedValue([]);
      const res = await login({ email: 'admin@acme.com', password: 'wrongpass' });
      expect(res.statusCode).toBe(401);
    });

    it('returns 401 without checking the password when the known-tenant candidate has canLogin=false', async () => {
      db.findUserByEmail.mockResolvedValue({ ...mockUser, canLogin: false });
      db.listTenants.mockResolvedValue([]);
      const res = await login({ email: 'admin@acme.com', password: 'password123' });
      expect(res.statusCode).toBe(401);
      const body = parseJsonBody<{ error: string }>(res.body);
      expect(body.error).toMatch(/invalid email or password/i);
      // One comparison runs against a dummy hash (so timing matches), never the stored one.
      expect(bcrypt.compare).not.toHaveBeenCalledWith(expect.anything(), mockUser.password);
    });

    it('returns 401 without checking the password when a fallback (all-tenants) candidate has canLogin=false', async () => {
      // No directory entry for this email at all, so the first (known-tenant)
      // loop finds nothing and control falls through to the all-tenants
      // fallback loop (AUTH_LOGIN_TENANT_SCAN), which is the branch under test here.
      await withTenantScan(async () => {
        db.listTenantsForUser.mockResolvedValue([]);
        db.listTenants.mockResolvedValue([mockTenant]);
        db.findUserByEmail.mockResolvedValue({ ...mockUser, canLogin: false });
        const res = await login({ email: 'admin@acme.com', password: 'password123' });
        expect(res.statusCode).toBe(401);
        const body = parseJsonBody<{ error: string }>(res.body);
        expect(body.error).toMatch(/invalid email or password/i);
        // One comparison runs against a dummy hash (so timing matches), never the stored one.
        expect(bcrypt.compare).not.toHaveBeenCalledWith(expect.anything(), mockUser.password);
        expect(db.registerUserInDirectory).not.toHaveBeenCalled();
      });
    });
  });

  describe('an account its directory (SSO, LDAP) signs in', () => {
    beforeEach(() => {
      db.listTenantsForUser.mockResolvedValue([
        { tenantId: 'tenant-1', tenantSlug: 'acme-corp', tenantDbName: 'tenant_acme-corp', tenantCompanyName: 'Acme Corp', email: 'admin@acme.com' },
      ]);
      db.findTenantById.mockResolvedValue(mockTenant);
      db.listTenants.mockResolvedValue([]);
    });

    const withWorkspace = { email: 'admin@acme.com', password: 'password123', slug: 'acme-corp' };
    const withoutWorkspace = { email: 'admin@acme.com', password: 'password123' };

    it.each([['oidc'], ['ldap'], ['saml']] as const)('is not opened by a password its row still holds (%s), with or without a workspace', async (authProvider) => {
      // A password set before the directory took the account over (a sign-up, an invitation) is still a bcrypt hash.
      db.findUserByEmail.mockResolvedValue({ ...mockUser, role: 'admin', authProvider, externalId: 'subject-1' });
      for (const body of [withWorkspace, withoutWorkspace]) {
        vi.mocked(bcrypt.compare).mockClear();
        const res = await login(body);
        expect(res.statusCode).toBe(401);
        // The same generic failure as a wrong password: nothing says the account exists or how it signs in.
        expect(parseJsonBody<{ error: string }>(res.body).error).toMatch(/invalid email or password/i);
        // One comparison against a dummy hash (so the refusal takes as long as a wrong password), never the stored one.
        expect(bcrypt.compare).toHaveBeenCalledTimes(1);
        expect(bcrypt.compare).not.toHaveBeenCalledWith(expect.anything(), mockUser.password);
      }
      expect(TokenManager.generateToken).not.toHaveBeenCalled();
    });

    it('still opens the workspace owner\'s account with their password: their way in when the directory is down', async () => {
      db.findUserByEmail.mockResolvedValue({ ...mockUser, role: 'owner', authProvider: 'oidc', externalId: 'subject-1' });
      for (const body of [withWorkspace, withoutWorkspace]) {
        const res = await login(body);
        expect(res.statusCode).toBe(200);
      }
      expect(bcrypt.compare).toHaveBeenCalledWith('password123', mockUser.password);
    });
  });

  describe('a person with an account in more than one workspace', () => {
    // The 2026-11-19 case: the person owns a personal workspace on the free plan (first in the directory) and is an
    // administrator of the company workspace, whose single sign-on refused them and sent them back with its hint.
    const personal = { _id: 't-personal', companyName: 'Personal', slug: 'personal-ws', dbName: 'tenant_personal-ws', licenseType: 'FREE', ownerId: 'u-personal' };
    const team = { _id: 't-team', companyName: 'Team', slug: 'team-ws', dbName: 'tenant_team-ws', licenseType: 'ENTERPRISE', ownerId: 'u-owner' };
    const third = { _id: 't-third', companyName: 'Another', slug: 'another-ws', dbName: 'tenant_another-ws', licenseType: 'FREE', ownerId: 'u-x' };
    const tenants = [personal, team, third];
    const entry = (t: typeof personal) => ({ tenantId: t._id, tenantSlug: t.slug, tenantDbName: t.dbName, tenantCompanyName: t.companyName, email: 'person@team.test' });
    let passwords: Record<string, string>;
    let bound = '';

    beforeEach(() => {
      passwords = { 'tenant_personal-ws': 'personal-pass', 'tenant_team-ws': 'team-pass' };
      db.listTenantsForUser.mockResolvedValue([entry(personal), entry(team)]);
      db.findTenantById.mockImplementation(async (id: string) => tenants.find((t) => t._id === id) ?? null);
      db.findTenantBySlug.mockImplementation(async (slug: string) => tenants.find((t) => t.slug === slug) ?? null);
      (db.runWithTenant as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (name: string, fn: () => unknown) => {
        const previous = bound;
        bound = name;
        try { return await fn(); } finally { bound = previous; }
      });
      db.findUserByEmail.mockImplementation(async () => (passwords[bound] === undefined ? null : {
        ...mockUser,
        _id: `u-${bound}`,
        email: 'person@team.test',
        password: `hash:${passwords[bound]}`,
        role: bound === 'tenant_team-ws' ? 'admin' as const : 'owner' as const,
        tenantId: tenants.find((t) => t.dbName === bound)?._id ?? '',
      }));
      (bcrypt.compare as ReturnType<typeof vi.fn>).mockImplementation(async (password: string, hash: string) => hash === `hash:${password}`);
    });

    type Choice = { code?: string; error?: string; workspaces?: Array<{ slug: string; name: string }> };

    it('asks which workspace when the password opens two, listing only those, and opens none of them', async () => {
      passwords['tenant_team-ws'] = 'personal-pass';
      passwords['tenant_another-ws'] = 'another-pass';
      db.listTenantsForUser.mockResolvedValue([entry(personal), entry(team), entry(third)]);

      const res = await login({ email: 'person@team.test', password: 'personal-pass' });

      expect(res.statusCode).toBe(409);
      const body = parseJsonBody<Choice>(res.body);
      expect(body.code).toBe('workspace_choice_required');
      expect(body.workspaces).toEqual([{ slug: 'personal-ws', name: 'Personal' }, { slug: 'team-ws', name: 'Team' }]);
      expect(TokenManager.generateToken).not.toHaveBeenCalled();
      expect(hasSetCookie(res.headers['set-cookie'], 'token')).toBe(false);
    });

    it('signs in to the workspace the person then chose', async () => {
      passwords['tenant_team-ws'] = 'personal-pass';

      const res = await login({ email: 'person@team.test', password: 'personal-pass', workspace: 'team-ws' });

      expect(res.statusCode).toBe(200);
      expect(TokenManager.generateToken).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't-team', tenantSlug: 'team-ws' }));
    });

    it('never silently opens the personal free workspace when the sign-in was for the company workspace and the password is the personal one', async () => {
      const res = await login({ email: 'person@team.test', password: 'personal-pass', workspace: 'team-ws' });

      expect(res.statusCode).toBe(409);
      const body = parseJsonBody<Choice>(res.body);
      expect(body.code).toBe('workspace_choice_required');
      expect(body.workspaces).toEqual([{ slug: 'personal-ws', name: 'Personal' }]);
      expect(TokenManager.generateToken).not.toHaveBeenCalled();
      expect(hasSetCookie(res.headers['set-cookie'], 'token')).toBe(false);
    });

    it('opens the company workspace with its own password when the sign-in was for it', async () => {
      const res = await login({ email: 'person@team.test', password: 'team-pass', workspace: 'team-ws' });

      expect(res.statusCode).toBe(200);
      expect(TokenManager.generateToken).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't-team' }));
    });

    it('keeps the one-workspace flow: without a hint, the only workspace the password opens is opened', async () => {
      const res = await login({ email: 'person@team.test', password: 'personal-pass' });

      expect(res.statusCode).toBe(200);
      expect(TokenManager.generateToken).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't-personal' }));
    });

    it('treats a workspace the directory lists twice as one: the one-workspace flow, the password checked once', async () => {
      // Mongo's directory has a non-unique email index, so the same (email, tenant) row can exist twice.
      db.listTenantsForUser.mockResolvedValue([entry(personal), entry(personal), entry(team)]);

      const res = await login({ email: 'person@team.test', password: 'personal-pass' });

      expect(res.statusCode).toBe(200);
      expect(TokenManager.generateToken).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't-personal' }));
      const personalChecks = (bcrypt.compare as ReturnType<typeof vi.fn>).mock.calls.filter(([, hash]) => hash === 'hash:personal-pass');
      expect(personalChecks).toHaveLength(1);
    });

    it('lists a workspace the directory holds twice once in the choice', async () => {
      passwords['tenant_team-ws'] = 'personal-pass';
      db.listTenantsForUser.mockResolvedValue([entry(personal), entry(team), entry(personal), entry(team)]);

      const res = await login({ email: 'person@team.test', password: 'personal-pass' });

      expect(res.statusCode).toBe(409);
      expect(parseJsonBody<Choice>(res.body).workspaces).toEqual([{ slug: 'personal-ws', name: 'Personal' }, { slug: 'team-ws', name: 'Team' }]);
    });

    it('lists no workspace for a wrong password, whatever the hint', async () => {
      for (const workspace of [undefined, 'team-ws']) {
        const res = await login({ email: 'person@team.test', password: 'wrong-password', ...(workspace ? { workspace } : {}) });
        expect(res.statusCode).toBe(401);
        expect(res.body).not.toMatch(/personal-ws|team-ws|Personal|Team/);
      }
    });

    it('asks too when the legacy tenant scan finds the password in two workspaces the directory does not list', async () => {
      await withTenantScan(async () => {
        passwords['tenant_team-ws'] = 'personal-pass';
        db.listTenantsForUser.mockResolvedValue([]);
        db.listTenants.mockResolvedValue([personal, team]);

        const res = await login({ email: 'person@team.test', password: 'personal-pass' });

        expect(res.statusCode).toBe(409);
        expect(parseJsonBody<Choice>(res.body).workspaces).toEqual([{ slug: 'personal-ws', name: 'Personal' }, { slug: 'team-ws', name: 'Team' }]);
        expect(db.registerUserInDirectory).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't-personal' }));
        expect(db.registerUserInDirectory).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't-team' }));
        expect(TokenManager.generateToken).not.toHaveBeenCalled();
      });
    });

    describe('a directory that lists only some of the workspaces (legacy tenant scan on)', () => {
      beforeEach(() => {
        db.listTenantsForUser.mockResolvedValue([entry(personal)]);
        db.listTenants.mockResolvedValue([personal, team]);
      });

      it('asks, and never opens the personal workspace, when the sign-in is for the company workspace the directory does not list', async () => {
        await withTenantScan(async () => {
          const res = await login({ email: 'person@team.test', password: 'personal-pass', workspace: 'team-ws' });

          expect(res.statusCode).toBe(409);
          expect(parseJsonBody<Choice>(res.body).workspaces).toEqual([{ slug: 'personal-ws', name: 'Personal' }]);
          expect(TokenManager.generateToken).not.toHaveBeenCalled();
        });
      });

      it('asks when the password also opens a workspace the directory does not list, and adds it to the directory', async () => {
        await withTenantScan(async () => {
          passwords['tenant_team-ws'] = 'personal-pass';

          const res = await login({ email: 'person@team.test', password: 'personal-pass' });

          expect(res.statusCode).toBe(409);
          expect(parseJsonBody<Choice>(res.body).workspaces).toEqual([{ slug: 'personal-ws', name: 'Personal' }, { slug: 'team-ws', name: 'Team' }]);
          expect(db.registerUserInDirectory).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't-team' }));
          expect(TokenManager.generateToken).not.toHaveBeenCalled();
        });
      });

      it('opens the hinted workspace the directory does not list when the password opens it', async () => {
        await withTenantScan(async () => {
          passwords['tenant_team-ws'] = 'personal-pass';

          const res = await login({ email: 'person@team.test', password: 'personal-pass', workspace: 'team-ws' });

          expect(res.statusCode).toBe(200);
          expect(TokenManager.generateToken).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't-team' }));
        });
      });

      it('still opens the only workspace the password opens when every workspace was read', async () => {
        await withTenantScan(async () => {
          const res = await login({ email: 'person@team.test', password: 'personal-pass' });

          expect(res.statusCode).toBe(200);
          expect(TokenManager.generateToken).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't-personal' }));
        });
      });
    });

    it('looks up the hinted workspace by its slug even without the legacy scan, when the directory does not list it', async () => {
      await withTenantScan(async () => {
        db.listTenantsForUser.mockResolvedValue([entry(personal)]);

        const wrong = await login({ email: 'person@team.test', password: 'personal-pass', workspace: 'team-ws' });
        expect(wrong.statusCode).toBe(409);
        expect(parseJsonBody<Choice>(wrong.body).workspaces).toEqual([{ slug: 'personal-ws', name: 'Personal' }]);

        const right = await login({ email: 'person@team.test', password: 'team-pass', workspace: 'team-ws' });
        expect(right.statusCode).toBe(200);
        expect(TokenManager.generateToken).toHaveBeenCalledTimes(1);
        expect(TokenManager.generateToken).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't-team' }));
        expect(db.listTenants).not.toHaveBeenCalled();
      }, 'false');
    });

    describe('a workspace that could not be read', () => {
      it('asks instead of opening the only other match when the account lookup of a listed workspace fails', async () => {
        const lookup = db.findUserByEmail.getMockImplementation()!;
        db.findUserByEmail.mockImplementation(async (email: string) => {
          if (bound === 'tenant_team-ws') throw new Error('tenant database unavailable');
          return lookup(email);
        });

        const res = await login({ email: 'person@team.test', password: 'personal-pass' });

        expect(res.statusCode).toBe(409);
        expect(parseJsonBody<Choice>(res.body).workspaces).toEqual([{ slug: 'personal-ws', name: 'Personal' }]);
        expect(TokenManager.generateToken).not.toHaveBeenCalled();
      });

      it('asks when the tenant record of a listed workspace cannot be read', async () => {
        db.findTenantById.mockImplementation(async (id: string) => {
          if (id === 't-team') throw new Error('main database timeout');
          return tenants.find((t) => t._id === id) ?? null;
        });

        const res = await login({ email: 'person@team.test', password: 'personal-pass' });

        expect(res.statusCode).toBe(409);
        expect(TokenManager.generateToken).not.toHaveBeenCalled();
      });

      it('asks when a workspace of the legacy scan cannot be read', async () => {
        await withTenantScan(async () => {
          db.listTenantsForUser.mockResolvedValue([entry(personal)]);
          db.listTenants.mockResolvedValue([personal, team]);
          const lookup = db.findUserByEmail.getMockImplementation()!;
          db.findUserByEmail.mockImplementation(async (email: string) => {
            if (bound === 'tenant_team-ws') throw new Error('tenant database unavailable');
            return lookup(email);
          });

          const res = await login({ email: 'person@team.test', password: 'personal-pass' });

          expect(res.statusCode).toBe(409);
          expect(TokenManager.generateToken).not.toHaveBeenCalled();
        });
      });

      it('still opens the hinted workspace when the password opens it, whatever another workspace answered', async () => {
        const lookup = db.findUserByEmail.getMockImplementation()!;
        db.findUserByEmail.mockImplementation(async (email: string) => {
          if (bound === 'tenant_personal-ws') throw new Error('tenant database unavailable');
          return lookup(email);
        });

        const res = await login({ email: 'person@team.test', password: 'team-pass', workspace: 'team-ws' });

        expect(res.statusCode).toBe(200);
        expect(TokenManager.generateToken).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't-team' }));
      });
    });
  });

  describe('sign-in outcome logs', () => {
    const outcomes = () => logs.calls.map((c) => ({ message: c.message, ...(c.meta as Record<string, unknown>) }));

    it('logs a finished sign-in with its outcome code, the workspace and the account ids, never the email or the password', async () => {
      const res = await login({ email: 'admin@acme.com', password: 'password123', slug: 'acme-corp' });

      expect(res.statusCode).toBe(200);
      expect(outcomes()).toContainEqual({
        message: 'Sign-in finished', outcome: 'signed_in', method: 'password', via: 'slug', tenantId: 'tenant-1', userId: 'user-1',
      });
      expect(JSON.stringify(logs.calls)).not.toMatch(/admin@acme\.com|password123|acme-corp|mock-jwt-token/);
    });

    it('logs a refused sign-in and a workspace choice with their outcome codes', async () => {
      db.listTenantsForUser.mockResolvedValue([]);
      db.listTenants.mockResolvedValue([]);
      (bcrypt.compare as ReturnType<typeof vi.fn>).mockResolvedValue(false);
      await login({ email: 'admin@acme.com', password: 'wrong-password' });
      expect(outcomes()).toContainEqual(expect.objectContaining({ message: 'Sign-in refused', outcome: 'invalid_credentials', method: 'password' }));

      const beta = { ...mockTenant, _id: 'tenant-2', slug: 'beta', dbName: 'tenant_beta', companyName: 'Beta' };
      db.listTenantsForUser.mockResolvedValue([
        { tenantId: 'tenant-1', tenantSlug: 'acme-corp', tenantDbName: 'tenant_acme-corp', tenantCompanyName: 'Acme Corp', email: 'admin@acme.com' },
        { tenantId: 'tenant-2', tenantSlug: 'beta', tenantDbName: 'tenant_beta', tenantCompanyName: 'Beta', email: 'admin@acme.com' },
      ]);
      db.findTenantById.mockImplementation(async (id: string) => (id === 'tenant-2' ? beta : mockTenant));
      (bcrypt.compare as ReturnType<typeof vi.fn>).mockResolvedValue(true);
      const res = await login({ email: 'admin@acme.com', password: 'password123' });
      expect(res.statusCode).toBe(409);
      expect(outcomes()).toContainEqual({ message: 'Sign-in needs a workspace choice', outcome: 'workspace_choice_required', method: 'password', workspaces: 2 });
      expect(JSON.stringify(logs.calls)).not.toMatch(/admin@acme\.com|password123|wrong-password|acme-corp|"beta"/);
    });
  });

  describe('error handling', () => {
    it('returns 500 on unexpected database error', async () => {
      (getDatabase as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('DB crash'));
      const res = await login({
        email: 'admin@acme.com',
        password: 'password123',
        slug: 'acme-corp',
      });
      expect(res.statusCode).toBe(500);
      const body = parseJsonBody<{ error: string }>(res.body);
      expect(body.error).toBe('Internal server error');
    });
  });
});
