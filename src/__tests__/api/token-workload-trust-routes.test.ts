/**
 * Workload authorization grants, inbound, end to end on a real SQLite database:
 *
 *   setup       GET / PUT / DELETE /api/tokens/:id/workload-trust: owners and admins only, the body checked as a whole,
 *               one audit row per change, the addresses the platform needs in every answer
 *   exchange    POST /api/public/oauth/:tenantId/token: a grant of the trusted issuer becomes an access token with the
 *               token's access; anything else is an RFC 6749 error, and every attempt is audited
 *   metadata    GET /api/public/oauth/:tenantId/.well-known/oauth-authorization-server (and openid-configuration)
 *   use         the access token authenticates as the API token (client API auth) until the trust is removed
 *   tidy        deleting the token deletes its trust
 *   keys        GET /api/tokens/workload-grant-keys, POST /api/tokens/workload-grant-keys/rotate: the workspace's own
 *               grant signing keys (outbound), listed and rotated by owners and admins
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignJWT, exportSPKI, generateKeyPair, type CryptoKey } from 'jose';

const hoisted = vi.hoisted(() => ({ getDatabase: vi.fn() }));
vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    runWithTenantScope: async (tenantDbName: string, fn: (db: any) => unknown) => {
      const db = await hoisted.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});

import type { FastifyInstance } from 'fastify';
import { drainPendingTasks } from '@/lib/core/asyncTask';
import type { IApiToken, IUser } from '@/lib/database';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetProjectNarrowingCachesForTests } from '@/lib/iam/projectNarrowing';
import { JWT_BEARER_GRANT_TYPE, WAG_GRANT_PROFILE, WAG_JWT_TYPE } from '@/lib/iam/workloadGrant';
import {
  WORKLOAD_GRANT_NOT_ACCEPTED,
  resetWorkloadAuthorizationServerForTests,
  workloadAuthorizationServerIssuer,
} from '@/lib/iam/workloadAuthorizationServer';
import { getWorkloadTrust, resetWorkloadTrustCacheForTests } from '@/lib/iam/workloadTrust';
import { resetConsoleIdentityCachesForTests } from '@/lib/iam/consoleIdentity';
import { TOKEN_WORKLOAD_TRUST_EVENT } from '@/lib/services/apiTokens/delegationAudit';
import { ApiTokenAuthError, requireApiTokenFromHeader } from '@/lib/services/apiTokenAuth';
import { enqueueAuditLog, stampDecisionHeader } from '@/server/api/plugin';
import { publicOAuthApiPlugin } from '@/server/api/plugins/public-oauth';
import { tokensApiPlugin } from '@/server/api/plugins/tokens';
import { createIamTestDb, type IamTestDb } from '../helpers/iamTestDb';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';

const ISSUER = 'https://identity.example.org/agents';
const ORG = 'org-42';
const SUBJECT = `wimse://identity.example.org/org/${ORG}/agent/support-bot`;

let env: IamTestDb;
let app: FastifyInstance;
let projectId: string;
let signingKey: CryptoKey;
let pem: string;
const users: Record<string, IUser> = {};
const tokens: Record<string, IApiToken> = {};

const mkUser = async (name: string, role: 'owner' | 'admin' | 'user', extra: Record<string, unknown> = {}) => {
  users[name] = (await env.db.createUser({
    tenantId: env.tenantId, email: `${name}@corp.example`, name, password: '$2b$10$x', role, licenseId: 'FREE', features: [], ...extra,
  })) as IUser;
  return users[name];
};
const mkToken = async (name: string, owner: IUser, extra: Record<string, unknown> = {}) => {
  tokens[name] = await env.db.createApiToken({
    label: name, projectId, tenantId: env.tenantId, tokenHash: `hash-${name}`, tokenPrefix: `cpeer_${name}`,
    userId: String(owner._id), servicePermissions: { mcp: 'read' } as never, ...extra,
  } as never);
  return tokens[name];
};

const sessionHeaders = (user: IUser) => ({
  'x-tenant-db-name': env.tenantDbName,
  'x-tenant-id': env.tenantId,
  'x-tenant-slug': 'corp',
  'x-user-id': String(user._id),
  'x-user-role': String(user.role),
  'x-user-email': String(user.email),
  'x-license-type': 'FREE',
});

const trustBody = (patch: Record<string, unknown> = {}) => ({
  issuer: ISSUER,
  keys: { source: 'pem', pem },
  algorithms: ['ES256'],
  tenant: ORG,
  scopes: ['mcp:crm'],
  ...patch,
});

const call = async (method: string, user: IUser, tokenName: string, payload?: unknown) => {
  const res = await app.inject({
    method: method as never,
    url: `/api/tokens/${String(tokens[tokenName]._id)}/workload-trust`,
    headers: { ...sessionHeaders(user), ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
    payload: payload === undefined ? undefined : JSON.stringify(payload),
  });
  let parsed: any = null;
  try { parsed = res.body ? parseJsonBody<any>(res.body) : null; } catch { parsed = res.body; }
  return { status: res.statusCode, body: parsed };
};

let jti = 0;
async function grant(patch: { aud?: string; iss?: string; sub?: string; jti?: string; tenant?: string } = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ tenant: patch.tenant ?? ORG, nickname: 'support-bot' })
    .setProtectedHeader({ alg: 'ES256', typ: WAG_JWT_TYPE })
    .setIssuer(patch.iss ?? ISSUER)
    .setSubject(patch.sub ?? SUBJECT)
    .setAudience(patch.aud ?? workloadAuthorizationServerIssuer(env.tenantId))
    .setIssuedAt(now)
    .setExpirationTime(now + 45)
    .setJti(patch.jti ?? `grant-${++jti}`)
    .sign(signingKey);
}

const exchange = async (fields: Record<string, string>, tenantId = env.tenantId) => {
  const res = await app.inject({
    method: 'POST',
    url: `/api/public/oauth/${tenantId}/token`,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ grant_type: JWT_BEARER_GRANT_TYPE, ...fields }).toString(),
  });
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null, headers: res.headers };
};

const auditRows = async (event: string) => {
  await drainPendingTasks();
  return (await env.db.runWithTenant!(env.tenantDbName, async () => env.db.listAuditLogs({ limit: 500 }))).filter((row) => row.event === event);
};

beforeAll(async () => {
  env = await createIamTestDb('tenant_workload_trust_routes');
  hoisted.getDatabase.mockImplementation(async () => env.db);
  const pair = await generateKeyPair('ES256', { extractable: true });
  signingKey = pair.privateKey;
  pem = await exportSPKI(pair.publicKey);
  await mkUser('owner', 'owner');
  await mkUser('admin', 'admin');
  await mkUser('plain', 'user');
  const svc = await mkUser('svc', 'user', { canLogin: false, email: '' });
  projectId = String((await env.db.createProject({ tenantId: env.tenantId, key: 'default', name: 'Default', createdBy: 'x' }))._id);
  await mkToken('agents', svc);
  await mkToken('people', svc, { requireUserToken: true });
  await mkToken('doomed', svc);

  app = await createFastifyApiTestApp(async (instance) => {
    instance.addHook('onSend', async (request, reply, payload) => { stampDecisionHeader(request, reply); return payload; });
    instance.addHook('onResponse', async (request, reply) => { enqueueAuditLog(request, reply); });
    await instance.register(tokensApiPlugin);
    await instance.register(publicOAuthApiPlugin);
  });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await env?.cleanup();
});

beforeEach(async () => {
  resetPrincipalCacheForTests();
  resetIamEngineForTests();
  configureIamEngine({ validateRequests: false });
  resetProjectNarrowingCachesForTests();
  resetWorkloadTrustCacheForTests();
  resetWorkloadAuthorizationServerForTests();
  resetConsoleIdentityCachesForTests();
  await env.db.runWithTenant!(env.tenantDbName, async () => {
    for (const doc of await env.db.iamDocList('iam_meta', { idPrefix: 'workload_trust:' })) await env.db.iamDocDelete('iam_meta', doc.id);
  });
});

describe('setting up trusted workloads', () => {
  it('an admin sets it up, reads it back and removes it; every answer carries the addresses to hand out', async () => {
    const empty = await call('GET', users.admin, 'agents');
    expect(empty.status).toBe(200);
    expect(empty.body.workloadTrust).toBeNull();
    const issuer = workloadAuthorizationServerIssuer(env.tenantId);
    expect(empty.body.authorizationServer).toMatchObject({ issuer, tokenEndpoint: `${issuer}/token` });
    expect(empty.body.authorizationServer.mcpUrlTemplate).toContain(`/api/t/${env.tenantId}/client/v1/mcp/`);

    const put = await call('PUT', users.admin, 'agents', trustBody());
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.workloadTrust).toMatchObject({ tokenId: String(tokens.agents._id), enabled: true, issuer: ISSUER, tenant: ORG, scopes: ['mcp:crm'] });
    expect(put.body.pinned).toBe(true);
    expect((await call('GET', users.admin, 'agents')).body.workloadTrust).toEqual(put.body.workloadTrust);

    const removed = await call('DELETE', users.admin, 'agents');
    expect(removed.body).toEqual({ deleted: true });
    expect((await call('GET', users.admin, 'agents')).body.workloadTrust).toBeNull();
  });

  it('refuses everybody who is not an owner or an admin', async () => {
    for (const [method, payload] of [['GET', undefined], ['PUT', trustBody()], ['DELETE', undefined]] as const) {
      expect((await call(method, users.plain, 'agents', payload)).status, method).toBe(403);
    }
    expect(await getWorkloadTrust(env.tenantDbName, String(tokens.agents._id))).toBeNull();
  });

  it('checks the body as a whole', async () => {
    const res = await call('PUT', users.admin, 'agents', trustBody({ issuer: 'http://not-https.example', algorithms: ['none'], extra: 1 }));
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_body');
    expect(res.body.problems.map((p: { field: string }) => p.field)).toEqual(expect.arrayContaining(['issuer', 'algorithms', 'extra']));
  });

  it('refuses a trust that pins no agent unless every agent of the issuer is allowed explicitly', async () => {
    const unpinned = await call('PUT', users.admin, 'agents', trustBody({ tenant: undefined }));
    expect(unpinned.status).toBe(400);
    expect(unpinned.body.problems.map((p: { field: string }) => p.field)).toContain('subjects');
    const allowed = await call('PUT', users.admin, 'agents', trustBody({ tenant: undefined, allowAnyAgent: true }));
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    expect(allowed.body.pinned).toBe(false);
    expect(allowed.body.workloadTrust.allowAnyAgent).toBe(true);
  });

  it('takes only scopes that name a part of the client API', async () => {
    const res = await call('PUT', users.admin, 'agents', trustBody({ scopes: ['mcp:crm', 'openid', 'admin'] }));
    expect(res.status).toBe(400);
    const scopeProblems = res.body.problems.filter((p: { field: string }) => p.field === 'scopes');
    expect(scopeProblems).toHaveLength(2);
    expect(JSON.stringify(scopeProblems)).toContain('openid');
  });

  it('refuses a token that acts only for people', async () => {
    const res = await call('PUT', users.admin, 'people', trustBody());
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('user_token_required');
  });

  it('writes one audit row per change, with what it was and what it became (no key material)', async () => {
    await call('PUT', users.admin, 'agents', trustBody());
    await call('PUT', users.admin, 'agents', trustBody({ scopes: ['mcp:crm', 'mcp:docs'] }));
    await call('DELETE', users.admin, 'agents');
    const rows = await auditRows(TOKEN_WORKLOAD_TRUST_EVENT);
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(rows)).not.toContain('BEGIN PUBLIC KEY');
  });
});

describe('the token endpoint', () => {
  beforeEach(async () => {
    expect((await call('PUT', users.admin, 'agents', trustBody())).status).toBe(200);
  });

  it('publishes its metadata', async () => {
    for (const url of [
      `/api/public/oauth/${env.tenantId}/.well-known/oauth-authorization-server`,
      `/api/public/oauth/${env.tenantId}/.well-known/openid-configuration`,
    ]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({
        issuer: workloadAuthorizationServerIssuer(env.tenantId),
        grant_types_supported: [JWT_BEARER_GRANT_TYPE],
        authorization_grant_profiles_supported: [WAG_GRANT_PROFILE],
      });
    }
    const unknown = await app.inject({ method: 'GET', url: '/api/public/oauth/0123456789abcdef01234567/.well-known/oauth-authorization-server' });
    expect(unknown.statusCode).toBe(404);
  });

  it('exchanges a grant for an access token that authenticates as the API token, until the trust is removed', async () => {
    const res = await exchange({ assertion: await grant() });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({ token_type: 'Bearer', expires_in: 600 });
    expect(res.body).not.toHaveProperty('refresh_token');

    const context = await requireApiTokenFromHeader(`Bearer ${res.body.access_token}`, { requestPath: '/api/client/v1/mcp/crm/message' });
    expect(context.tokenRecord._id?.toString()).toBe(String(tokens.agents._id));
    expect(context.tenantId).toBe(env.tenantId);
    expect(context.workload).toMatchObject({ issuer: ISSUER, subject: SUBJECT });

    // Another workspace's address refuses it.
    await expect(requireApiTokenFromHeader(`Bearer ${res.body.access_token}`, {
      requestPath: '/api/client/v1/mcp/crm/message', tenantHint: '0123456789abcdef01234567',
    })).rejects.toBeInstanceOf(ApiTokenAuthError);

    await call('DELETE', users.admin, 'agents');
    resetWorkloadTrustCacheForTests();
    await expect(requireApiTokenFromHeader(`Bearer ${res.body.access_token}`, { requestPath: '/api/client/v1/mcp/crm/message' }))
      .rejects.toBeInstanceOf(ApiTokenAuthError);
  });

  it('answers RFC 6749 errors and audits every attempt', async () => {
    const replayed = await grant({ jti: 'replayed' });
    expect((await exchange({ assertion: replayed })).status).toBe(200);
    const again = await exchange({ assertion: replayed });
    expect(again.status).toBe(400);
    expect(again.body.error).toBe('invalid_grant');

    const stranger = await exchange({ assertion: await grant({ iss: 'https://stranger.example.org' }) });
    expect(stranger.body.error).toBe('invalid_grant');
    // Whether an issuer, an agent or a key is the problem is not told to the caller (the audit row says it).
    const otherAgent = await exchange({ assertion: await grant({ tenant: 'org-other', sub: 'wimse://identity.example.org/org/org-other/agent/x' }) });
    expect(otherAgent.body.error_description).toBe(stranger.body.error_description);
    expect(stranger.body.error_description).toBe(WORKLOAD_GRANT_NOT_ACCEPTED);
    expect((await exchange({ assertion: await grant(), resource: 'https://elsewhere.example.org/mcp' })).body.error).toBe('invalid_target');
    expect((await exchange({ assertion: await grant(), scope: 'admin' })).body.error).toBe('invalid_scope');
    expect((await exchange({ grant_type: 'client_credentials' })).body.error).toBe('unsupported_grant_type');

    const json = await app.inject({
      method: 'POST',
      url: `/api/public/oauth/${env.tenantId}/token`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ grant_type: JWT_BEARER_GRANT_TYPE }),
    });
    expect(json.statusCode).toBe(400);
    expect(JSON.parse(json.body).error).toBe('invalid_request');

    expect((await exchange({ assertion: await grant() }, '0123456789abcdef01234567')).status).toBe(404);

    const rows = await auditRows('token.workload.exchange');
    expect(rows.some((row) => row.outcome === 'success')).toBe(true);
    expect(rows.some((row) => row.outcome === 'denied')).toBe(true);
    // Neither the grant nor the token is ever written down.
    expect(JSON.stringify(rows)).not.toContain(replayed);
  });

  it('holds the access token to the scope it was granted', async () => {
    const res = await exchange({ assertion: await grant() });
    expect(res.body.scope).toBe('mcp:crm');
    await expect(requireApiTokenFromHeader(`Bearer ${res.body.access_token}`, { requestPath: '/api/client/v1/mcp/crm/message' })).resolves.toBeTruthy();
    await expect(requireApiTokenFromHeader(`Bearer ${res.body.access_token}`, { requestPath: '/api/client/v1/mcp/billing/message' }))
      .rejects.toBeInstanceOf(ApiTokenAuthError);
    await expect(requireApiTokenFromHeader(`Bearer ${res.body.access_token}`, { requestPath: '/api/client/v1/agents' }))
      .rejects.toBeInstanceOf(ApiTokenAuthError);
  });

  it('ends the access tokens issued through a trust as soon as the trust changes', async () => {
    const res = await exchange({ assertion: await grant() });
    const header = `Bearer ${res.body.access_token}`;
    await expect(requireApiTokenFromHeader(header, { requestPath: '/api/client/v1/mcp/crm/message' })).resolves.toBeTruthy();
    expect((await call('PUT', users.admin, 'agents', trustBody({ scopes: ['mcp:crm', 'mcp:docs'] }))).status).toBe(200);
    // This node drops its copy at once; other nodes within the trust cache's TTL (as here, after the reset).
    resetWorkloadTrustCacheForTests();
    await expect(requireApiTokenFromHeader(header, { requestPath: '/api/client/v1/mcp/crm/message' })).rejects.toBeInstanceOf(ApiTokenAuthError);
  });

  it('stops exchanging for a token that was deleted, and deleting the token deletes its trust', async () => {
    expect((await call('PUT', users.admin, 'doomed', trustBody({ subjects: [SUBJECT] }))).status).toBe(200);
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/tokens/${String(tokens.doomed._id)}`,
      headers: sessionHeaders(users.admin),
    });
    expect(res.statusCode).toBeLessThan(300);
    resetWorkloadTrustCacheForTests();
    expect(await getWorkloadTrust(env.tenantDbName, String(tokens.doomed._id))).toBeNull();
  });
});

describe('the workspace\'s own workload grant keys (outbound)', () => {
  const keys = async (user: IUser, method: 'GET' | 'POST' = 'GET', payload?: unknown) => {
    const res = await app.inject({
      method,
      url: method === 'GET' ? '/api/tokens/workload-grant-keys' : '/api/tokens/workload-grant-keys/rotate',
      headers: { ...sessionHeaders(user), ...(payload === undefined ? {} : { 'content-type': 'application/json' }) },
      payload: payload === undefined ? undefined : JSON.stringify(payload),
    });
    return { status: res.statusCode, body: res.body ? parseJsonBody<any>(res.body) : null };
  };

  it('shows the issuer and the published keys, and rotates them (owners and admins only)', async () => {
    expect((await keys(users.plain)).status).toBe(403);
    expect((await keys(users.plain, 'POST', {})).status).toBe(403);

    const first = await keys(users.admin, 'POST', {});
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.active).toMatchObject({ active: true });
    const second = await keys(users.admin, 'POST', {});
    expect(second.body.keys.map((key: { kid: string }) => key.kid)).toEqual([second.body.active.kid, first.body.active.kid]);

    const listed = await keys(users.owner);
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({ issuer: expect.stringContaining(`/api/public/identity/${env.tenantId}`), algorithm: 'ES256' });
    expect(listed.body.keys[0]).toEqual({ kid: second.body.active.kid, createdAt: expect.any(String), active: true });
    // No key material leaves the server.
    expect(JSON.stringify(listed.body)).not.toMatch(/"d"|privateKey|BEGIN/);
  });

  it('keeps at most three keys published, and retires the others at once when asked', async () => {
    for (let i = 0; i < 4; i += 1) await keys(users.admin, 'POST', {});
    expect((await keys(users.admin)).body.keys).toHaveLength(3);
    const retired = await keys(users.admin, 'POST', { retirePrevious: true });
    expect(retired.body.retired).toHaveLength(3);
    expect(retired.body.keys).toHaveLength(1);
    expect((await keys(users.admin, 'POST', { retirePrevious: 'yes' })).status).toBe(400);
  });
});
