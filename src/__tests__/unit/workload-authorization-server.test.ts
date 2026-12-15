/**
 * The workspace authorization server for workload authorization grants (lib/iam/workloadAuthorizationServer.ts): the
 * trust settings an API token takes, the grant exchange (typ, issuer, keys, audience, pins, single use, resource,
 * scope, the API token behind it), and the access token it issues (signature, workspace, resource, trust still there).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignJWT, exportSPKI, generateKeyPair, type CryptoKey } from 'jose';

const hoisted = vi.hoisted(() => ({
  trusts: [] as unknown[],
  locks: new Set<string>(),
}));

vi.mock('@/lib/iam/workloadTrust', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/iam/workloadTrust')>()),
  listWorkloadTrusts: vi.fn(async () => hoisted.trusts),
}));

vi.mock('@/lib/core/cache', () => ({
  getCache: async () => ({
    acquireLock: async (key: string) => {
      if (hoisted.locks.has(key)) return null;
      hoisted.locks.add(key);
      return 'owner';
    },
  }),
}));

import { getConfigSource, setConfigSource } from '@/lib/core/config';
import type { IApiToken } from '@/lib/database';
import {
  WORKLOAD_GRANT_NOT_ACCEPTED,
  WorkloadAccessTokenError,
  WorkloadTokenError,
  assertWorkloadTrustStillAllows,
  exchangeWorkloadGrant,
  looksLikeWorkloadAccessToken,
  resetWorkloadAuthorizationServerForTests,
  splitTenantQualifiedPath,
  verifyWorkloadAccessToken,
  workloadAudiencePath,
  workloadAuthorizationServerIssuer,
  workloadAuthorizationServerMetadata,
  workloadBearerChallenge,
  workloadProtectedResourceMetadata,
} from '@/lib/iam/workloadAuthorizationServer';
import { JWT_BEARER_GRANT_TYPE, WAG_GRANT_PROFILE, WAG_JWT_TYPE } from '@/lib/iam/workloadGrant';
import {
  areaOfScope,
  parseWorkloadTrustInput,
  workloadScopeAllows,
  workloadSubjectAllowed,
  workloadTrustIsPinned,
  workloadTrustRevision,
  type StoredWorkloadTrust,
  type WorkloadTrustConfig,
} from '@/lib/iam/workloadTrust';

const originalSource = getConfigSource();
const APP = 'https://console.example.com';
const TENANT = '65f0c1d2a3b4c5d6e7f80001';
const OTHER_TENANT = '65f0c1d2a3b4c5d6e7f80002';
const TOKEN_ID = '65f0c1d2a3b4c5d6e7f8aaaa';
const ISSUER = 'https://identity.example.org/agents';
const ORG = 'org-123';
const SUBJECT = `wimse://identity.example.org/org/${ORG}/agent/agent-1`;
const AS_ISSUER = `${APP}/api/public/oauth/${TENANT}`;

let privateKey: CryptoKey;
let otherKey: CryptoKey;
let pem: string;

function trust(overrides: Partial<WorkloadTrustConfig> = {}): StoredWorkloadTrust {
  return {
    tokenId: TOKEN_ID,
    config: {
      enabled: true,
      issuer: ISSUER,
      keys: { source: 'pem', pem },
      algorithms: ['ES256'],
      tenant: ORG,
      subjects: [],
      allowAnyAgent: false,
      scopes: ['mcp:srv', 'agents'],
      accessTokenLifetimeSeconds: 600,
      maxGrantLifetimeSeconds: 900,
      clockSkewSeconds: 60,
      requireSingleUse: true,
      ...overrides,
    },
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    updatedBy: 'admin',
  };
}

let jtiCounter = 0;

async function grant(options: {
  claims?: Record<string, unknown>;
  typ?: string;
  aud?: string | string[];
  key?: CryptoKey;
  lifetime?: number;
  iss?: string;
  sub?: string;
  jti?: string;
} = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT({ tenant: ORG, ...(options.claims ?? {}) })
    .setProtectedHeader({ alg: 'ES256', typ: options.typ ?? WAG_JWT_TYPE })
    .setIssuer(options.iss ?? ISSUER)
    .setSubject(options.sub ?? SUBJECT)
    .setAudience(options.aud ?? AS_ISSUER)
    .setIssuedAt(now)
    .setExpirationTime(now + (options.lifetime ?? 60));
  jwt.setJti(options.jti ?? `jti-${++jtiCounter}`);
  return jwt.sign(options.key ?? privateKey);
}

const apiToken = (overrides: Partial<IApiToken> = {}): IApiToken => ({ _id: TOKEN_ID, tenantId: TENANT, ...overrides } as IApiToken);

function exchange(params: Record<string, unknown>, token: IApiToken | null = apiToken(), record: Record<string, unknown> = {}) {
  return exchangeWorkloadGrant({
    tenantId: TENANT,
    tenantDbName: 'tenant_db',
    params: { grant_type: JWT_BEARER_GRANT_TYPE, ...params },
    deps: { findApiToken: async () => token },
    record,
  });
}

async function refusal(promise: Promise<unknown>): Promise<WorkloadTokenError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(WorkloadTokenError);
    return error as WorkloadTokenError;
  }
  throw new Error('expected a refusal');
}

beforeAll(async () => {
  setConfigSource({
    name: 'test',
    get: (key) => ({ APP_URL: APP, JWT_SECRET: 'workload-authorization-server-test-secret-32' } as Record<string, string>)[key],
  });
  ({ privateKey } = await generateKeyPair('ES256', { extractable: true }));
  const pair = await generateKeyPair('ES256', { extractable: true });
  pem = await exportSPKI(pair.publicKey);
  privateKey = pair.privateKey;
  ({ privateKey: otherKey } = await generateKeyPair('ES256'));
});

afterAll(() => setConfigSource(originalSource));

beforeEach(() => {
  resetWorkloadAuthorizationServerForTests();
  hoisted.locks.clear();
  hoisted.trusts = [trust()];
});

describe('workload trust settings', () => {
  it('takes a complete setting and fills the defaults', () => {
    const parsed = parseWorkloadTrustInput({ issuer: ISSUER, tenant: ORG });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config).toMatchObject({
      enabled: true,
      issuer: ISSUER,
      keys: { source: 'discovery' },
      algorithms: ['ES256', 'RS256'],
      tenant: ORG,
      subjects: [],
      scopes: [],
      accessTokenLifetimeSeconds: 600,
      requireSingleUse: true,
    });
  });

  it('refuses an issuer that is not https, unknown settings and a private key', () => {
    const parsed = parseWorkloadTrustInput({
      issuer: 'ftp://identity.example.org',
      surprise: true,
      keys: { source: 'pem', pem: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----' },
    });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    const fields = parsed.problems.map((problem) => problem.field);
    expect(fields).toEqual(expect.arrayContaining(['issuer', 'surprise', 'keys.pem']));
  });

  it('refuses a wildcard anywhere but at the end of a subject, and a lone wildcard', () => {
    for (const subjects of [['wimse://a/*/b'], ['*']]) {
      const parsed = parseWorkloadTrustInput({ issuer: ISSUER, subjects });
      expect(parsed.ok).toBe(false);
    }
  });

  it('matches subjects exactly or by prefix; an empty list matches every agent', () => {
    expect(workloadSubjectAllowed([], SUBJECT)).toBe(true);
    expect(workloadSubjectAllowed([SUBJECT], SUBJECT)).toBe(true);
    expect(workloadSubjectAllowed([`wimse://identity.example.org/org/${ORG}/*`], SUBJECT)).toBe(true);
    expect(workloadSubjectAllowed(['wimse://identity.example.org/org/other/*'], SUBJECT)).toBe(false);
    expect(workloadSubjectAllowed([`${SUBJECT}-2`], SUBJECT)).toBe(false);
  });

  it('says whether a trust is pinned to one organisation', () => {
    expect(workloadTrustIsPinned({ subjects: [] })).toBe(false);
    expect(workloadTrustIsPinned({ subjects: [], tenant: ORG })).toBe(true);
    expect(workloadTrustIsPinned({ subjects: [SUBJECT] })).toBe(true);
  });
});

describe('metadata and addresses', () => {
  it('describes the authorization server', () => {
    const metadata = workloadAuthorizationServerMetadata(TENANT);
    expect(metadata).toMatchObject({
      issuer: AS_ISSUER,
      token_endpoint: `${AS_ISSUER}/token`,
      grant_types_supported: [JWT_BEARER_GRANT_TYPE],
      authorization_grant_profiles_supported: [WAG_GRANT_PROFILE],
      token_endpoint_auth_methods_supported: ['none'],
    });
    expect(workloadAuthorizationServerIssuer(TENANT)).toBe(AS_ISSUER);
  });

  it('splits a tenant-qualified client API path', () => {
    expect(splitTenantQualifiedPath(`/api/t/${TENANT}/client/v1/mcp/srv/message`)).toEqual({ tenantId: TENANT, path: '/api/client/v1/mcp/srv/message' });
    expect(splitTenantQualifiedPath('/api/client/v1/mcp/srv/message')).toBeNull();
    expect(splitTenantQualifiedPath(`/api/t/${TENANT}/tokens`)).toBeNull();
  });

  it('collapses the endpoints of one MCP server to one resource', () => {
    expect(workloadAudiencePath(`/api/t/${TENANT}/client/v1/mcp/srv/message`)).toBe('/api/client/v1/mcp/srv');
    expect(workloadAudiencePath('/api/client/v1/mcp/srv/sse')).toBe('/api/client/v1/mcp/srv');
    expect(workloadAudiencePath('/api/client/v1/agents')).toBe('/api/client/v1/agents');
  });

  it('publishes protected resource metadata and a challenge for tenant-qualified paths only', () => {
    const prm = workloadProtectedResourceMetadata(`/api/t/${TENANT}/client/v1/mcp/srv/message`);
    // RFC 9728 3.3: the resource is the URL the metadata was asked for (its token works for the whole server).
    expect(prm).toMatchObject({ resource: `${APP}/api/t/${TENANT}/client/v1/mcp/srv/message`, authorization_servers: [AS_ISSUER] });
    expect(workloadProtectedResourceMetadata('/api/client/v1/mcp/srv')).toBeNull();
    const challenge = workloadBearerChallenge(`/api/t/${TENANT}/client/v1/mcp/srv/message`, 'invalid_token');
    expect(challenge).toContain(`resource_metadata="${APP}/.well-known/oauth-protected-resource/api/t/${TENANT}/client/v1/mcp/srv`);
    expect(challenge).toContain('error="invalid_token"');
    expect(workloadBearerChallenge('/api/client/v1/mcp/srv/message')).toBeNull();
  });
});

describe('exchangeWorkloadGrant', () => {
  it('exchanges a grant for an access token to the resource named', async () => {
    const record: Record<string, unknown> = {};
    const resource = `${APP}/api/t/${TENANT}/client/v1/mcp/srv`;
    const response = await exchange({ assertion: await grant({ claims: { nickname: 'helper' } }), resource, scope: 'mcp:srv' }, apiToken(), record);
    expect(response).toMatchObject({ token_type: 'Bearer', expires_in: 600, scope: 'mcp:srv' });
    expect(looksLikeWorkloadAccessToken(response.access_token)).toBe(true);
    expect(record).toMatchObject({ tokenId: TOKEN_ID, issuer: ISSUER, subject: SUBJECT, nickname: 'helper', audience: `${APP}/api/client/v1/mcp/srv`, scope: 'mcp:srv', issuerTrusted: true });

    const access = await verifyWorkloadAccessToken(response.access_token, { requestPath: '/api/client/v1/mcp/srv/message', tenantHint: TENANT });
    expect(access).toMatchObject({ tenantId: TENANT, tokenId: TOKEN_ID, issuer: ISSUER, subject: SUBJECT, scope: 'mcp:srv' });
    await expect(assertWorkloadTrustStillAllows('tenant_db', access)).resolves.toBeUndefined();
  });

  it('accepts a single-valued audience array (Managed Agents)', async () => {
    const response = await exchange({ assertion: await grant({ aud: [AS_ISSUER] }) });
    expect(response.access_token).toBeTruthy();
  });

  it('refuses another grant type, a missing assertion and a JWT that is not a grant', async () => {
    expect((await refusal(exchange({ grant_type: 'client_credentials' }))).code).toBe('unsupported_grant_type');
    expect((await refusal(exchange({}))).code).toBe('invalid_request');
    expect((await refusal(exchange({ assertion: await grant({ typ: 'JWT' }) }))).code).toBe('invalid_grant');
  });

  it('refuses a grant no trust accepts: unknown issuer, another tenant, an agent not listed, a disabled trust', async () => {
    expect((await refusal(exchange({ assertion: await grant({ iss: 'https://elsewhere.example.org' }) }))).code).toBe('invalid_grant');
    expect((await refusal(exchange({ assertion: await grant({ claims: { tenant: 'org-other' } }) }))).code).toBe('invalid_grant');
    hoisted.trusts = [trust({ subjects: [`${SUBJECT}-other`] })];
    expect((await refusal(exchange({ assertion: await grant() }))).code).toBe('invalid_grant');
    hoisted.trusts = [trust({ enabled: false })];
    expect((await refusal(exchange({ assertion: await grant() }))).code).toBe('invalid_grant');
  });

  it('refuses a grant signed by another key, for another audience, or valid for too long', async () => {
    expect((await refusal(exchange({ assertion: await grant({ key: otherKey }) }))).code).toBe('invalid_grant');
    expect((await refusal(exchange({ assertion: await grant({ aud: `${APP}/api/public/oauth/${OTHER_TENANT}` }) }))).code).toBe('invalid_grant');
    expect((await refusal(exchange({ assertion: await grant({ aud: [AS_ISSUER, 'https://other.example.org'] }) }))).code).toBe('invalid_grant');
    hoisted.trusts = [trust({ maxGrantLifetimeSeconds: 30 })];
    expect((await refusal(exchange({ assertion: await grant({ lifetime: 300 }) }))).code).toBe('invalid_grant');
  });

  it('accepts each grant once', async () => {
    const assertion = await grant({ jti: 'once' });
    await exchange({ assertion });
    const second = await refusal(exchange({ assertion }));
    expect(second.code).toBe('invalid_grant');
    expect(second.message).toMatch(/already used/);
  });

  it('refuses when the API token is gone, expired or acts only for people', async () => {
    expect((await refusal(exchange({ assertion: await grant() }, null))).code).toBe('invalid_grant');
    expect((await refusal(exchange({ assertion: await grant() }, apiToken({ expiresAt: new Date(Date.now() - 1000) })))).code).toBe('invalid_grant');
    expect((await refusal(exchange({ assertion: await grant() }, apiToken({ requireUserToken: true })))).code).toBe('invalid_grant');
  });

  it('never issues an access token that outlives the API token', async () => {
    const response = await exchange({ assertion: await grant() }, apiToken({ expiresAt: new Date(Date.now() + 120_000) }));
    expect(response.expires_in).toBeLessThanOrEqual(120);
  });

  it('refuses a resource outside this workspace\'s client API', async () => {
    for (const resource of [
      'https://elsewhere.example.org/api/client/v1/mcp/srv',
      `${APP}/api/t/${OTHER_TENANT}/client/v1/mcp/srv`,
      `${APP}/api/tokens`,
      'not a url',
    ]) {
      expect((await refusal(exchange({ assertion: await grant(), resource }))).code).toBe('invalid_target');
    }
  });

  it('grants no scope beyond the grant and the trust', async () => {
    const withinGrant = await exchange({ assertion: await grant({ claims: { scope: 'mcp:srv' } }) });
    expect(withinGrant.scope).toBe('mcp:srv');
    expect((await refusal(exchange({ assertion: await grant(), scope: 'admin' }))).code).toBe('invalid_scope');
    expect((await refusal(exchange({ assertion: await grant(), scope: 'mcp' }))).code).toBe('invalid_scope');
    // Without a scope asked for, the trust's whole list is granted.
    expect((await exchange({ assertion: await grant() })).scope).toBe('mcp:srv agents');
  });

  it('answers every refusal before the signature in the same words, and keeps the reason for the audit row', async () => {
    const unknownIssuer: Record<string, unknown> = {};
    const otherTenant: Record<string, unknown> = {};
    const a = await refusal(exchange({ assertion: await grant({ iss: 'https://elsewhere.example.org' }) }, apiToken(), unknownIssuer));
    const b = await refusal(exchange({ assertion: await grant({ claims: { tenant: 'org-other' } }) }, apiToken(), otherTenant));
    const c = await refusal(exchange({ assertion: await grant({ key: otherKey }) }));
    for (const error of [a, b, c]) expect(error.message).toBe(WORKLOAD_GRANT_NOT_ACCEPTED);
    expect(new Set([a.reason, b.reason, c.reason]).size).toBe(3);
    // Only a request naming a trusted issuer is the workspace's business (audited, counted).
    expect(unknownIssuer.issuerTrusted).toBeUndefined();
    expect(otherTenant.issuerTrusted).toBe(true);
  });

  it('counts a request against its trust only once the trust is found', async () => {
    const admit = vi.fn();
    const run = async (assertion: string) => exchangeWorkloadGrant({
      tenantId: TENANT,
      tenantDbName: 'tenant_db',
      params: { grant_type: JWT_BEARER_GRANT_TYPE, assertion },
      deps: { findApiToken: async () => apiToken(), admit },
    });
    await refusal(run(await grant({ iss: 'https://elsewhere.example.org' })));
    expect(admit).not.toHaveBeenCalled();
    await run(await grant());
    expect(admit).toHaveBeenCalledWith(TOKEN_ID);
    admit.mockImplementation(() => { throw new WorkloadTokenError('temporarily_unavailable', 'slow down', { status: 429, retryAfterSeconds: 7 }); });
    const limited = await refusal(run(await grant()));
    expect(limited).toMatchObject({ code: 'temporarily_unavailable', status: 429, retryAfterSeconds: 7 });
  });

  it('refuses a resource with a query (RFC 8707)', async () => {
    const resource = `${APP}/api/t/${TENANT}/client/v1/mcp/srv?x=1`;
    expect((await refusal(exchange({ assertion: await grant(), resource }))).code).toBe('invalid_target');
  });
});

describe('scopes', () => {
  it('a trust takes areas of the client API, or one resource of an area, and nothing else', () => {
    const ok = parseWorkloadTrustInput({ issuer: ISSUER, tenant: ORG, scopes: ['mcp', 'mcp:crm', 'agents:support-bot', 'a2a'] });
    expect(ok.ok).toBe(true);
    for (const scopes of [['openid'], ['admin'], ['mcp:'], ['mcp:a b'], ['MCP']]) {
      const parsed = parseWorkloadTrustInput({ issuer: ISSUER, tenant: ORG, scopes });
      expect(parsed.ok, JSON.stringify(scopes)).toBe(false);
    }
  });

  it('maps a scope word to the part of the client API it covers', () => {
    expect(areaOfScope('mcp')).toBe('/api/client/v1/mcp');
    expect(areaOfScope('mcp:crm')).toBe('/api/client/v1/mcp/crm');
    expect(areaOfScope('openid')).toBeNull();
    expect(workloadScopeAllows(undefined, '/api/client/v1/agents')).toBe(true);
    expect(workloadScopeAllows('openid profile', '/api/client/v1/agents')).toBe(true);
    expect(workloadScopeAllows('mcp:crm', '/api/client/v1/mcp/crm')).toBe(true);
    expect(workloadScopeAllows('mcp:crm', '/api/client/v1/mcp/crm-2')).toBe(false);
    expect(workloadScopeAllows('mcp:crm', '/api/client/v1/agents')).toBe(false);
    expect(workloadScopeAllows('mcp agents', '/api/client/v1/agents/x/invoke')).toBe(true);
  });

  it('the access token is held to the scope it was granted', async () => {
    const token = (await exchange({ assertion: await grant(), scope: 'mcp:srv' })).access_token;
    await expect(verifyWorkloadAccessToken(token, { requestPath: '/api/client/v1/mcp/srv/message' })).resolves.toBeTruthy();
    await expect(verifyWorkloadAccessToken(token, { requestPath: `/api/t/${TENANT}/client/v1/mcp/srv/message` })).resolves.toBeTruthy();
    await expect(verifyWorkloadAccessToken(token, { requestPath: '/api/client/v1/mcp/other/message' })).rejects.toBeInstanceOf(WorkloadAccessTokenError);
    await expect(verifyWorkloadAccessToken(token, { requestPath: '/api/client/v1/agents' })).rejects.toBeInstanceOf(WorkloadAccessTokenError);
  });
});

describe('a trust that pins nothing', () => {
  it('is refused unless every agent of the issuer is allowed explicitly', () => {
    const refused = parseWorkloadTrustInput({ issuer: ISSUER });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.problems.map((p) => p.field)).toContain('subjects');
    const allowed = parseWorkloadTrustInput({ issuer: ISSUER, allowAnyAgent: true });
    expect(allowed.ok && allowed.config.allowAnyAgent).toBe(true);
    // A switched-off draft may stay unpinned.
    expect(parseWorkloadTrustInput({ issuer: ISSUER, enabled: false }).ok).toBe(true);
    expect(parseWorkloadTrustInput({ issuer: ISSUER, tenant: ORG, allowAnyAgent: 'yes' }).ok).toBe(false);
  });
});

describe('the access token', () => {
  async function issued(resource?: string): Promise<string> {
    return (await exchange({ assertion: await grant(), ...(resource ? { resource } : {}) })).access_token;
  }

  it('works only for the resource it was issued for', async () => {
    const token = await issued(`${APP}/api/client/v1/mcp/srv`);
    await expect(verifyWorkloadAccessToken(token, { requestPath: '/api/client/v1/mcp/srv/execute' })).resolves.toBeTruthy();
    await expect(verifyWorkloadAccessToken(token, { requestPath: '/api/client/v1/mcp/other/message' })).rejects.toBeInstanceOf(WorkloadAccessTokenError);
    await expect(verifyWorkloadAccessToken(token, { requestPath: '/api/client/v1/agents' })).rejects.toBeInstanceOf(WorkloadAccessTokenError);
  });

  it('without a resource, works for the whole client API', async () => {
    const token = await issued();
    await expect(verifyWorkloadAccessToken(token, { requestPath: '/api/client/v1/agents' })).resolves.toBeTruthy();
  });

  it('is refused on another workspace\'s address', async () => {
    const token = await issued();
    await expect(verifyWorkloadAccessToken(token, { requestPath: '/api/client/v1/agents', tenantHint: OTHER_TENANT }))
      .rejects.toBeInstanceOf(WorkloadAccessTokenError);
  });

  it('is refused once its trust is removed, disabled or no longer lists the agent', async () => {
    const access = await verifyWorkloadAccessToken(await issued(), { requestPath: '/api/client/v1/agents' });
    hoisted.trusts = [];
    await expect(assertWorkloadTrustStillAllows('tenant_db', access)).rejects.toBeInstanceOf(WorkloadAccessTokenError);
    hoisted.trusts = [trust({ enabled: false })];
    await expect(assertWorkloadTrustStillAllows('tenant_db', access)).rejects.toBeInstanceOf(WorkloadAccessTokenError);
    hoisted.trusts = [trust({ subjects: ['wimse://identity.example.org/org/other/*'] })];
    await expect(assertWorkloadTrustStillAllows('tenant_db', access)).rejects.toBeInstanceOf(WorkloadAccessTokenError);
  });

  it('is refused once its trust changes in any way, and carries the trust revision', async () => {
    const access = await verifyWorkloadAccessToken(await issued(), { requestPath: '/api/client/v1/agents' });
    expect(access.trustRevision).toBe(workloadTrustRevision(trust().config));
    await expect(assertWorkloadTrustStillAllows('tenant_db', access)).resolves.toBeUndefined();
    for (const changed of [trust({ scopes: ['mcp:srv'] }), trust({ accessTokenLifetimeSeconds: 300 }), trust({ tenant: 'org-other' })]) {
      hoisted.trusts = [changed];
      await expect(assertWorkloadTrustStillAllows('tenant_db', access)).rejects.toThrow(/changed since|no longer allowed/);
    }
    // The same settings, read again (another node, the cache refreshed), are the same revision.
    hoisted.trusts = [trust()];
    await expect(assertWorkloadTrustStillAllows('tenant_db', access)).resolves.toBeUndefined();
  });

  it('is not mistaken for one when it is another JWT', async () => {
    expect(looksLikeWorkloadAccessToken(await grant())).toBe(false);
    expect(looksLikeWorkloadAccessToken('cgp_plain_api_token')).toBe(false);
    await expect(verifyWorkloadAccessToken(await grant())).rejects.toBeInstanceOf(WorkloadAccessTokenError);
  });
});
