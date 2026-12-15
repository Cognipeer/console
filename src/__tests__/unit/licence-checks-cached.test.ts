/**
 * Licence / module / service checks are served from caches, not from the database on every request:
 *   shared cache (30 s, deleted by the licence write paths)  +  3 s in-process memo  +  single-flight.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  store: new Map<string, { value: unknown; exp: number }>(),
  cacheDown: false,
  dbDown: false,
  findTenantById: vi.fn(),
  listTenants: vi.fn(),
  tenants: new Map<string, Record<string, unknown>>(),
  gate: null as null | Promise<void>,
}));

vi.mock('@/lib/core/cache', () => ({
  getCache: async () => {
    if (hoisted.cacheDown) throw new Error('cache down');
    return {
      get: async (key: string) => {
        const hit = hoisted.store.get(key);
        if (!hit || hit.exp <= Date.now()) return undefined;
        return JSON.parse(JSON.stringify(hit.value));
      },
      set: async (key: string, value: unknown, ttl: number) => {
        hoisted.store.set(key, { value, exp: Date.now() + ttl * 1000 });
      },
      del: async (key: string) => {
        hoisted.store.delete(key);
      },
    };
  },
}));

vi.mock('@/lib/database', () => ({
  getDatabase: async () => ({
    findTenantById: async (id: string) => {
      hoisted.findTenantById(id);
      if (hoisted.dbDown) throw new Error('db down');
      if (hoisted.gate) await hoisted.gate;
      return hoisted.tenants.get(id) ?? null;
    },
    listTenants: async () => {
      await hoisted.listTenants();
      return [...hoisted.tenants.values()];
    },
  }),
}));

import { resolveLiveLicenseForTenant, isTenantModuleLicensed } from '@/lib/license/tenantLicense';
import { invalidateEnterpriseLicenseCache } from '@/lib/license/enterprise-license-cache';
import { invalidateTenantLicenseState } from '@/lib/limits/invalidate';
import {
  clearServiceAvailabilityMemo,
  isServiceEnabled,
  resetTenantDbNameMapForTests,
  resolveTenantId,
} from '@/lib/services/availability/serviceAvailability';

function tenantWith(id: string, allow: string[], dbName = `db_${id}`) {
  return {
    _id: id,
    dbName,
    licenseStatus: 'active',
    licenseType: 'PROFESSIONAL',
    licenseId: `lic-${id}`,
    licensePayload: { licenseType: 'PROFESSIONAL', services: { allow } },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-04T10:00:00Z'));
  hoisted.store.clear();
  hoisted.tenants.clear();
  hoisted.cacheDown = false;
  hoisted.dbDown = false;
  hoisted.gate = null;
  hoisted.findTenantById.mockClear();
  hoisted.listTenants.mockClear();
  clearServiceAvailabilityMemo();
  resetTenantDbNameMapForTests();
  hoisted.tenants.set('t1', tenantWith('t1', ['flows']));
  hoisted.tenants.set('t2', tenantWith('t2', ['sso']));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('licence checks are cached', () => {
  it('serves repeated module checks from the cache: one database read', async () => {
    for (let i = 0; i < 25; i += 1) {
      expect(await isTenantModuleLicensed('t1', 'flows')).toBe(true);
      expect(await isTenantModuleLicensed('t1', 'sso')).toBe(false);
    }
    expect(hoisted.findTenantById).toHaveBeenCalledTimes(1);
  });

  it('shares one read between concurrent cold requests (single-flight)', async () => {
    let release!: () => void;
    hoisted.gate = new Promise<void>((resolve) => { release = resolve; });
    const calls = Array.from({ length: 20 }, () => isServiceEnabled({ tenantId: 't1' }, 'flows'));
    await vi.advanceTimersByTimeAsync(0);
    release();
    expect((await Promise.all(calls)).every(Boolean)).toBe(true);
    expect(hoisted.findTenantById).toHaveBeenCalledTimes(1);
  });

  it('does not mix tenants', async () => {
    expect(await isTenantModuleLicensed('t1', 'flows')).toBe(true);
    expect(await isTenantModuleLicensed('t2', 'flows')).toBe(false);
    expect(await isTenantModuleLicensed('t2', 'sso')).toBe(true);
    expect(await isTenantModuleLicensed('t1', 'sso')).toBe(false);
    expect(hoisted.findTenantById.mock.calls.map((c) => c[0]).sort()).toEqual(['t1', 't2']);
  });

  it('re-reads after the 3 s memo and the 30 s shared TTL have passed', async () => {
    await isTenantModuleLicensed('t1', 'flows');
    // Past the memo, inside the shared TTL: the shared cache answers.
    await vi.advanceTimersByTimeAsync(5_000);
    await isTenantModuleLicensed('t1', 'flows');
    expect(hoisted.findTenantById).toHaveBeenCalledTimes(1);
    // Past the shared TTL: the database is read once more, and a revoked licence is seen.
    hoisted.tenants.set('t1', tenantWith('t1', []));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await isTenantModuleLicensed('t1', 'flows')).toBe(false);
    expect(hoisted.findTenantById).toHaveBeenCalledTimes(2);
  });

  it('takes a licence change at once on this node when the write path invalidates', async () => {
    expect(await isTenantModuleLicensed('t1', 'flows')).toBe(true);
    hoisted.tenants.set('t1', tenantWith('t1', ['sso']));
    // Without invalidation the old answer is served.
    expect(await isTenantModuleLicensed('t1', 'flows')).toBe(true);
    await invalidateTenantLicenseState('t1');
    expect(await isTenantModuleLicensed('t1', 'flows')).toBe(false);
    expect(await isTenantModuleLicensed('t1', 'sso')).toBe(true);
    expect(hoisted.findTenantById).toHaveBeenCalledTimes(2);
  });

  it('another node sees the change through the shared cache within the memo (3 s)', async () => {
    expect(await isTenantModuleLicensed('t1', 'flows')).toBe(true);
    hoisted.tenants.set('t1', tenantWith('t1', ['sso']));
    // The write happened on another node: it deleted the shared key; this node still holds its memo.
    await invalidateEnterpriseLicenseCache('t1');
    await vi.advanceTimersByTimeAsync(3_001);
    expect(await isTenantModuleLicensed('t1', 'flows')).toBe(false);
  });

  it('a read that started before an invalidation does not write its old result back', async () => {
    let release!: () => void;
    hoisted.gate = new Promise<void>((resolve) => { release = resolve; });
    const stale = resolveLiveLicenseForTenant('t1');
    await vi.advanceTimersByTimeAsync(0);
    hoisted.tenants.set('t1', tenantWith('t1', ['sso']));
    await invalidateEnterpriseLicenseCache('t1');
    release();
    await stale;
    hoisted.gate = null;
    const fresh = await resolveLiveLicenseForTenant('t1');
    expect(fresh.services?.allow).toEqual(['sso']);
  });

  it('fails closed when the database cannot be read, and does not hammer it', async () => {
    hoisted.dbDown = true;
    for (let i = 0; i < 10; i += 1) {
      expect(await isTenantModuleLicensed('t1', 'flows')).toBe(false);
    }
    expect(hoisted.findTenantById).toHaveBeenCalledTimes(1);
    // Recovers on the next lookup after the memo.
    hoisted.dbDown = false;
    await vi.advanceTimersByTimeAsync(3_001);
    expect(await isTenantModuleLicensed('t1', 'flows')).toBe(true);
  });

  it('a cache that cannot be read is a miss, not a denial', async () => {
    hoisted.cacheDown = true;
    expect(await isTenantModuleLicensed('t1', 'flows')).toBe(true);
    expect(await isTenantModuleLicensed('t1', 'sso')).toBe(false);
  });

  it('an unknown database name does not list every tenant on each ask', async () => {
    for (let i = 0; i < 10; i += 1) {
      expect(await resolveTenantId({ tenantDbName: 'db_nobody' })).toBeNull();
    }
    expect(hoisted.listTenants).toHaveBeenCalledTimes(1);
    expect(await resolveTenantId({ tenantDbName: 'db_t2' })).toBe('t2');
    expect(hoisted.listTenants).toHaveBeenCalledTimes(1);
    // A name asked for before its tenant existed is looked up again once the miss has expired.
    hoisted.tenants.set('t3', tenantWith('t3', [], 'db_nobody'));
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await resolveTenantId({ tenantDbName: 'db_nobody' })).toBe('t3');
    expect(hoisted.listTenants).toHaveBeenCalledTimes(2);
  });

  it('a tenant created right after the list was read is found on the first ask, with its own licence', async () => {
    expect(await isServiceEnabled({ tenantDbName: 'db_t1' }, 'flows')).toBe(true);
    hoisted.tenants.set('t3', tenantWith('t3', ['sso']));
    expect(await isServiceEnabled({ tenantDbName: 'db_t3' }, 'flows')).toBe(false);
    expect(hoisted.listTenants).toHaveBeenCalledTimes(2);
  });

  it('a list that cannot be read keeps the names already known, and is read again on the next ask', async () => {
    expect(await isServiceEnabled({ tenantDbName: 'db_t2' }, 'flows')).toBe(false);
    await vi.advanceTimersByTimeAsync(61_000);
    hoisted.listTenants.mockRejectedValueOnce(new Error('db down'));
    // The licence of the tenant still decides: the package is not taken as "everything".
    expect(await isServiceEnabled({ tenantDbName: 'db_t2' }, 'flows')).toBe(false);
    hoisted.tenants.set('t3', tenantWith('t3', []));
    hoisted.listTenants.mockRejectedValueOnce(new Error('db down'));
    expect(await resolveTenantId({ tenantDbName: 'db_t3' })).toBeNull();
    expect(await resolveTenantId({ tenantDbName: 'db_t3' })).toBe('t3');
  });
});
