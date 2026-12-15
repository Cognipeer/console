/**
 * The rules of workspace OAuth apps that need no database: host patterns and where a token may go, scope ceilings,
 * secrets sealed to where they belong, the provider templates, the sign-in state and the use checks.
 */
import { describe, expect, it } from 'vitest';
import type { IOAuthApp } from '@/lib/database';
import { sealOAuthState } from '@/lib/oauth';
import { decryptObjectBound, encryptObjectBound } from '@/lib/utils/crypto';
import {
  appWarnings,
  assertAppAllows,
  endpointsOf,
  hostMatches,
  hostsWithin,
  isOAuthUseError,
  normalizeHostPattern,
  openOAuthConnectState,
  providerOf,
  providerViews,
  scopesAllowed,
  scopesCover,
  scopesOutside,
  tokenMayGoTo,
  cleanScopes,
  unionScopes,
} from '@/lib/services/oauth';
import { clientFingerprintOf, looksMasked, newClientRevision, openAppSecret, openCredential, sealAppSecret, sealCredential, secretHint } from '@/lib/services/oauth/seal';
import { tokenStyleOf } from '@/lib/services/oauth/credential';

const baseApp = (over: Partial<IOAuthApp> = {}): IOAuthApp => ({
  _id: 'app-1',
  tenantId: 't1',
  key: 'google',
  name: 'Google',
  provider: 'google',
  registration: 'manual',
  status: 'active',
  grants: ['authorization_code'],
  clientId: 'client-1',
  clientAuth: 'client_secret_post',
  pkce: true,
  allowedScopes: ['openid', 'email'],
  allowedHosts: ['*.googleapis.com'],
  usage: { consumers: ['mcp', 'connector'], projects: 'all' },
  clientFingerprint: 'fp',
  clientRevision: 'rev',
  revision: 'r1',
  createdBy: 'u1',
  ...over,
});

describe('host patterns', () => {
  it('normalizes host names and one-label wildcards, and refuses everything else', () => {
    expect(normalizeHostPattern(' API.Example.com. ')).toBe('api.example.com');
    expect(normalizeHostPattern('*.example.com')).toBe('*.example.com');
    for (const bad of ['*', '*.com', 'com', '10.0.0.1', '1.2.3.4', 'a..b', 'https://x.example.com', 'x.example.com:443', '*.*.example.com', '-a.example.com', '', 42, null]) {
      expect(normalizeHostPattern(bad), String(bad)).toBeNull();
    }
    // Loopback only outside production (the tests run as `test`).
    expect(normalizeHostPattern('localhost')).toBe('localhost');
  });

  it('matches a wildcard for exactly one label', () => {
    expect(hostMatches('*.example.com', 'a.example.com')).toBe(true);
    expect(hostMatches('*.example.com', 'example.com')).toBe(false);
    expect(hostMatches('*.example.com', 'a.b.example.com')).toBe(false);
    expect(hostMatches('*.example.com', 'evilexample.com')).toBe(false);
    expect(hostMatches('api.example.com', 'api.example.com')).toBe(true);
    expect(hostMatches('api.example.com', 'api.example.com.evil.test')).toBe(false);
  });

  it('sends a token only over https to an allowed host, with no credentials in the address', () => {
    const hosts = ['*.googleapis.com', 'graph.example.com'];
    expect(tokenMayGoTo(hosts, 'https://www.googleapis.com/drive/v3/files')).toBe(true);
    expect(tokenMayGoTo(hosts, 'https://graph.example.com/v1.0/me')).toBe(true);
    expect(tokenMayGoTo(hosts, 'http://graph.example.com/v1.0/me')).toBe(false);
    expect(tokenMayGoTo(hosts, 'https://user:pass@graph.example.com/')).toBe(false);
    expect(tokenMayGoTo(hosts, 'https://evil.test/?next=graph.example.com')).toBe(false);
    expect(tokenMayGoTo(hosts, 'not a url')).toBe(false);
    expect(tokenMayGoTo(['127.0.0.1'], 'http://127.0.0.1:4010/mcp')).toBe(true);
  });

  it('tells a narrowing from a widening', () => {
    expect(hostsWithin(['a.example.com'], ['a.example.com', 'b.example.com'])).toBe(true);
    expect(hostsWithin(['c.example.com'], ['a.example.com'])).toBe(false);
  });
});

describe('scopes', () => {
  it('cleans lists and strings, refusing what is not a scope token', () => {
    expect(cleanScopes('openid email,  profile openid')).toEqual(['openid', 'email', 'profile']);
    expect(cleanScopes(['a', ' b '])).toEqual(['a', 'b']);
    expect(cleanScopes(['bad scope"'])).toBeNull();
    expect(cleanScopes(['ok', 3])).toBeNull();
    expect(cleanScopes({})).toBeNull();
  });

  it('checks a ceiling (null: any), what was granted, and joins lists', () => {
    expect(scopesAllowed(null, ['anything'])).toBe(true);
    expect(scopesAllowed(['a'], ['a', 'offline_access'], ['offline_access'])).toBe(true);
    expect(scopesAllowed(['a'], ['b'])).toBe(false);
    expect(scopesOutside(['a'], ['a', 'b', 'c'])).toEqual(['b', 'c']);
    expect(scopesCover(['a', 'b'], ['a'])).toBe(true);
    expect(scopesCover(['a'], ['b'])).toBe(false);
    expect(scopesCover(undefined, [])).toBe(true);
    expect(unionScopes(['a', 'b'], ['b', 'c'])).toEqual(['a', 'b', 'c']);
  });
});

describe('sealed secrets', () => {
  it('opens a bound value only with the same binding', () => {
    const sealed = encryptObjectBound({ v: 'secret-value' }, 'binding-a');
    expect(sealed.startsWith('b1.')).toBe(true);
    expect(sealed).not.toContain('secret-value');
    expect(decryptObjectBound<{ v: string }>(sealed, 'binding-a').v).toBe('secret-value');
    expect(() => decryptObjectBound(sealed, 'binding-b')).toThrow();
    expect(() => encryptObjectBound({}, '')).toThrow();
  });

  it('opens an app secret only for the app and client it was entered for', () => {
    const app = baseApp();
    app.clientRevision = newClientRevision();
    app.sealedSecret = sealAppSecret(app, { clientSecret: 'the-client-secret-1234' });
    expect(openAppSecret(app)?.clientSecret).toBe('the-client-secret-1234');
    // Another client gets another revision: the stored secret does not follow it.
    expect(openAppSecret({ ...app, clientRevision: newClientRevision() })).toBeNull();
    expect(openAppSecret({ ...app, key: 'other-key' })).toBeNull();
    expect(openAppSecret({ ...app, tenantId: 't2' })).toBeNull();
  });

  it('fingerprints which client signs in where, and never gives a revision twice', () => {
    const app = baseApp();
    const fingerprint = clientFingerprintOf(app);
    // Another client id, or another directory, is another client; the name, scopes and hosts are not part of it.
    expect(clientFingerprintOf({ ...app, clientId: 'client-2' })).not.toBe(fingerprint);
    expect(clientFingerprintOf({ ...app, providerSettings: { directory: 'x' } })).not.toBe(fingerprint);
    const renamed: IOAuthApp = { ...app, name: 'Renamed', allowedScopes: ['x'], allowedHosts: ['x.example.com'] };
    expect(clientFingerprintOf(renamed)).toBe(fingerprint);
    expect(new Set(Array.from({ length: 50 }, () => newClientRevision())).size).toBe(50);
  });

  it('opens connection tokens only for the same app, owner, account and client', () => {
    const key = { tenantId: 't1', appId: 'a1', ownerType: 'tenant' as const, ownerId: 't1', accountKey: 'default', clientRevision: 'rev' };
    const credential = sealCredential(key, { accessToken: 'access-token-value', refreshToken: 'refresh-token-value' });
    expect(openCredential({ ...key, credential })?.refreshToken).toBe('refresh-token-value');
    expect(openCredential({ ...key, ownerId: 't2', credential })).toBeNull();
    expect(openCredential({ ...key, clientRevision: 'rev-2', credential })).toBeNull();
    expect(openCredential({ ...key, appId: 'a2', credential })).toBeNull();
  });

  it('hints and masks', () => {
    expect(secretHint('abcdefghijklmnop')).toBe('…mnop');
    expect(secretHint('short')).toBe('…');
    expect(looksMasked('…mnop')).toBe(true);
    expect(looksMasked('••••')).toBe(true);
    expect(looksMasked('real-secret')).toBe(false);
  });

  it('warns about a missing, unreadable or ending secret', () => {
    const app = baseApp();
    expect(appWarnings(app)).toEqual(['secret_missing']);
    expect(appWarnings({ ...app, sealedSecret: 'b1.garbage' })).toEqual(['secret_unreadable']);
    const now = Date.now();
    expect(appWarnings({ ...app, clientAuth: 'none', secretExpiresAt: new Date(now + 5 * 86_400_000) }, now)).toEqual(['secret_expiring']);
    expect(appWarnings({ ...app, clientAuth: 'none', secretExpiresAt: new Date(now - 1000) }, now)).toEqual(['secret_expired']);
  });
});

describe('provider templates', () => {
  it('fixes a known provider\'s endpoints and hosts', () => {
    expect(endpointsOf(baseApp()).token).toBe('https://oauth2.googleapis.com/token');
    const ms = baseApp({ provider: 'microsoft', providerSettings: { directory: 'contoso.example' } });
    expect(endpointsOf(ms).authorization).toBe('https://login.microsoftonline.com/contoso.example/oauth2/v2.0/authorize');
    const ghe = baseApp({ provider: 'github', providerSettings: { baseUrl: 'https://git.acme.example' } });
    expect(endpointsOf(ghe).token).toBe('https://git.acme.example/login/oauth/access_token');
    expect(endpointsOf(ghe).revocation).toBe('https://git.acme.example/api/v3/applications/{clientId}/token');
    expect(providerOf(ghe).hosts(ghe.providerSettings)).toEqual(['git.acme.example']);
    expect(providerOf(baseApp({ provider: 'github' })).hosts(undefined)).toEqual(['api.github.com', 'api.githubcopilot.com']);
    // A generic app signs in with its own endpoints only.
    const generic = baseApp({ provider: 'generic', endpoints: { token: 'https://auth.example.com/token', authorization: 'https://auth.example.com/authorize' } });
    expect(endpointsOf(generic)).toEqual({ token: 'https://auth.example.com/token', authorization: 'https://auth.example.com/authorize' });
  });

  it('shows the templates without functions', () => {
    const views = providerViews();
    expect(views.map((v) => v.id)).toEqual([
      'google', 'microsoft', 'atlassian', 'github', 'salesforce', 'notion', 'asana', 'monday', 'calendly', 'bitbucket', 'generic',
    ]);
    expect(JSON.parse(JSON.stringify(views))).toEqual(views);
    expect(views.find((v) => v.id === 'microsoft')?.alwaysScopes).toEqual(['offline_access']);
  });

  it("calls a vendor's token endpoint as the vendor documents it", () => {
    // Notion: HTTP Basic, a JSON body and its API version header; the app cannot choose otherwise.
    expect(tokenStyleOf(baseApp({ provider: 'notion', clientAuth: 'client_secret_basic' })))
      .toEqual({ clientAuth: 'basic', body: 'json', headers: { 'Notion-Version': expect.any(String) } });
    expect(tokenStyleOf(baseApp({ provider: 'bitbucket', clientAuth: 'client_secret_basic' }))).toEqual({ clientAuth: 'basic' });
    expect(tokenStyleOf(baseApp({ provider: 'generic', clientAuth: 'client_secret_post' }))).toEqual({ clientAuth: 'body' });
    expect(providerOf(baseApp({ provider: 'notion' })).authorizeParams).toEqual({ owner: 'user' });
    expect(providerOf(baseApp({ provider: 'asana' })).revocation).toMatchObject({ tokenHint: 'refresh_token', clientAuth: 'body' });
  });
});

describe('the sign-in state', () => {
  const valid = {
    purpose: 'oauth-connect', v: 1, tenantId: 't1', appId: 'a1', clientRevision: 'rev', userId: 'u1',
    ownerType: 'tenant', ownerId: 't1', accountKey: 'default', scopes: ['openid'], nonce: 'n'.repeat(32),
    binding: 'a'.repeat(64), origin: 'settings',
  };

  it('opens a state Console sealed, and refuses one that is incomplete or mixes owners', () => {
    expect(openOAuthConnectState(sealOAuthState(valid))?.appId).toBe('a1');
    expect(openOAuthConnectState('garbage')).toBeNull();
    expect(openOAuthConnectState(sealOAuthState({ ...valid, purpose: 'mcp-oauth' }))).toBeNull();
    expect(openOAuthConnectState(sealOAuthState({ ...valid, binding: 'short' }))).toBeNull();
    expect(openOAuthConnectState(sealOAuthState({ ...valid, nonce: 'x' }))).toBeNull();
    // A person's own connection is started only by that person; a shared one only from Settings.
    expect(openOAuthConnectState(sealOAuthState({ ...valid, ownerType: 'user', ownerId: 'u2', origin: 'account' }))).toBeNull();
    expect(openOAuthConnectState(sealOAuthState({ ...valid, origin: 'account' }))).toBeNull();
    expect(openOAuthConnectState(sealOAuthState({ ...valid, ownerType: 'user', ownerId: 'u1', origin: 'account' }))?.ownerType).toBe('user');
    expect(openOAuthConnectState(sealOAuthState(valid, Date.now() - 20 * 60_000))).toBeNull();
  });
});

describe('what may use a token', () => {
  const use = { consumer: 'mcp' as const, target: 'https://www.googleapis.com/drive/v3', scopes: ['openid'] };

  const refusal = (fn: () => void) => {
    try {
      fn();
    } catch (error) {
      return isOAuthUseError(error) ? error.reason : 'other';
    }
    return null;
  };

  it('checks the app on every use', () => {
    expect(refusal(() => assertAppAllows(baseApp(), use))).toBeNull();
    expect(refusal(() => assertAppAllows(null, use))).toBe('app_missing');
    expect(refusal(() => assertAppAllows(baseApp({ status: 'disabled' }), use))).toBe('app_disabled');
    expect(refusal(() => assertAppAllows(baseApp(), { ...use, consumer: 'personal' }))).toBe('consumer_not_allowed');
    expect(refusal(() => assertAppAllows(baseApp({ usage: { consumers: ['mcp'], projects: ['p1'] } }), { ...use, projectId: 'p2' }))).toBe('project_not_allowed');
    expect(refusal(() => assertAppAllows(baseApp(), { ...use, target: 'https://evil.test/' }))).toBe('host_not_allowed');
    expect(refusal(() => assertAppAllows(baseApp(), { ...use, scopes: ['drive'] }))).toBe('scope_not_allowed');
    expect(refusal(() => assertAppAllows(baseApp({ allowedScopes: null }), { ...use, scopes: ['drive'] }))).toBeNull();
  });
});
