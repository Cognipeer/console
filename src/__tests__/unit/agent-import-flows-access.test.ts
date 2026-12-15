/**
 * The Flows questions of a Copilot Studio agent import (`agentsCrudRoutes.ts`, `flowsAccess`), on the real policy
 * engine: creating the topic flows is `flows.write`, publishing them is `flows.admin`, asked exactly as the gates of
 * `POST /flows` and `POST /flows/:idOrKey/publish` ask (not the read → write → admin ladder, which a deny of one
 * action does not lower below write). Someone who may write flows but not administer them gets drafts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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

import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { resetEffectiveLevelsForTests } from '@/lib/iam/effective';
import { compileSpec, currentCatalogView } from '@/lib/iam/policySpec';
import { quietServiceAllows, quietServiceLevel, type ServiceAuthzPrincipal } from '@/lib/iam/requestAuthz';
import { createPolicy, deletePolicy, listPolicies } from '@/lib/iam/store';
import type { UserServicePermissions } from '@/lib/security/rbac';
import { createIamTestDb, type IamTestDb } from '../helpers/iamTestDb';

let env: IamTestDb;

beforeAll(async () => {
  env = await createIamTestDb('tenant_import_flows_access');
  hoisted.getDatabase.mockResolvedValue(env.db);
});
afterAll(async () => {
  configureIamEngine({ validateRequests: false });
  await env.cleanup();
});
beforeEach(async () => {
  configureIamEngine({ validateRequests: false, versionCheckMs: 5_000 });
  for (const p of await listPolicies(env.tenantDbName)) await deletePolicy(env.tenantDbName, p.policyId);
  resetIamEngineForTests();
  resetEffectiveLevelsForTests();
});

const principal = (role: string, over: Partial<ServiceAuthzPrincipal> = {}, servicePermissions?: UserServicePermissions): ServiceAuthzPrincipal => ({
  subject: 'session',
  tenantDbName: env.tenantDbName,
  tenantId: env.tenantId,
  userId: `u-${role}`,
  user: { role, servicePermissions },
  groupGrants: [],
  projectId: null,
  ...over,
});

/** What the import route asks: may it create the flows, may it publish them. */
const access = async (p: ServiceAuthzPrincipal) => ({
  write: await quietServiceAllows(p, 'flows', 'write'),
  publish: await quietServiceAllows(p, 'flows', 'admin'),
});

async function forbid(policyId: string, actions: string[]): Promise<void> {
  const out = await compileSpec({ effect: 'forbid', principals: { anyUser: true }, actions, resources: { services: ['flows'] } }, undefined, currentCatalogView());
  expect(out.ok, JSON.stringify(out.errors)).toBe(true);
  await createPolicy(env.tenantDbName, { policyId, name: policyId, cedar: out.cedar, spec: out.spec }, 't');
  resetEffectiveLevelsForTests();
}

describe('Copilot Studio import: who may create and publish the topic flows', () => {
  it('a session that may write flows but not administer them creates drafts and publishes nothing', async () => {
    expect(await access(principal('user', {}, { flows: 'write' }))).toEqual({ write: true, publish: false });
  });

  it('an administrator of Flows may do both', async () => {
    expect(await access(principal('admin'))).toEqual({ write: true, publish: true });
  });

  it('a deny of flows.admin stops publishing, though the level ladder still reads write', async () => {
    await forbid('no-flows-admin', ['flows.admin']);
    const admin = principal('admin');
    expect(await quietServiceLevel(admin, 'flows')).toBe('write');
    expect(await access(admin)).toEqual({ write: true, publish: false });
  });

  it('a deny of flows.write stops the topic flows altogether', async () => {
    await forbid('no-flows-write', ['flows.write']);
    expect((await access(principal('admin'))).write).toBe(false);
  });

  it('a token is capped by its scope: an administrator\'s token scoped to flows write publishes nothing', async () => {
    const token = principal('admin', { subject: 'token', tokenId: 'tok-1', tokenScope: { flows: 'write' } });
    expect(await access(token)).toEqual({ write: true, publish: false });
  });
});
