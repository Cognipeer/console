/**
 * The reset-password route accepts the tokens the server mints for it (a reset link, an invitation) and
 * nothing else signed with the same secret: not a token signed with another algorithm, not a session, not a
 * token minted for another purpose.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { SignJWT } from 'jose';
import { createMockDb } from '../helpers/db.mock';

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
vi.mock('@/lib/email/mailer', () => ({ sendEmail: vi.fn().mockResolvedValue(true) }));
vi.mock('bcryptjs', () => ({
  default: { hash: vi.fn().mockResolvedValue('$new-hash'), compare: vi.fn() },
  hash: vi.fn().mockResolvedValue('$new-hash'),
  compare: vi.fn(),
}));
vi.mock('@/lib/services/auth/rateLimiter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/auth/rateLimiter')>();
  return { ...actual, checkRateLimit: vi.fn().mockReturnValue({ allowed: true }) };
});

import { getConfig } from '@/lib/core/config';
import { getDatabase } from '@/lib/database';
import { sendEmail } from '@/lib/email/mailer';
import { TokenManager } from '@/lib/license/token-manager';
import { authApiPlugin } from '@/server/api/plugins/auth';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';

const tenant = { _id: 'tenant-1', companyName: 'Acme', slug: 'acme-corp', dbName: 'tenant_acme-corp', licenseType: 'FREE' };
const user = {
  _id: 'user-1',
  email: 'jane@acme.com',
  name: 'Jane',
  role: 'user' as const,
  tenantId: tenant._id,
  password: '$2a$12$hash',
  licenseId: 'FREE',
  features: [],
};

function signed(alg: string, claims: Record<string, unknown>) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg })
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + 3600)
    .sign(new TextEncoder().encode(getConfig().auth.jwtSecret));
}
const resetClaims = { email: user.email, purpose: 'password-reset', slug: tenant.slug, sub: user._id };

describe('POST /api/auth/reset-password: which tokens open it', () => {
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
  let db: ReturnType<typeof createMockDb>;

  beforeEach(async () => {
    vi.clearAllMocks();
    db = createMockDb();
    (getDatabase as Mock).mockResolvedValue(db);
    db.findTenantBySlug.mockResolvedValue(tenant as never);
    db.findUserById.mockResolvedValue(user as never);
    db.updateUser.mockResolvedValue(user as never);
    app = await createFastifyApiTestApp(authApiPlugin);
  });
  afterEach(async () => {
    await app.close();
  });

  const reset = (token: string) =>
    app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ token, newPassword: 'Str0ng!Passw0rd#2026' }),
    });

  it('accepts a reset token signed HS256, and the link the forgot-password route mails', async () => {
    expect((await reset(await signed('HS256', resetClaims))).statusCode).toBe(200);

    db.listTenantsForUser.mockResolvedValue([
      { email: user.email, tenantId: tenant._id, tenantSlug: tenant.slug, tenantDbName: tenant.dbName, tenantCompanyName: tenant.companyName },
    ]);
    db.findTenantById.mockResolvedValue(tenant as never);
    db.findUserByEmail.mockResolvedValue(user as never);
    await app.inject({
      method: 'POST',
      url: '/api/auth/forgot-password',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ email: user.email }),
    });
    const { organizations } = (sendEmail as Mock).mock.calls[0][2] as { organizations: Array<{ resetUrl: string }> };
    const mailed = new URL(organizations[0].resetUrl).searchParams.get('token')!;
    db.updateUser.mockClear();

    expect((await reset(mailed)).statusCode).toBe(200);
    expect(db.updateUser).toHaveBeenCalled();
  });

  it.each(['HS384', 'HS512'])('refuses a reset token signed %s', async (alg) => {
    const res = await reset(await signed(alg, resetClaims));

    expect(res.statusCode).toBe(400);
    expect(parseJsonBody<{ error: string }>(res.body).error).toBe('Invalid or expired reset token');
    expect(db.updateUser).not.toHaveBeenCalled();
  });

  it('refuses a session token', async () => {
    const session = await TokenManager.generateToken({
      userId: user._id,
      email: user.email,
      tenantId: tenant._id,
      tenantSlug: tenant.slug,
      tenantDbName: tenant.dbName,
      role: 'owner',
      licenseId: 'FREE',
      licenseType: 'FREE',
      features: [],
    });

    const res = await reset(session);

    expect(res.statusCode).toBe(400);
    expect(db.updateUser).not.toHaveBeenCalled();
  });

  it('refuses a token minted for another purpose, even one that names an account', async () => {
    for (const purpose of ['sso-state', 'something-else']) {
      const res = await reset(await signed('HS256', { ...resetClaims, purpose }));
      expect(res.statusCode).toBe(400);
    }
    expect(db.updateUser).not.toHaveBeenCalled();
  });
});
