/**
 * The shared OAuth client (`@/lib/oauth`): PKCE S256, the sealed state, the expiry of a token answer (`expires_in`,
 * else the JWT's own `exp`: Salesforce's JWT-based tokens carry no `expires_in`), refusals without secrets, and the
 * single-flight renewal lease. The authorization server is a fake `safeFetch`; every value is obviously fake.
 */
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  list: [] as { url: string; init: RequestInit; options: Record<string, unknown> }[],
  answer: null as null | ((url: string, init: RequestInit) => Response),
}));
vi.mock('@/lib/security/outboundFetch', () => ({
  safeFetch: async (url: string, init: RequestInit = {}, options: Record<string, unknown> = {}) => {
    calls.list.push({ url, init, options });
    if (!calls.answer) throw new Error('no answer');
    return calls.answer(url, init);
  },
}));

import {
  decodeJwtClaims,
  exchangeAuthorizationCode,
  grantRejected,
  jwtExpiry,
  OAuthTokenError,
  openOAuthState,
  pkceChallengeOf,
  pkcePair,
  refreshAccessToken,
  renewUnderLease,
  requestClientCredentialsToken,
  revokeOAuthToken,
  sealOAuthState,
  tokenRequestParts,
  type RenewalStore,
} from '@/lib/oauth';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const jwt = (claims: Record<string, unknown>) =>
  `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig-fake`;
const fields = (i = -1) => Object.fromEntries(new URLSearchParams(String(calls.list.at(i)!.init.body)));
const headers = (i = -1) => calls.list.at(i)!.init.headers as Record<string, string>;
const OPTS = { name: 'Acme' };
const CLIENT = { clientId: 'client-id-fake', clientSecret: 'client-secret-fake-0001' };

beforeEach(() => {
  calls.list = [];
  calls.answer = () => json({ access_token: 'access-token-fake-0001', token_type: 'Bearer', expires_in: 3600 });
});

describe('PKCE', () => {
  it('is S256: the challenge is the base64url SHA-256 of a 43-character verifier, fresh every time', () => {
    const a = pkcePair();
    const b = pkcePair();
    expect(a.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.challenge).toBe(createHash('sha256').update(a.verifier).digest('base64url'));
    expect(pkceChallengeOf(a.verifier)).toBe(a.challenge);
    expect(a.verifier).not.toBe(b.verifier);
  });
});

describe('the sealed state', () => {
  it('opens to what was sealed within the TTL, and to null once expired, changed or foreign', () => {
    const now = 1_700_000_000_000;
    const sealed = sealOAuthState({ purpose: 'test', userId: 'u1' }, now, 60_000);
    expect(openOAuthState<{ purpose: string; userId: string }>(sealed, now + 59_000)).toMatchObject({ purpose: 'test', userId: 'u1' });
    expect(openOAuthState(sealed, now + 61_000)).toBeNull();
    const flipped = `${sealed.slice(0, 10)}${sealed[10] === 'A' ? 'B' : 'A'}${sealed.slice(11)}`;
    expect(openOAuthState(flipped, now)).toBeNull();
    expect(openOAuthState('not-a-state', now)).toBeNull();
    expect(openOAuthState(undefined, now)).toBeNull();
    expect(openOAuthState('x'.repeat(5000), now)).toBeNull();
  });
});

describe('the end of a token', () => {
  it('reads a JWT exp and ignores one that is past, too close or absurdly far', () => {
    const now = 1_700_000_000_000;
    expect(jwtExpiry(jwt({ exp: now / 1000 + 3600 }), now)?.getTime()).toBe(now + 3_600_000);
    expect(jwtExpiry(jwt({ exp: now / 1000 - 10 }), now)).toBeUndefined();
    expect(jwtExpiry(jwt({ exp: now / 1000 + 30 }), now)).toBeUndefined();
    expect(jwtExpiry(jwt({ exp: now / 1000 + 5 * 365 * 86400 }), now)).toBeUndefined();
    expect(jwtExpiry('opaque-token-fake', now)).toBeUndefined();
    expect(decodeJwtClaims('a.b')).toBeNull();
  });

  it('comes from expires_in first, then from the JWT exp when expires_in is missing (Salesforce)', async () => {
    const exp = Math.floor(Date.now() / 1000) + 7200;
    calls.answer = () => json({ access_token: jwt({ exp }), refresh_token: 'refresh-token-fake-1', instance_url: 'https://acme.my.salesforce.example', signature: 'sig-fake' });
    const tokens = await refreshAccessToken('https://login.example/token', CLIENT, { refreshToken: 'refresh-token-fake-0' }, {}, OPTS);
    expect(tokens.expirySource).toBe('jwt');
    expect(tokens.expiresAt?.getTime()).toBe(exp * 1000);
    expect(tokens.refreshToken).toBe('refresh-token-fake-1');
    // Non-secret fields are kept for display; the signature and the tokens are not.
    expect(tokens.extra).toEqual({ instance_url: 'https://acme.my.salesforce.example' });

    calls.answer = () => json({ access_token: jwt({ exp }), expires_in: 600 });
    const withExpiresIn = await refreshAccessToken('https://login.example/token', CLIENT, { refreshToken: 'refresh-token-fake-0' }, {}, OPTS);
    expect(withExpiresIn.expirySource).toBe('expires_in');

    calls.answer = () => json({ access_token: 'opaque-access-token-fake' });
    const unknown = await refreshAccessToken('https://login.example/token', CLIENT, { refreshToken: 'refresh-token-fake-0' }, {}, OPTS);
    expect(unknown.expiresAt).toBeUndefined();
  });
});

describe('token requests', () => {
  it('sends the code, the PKCE verifier, the redirect URI and the resource indicator, and follows no redirect', async () => {
    await exchangeAuthorizationCode('https://login.example/token', CLIENT, {
      code: 'code-fake-0001', redirectUri: 'https://console.example/api/mcp/oauth/callback', verifier: 'verifier-fake-0001', resource: 'https://mcp.example/mcp',
    }, {}, OPTS);
    expect(fields()).toEqual({
      grant_type: 'authorization_code', code: 'code-fake-0001', redirect_uri: 'https://console.example/api/mcp/oauth/callback',
      code_verifier: 'verifier-fake-0001', resource: 'https://mcp.example/mcp', client_id: 'client-id-fake', client_secret: 'client-secret-fake-0001',
    });
    expect(calls.list.at(-1)!.options.followRedirects).toBe(false);
  });

  it('authenticates a public client with its id only, and a basic client with HTTP Basic', () => {
    expect(new URLSearchParams(tokenRequestParts({ grant_type: 'x' }, { clientId: 'pub' }).body).get('client_id')).toBe('pub');
    const basic = tokenRequestParts({ grant_type: 'x' }, CLIENT, { clientAuth: 'basic' });
    expect(basic.headers.Authorization).toMatch(/^Basic /);
    expect(new URLSearchParams(basic.body).get('client_secret')).toBeNull();
  });

  it('asks for a client_credentials token with the scope', async () => {
    await requestClientCredentialsToken('https://login.example/token', CLIENT, { scope: 'read write' }, { clientAuth: 'basic' }, OPTS);
    expect(fields()).toEqual({ grant_type: 'client_credentials', scope: 'read write' });
    expect(headers().Authorization).toMatch(/^Basic /);
  });

  it('tells a refusal (with the code, no secrets) from an outage', async () => {
    calls.answer = () => json({ error: 'invalid_grant', error_description: 'expired refresh-token-fake-0 for client-secret-fake-0001' }, 400);
    const refused = await refreshAccessToken('https://login.example/token', CLIENT, { refreshToken: 'refresh-token-fake-0' }, {}, OPTS).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(OAuthTokenError);
    expect((refused as OAuthTokenError).kind).toBe('refused');
    expect((refused as OAuthTokenError).reason).toBe('invalid_grant');
    expect((refused as OAuthTokenError).description).not.toMatch(/refresh-token-fake-0|client-secret-fake-0001/);
    expect(grantRejected(refused)).toBe(true);

    calls.answer = () => json({ error: 'temporarily_unavailable' }, 503);
    const down = await refreshAccessToken('https://login.example/token', CLIENT, { refreshToken: 'refresh-token-fake-0' }, {}, OPTS).catch((e: unknown) => e);
    expect((down as OAuthTokenError).kind).toBe('unavailable');
    expect(grantRejected(down)).toBe(false);

    calls.answer = null;
    const unreachable = await refreshAccessToken('https://login.example/token', CLIENT, { refreshToken: 'refresh-token-fake-0' }, {}, OPTS).catch((e: unknown) => e);
    expect((unreachable as OAuthTokenError).kind).toBe('unavailable');
  });

  it('revokes with the token in the body (RFC 7009) and never throws', async () => {
    calls.answer = () => new Response(null, { status: 200 });
    expect(await revokeOAuthToken('https://login.example/revoke', CLIENT, 'refresh-token-fake-0', { tokenTypeHint: 'refresh_token' }, {})).toBe(true);
    expect(fields()).toEqual({ token: 'refresh-token-fake-0', token_type_hint: 'refresh_token' });
    expect(calls.list.at(-1)!.url).not.toContain('refresh-token-fake-0');
    calls.answer = null;
    expect(await revokeOAuthToken('https://login.example/revoke', { clientId: 'pub' }, 'tok-fake-000', {}, {})).toBe(false);
  });
});

describe('the renewal lease', () => {
  function store(initial: { value: string | null; held?: boolean }) {
    const state = { value: initial.value, holder: initial.held ? 'other' : null as string | null, releases: 0 };
    const s: RenewalStore<string> = {
      claim: async (owner) => {
        if (state.holder) return false;
        state.holder = owner;
        return true;
      },
      read: async () => state.value,
      release: async (owner) => {
        if (state.holder === owner) state.holder = null;
        state.releases += 1;
      },
    };
    return { s, state };
  }
  const noSleep = { sleep: async () => undefined };

  it('renews once under the lease and frees it', async () => {
    const { s, state } = store({ value: 'old' });
    const out = await renewUnderLease(s, (v) => v !== 'old', async () => { state.value = 'new'; return 'new'; }, noSleep);
    expect(out).toEqual({ kind: 'renewed', value: 'new' });
    expect(state.holder).toBeNull();
  });

  it('reuses what another node stored before this one got the lease', async () => {
    const { s } = store({ value: 'renewed-elsewhere' });
    const renew = vi.fn();
    const out = await renewUnderLease(s, (v) => v !== 'old', renew, noSleep);
    expect(out).toEqual({ kind: 'reused', value: 'renewed-elsewhere' });
    expect(renew).not.toHaveBeenCalled();
  });

  it('waits for the holder and uses its result, or nothing', async () => {
    const held = store({ value: 'old', held: true });
    held.state.value = 'fresh';
    expect(await renewUnderLease(held.s, (v) => v !== 'old', vi.fn(), noSleep)).toEqual({ kind: 'busy', value: 'fresh' });
    const stuck = store({ value: 'old', held: true });
    expect(await renewUnderLease(stuck.s, (v) => v !== 'old', vi.fn(), noSleep)).toEqual({ kind: 'busy', value: null });
  });

  it('frees the lease when the renewal fails', async () => {
    const { s, state } = store({ value: 'old' });
    await expect(renewUnderLease(s, () => false, async () => { throw new Error('refused'); }, noSleep)).rejects.toThrow('refused');
    expect(state.holder).toBeNull();
  });
});
