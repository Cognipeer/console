/**
 * API token auth refuses every token of a suspended tenant with 403 `tenant_suspended`, on every request (also when the
 * token record comes from the auth cache), and still authenticates other tenants.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  db: {
    findApiTokenByHash: vi.fn(),
    findTenantById: vi.fn(),
    switchToTenant: vi.fn(),
    findUserById: vi.fn(),
    findUserProject: vi.fn(),
    listGroupMembersByUser: vi.fn(),
    listGroupProjectsByProject: vi.fn(),
    updateTokenLastUsedByHash: vi.fn(),
  },
  ensureDefaultProject: vi.fn(),
  cache: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
}));

vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(async () => h.db),
  runWithTenantScope: vi.fn(async (_dbName: string, fn: (db: unknown) => unknown) => fn(h.db)),
}));
vi.mock('@/lib/core/cache', () => ({ getCache: vi.fn(async () => h.cache) }));
vi.mock('@/lib/core/asyncTask', () => ({
  fireAndForget: (_label: string, fn: () => Promise<void>) => { fn().catch(() => undefined); },
}));
vi.mock('@/lib/services/projects/projectService', () => ({ ensureDefaultProject: h.ensureDefaultProject }));

import { registerTenantSuspensionCheck, TENANT_SUSPENDED_MESSAGE } from '@/enterprise/tenant-access';
import { ApiTokenAuthError, requireApiTokenFromHeader } from '@/lib/services/apiTokenAuth';

const AUTH = 'Bearer cgate_secret';

function useTenant(id: string): void {
  h.db.findApiTokenByHash.mockResolvedValue({ _id: 'tok-1', tenantId: id, userId: 'u1', projectId: 'p1' });
  h.db.findTenantById.mockResolvedValue({ _id: id, dbName: `db_${id}`, slug: id, licenseType: 'FREE' });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.cache.get.mockResolvedValue(undefined);
  h.db.updateTokenLastUsedByHash.mockResolvedValue(undefined);
  h.db.findUserById.mockResolvedValue({ _id: 'u1', role: 'owner', tenantId: 't1' });
  h.db.findUserProject.mockResolvedValue(null);
  h.db.listGroupMembersByUser.mockResolvedValue([]);
  h.db.listGroupProjectsByProject.mockResolvedValue([]);
  h.ensureDefaultProject.mockResolvedValue({ _id: 'p-default' });
  registerTenantSuspensionCheck((id) => id === 'tenant-x');
});
afterEach(() => registerTenantSuspensionCheck(null));

describe('API token auth: tenant suspension', () => {
  it('throws ApiTokenAuthError 403 tenant_suspended for a suspended tenant', async () => {
    useTenant('tenant-x');
    const error = await requireApiTokenFromHeader(AUTH).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ApiTokenAuthError);
    expect(error).toMatchObject({ message: TENANT_SUSPENDED_MESSAGE, status: 403 });
    expect((error as ApiTokenAuthError & { code?: string }).code).toBe('tenant_suspended');
    expect(h.db.updateTokenLastUsedByHash).not.toHaveBeenCalled();
  });

  it('does not refuse a tenant that is not suspended', async () => {
    useTenant('t1');
    await expect(requireApiTokenFromHeader(AUTH)).resolves.toBeTruthy();
  });
});
