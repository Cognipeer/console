/**
 * Device Center was renamed from GPU Fleet, but not in IAM. Saved Cedar policies, structured policy specs, role
 * permissions and token scopes name the service 'gpu-fleet', so they must keep deciding Device Center requests after
 * the rename (real Cedar engine, policies saved through the store into SQLite).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ getDatabase: vi.fn() }));
vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    // The real helper closes over the module-local getDatabase, which this mock cannot rebind.
    runWithTenantScope: async (tenantDbName: string, fn: (db: unknown) => unknown) => {
      const db = await hoisted.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});

import { authorizeGate, configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { tokenPrincipal, userPrincipal, type IamPrincipal } from '@/lib/iam/entities';
import { compileSpec } from '@/lib/iam/policySpec';
import { createPolicy, deletePolicy } from '@/lib/iam/store';
import { getPermissionServiceForPath, isPermissionService, normalizeServicePermissions } from '@/lib/security/rbac';
import { createIamTestDb, type IamTestDb } from '../helpers/iamTestDb';

let env: IamTestDb;
const tenant = () => env.tenantDbName;

/** A member who administers Device Center, through the grant the role editor stores. */
const administrator = (): IamPrincipal =>
  userPrincipal({ userId: 'u-dc', user: { role: 'user', servicePermissions: normalizeServicePermissions({ 'gpu-fleet': 'admin' }) } });
/** An API token of that member, with no scope of its own. */
const apiToken = (): IamPrincipal => tokenPrincipal({ tokenId: 't-dc', owner: administrator(), scope: null });

const PRINCIPALS: Array<[string, () => IamPrincipal]> = [['session', administrator], ['API token', apiToken]];

/** What the request gate asks for a Device Center call: the service its path maps to, and the method. */
async function deviceCenterCall(principal: IamPrincipal, method: 'GET' | 'POST') {
  const service = getPermissionServiceForPath('/api/device-center/hosts');
  if (!service) throw new Error('Device Center has no IAM service');
  return authorizeGate({ tenant: tenant(), principal, service, method });
}

beforeAll(async () => {
  env = await createIamTestDb('tenant_device_center_iam');
  hoisted.getDatabase.mockResolvedValue(env.db);
});
afterAll(async () => {
  configureIamEngine({ validateRequests: false, versionCheckMs: 5_000 });
  await env.cleanup();
});
beforeEach(() => {
  configureIamEngine({ validateRequests: true, versionCheckMs: 5_000 });
  resetIamEngineForTests();
});

describe('Device Center keeps the IAM id gpu-fleet', () => {
  it('both addresses map to gpu-fleet, and device-center is not an IAM service', () => {
    expect(getPermissionServiceForPath('/api/device-center/hosts')).toBe('gpu-fleet');
    expect(getPermissionServiceForPath('/api/gpu-fleet/installer.sh')).toBe('gpu-fleet');
    expect(isPermissionService('gpu-fleet')).toBe(true);
    expect(isPermissionService('device-center')).toBe(false);
  });

  it.each(PRINCIPALS)('a stored gpu-fleet admin grant still allows a Device Center write (%s)', async (_label, principal) => {
    const decision = await deviceCenterCall(principal(), 'POST');
    expect(decision.errors).toEqual([]);
    expect(decision.allowed).toBe(true);
  });

  const SAVED_FORBIDS: Array<[string, string]> = [
    ['the service attribute', 'forbid(principal, action in Action::"Write", resource) when { resource.service == "gpu-fleet" };'],
    ['the action id', 'forbid(principal, action == Action::"gpu-fleet.write", resource);'],
    ['the Service entity', 'forbid(principal, action, resource == Service::"gpu-fleet");'],
  ];

  describe.each(SAVED_FORBIDS)('a saved forbid on %s', (_label, cedar) => {
    it.each(PRINCIPALS)('denies a Device Center write (%s)', async (_who, principal) => {
      await createPolicy(tenant(), { policyId: 'freeze-device-center', name: 'Freeze Device Center', cedar }, 'tester');
      try {
        const decision = await deviceCenterCall(principal(), 'POST');
        expect(decision.errors).toEqual([]);
        expect(decision.allowed).toBe(false);
        expect(decision.reasons).toContain('custom:freeze-device-center');
      } finally {
        await deletePolicy(tenant(), 'freeze-device-center');
      }
      expect((await deviceCenterCall(principal(), 'POST')).allowed).toBe(true);
    });
  });

  it('a structured spec naming gpu-fleet still compiles and denies a Device Center write', async () => {
    const compiled = await compileSpec({
      effect: 'forbid',
      principals: { anyUser: true },
      actions: ['gpu-fleet.write'],
      resources: { services: ['gpu-fleet'] },
    });
    expect(compiled.errors).toEqual([]);
    expect(compiled.ok).toBe(true);
    await createPolicy(tenant(), { policyId: 'spec-freeze', name: 'Freeze Device Center', cedar: compiled.cedar, spec: compiled.spec }, 'tester');
    try {
      const decision = await deviceCenterCall(administrator(), 'POST');
      expect(decision.allowed).toBe(false);
      expect(decision.reasons).toContain('custom:spec-freeze');
      expect((await deviceCenterCall(administrator(), 'GET')).allowed).toBe(true);
    } finally {
      await deletePolicy(tenant(), 'spec-freeze');
    }
  });
});
