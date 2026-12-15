/**
 * Tenant offboarding, the parts the three-backend lifecycle test (integration/tenant-offboarding-parity.test.ts) does
 * not reach: the closed-tenant set and its reload, a failed step recorded and retried, the pass going on past a failed
 * tenant and skipping finished tombstones, the certificate digest, and the request's own checks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ITenant } from '@/lib/database';

const h = vi.hoisted(() => ({
  tenants: [] as Array<Record<string, unknown>>,
  config: { database: { provider: 'sqlite', singleDatabase: false }, offboarding: { windowDays: 30, billingYears: 10 }, retention: { auditMinDays: 365 } },
  /** The main tables' rows of the tenant, by key. */
  mainRows: {} as Record<string, string[]>,
  deleteMainRows: vi.fn(),
  listMainKeys: vi.fn(),
  countMainRows: vi.fn(),
  /** Fault injection: the next conditional writes that fail as if the process died before them. */
  failWrites: 0,
}));

const db = {
  findTenantById: vi.fn(async (id: string) => {
    const tenant = h.tenants.find((t) => t._id === id);
    return tenant ? structuredClone(tenant) : null;
  }),
  updateTenant: vi.fn(async (id: string, patch: Record<string, unknown>) => {
    const tenant = h.tenants.find((t) => t._id === id);
    if (!tenant) return null;
    Object.assign(tenant, structuredClone(patch));
    if (tenant.lifecycleStatus === null) delete tenant.lifecycleStatus;
    return structuredClone(tenant);
  }),
  transitionTenantOffboarding: vi.fn(async (
    id: string,
    expected: { lifecycleStatus: string | null; etag: string | null },
    patch: Record<string, unknown>,
  ) => {
    if (h.failWrites > 0) {
      h.failWrites -= 1;
      throw new Error('process died');
    }
    const tenant = h.tenants.find((t) => t._id === id);
    if (!tenant) return null;
    if ((tenant.lifecycleStatus ?? null) !== expected.lifecycleStatus) return null;
    const off = tenant.offboarding as { etag?: string } | undefined;
    if ((off?.etag ?? null) !== expected.etag) return null;
    Object.assign(tenant, structuredClone(patch));
    if (tenant.lifecycleStatus === null) delete tenant.lifecycleStatus;
    return structuredClone(tenant);
  }),
  listTenants: vi.fn(async () => structuredClone(h.tenants)),
  listTenantMainRowKeys: h.listMainKeys,
  deleteTenantMainRowsByKeys: h.deleteMainRows,
  countTenantMainRows: h.countMainRows,
  createAuditLog: vi.fn(async () => undefined),
  iamDocList: vi.fn(async () => []),
};

vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(async () => db),
  runWithTenantScope: async (_name: string, fn: (d: unknown) => unknown) => fn(db),
}));
vi.mock('@/lib/core/config', () => ({ getConfig: () => h.config }));
vi.mock('@/lib/core/logger', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) }));
vi.mock('@/lib/core/cache', () => {
  const locks = new Set<string>();
  return {
    getCache: async () => ({
      acquireLock: async (key: string) => (locks.has(key) ? undefined : (locks.add(key), key)),
      releaseLock: async (key: string) => { locks.delete(key); },
    }),
  };
});
vi.mock('@/lib/tenancy/offboardingStorage', () => ({
  purgeTenantStorage: vi.fn(async () => ({ done: true })),
}));

import {
  addClosedTenantDbs,
  armTenantClosureGuard,
  assertTenantOpen,
  isTenantDbClosed,
  markTenantDbClosed,
  resetClosedTenantsForTests,
  runAsTenantPurge,
  startClosedTenantRefresh,
  TenantClosedError,
  TenantClosureUnavailableError,
} from '@/lib/database/tenantClosure';
import {
  certificateDigest,
  describeOffboarding,
  operatorWindow,
  requestTenantOffboarding,
  runOffboardingPass,
  runTenantOffboarding,
} from '@/lib/tenancy/offboarding';
import { offboardingMainTables } from '@/lib/tenancy/offboardingRegistry';

const MINUTE = 60_000;

function tenant(id: string, extra: Record<string, unknown> = {}) {
  return { _id: id, slug: id, dbName: `tenant_${id}`, companyName: id.toUpperCase(), licenseType: 'ENTERPRISE', ...extra };
}

/** deleteTenantMainRowsByKeys on `h.mainRows`: the rows with those keys go; returns how many there were. */
async function deleteKeys(table: string, _field: string, _tenantId: string, keys: string[]): Promise<number> {
  const before = h.mainRows[table] ?? [];
  h.mainRows[table] = before.filter((key) => !keys.includes(key));
  return before.length - h.mainRows[table].length;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetClosedTenantsForTests();
  h.config.database = { provider: 'sqlite', singleDatabase: false };
  h.mainRows = {};
  h.listMainKeys.mockReset().mockImplementation(async (table: string, _f: string, _t: string, limit: number) =>
    (h.mainRows[table] ?? []).slice(0, limit));
  h.deleteMainRows.mockReset().mockImplementation(deleteKeys);
  h.countMainRows.mockReset().mockImplementation(async (table: string) => (h.mainRows[table] ?? []).length);
  h.failWrites = 0;
  h.config.offboarding.windowDays = 30;
});

afterEach(() => {
  resetClosedTenantsForTests();
});

describe('the closed-tenant set', () => {
  it('refuses a closed database, except inside that tenant\'s purge', async () => {
    expect(() => assertTenantOpen('tenant_a')).not.toThrow();
    markTenantDbClosed('tenant_a');
    expect(() => assertTenantOpen('tenant_a')).toThrow(TenantClosedError);
    expect(() => assertTenantOpen('tenant_b')).not.toThrow();
    await runAsTenantPurge('tenant_a', async () => { expect(() => assertTenantOpen('tenant_a')).not.toThrow(); });
    await runAsTenantPurge('tenant_b', async () => { expect(() => assertTenantOpen('tenant_a')).toThrow(TenantClosedError); });
    const error = new TenantClosedError();
    expect(error).toMatchObject({ statusCode: 410, code: 'tenant_closed' });
  });

  it('reloads from the main database, and keeps the last set when a reload fails', async () => {
    const onError = vi.fn();
    await startClosedTenantRefresh(async () => ['tenant_x', 'tenant_y'], onError);
    expect(isTenantDbClosed('tenant_x') && isTenantDbClosed('tenant_y')).toBe(true);
    resetClosedTenantsForTests();
    addClosedTenantDbs(['tenant_x']);
    await startClosedTenantRefresh(async () => { throw new Error('main db down'); }, onError);
    expect(onError).toHaveBeenCalled();
    expect(isTenantDbClosed('tenant_x')).toBe(true);
  });

  it('refuses every tenant binding as unavailable once armed, until the set has been read (PR review: fail closed)', async () => {
    vi.useFakeTimers();
    try {
      armTenantClosureGuard();
      expect(() => assertTenantOpen('tenant_a')).toThrow(TenantClosureUnavailableError);
      await runAsTenantPurge('tenant_a', async () => { expect(() => assertTenantOpen('tenant_a')).not.toThrow(); });

      const onError = vi.fn();
      const load = vi.fn<() => Promise<string[]>>()
        .mockRejectedValueOnce(new Error('main db down'))
        .mockResolvedValue(['tenant_x']);
      await startClosedTenantRefresh(load, onError);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(() => assertTenantOpen('tenant_a')).toThrow(TenantClosureUnavailableError);

      // The first load is retried within seconds, not at the next minute's reload.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(load).toHaveBeenCalledTimes(2);
      expect(() => assertTenantOpen('tenant_a')).not.toThrow();
      expect(() => assertTenantOpen('tenant_x')).toThrow(TenantClosedError);
      expect(new TenantClosureUnavailableError()).toMatchObject({ statusCode: 503, code: 'tenant_closure_unavailable' });
    } finally {
      resetClosedTenantsForTests();
      vi.useRealTimers();
    }
  });

  it('only adds: a reload read before a local close does not reopen it, and one reload runs at a time (PR review)', async () => {
    let finish!: (names: string[]) => void;
    const load = vi.fn(() => new Promise<string[]>((resolve) => { finish = resolve; }));
    const first = startClosedTenantRefresh(load, vi.fn());
    const second = startClosedTenantRefresh(load, vi.fn());
    // Closed on this node while the reload, which read the main database before that, is still running.
    markTenantDbClosed('tenant_late');
    finish(['tenant_x']);
    await Promise.all([first, second]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(isTenantDbClosed('tenant_late')).toBe(true);
    expect(isTenantDbClosed('tenant_x')).toBe(true);
  });
});

describe('the purge run', () => {
  it('records a failed step (lastError, attempts), then the next run retries and goes on', async () => {
    const t0 = new Date('2026-12-01T00:00:00.000Z');
    h.tenants = [tenant('acme', {
      lifecycleStatus: 'purging',
      offboarding: { requestedAt: t0.toISOString(), requestedBy: 'crm', origin: 'crm', windowDays: 0, purgeAfter: t0.toISOString(), purgeStartedAt: t0.toISOString(), steps: {} },
    })];
    h.mainRows = { api_tokens: ['tok-1'] };
    h.deleteMainRows.mockRejectedValueOnce(new Error('main db timeout'));
    await expect(runTenantOffboarding('acme', () => t0)).rejects.toThrow('main db timeout');
    expect(h.tenants[0].offboarding).toMatchObject({ lastError: 'main db timeout', attempts: 1 });
    expect(isTenantDbClosed('tenant_acme')).toBe(true);

    expect(await runTenantOffboarding('acme', () => t0)).toBe('waiting');
    const off = h.tenants[0].offboarding as Record<string, unknown>;
    expect(off.lastError).toBeUndefined();
    expect(Object.keys(off.steps as object)).toEqual(['access']);
  });

  describe('counts what each run removed, once, through the journal', () => {
    const t0 = new Date('2026-12-01T00:00:00.000Z');
    const [first, second] = offboardingMainTables().filter((t) => t.phase === 'access').map((t) => t.table);
    beforeEach(() => {
      h.tenants = [tenant('acme', {
        lifecycleStatus: 'purging',
        offboarding: { etag: 'e0', requestedAt: t0.toISOString(), requestedBy: 'crm', origin: 'crm', windowDays: 0, purgeAfter: t0.toISOString(), purgeStartedAt: t0.toISOString(), steps: {} },
      })];
      h.mainRows = { [first]: ['a1'], [second]: ['b1', 'b2'] };
    });
    const accessCounts = () => ((h.tenants[0].offboarding as { steps: Record<string, { counts: Record<string, number> }> }).steps.access.counts);
    /** Every access table is stated, zero included; the two with rows once each. */
    const expectedAccess = () => ({
      ...Object.fromEntries(offboardingMainTables().filter((t) => t.phase === 'access').map((t) => [t.table, 0])),
      [first]: 1,
      [second]: 2,
    });

    it('keeps a table deleted before a later table failed, and counts it once after the retry', async () => {
      h.deleteMainRows.mockImplementationOnce(deleteKeys).mockImplementationOnce(async () => { throw new Error('directory unavailable'); });

      await expect(runTenantOffboarding('acme', () => t0)).rejects.toThrow('directory unavailable');
      expect(h.mainRows[first]).toEqual([]);
      expect((h.tenants[0].offboarding as { progress: unknown }).progress).toMatchObject({
        step: 'access', counts: { [first]: 1 }, pending: { table: second, keys: ['b1', 'b2'] },
      });

      expect(await runTenantOffboarding('acme', () => t0)).toBe('waiting');
      expect(accessCounts()).toEqual(expectedAccess());
    });

    it('counts a table once when the run died between its delete and its record', async () => {
      // The claim of the first table and its delete land; the write that counts it does not.
      h.deleteMainRows.mockImplementationOnce(async (...args: Parameters<typeof deleteKeys>) => {
        h.failWrites = 1;
        return deleteKeys(...args);
      });
      await expect(runTenantOffboarding('acme', () => t0)).rejects.toThrow('process died');
      expect(h.mainRows[first]).toEqual([]);

      expect(await runTenantOffboarding('acme', () => t0)).toBe('waiting');
      expect(accessCounts()).toEqual(expectedAccess());
    });

    it('counts the rows a dead run deleted and the rows that arrived before the retry, each once (PR review: N+M, not max)', async () => {
      // The first table's claimed row is deleted, the record of it fails, and a late writer adds another row.
      h.deleteMainRows.mockImplementationOnce(async (...args: Parameters<typeof deleteKeys>) => {
        const n = await deleteKeys(...args);
        h.failWrites = 1;
        h.mainRows[first] = [...(h.mainRows[first] ?? []), 'a2'];
        return n;
      });
      await expect(runTenantOffboarding('acme', () => t0)).rejects.toThrow('process died');
      expect(h.mainRows[first]).toEqual(['a2']);

      expect(await runTenantOffboarding('acme', () => t0)).toBe('waiting');
      expect(h.mainRows[first]).toEqual([]);
      expect(accessCounts()).toEqual({ ...expectedAccess(), [first]: 2 });
    });

    it('settles a later table\'s claim a dead run left before an earlier table claims its late rows (PR review)', async () => {
      // The second table's batch is deleted and the record of it fails; then a late row lands in the first table.
      h.deleteMainRows.mockImplementationOnce(deleteKeys).mockImplementationOnce(async (...args: Parameters<typeof deleteKeys>) => {
        const n = await deleteKeys(...args);
        h.failWrites = 1;
        h.mainRows[first] = ['a2'];
        return n;
      });
      await expect(runTenantOffboarding('acme', () => t0)).rejects.toThrow('process died');
      expect((h.tenants[0].offboarding as { progress: unknown }).progress).toMatchObject({
        step: 'access', counts: { [first]: 1 }, pending: { table: second, keys: ['b1', 'b2'] },
      });

      expect(await runTenantOffboarding('acme', () => t0)).toBe('waiting');
      expect(h.mainRows).toEqual({ [first]: [], [second]: [] });
      expect(accessCounts()).toEqual({ ...expectedAccess(), [first]: 2 });
    });
  });

  it('stops before the access step when a hold was committed after the tenant was closed (PR review)', async () => {
    const t0 = new Date('2026-12-01T00:00:00.000Z');
    h.tenants = [tenant('acme', {
      lifecycleStatus: 'purging',
      offboarding: { etag: 'e0', requestedAt: t0.toISOString(), requestedBy: 'crm', origin: 'crm', windowDays: 0, purgeAfter: t0.toISOString(), purgeStartedAt: t0.toISOString(), steps: {} },
    })];
    h.mainRows = { api_tokens: ['tok-1'] };
    db.iamDocList.mockImplementation((async () => [{ _id: 'hold:case-1' }]) as never);
    try {
      expect(await runTenantOffboarding('acme', () => t0)).toBe('blocked');
      expect(h.deleteMainRows).not.toHaveBeenCalled();
      expect(h.mainRows.api_tokens).toEqual(['tok-1']);
      expect(h.tenants[0].offboarding).toMatchObject({ blockedBy: 'legal_hold', steps: {} });
    } finally {
      db.iamDocList.mockImplementation((async () => []) as never);
    }
  });

  it('goes on past a tenant whose run fails, and leaves finished tombstones alone', async () => {
    const now = new Date('2026-12-01T00:00:00.000Z');
    const scheduled = (id: string) => tenant(id, {
      lifecycleStatus: 'scheduled_for_deletion',
      offboarding: { requestedAt: now.toISOString(), requestedBy: 'crm', origin: 'crm', windowDays: 0, purgeAfter: now.toISOString() },
    });
    h.tenants = [
      scheduled('bad'),
      scheduled('good'),
      tenant('done', { lifecycleStatus: 'deleted', offboarding: { certificate: { auditDroppedAt: 'x', billingDeletedAt: 'y' } } }),
      tenant('active'),
    ];
    db.iamDocList.mockImplementation((async () => {
      if (db.iamDocList.mock.calls.length === 1) throw new Error('tenant db unreachable');
      return [];
    }) as never);
    const outcomes = await runOffboardingPass(() => new Date(now.getTime() + MINUTE));
    expect(outcomes).toEqual({ bad: 'failed', good: 'waiting' });
    db.iamDocList.mockImplementation((async () => []) as never);
  });
});

describe('the certificate digest', () => {
  it('does not depend on key order, and changes with the content', () => {
    const a = { tenantId: 't', tenantSlug: 's', companyName: 'C', requestedAt: '1', requestedBy: 'crm', purgeStartedAt: '2', deletedAt: '3', steps: { access: { doneAt: '2', counts: { a: 1, b: 2 } } }, auditKeepUntil: '4', billingKeepUntil: '5' };
    const b = { billingKeepUntil: '5', auditKeepUntil: '4', steps: { access: { counts: { b: 2, a: 1 }, doneAt: '2' } }, deletedAt: '3', purgeStartedAt: '2', requestedBy: 'crm', requestedAt: '1', companyName: 'C', tenantSlug: 's', tenantId: 't' };
    expect(certificateDigest(a)).toBe(certificateDigest(b));
    expect(certificateDigest({ ...a, digest: 'ignored' })).toBe(certificateDigest(a));
    expect(certificateDigest({ ...a, deletedAt: '3b' })).not.toBe(certificateDigest(a));
    expect(certificateDigest(a)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('a deletion request', () => {
  beforeEach(() => {
    h.tenants = [tenant('acme')];
  });

  it('takes the deployment window when it names none', async () => {
    const now = new Date('2026-11-15T00:00:00.000Z');
    const updated = await requestTenantOffboarding('acme', { requestedBy: 'crm', origin: 'crm' }, now);
    expect(updated.offboarding).toMatchObject({ windowDays: 30, purgeAfter: '2026-12-15T00:00:00.000Z' });
    expect(describeOffboarding(updated)).toMatchObject({ status: 'scheduled_for_deletion', purgeAfter: '2026-12-15T00:00:00.000Z', stepsDone: [] });
    expect(db.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ event: 'tenant.offboarding.requested' }));
  });

  it('refuses a window out of range, a missing requester, an unknown tenant and a single-database deployment', async () => {
    await expect(requestTenantOffboarding('acme', { requestedBy: 'crm', origin: 'crm', windowDays: 366 })).rejects.toMatchObject({ status: 400, code: 'invalid_window' });
    await expect(requestTenantOffboarding('acme', { requestedBy: ' ', origin: 'crm' })).rejects.toMatchObject({ status: 400 });
    await expect(requestTenantOffboarding('nobody', { requestedBy: 'crm', origin: 'crm' })).rejects.toMatchObject({ status: 404 });
    h.config.database = { provider: 'mongodb', singleDatabase: true };
    await expect(requestTenantOffboarding('acme', { requestedBy: 'crm', origin: 'crm' })).rejects.toMatchObject({ status: 409, code: 'single_database' });
  });

  it('gives each request its own id, and checks a confirmed request against the tenant read under the lock', async () => {
    const confirm = vi.fn(async (current: ITenant) => {
      expect(current.lifecycleStatus).toBeUndefined();
      return 14;
    });
    const updated = await requestTenantOffboarding('acme', { requestedBy: 'crm', origin: 'crm', windowDays: 30, confirm });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(updated.offboarding).toMatchObject({ windowDays: 14, requestId: expect.any(String) });

    // A refused confirmation schedules nothing.
    h.tenants = [tenant('acme')];
    const refusal = Object.assign(new Error('preview again'), { status: 409, code: 'preview_stale' });
    await expect(requestTenantOffboarding('acme', { requestedBy: 'crm', origin: 'crm', confirm: async () => { throw refusal; } }))
      .rejects.toBe(refusal);
    expect(h.tenants[0].lifecycleStatus).toBeUndefined();
  });

  it('answers 409 offboarding_busy when a run keeps the tenant past the wait, and changes nothing', async () => {
    const { getCache } = await import('@/lib/core/cache');
    const cache = await getCache();
    const held = await cache.acquireLock('tenant-offboarding:acme', 60);
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    try {
      const asked = requestTenantOffboarding('acme', { requestedBy: 'crm', origin: 'crm' }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(await asked).toMatchObject({ status: 409, code: 'offboarding_busy' });
    } finally {
      vi.useRealTimers();
      await cache.releaseLock('tenant-offboarding:acme', held!);
    }
    expect(h.tenants[0].lifecycleStatus).toBeUndefined();
    expect(db.transitionTenantOffboarding).not.toHaveBeenCalled();
  });

  it('never lands a write prepared before a request and its cancel (the record\'s etag moved on)', async () => {
    const { cancelTenantOffboarding } = await import('@/lib/tenancy/offboarding');
    const stale = structuredClone(h.tenants[0]);
    await requestTenantOffboarding('acme', { requestedBy: 'crm', origin: 'crm' });
    await cancelTenantOffboarding('acme', { cancelledBy: 'crm' });
    expect(h.tenants[0]).toMatchObject({ offboarding: { etag: expect.any(String), cancelledBy: 'crm' } });
    expect(h.tenants[0].lifecycleStatus).toBeUndefined();

    // A writer that read the tenant before both (it had no record then) is refused.
    const written = await db.transitionTenantOffboarding('acme', { lifecycleStatus: null, etag: (stale.offboarding as { etag?: string } | undefined)?.etag ?? null }, {
      lifecycleStatus: 'scheduled_for_deletion', offboarding: { requestedBy: 'old-decision' },
    });
    expect(written).toBeNull();
    expect(h.tenants[0].lifecycleStatus).toBeUndefined();
  });
});

describe('the operator\'s window', () => {
  it('checks the window in effect, the argument or the deployment default, and gives that same window', () => {
    const acme = { slug: 'acme' };
    expect(operatorWindow(acme, {})).toBe(30);
    expect(operatorWindow(acme, { windowDays: 10 })).toBe(10);

    // A short deployment default needs the confirmation as much as a short argument does.
    h.config.offboarding.windowDays = 0;
    expect(() => operatorWindow(acme, {})).toThrow(expect.objectContaining({ status: 400, code: 'confirmation_required' }));
    expect(() => operatorWindow(acme, { confirm: 'other' })).toThrow(expect.objectContaining({ code: 'confirmation_required' }));
    expect(operatorWindow(acme, { confirm: 'acme' })).toBe(0);
    expect(operatorWindow(acme, { windowDays: 30 })).toBe(30);
    expect(() => operatorWindow(acme, { windowDays: 3 })).toThrow(expect.objectContaining({ code: 'confirmation_required' }));
    expect(operatorWindow(acme, { windowDays: 3, confirm: 'acme' })).toBe(3);
  });
});
