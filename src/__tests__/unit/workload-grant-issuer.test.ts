/**
 * Workload authorization grants Console signs for its agents (lib/iam/workloadGrantIssuer.ts): an ES256
 * `oauth-wag+jwt` for one authorization server, valid one minute, used once, verifiable with the key set the
 * workspace publishes, and one key per workspace however many callers race to create it. Runs on a real SQLite
 * provider (helpers/iamTestDb).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from 'jose';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const hoisted = vi.hoisted(() => ({ getDatabase: vi.fn() }));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    runWithTenantScope: async (tenantDbName: string, fn: (db: unknown) => unknown) => {
      const db = await hoisted.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});

import { getConfigSource, setConfigSource } from '@/lib/core/config';
import { getConsoleIdentityJwks } from '@/lib/iam/consoleIdentity';
import {
  WORKLOAD_GRANT_TTL_SECONDS,
  WorkloadGrantIssueError,
  ensureWorkloadGrantKey,
  getWorkloadGrantJwks,
  mintWorkloadGrant,
  resetWorkloadGrantIssuerCachesForTests,
  workloadGrantIssuer,
} from '@/lib/iam/workloadGrantIssuer';
import { createIamTestDb, type IamTestDb } from '../helpers/iamTestDb';

const originalSource = getConfigSource();
const AS = 'https://auth.example.org';

let env: IamTestDb;

beforeAll(async () => {
  env = await createIamTestDb('tenant_workload_grant_issuer');
  hoisted.getDatabase.mockResolvedValue(env.db);
  setConfigSource({
    name: 'test',
    get: (key) => ({ JWT_SECRET: 'workload-grant-issuer-test-secret-32-chars', APP_URL: 'https://console.example.com/' } as Record<string, string>)[key],
  });
});

afterAll(async () => {
  setConfigSource(originalSource);
  await env.cleanup();
});

beforeEach(() => resetWorkloadGrantIssuerCachesForTests());

describe('mintWorkloadGrant', () => {
  it('publishes no key before the first grant', async () => {
    expect(await getWorkloadGrantJwks(env.tenantDbName)).toEqual({ keys: [] });
  });

  it('signs a one-minute grant for one authorization server, verifiable with the published key set', async () => {
    const before = Math.floor(Date.now() / 1000);
    const grant = await mintWorkloadGrant({
      tenantId: env.tenantId,
      tenantDbName: env.tenantDbName,
      audience: AS,
      agentKey: 'helper',
      projectId: 'p1',
      scope: 'tools:call',
      audTenant: 'acme',
    });
    expect(decodeProtectedHeader(grant.assertion)).toMatchObject({ alg: 'ES256', typ: 'oauth-wag+jwt' });
    const jwks = createLocalJWKSet(await getWorkloadGrantJwks(env.tenantDbName));
    const { payload } = await jwtVerify(grant.assertion, jwks, {
      issuer: workloadGrantIssuer(env.tenantId),
      audience: AS,
      algorithms: ['ES256'],
      typ: 'oauth-wag+jwt',
    });
    expect(payload).toMatchObject({
      sub: `wimse://console.example.com/workspace/${env.tenantId}/project/p1/agent/helper`,
      tenant: env.tenantId,
      platform: 'cognipeer',
      agent_id: 'helper',
      nickname: 'helper',
      project_id: 'p1',
      scope: 'tools:call',
      aud_tenant: 'acme',
      jti: grant.jti,
    });
    expect(payload.exp! - payload.iat!).toBe(WORKLOAD_GRANT_TTL_SECONDS);
    expect(payload.iat!).toBeGreaterThanOrEqual(before);
    expect(grant.subject).toBe(payload.sub);
  });

  it('gives every grant its own jti', async () => {
    const [a, b] = await Promise.all([1, 2].map(() => mintWorkloadGrant({ tenantId: env.tenantId, tenantDbName: env.tenantDbName, audience: AS })));
    expect(a!.jti).not.toBe(b!.jti);
    expect(a!.subject).toBe(`wimse://console.example.com/workspace/${env.tenantId}/console`);
  });

  it('publishes its keys next to the identity keys, under the same issuer', async () => {
    await ensureWorkloadGrantKey(env.tenantDbName);
    const grants = await getWorkloadGrantJwks(env.tenantDbName);
    expect(grants.keys).toHaveLength(1);
    expect(grants.keys[0]).toMatchObject({ kty: 'EC', crv: 'P-256', alg: 'ES256', use: 'sig' });
    expect(grants.keys[0]).not.toHaveProperty('d');
    // The identity keys live in another document: the two sets do not overwrite each other.
    const identity = await getConsoleIdentityJwks(env.tenantDbName);
    expect(identity.keys.every((key) => key.kid !== grants.keys[0]!.kid)).toBe(true);
  });

  it('creates one key per workspace however many callers race', async () => {
    const dbName = 'tenant_workload_grant_race';
    const tenant = await env.db.createTenant({ companyName: dbName, slug: 'wg-race', dbName, licenseType: 'FREE', ownerId: 'owner-pending' });
    await Promise.all(Array.from({ length: 5 }, () => mintWorkloadGrant({ tenantId: String(tenant._id), tenantDbName: dbName, audience: AS })));
    resetWorkloadGrantIssuerCachesForTests();
    expect((await getWorkloadGrantJwks(dbName)).keys).toHaveLength(1);
  });

  it('refuses an audience that is not an http(s) URL', async () => {
    await expect(mintWorkloadGrant({ tenantId: env.tenantId, tenantDbName: env.tenantDbName, audience: 'not a url' }))
      .rejects.toBeInstanceOf(WorkloadGrantIssueError);
  });
});
