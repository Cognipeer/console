/**
 * Session tokens are signed HS256 with the deployment secret and verified the same way. The other tokens
 * signed with that secret (password reset, invitation, SSO state) carry a `purpose` claim and are not
 * sessions; a token signed with another algorithm is not accepted either. Tokens signed the way the
 * server signs them today keep verifying.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SignJWT, UnsecuredJWT } from 'jose';
import { getConfigSource, setConfigSource } from '@/lib/core/config';
import { TokenManager } from '@/lib/license/token-manager';
import { createInvitationUrl } from '@/lib/services/auth/invitation';
import type { LicenseType } from '@/lib/license/license-manager';

const originalSource = getConfigSource();
const SECRET = 'verify-test-secret-0123456789abcdef0123456789';

beforeEach(() => {
  setConfigSource({ name: 'test', get: (key) => (key === 'JWT_SECRET' ? SECRET : process.env[key]) });
});
afterEach(() => {
  setConfigSource(originalSource);
});

const SESSION_CLAIMS = {
  userId: 'user-1',
  email: 'a@b.com',
  tenantId: 'tenant-1',
  tenantSlug: 'acme',
  tenantDbName: 'tenant_acme',
  role: 'user' as const,
  licenseId: 'lic-1',
  licenseType: 'community' as LicenseType,
  features: [],
};

const key = (secret = SECRET) => new TextEncoder().encode(secret);

/** A token the way the server signs one: the raw secret, the algorithm in the header, an expiry. */
function sign(alg: string, claims: Record<string, unknown>, secret = SECRET) {
  return new SignJWT(claims).setProtectedHeader({ alg }).setIssuedAt().setExpirationTime('1h').sign(key(secret));
}

describe('TokenManager.verifyToken', () => {
  it('verifies a session token the server issues', async () => {
    const token = await TokenManager.generateToken(SESSION_CLAIMS);

    expect(await TokenManager.verifyToken(token)).toMatchObject({ userId: 'user-1', tenantSlug: 'acme', role: 'user' });
  });

  it('verifies a session token signed HS256 with the secret, as one issued before now was', async () => {
    const token = await sign('HS256', SESSION_CLAIMS);

    expect(await TokenManager.verifyToken(token)).toMatchObject({ userId: 'user-1', tenantDbName: 'tenant_acme' });
  });

  it('refreshes a session into one that verifies', async () => {
    const refreshed = await TokenManager.refreshToken(await TokenManager.generateToken(SESSION_CLAIMS));

    expect(refreshed).toBeTruthy();
    expect(await TokenManager.verifyToken(refreshed!)).toMatchObject({ userId: 'user-1' });
  });

  it.each(['HS384', 'HS512'])('refuses a token signed %s with the same secret', async (alg) => {
    expect(await TokenManager.verifyToken(await sign(alg, SESSION_CLAIMS))).toBeNull();
  });

  it('refuses an unsigned token', async () => {
    const token = new UnsecuredJWT(SESSION_CLAIMS).setIssuedAt().setExpirationTime('1h').encode();

    expect(await TokenManager.verifyToken(token)).toBeNull();
  });

  it('refuses a token signed with another secret, and garbage', async () => {
    expect(await TokenManager.verifyToken(await sign('HS256', SESSION_CLAIMS, 'another-secret-0123456789abcdef0123456789'))).toBeNull();
    expect(await TokenManager.verifyToken('not-a-token')).toBeNull();
  });

  describe('a token minted for another purpose is not a session', () => {
    // Even with every claim a session has: only the `purpose` tells them apart.
    it.each(['password-reset', 'user-invitation', 'sso-state', 'anything-else'])('refuses purpose %s', async (purpose) => {
      const token = await sign('HS256', { ...SESSION_CLAIMS, purpose });

      expect(await TokenManager.verifyToken(token)).toBeNull();
      expect(await TokenManager.hasFeature(token, 'LLM_CHAT')).toBe(false);
      expect(await TokenManager.refreshToken(token)).toBeNull();
    });

    it('refuses the invitation token the server mails', async () => {
      const url = await createInvitationUrl({ _id: 'user-1', email: 'a@b.com' }, 'acme');
      const token = new URL(url).searchParams.get('token')!;

      expect(await TokenManager.verifyToken(token)).toBeNull();
    });

    it('refuses a reset-shaped token as well', async () => {
      const token = await sign('HS256', { email: 'a@b.com', purpose: 'password-reset', slug: 'acme', sub: 'user-1' });

      expect(await TokenManager.verifyToken(token)).toBeNull();
    });
  });
});
