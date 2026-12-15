/**
 * Tenant offboarding on every backend, with the real stores:
 *
 *   - the lifecycle fields round-trip, and `listTenants()` leaves closed tenants out unless asked;
 *   - a closed tenant's database refuses every binding, except inside its purge;
 *   - `purgeTenantDatabase` keeps the audit trail when asked, then removes everything; `deleteTenantMainRows` one
 *     tenant's main-database rows, and `listTenantMainRowKeys` / `deleteTenantMainRowsByKeys` a batch of them by key;
 *   - a run counts what it deleted once (a dead run's claim, rows written late), and a hold stops it before any step;
 *   - the whole lifecycle: request → export window → closed → access, storage, data, verify → deleted with a
 *     certificate → audit trail dropped after its floor → billing records after their years. Holds win.
 *
 * Time moves through the `now` the runs are given.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const hoisted = vi.hoisted(() => ({ getDatabase: vi.fn() }));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    runWithTenantScope: async (tenantDbName: string, fn: (db: DatabaseProvider) => unknown) => {
      const db = await hoisted.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});

import { getCache } from '@/lib/core/cache';
import type { DatabaseProvider, ITenantOffboarding } from '@/lib/database';
import {
  isTenantDbClosed,
  markTenantDbClosed,
  resetClosedTenantsForTests,
  runAsTenantPurge,
  TenantClosedError,
} from '@/lib/database/tenantClosure';
import {
  auditCollections,
  cancelTenantOffboarding,
  certificateDigest,
  OffboardingError,
  requestTenantOffboarding,
  runTenantOffboarding,
} from '@/lib/tenancy/offboarding';
import { previewTenantOffboarding, verifyConfirmationToken } from '@/lib/tenancy/offboardingPreview';
import { describeForEachProvider } from './db-parity.helper';

const MINUTE = 60_000;
const DAY = 86_400_000;

describeForEachProvider('tenant offboarding', (getDb) => {
  let db: DatabaseProvider;
  let tenant: { dbName: string; id: string; slug: string };
  let run = 0;
  const inTenant = <T,>(fn: () => Promise<T>) => db.runWithTenant!(tenant.dbName, fn);
  const inPurge = <T,>(fn: () => Promise<T>) => runAsTenantPurge(tenant.dbName, () => inTenant(fn));

  beforeEach(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    run += 1;
    const slug = `offb-${Date.now()}-${run}-${Math.random().toString(36).slice(2, 6)}`;
    const created = await db.createTenant({ companyName: 'Acme', slug, dbName: `tenant_${slug}`, licenseType: 'ENTERPRISE', ownerId: 'pending' });
    tenant = { dbName: `tenant_${slug}`, id: String(created._id), slug };
  });

  afterEach(() => {
    resetClosedTenantsForTests();
  });

  const seed = async () => {
    await inTenant(async () => {
      await db.createUser({
        tenantId: tenant.id, email: `u-${tenant.slug}@acme.example`, name: 'U', password: '$2b$10$x', role: 'admin', licenseId: 'ENTERPRISE', features: [],
      });
      await db.createAuditLog({ tenantId: tenant.id, actorType: 'user', actorEmail: 'a@acme.example', service: 'agents', action: 'write', event: 'agent.updated', outcome: 'success' } as never);
    });
    await db.registerUserInDirectory({
      email: `u-${tenant.slug}@acme.example`, tenantId: tenant.id, tenantSlug: tenant.slug, tenantDbName: tenant.dbName, tenantCompanyName: 'Acme',
    });
    await db.createApiToken({ userId: 'u1', tenantId: tenant.id, label: 'ci', tokenHash: `h-${tenant.slug}`, tokenPrefix: 'cp_test' });
    await db.incrementPlanUsageMonthly(tenant.id, '2026-11', { searches: 3 });
  };
  const users = () => inPurge(() => db.listUsers({ includeExternal: true }));
  /** The users left after a purge: SQLite drops the table (nothing to read), the others leave it empty. */
  const usersLeft = () => users().catch((error: unknown) => {
    if (/no such table/.test(String(error))) return [];
    throw error;
  });
  const auditRows = () => inPurge(() => db.listAuditLogs({ limit: 100 }));
  const reload = async () => (await db.findTenantById(tenant.id))!;

  it('round-trips the lifecycle fields; listTenants leaves closed tenants out unless asked', async () => {
    const offboarding: ITenantOffboarding = {
      requestedAt: '2026-11-15T10:00:00.000Z', requestedBy: 'crm', origin: 'crm', windowDays: 30,
      purgeAfter: '2026-12-15T10:00:00.000Z', steps: { access: { doneAt: '2026-12-15T11:00:00.000Z', counts: { api_tokens: 2 } } },
    };
    await db.updateTenant(tenant.id, { lifecycleStatus: 'scheduled_for_deletion', offboarding });
    expect(await reload()).toMatchObject({ lifecycleStatus: 'scheduled_for_deletion', offboarding });
    expect((await db.listTenants()).some((t) => String(t._id) === tenant.id)).toBe(true);

    await db.updateTenant(tenant.id, { lifecycleStatus: 'purging' });
    expect((await db.listTenants()).some((t) => String(t._id) === tenant.id)).toBe(false);
    expect((await db.listTenants({ includeClosed: true })).find((t) => String(t._id) === tenant.id))
      .toMatchObject({ lifecycleStatus: 'purging', offboarding });

    // A cancel clears the status: it reads as absent, as a tenant that never had one.
    await db.updateTenant(tenant.id, { lifecycleStatus: null });
    const cleared = await reload();
    expect(cleared.lifecycleStatus).toBeUndefined();
    expect('lifecycleStatus' in cleared).toBe(false);
  });

  it("refuses to bind a closed tenant's database, except inside its purge", async () => {
    await seed();
    markTenantDbClosed(tenant.dbName);
    await expect(inTenant(() => db.listUsers())).rejects.toBeInstanceOf(TenantClosedError);
    await expect(db.switchToTenant(tenant.dbName)).rejects.toBeInstanceOf(TenantClosedError);
    expect(await users()).toHaveLength(1);
    // Another tenant's purge scope does not open it.
    await expect(runAsTenantPurge('tenant_other', () => inTenant(() => db.listUsers()))).rejects.toBeInstanceOf(TenantClosedError);
  });

  const lateUser = (n: number) => ({
    tenantId: tenant.id, email: `late${n}-${tenant.slug}@acme.example`, name: 'Late', password: '$2b$10$x', role: 'user' as const,
    licenseId: 'ENTERPRISE', features: [],
  });

  it('refuses the writes of code that bound the tenant before it closed; its reads go on, and the purge still writes (PR review)', async () => {
    await seed();
    // Bound while the tenant was open, as a job that started before the closure.
    await inTenant(async () => {
      expect(await db.listUsers({ includeExternal: true })).toHaveLength(1);
      markTenantDbClosed(tenant.dbName);
      await expect(db.createUser(lateUser(1))).rejects.toBeInstanceOf(TenantClosedError);
      await expect(db.createAuditLog({
        tenantId: tenant.id, actorType: 'user', actorEmail: 'a@acme.example', service: 'agents', action: 'write', event: 'agent.updated', outcome: 'success',
      } as never)).rejects.toBeInstanceOf(TenantClosedError);
      expect(await db.listUsers({ includeExternal: true })).toHaveLength(1);
      expect(await db.listAuditLogs({ limit: 100 })).toHaveLength(1);
    });
    // The purge is the one writer a closed tenant has.
    await inPurge(async () => {
      await db.createUser(lateUser(2));
    });
    expect(await users()).toHaveLength(2);
  });

  it("refuses a late user from a job bound before the closure, so a purge retried after a lost count counts what there was, through to the certificate (PR review)", async () => {
    await seed();
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    // A job that bound the tenant while it was open, and writes once the purge has failed to store its count.
    const job = inTenant(async () => {
      await released;
      return db.createUser(lateUser(1));
    });
    const t0 = new Date(Date.now() + MINUTE);
    await requestTenantOffboarding(tenant.id, { requestedBy: 'crm', origin: 'crm', windowDays: 0 }, t0);
    const t1 = new Date(t0.getTime() + MINUTE);
    expect(await runTenantOffboarding(tenant.id, () => t1)).toBe('waiting');
    expect(isTenantDbClosed(tenant.dbName)).toBe(true);
    const write = db.transitionTenantOffboarding.bind(db);
    const spy = vi.spyOn(db, 'transitionTenantOffboarding').mockImplementation(async (id, expected, patch) => {
      const progress = patch.offboarding?.progress;
      if (progress?.step === 'data' && !progress.pending && progress.counts.users) throw new Error('process died');
      return write(id, expected, patch);
    });
    const t2 = new Date(t1.getTime() + 16 * MINUTE);
    try {
      await expect(runTenantOffboarding(tenant.id, () => t2)).rejects.toThrow('process died');
    } finally {
      spy.mockRestore();
    }
    expect((await reload()).offboarding?.progress).toMatchObject({ step: 'data', pending: { rows: expect.objectContaining({ users: 1 }) } });

    release();
    await expect(job).rejects.toBeInstanceOf(TenantClosedError);
    expect(await usersLeft()).toEqual([]);

    expect(await runTenantOffboarding(tenant.id, () => t2)).toBe('waiting');
    expect((await reload()).offboarding?.steps?.data?.counts.users).toBe(1);
    expect(await runTenantOffboarding(tenant.id, () => new Date(t2.getTime() + 61 * MINUTE))).toBe('deleted');
    const certificate = (await reload()).offboarding!.certificate!;
    expect(certificate.steps.data.counts.users).toBe(1);
    expect(certificate.digest).toBe(certificateDigest(certificate));
    // A later run changes nothing.
    await runTenantOffboarding(tenant.id, () => new Date(t2.getTime() + 62 * MINUTE));
    expect((await reload()).offboarding!.certificate).toEqual(certificate);
  });

  type HeldHandle = {
    collection?: (name: string) => { insertOne(doc: object): Promise<unknown>; countDocuments(): Promise<number> };
    prepare?: (sql: string) => { run(...args: unknown[]): unknown; get(...args: unknown[]): unknown };
  };
  /** The handle every tenant query of the provider takes (protected: the providers' own seam). */
  const tenantHandle = () => (db as unknown as { getTenantDb(): HeldHandle }).getTenantDb();

  it('refuses a write through a collection or statement taken while the tenant was open, when it runs after the closure (PR review)', async () => {
    await seed();
    await inTenant(async () => {
      const handle = tenantHandle();
      if (handle.collection) {
        const users = handle.collection('users');
        markTenantDbClosed(tenant.dbName);
        await expect(users.insertOne({ tenantId: tenant.id, email: 'late@acme.example' })).rejects.toBeInstanceOf(TenantClosedError);
        expect(await users.countDocuments()).toBe(1);
      } else {
        const remove = handle.prepare!('DELETE FROM users WHERE tenantId = ?');
        const count = handle.prepare!('SELECT COUNT(*) AS n FROM users');
        markTenantDbClosed(tenant.dbName);
        await expect(Promise.resolve().then(() => remove.run(tenant.id))).rejects.toBeInstanceOf(TenantClosedError);
        expect(Number(((await count.get()) as { n: number | string }).n)).toBe(1);
      }
    });
    // The purge's own scope writes through the same kind of handle.
    await inPurge(async () => {
      const handle = tenantHandle();
      if (handle.collection) {
        await handle.collection('users').insertOne({ tenantId: tenant.id, email: 'purge@acme.example' });
        expect(await handle.collection('users').countDocuments()).toBe(2);
      } else {
        expect(await handle.prepare!('DELETE FROM users WHERE tenantId = ?').run(tenant.id)).toMatchObject({ changes: 1 });
      }
    });
  });

  it('refuses the insert of a dataset creation that took its collection before the closure and resumed after it, through to the certificate (PR review)', async ({ skip }) => {
    // MongoDB's dataset creation awaits its transaction check between taking its collection and inserting; SQLite's
    // runs at once, and PostgreSQL checks each statement where it runs.
    if (typeof (db as unknown as Record<string, unknown>).fitsOneItemTransaction !== 'function') skip();
    await seed();
    const dataset = (key: string) => ({
      tenantId: tenant.id, projectId: 'p1', key, name: key, source: 'manual' as const, createdBy: 'u1',
      items: [{ id: `${key}-1`, input: [{ role: 'user' as const, content: 'x' }] }],
    });
    await inTenant(() => db.createEvaluationDataset(dataset('first')));
    let reached!: () => void;
    const paused = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const provider = db as unknown as { fitsOneItemTransaction: () => Promise<boolean> };
    const check = vi.spyOn(provider, 'fitsOneItemTransaction').mockImplementation(async () => {
      reached();
      await released;
      return false;
    });
    const job = inTenant(() => db.createEvaluationDataset(dataset('late')));
    await paused;

    const t0 = new Date(Date.now() + MINUTE);
    await requestTenantOffboarding(tenant.id, { requestedBy: 'crm', origin: 'crm', windowDays: 0 }, t0);
    const t1 = new Date(t0.getTime() + MINUTE);
    expect(await runTenantOffboarding(tenant.id, () => t1)).toBe('waiting');
    const write = db.transitionTenantOffboarding.bind(db);
    const spy = vi.spyOn(db, 'transitionTenantOffboarding').mockImplementation(async (id, expected, patch) => {
      const progress = patch.offboarding?.progress;
      if (progress?.step === 'data' && !progress.pending && progress.counts.users) throw new Error('process died');
      return write(id, expected, patch);
    });
    const t2 = new Date(t1.getTime() + 16 * MINUTE);
    try {
      await expect(runTenantOffboarding(tenant.id, () => t2)).rejects.toThrow('process died');
    } finally {
      spy.mockRestore();
    }

    release();
    try {
      await expect(job).rejects.toBeInstanceOf(TenantClosedError);
    } finally {
      check.mockRestore();
    }
    expect(await runTenantOffboarding(tenant.id, () => t2)).toBe('waiting');
    expect(await runTenantOffboarding(tenant.id, () => new Date(t2.getTime() + 61 * MINUTE))).toBe('deleted');
    const certificate = (await reload()).offboarding!.certificate!;
    const removed = (table: string) => Object.values(certificate.steps).reduce((sum, step) => sum + (step.counts[table] ?? 0), 0);
    expect(removed('evaluation_datasets')).toBe(1);
    expect(removed('evaluation_dataset_items')).toBe(1);
    expect(certificate.digest).toBe(certificateDigest(certificate));
  });

  it('purgeTenantDatabase keeps the audit trail when asked, then removes everything', async () => {
    await seed();
    await inTenant(async () => {
      for (const n of [2, 3]) {
        await db.createUser({
          tenantId: tenant.id, email: `u${n}-${tenant.slug}@acme.example`, name: 'U', password: '$2b$10$x', role: 'user', licenseId: 'ENTERPRISE', features: [],
        });
      }
    });
    markTenantDbClosed(tenant.dbName);
    const keep = ['audit_logs', 'config_audit_logs', 'mcp_audit_logs'];
    const removed: Record<string, number> = {};
    let calls = 0;
    // The smallest budget (one row per batch, one full batch per call) still moves forward to the end.
    for (; calls < 20; calls += 1) {
      const result = await runAsTenantPurge(tenant.dbName, () => db.purgeTenantDatabase(tenant.dbName, { keep, batchSize: 1, maxBatches: 1 }));
      for (const [table, n] of Object.entries(result.removed)) removed[table] = (removed[table] ?? 0) + n;
      if (result.done) break;
    }
    expect(calls).toBeLessThan(20);
    expect(removed.users).toBe(3);
    expect(removed.audit_logs).toBeUndefined();
    expect(await usersLeft()).toEqual([]);
    expect((await auditRows()).map((r) => r.event)).toEqual(['agent.updated']);

    const again = await runAsTenantPurge(tenant.dbName, () => db.purgeTenantDatabase(tenant.dbName, { keep: [], batchSize: 100, maxBatches: 100 }));
    expect(again.done).toBe(true);
    expect(again.removed.audit_logs).toBe(1);
    expect(await auditRows()).toEqual([]);
  });

  it("deleteTenantMainRows removes one tenant's rows of one table", async () => {
    await seed();
    const other = { tenantId: 'other-tenant', email: `o-${tenant.slug}@acme.example` };
    await db.registerUserInDirectory({ ...other, tenantSlug: 'other', tenantDbName: 'tenant_other', tenantCompanyName: 'Other' });
    expect(await db.deleteTenantMainRows('tenant_user_directory', 'tenantId', tenant.id)).toBe(1);
    expect(await db.listTenantsForUser(`u-${tenant.slug}@acme.example`)).toEqual([]);
    expect(await db.listTenantsForUser(other.email)).toHaveLength(1);
    expect(await db.deleteTenantMainRows('api_tokens', 'tenantId', tenant.id)).toBe(1);
    expect(await db.listTenantApiTokens(tenant.id)).toEqual([]);
    expect(await db.deleteTenantMainRows('no_such_table', 'tenantId', tenant.id)).toBe(0);
    expect(await db.deleteTenantMainRows('api_tokens', 'no_such_field', tenant.id)).toBe(0);
    await db.deleteTenantMainRows('tenant_user_directory', 'tenantId', other.tenantId);
  });

  it("listTenantMainRowKeys lists one tenant's rows in batches; deleteTenantMainRowsByKeys deletes only those", async () => {
    await seed();
    for (const n of [2, 3]) {
      await db.createApiToken({ userId: 'u1', tenantId: tenant.id, label: `ci-${n}`, tokenHash: `h${n}-${tenant.slug}`, tokenPrefix: 'cp_test' });
    }
    const otherTenant = `other-${tenant.slug}`;
    await db.createApiToken({ userId: 'u2', tenantId: otherTenant, label: 'other', tokenHash: `ho-${tenant.slug}`, tokenPrefix: 'cp_test' });

    const firstTwo = await db.listTenantMainRowKeys('api_tokens', 'tenantId', tenant.id, 2);
    const all = await db.listTenantMainRowKeys('api_tokens', 'tenantId', tenant.id, 500);
    expect(firstTwo).toHaveLength(2);
    expect(all).toHaveLength(3);
    expect(all.slice(0, 2)).toEqual(firstTwo);
    // Another tenant's keys delete nothing under this tenant.
    const otherKeys = await db.listTenantMainRowKeys('api_tokens', 'tenantId', otherTenant, 10);
    expect(otherKeys).toHaveLength(1);
    expect(await db.deleteTenantMainRowsByKeys('api_tokens', 'tenantId', tenant.id, otherKeys)).toBe(0);
    expect(await db.deleteTenantMainRowsByKeys('api_tokens', 'tenantId', tenant.id, firstTwo)).toBe(2);
    expect(await db.listTenantMainRowKeys('api_tokens', 'tenantId', tenant.id, 500)).toEqual(all.slice(2));
    expect(await db.listTenantApiTokens(otherTenant)).toHaveLength(1);

    // A table without an id column (SQLite's rowid, the PostgreSQL baseline's rowid column, MongoDB's _id).
    const directory = await db.listTenantMainRowKeys('tenant_user_directory', 'tenantId', tenant.id, 10);
    expect(directory).toHaveLength(1);
    expect(await db.deleteTenantMainRowsByKeys('tenant_user_directory', 'tenantId', tenant.id, directory)).toBe(1);
    expect(await db.listTenantsForUser(`u-${tenant.slug}@acme.example`)).toEqual([]);

    expect(await db.listTenantMainRowKeys('no_such_table', 'tenantId', tenant.id, 10)).toEqual([]);
    expect(await db.listTenantMainRowKeys('api_tokens', 'no_such_field', tenant.id, 10)).toEqual([]);
    expect(await db.deleteTenantMainRowsByKeys('no_such_table', 'tenantId', tenant.id, ['1'])).toBe(0);
    expect(await db.deleteTenantMainRowsByKeys('api_tokens', 'tenantId', tenant.id, [])).toBe(0);
    await db.deleteTenantMainRowsByKeys('api_tokens', 'tenantId', otherTenant, otherKeys);
  });

  it('deletes an access row written after the access step in the data and verify steps, and counts it there (PR review)', async () => {
    await seed();
    const t0 = new Date(Date.now() + MINUTE);
    await requestTenantOffboarding(tenant.id, { requestedBy: 'crm', origin: 'crm', windowDays: 0 }, t0);
    const t1 = new Date(t0.getTime() + MINUTE);
    expect(await runTenantOffboarding(tenant.id, () => t1)).toBe('waiting');
    expect((await reload()).offboarding?.steps?.access?.counts.api_tokens).toBe(1);

    // A node that authorized a write before the closure reached it.
    await db.createApiToken({ userId: 'u1', tenantId: tenant.id, label: 'late', tokenHash: `late-${tenant.slug}`, tokenPrefix: 'cp_test' });
    const t2 = new Date(t1.getTime() + 16 * MINUTE);
    expect(await runTenantOffboarding(tenant.id, () => t2)).toBe('waiting');
    expect(await db.listTenantApiTokens(tenant.id)).toEqual([]);
    expect((await reload()).offboarding?.steps?.data?.counts.api_tokens).toBe(1);

    await db.createApiToken({ userId: 'u1', tenantId: tenant.id, label: 'later', tokenHash: `later-${tenant.slug}`, tokenPrefix: 'cp_test' });
    expect(await runTenantOffboarding(tenant.id, () => new Date(t2.getTime() + 61 * MINUTE))).toBe('deleted');
    expect(await db.listTenantApiTokens(tenant.id)).toEqual([]);
    const certificate = (await reload()).offboarding!.certificate!;
    expect(certificate.steps.verify.counts.api_tokens).toBe(1);
    expect(certificate.steps.access.counts.api_tokens).toBe(1);
  });

  it('counts the rows a dead run deleted and the rows written before the retry, each once (PR review)', async () => {
    await seed();
    const t0 = new Date(Date.now() + MINUTE);
    await requestTenantOffboarding(tenant.id, { requestedBy: 'crm', origin: 'crm', windowDays: 0 }, t0);
    // The token's delete lands; the write that counts it does not (as if the process died there).
    const write = db.transitionTenantOffboarding.bind(db);
    let died = false;
    const spy = vi.spyOn(db, 'transitionTenantOffboarding').mockImplementation(async (id, expected, patch) => {
      const progress = patch.offboarding?.progress;
      if (!died && progress?.step === 'access' && !progress.pending && progress.counts.api_tokens) {
        died = true;
        throw new Error('process died');
      }
      return write(id, expected, patch);
    });
    const t1 = new Date(t0.getTime() + MINUTE);
    try {
      await expect(runTenantOffboarding(tenant.id, () => t1)).rejects.toThrow('process died');
    } finally {
      spy.mockRestore();
    }
    expect(await db.listTenantApiTokens(tenant.id)).toEqual([]);
    expect((await reload()).offboarding?.progress).toMatchObject({ step: 'access', pending: { table: 'api_tokens', keys: [expect.any(String)] } });

    // A late token lands before the retry: the retry counts the claimed row and the late one.
    await db.createApiToken({ userId: 'u1', tenantId: tenant.id, label: 'late', tokenHash: `late-${tenant.slug}`, tokenPrefix: 'cp_test' });
    expect(await runTenantOffboarding(tenant.id, () => t1)).toBe('waiting');
    expect(await db.listTenantApiTokens(tenant.id)).toEqual([]);
    expect((await reload()).offboarding?.steps?.access?.counts.api_tokens).toBe(2);
  });

  it('counts the directory row a dead run deleted once, when a late token lands before the retry, through to the certificate (PR review)', async () => {
    await seed();
    const t0 = new Date(Date.now() + MINUTE);
    await requestTenantOffboarding(tenant.id, { requestedBy: 'crm', origin: 'crm', windowDays: 0 }, t0);
    // The token is counted; the directory row's delete lands and the write that counts it does not.
    const write = db.transitionTenantOffboarding.bind(db);
    let died = false;
    const spy = vi.spyOn(db, 'transitionTenantOffboarding').mockImplementation(async (id, expected, patch) => {
      const progress = patch.offboarding?.progress;
      if (!died && progress?.step === 'access' && !progress.pending && progress.counts.tenant_user_directory) {
        died = true;
        throw new Error('process died');
      }
      return write(id, expected, patch);
    });
    const t1 = new Date(t0.getTime() + MINUTE);
    try {
      await expect(runTenantOffboarding(tenant.id, () => t1)).rejects.toThrow('process died');
    } finally {
      spy.mockRestore();
    }
    expect((await reload()).offboarding?.progress).toMatchObject({
      step: 'access', counts: { api_tokens: 1 }, pending: { table: 'tenant_user_directory', keys: [expect.any(String)] },
    });

    // A late token, in a table the retry lists before the directory.
    await db.createApiToken({ userId: 'u1', tenantId: tenant.id, label: 'late', tokenHash: `late-${tenant.slug}`, tokenPrefix: 'cp_test' });
    expect(await runTenantOffboarding(tenant.id, () => t1)).toBe('waiting');
    expect(await db.listTenantApiTokens(tenant.id)).toEqual([]);
    expect((await reload()).offboarding?.steps?.access?.counts).toMatchObject({ api_tokens: 2, tenant_user_directory: 1 });

    const t2 = new Date(t1.getTime() + 16 * MINUTE);
    expect(await runTenantOffboarding(tenant.id, () => t2)).toBe('waiting');
    const t3 = new Date(t2.getTime() + 61 * MINUTE);
    expect(await runTenantOffboarding(tenant.id, () => t3)).toBe('deleted');
    const certificate = (await reload()).offboarding!.certificate!;
    expect(certificate.steps.access.counts).toMatchObject({ api_tokens: 2, tenant_user_directory: 1 });
    expect(certificate.digest).toBe(certificateDigest(certificate));
    // Another run counts nothing again.
    expect(await runTenantOffboarding(tenant.id, () => new Date(t3.getTime() + MINUTE))).toBe('idle');
    expect((await reload()).offboarding!.certificate).toEqual(certificate);
  });

  it('stops before the access step when a hold is committed after the tenant was closed (PR review)', async () => {
    await seed();
    const t0 = new Date(Date.now() + MINUTE);
    await requestTenantOffboarding(tenant.id, { requestedBy: 'crm', origin: 'crm', windowDays: 0 }, t0);
    // The hold lands right after the write that closes the tenant, before the run's next step.
    const write = db.transitionTenantOffboarding.bind(db);
    const spy = vi.spyOn(db, 'transitionTenantOffboarding').mockImplementation(async (id, expected, patch) => {
      const updated = await write(id, expected, patch);
      if (patch.lifecycleStatus === 'purging') {
        await inPurge(() => db.iamDocPut('retention_policies', 'hold:case-8', { id: 'case-8', name: 'Case 8' }));
      }
      return updated;
    });
    const t1 = new Date(t0.getTime() + MINUTE);
    try {
      expect(await runTenantOffboarding(tenant.id, () => t1)).toBe('blocked');
    } finally {
      spy.mockRestore();
    }
    let row = await reload();
    expect(row).toMatchObject({ lifecycleStatus: 'purging', offboarding: { blockedBy: 'legal_hold', steps: {} } });
    expect(await db.listTenantApiTokens(tenant.id)).toHaveLength(1);

    await inPurge(() => db.iamDocDelete('retention_policies', 'hold:case-8'));
    expect(await runTenantOffboarding(tenant.id, () => new Date(t1.getTime() + MINUTE))).toBe('waiting');
    row = await reload();
    expect(row.offboarding?.blockedBy).toBeUndefined();
    expect(row.offboarding?.steps?.access?.counts.api_tokens).toBe(1);
    expect(await db.listTenantApiTokens(tenant.id)).toEqual([]);
  });

  it('runs the whole lifecycle to a certificate, then drops the audit trail and the billing records in time', async () => {
    await seed();
    const t0 = new Date(Date.now() + MINUTE);
    await requestTenantOffboarding(tenant.id, { requestedBy: 'crm:contract-end', origin: 'crm', reason: 'Contract ended', windowDays: 30 }, t0);
    expect(await reload()).toMatchObject({ lifecycleStatus: 'scheduled_for_deletion', offboarding: { windowDays: 30, origin: 'crm' } });

    // Inside the window nothing happens.
    expect(await runTenantOffboarding(tenant.id, () => new Date(t0.getTime() + 29 * DAY))).toBe('idle');

    // After it: closed, the access step runs, the storage step waits for the quiet period.
    const t1 = new Date(t0.getTime() + 30 * DAY + MINUTE);
    expect(await runTenantOffboarding(tenant.id, () => t1)).toBe('waiting');
    let row = await reload();
    expect(row.lifecycleStatus).toBe('purging');
    expect(isTenantDbClosed(tenant.dbName)).toBe(true);
    expect(row.offboarding?.steps?.access?.counts).toMatchObject({ api_tokens: 1, tenant_user_directory: 1 });
    expect(await db.listTenantApiTokens(tenant.id)).toEqual([]);
    expect((await db.listTenants()).some((t) => String(t._id) === tenant.id)).toBe(false);
    await expect(inTenant(() => db.listUsers())).rejects.toBeInstanceOf(TenantClosedError);

    // Quiet period over: storage and data run; verify waits an hour.
    const t2 = new Date(t1.getTime() + 16 * MINUTE);
    expect(await runTenantOffboarding(tenant.id, () => t2)).toBe('waiting');
    row = await reload();
    expect(row.offboarding?.steps?.storage?.counts).toEqual({ files: 0, fileBuckets: 0, vectorIndexes: 0 });
    expect(row.offboarding?.steps?.data?.counts.users).toBe(1);
    expect(await usersLeft()).toEqual([]);
    expect((await auditRows()).map((r) => r.event).sort()).toEqual(['agent.updated', 'tenant.offboarding.requested']);

    const t3 = new Date(t2.getTime() + 61 * MINUTE);
    expect(await runTenantOffboarding(tenant.id, () => t3)).toBe('deleted');
    row = await reload();
    expect(row.lifecycleStatus).toBe('deleted');
    const certificate = row.offboarding!.certificate!;
    expect(certificate).toMatchObject({
      tenantId: tenant.id, tenantSlug: tenant.slug, companyName: 'Acme', requestedBy: 'crm:contract-end', reason: 'Contract ended',
      deletedAt: t3.toISOString(),
      auditKeepUntil: new Date(t3.getTime() + 365 * DAY).toISOString(),
    });
    expect(Object.keys(certificate.steps).sort()).toEqual(['access', 'data', 'storage', 'verify']);
    expect(certificate.digest).toBe(certificateDigest(certificate));
    expect(row.licenseKey ?? null).toBeNull();

    // The audit trail stays until its floor has passed.
    expect(await runTenantOffboarding(tenant.id, () => new Date(t3.getTime() + 300 * DAY))).toBe('idle');
    expect(await auditRows()).toHaveLength(2);
    expect(await runTenantOffboarding(tenant.id, () => new Date(t3.getTime() + 366 * DAY))).toBe('idle');
    row = await reload();
    expect(row.offboarding?.certificate?.auditDroppedAt).toBeTruthy();
    expect(row.offboarding?.certificate?.steps.audit?.counts.audit_logs).toBe(2);
    expect(await auditRows()).toEqual([]);
    expect(await db.getPlanUsageMonthly(tenant.id, '2026-11')).toMatchObject({ searches: 3 });

    // The billing records after their years.
    const late = new Date(t3.getTime() + 10 * 366 * DAY);
    expect(await runTenantOffboarding(tenant.id, () => late)).toBe('idle');
    row = await reload();
    expect(row.offboarding?.certificate?.billingDeletedAt).toBe(late.toISOString());
    expect(row.offboarding?.certificate?.steps.billing?.counts.plan_usage_monthly).toBe(1);
    expect(row.offboarding?.certificate?.digest).toBe(certificateDigest(row.offboarding!.certificate!));
    expect(await db.getPlanUsageMonthly(tenant.id, '2026-11')).toEqual({});
  });

  it('waits while a legal hold is in force, and goes on once it is released', async () => {
    await seed();
    const t0 = new Date(Date.now() + MINUTE);
    await requestTenantOffboarding(tenant.id, { requestedBy: 'ops', origin: 'operator', windowDays: 0 }, t0);
    await inTenant(() => db.iamDocPut('retention_policies', 'hold:case-7', { id: 'case-7', name: 'Case 7' }));

    const t1 = new Date(t0.getTime() + MINUTE);
    expect(await runTenantOffboarding(tenant.id, () => t1)).toBe('blocked');
    let row = await reload();
    expect(row).toMatchObject({ lifecycleStatus: 'scheduled_for_deletion', offboarding: { blockedBy: 'legal_hold', blockedAt: t1.toISOString() } });
    expect(isTenantDbClosed(tenant.dbName)).toBe(false);
    expect(await inTenant(() => db.listUsers())).toHaveLength(1);

    await inTenant(() => db.iamDocDelete('retention_policies', 'hold:case-7'));
    expect(await runTenantOffboarding(tenant.id, () => new Date(t1.getTime() + MINUTE))).toBe('waiting');
    row = await reload();
    expect(row.lifecycleStatus).toBe('purging');
    expect(row.offboarding?.blockedBy).toBeUndefined();
  });

  it('cancels before the purge, refuses after it started, and refuses a second request', async () => {
    const t0 = new Date(Date.now() + MINUTE);
    await requestTenantOffboarding(tenant.id, { requestedBy: 'crm', origin: 'crm', windowDays: 7 }, t0);
    await expect(requestTenantOffboarding(tenant.id, { requestedBy: 'crm', origin: 'crm' }, t0))
      .rejects.toMatchObject({ status: 409, code: 'already_scheduled_for_deletion' });

    const cancelled = await cancelTenantOffboarding(tenant.id, { cancelledBy: 'crm:renewed' }, t0);
    expect(cancelled.lifecycleStatus).toBeUndefined();
    expect(cancelled.offboarding).toMatchObject({ cancelledBy: 'crm:renewed', cancelledAt: t0.toISOString() });
    await expect(cancelTenantOffboarding(tenant.id, { cancelledBy: 'crm' }, t0)).rejects.toMatchObject({ code: 'not_scheduled' });

    await requestTenantOffboarding(tenant.id, { requestedBy: 'crm', origin: 'crm', windowDays: 0 }, t0);
    await runTenantOffboarding(tenant.id, () => new Date(t0.getTime() + MINUTE));
    const error = await cancelTenantOffboarding(tenant.id, { cancelledBy: 'crm' }, t0).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OffboardingError);
    expect(error).toMatchObject({ status: 409, code: 'already_purging' });
  });

  it('transitionTenantOffboarding writes only on the expected status and etag, and one of two at once', async () => {
    const off = (etag: string, extra: Partial<ITenantOffboarding> = {}): ITenantOffboarding => ({
      etag, requestId: 'r1', requestedAt: '2026-11-15T10:00:00.000Z', requestedBy: 'crm', origin: 'crm', windowDays: 0,
      purgeAfter: '2026-11-15T10:00:00.000Z', ...extra,
    });
    // Active, never offboarded: only a write that expects exactly that (no record) lands.
    expect(await db.transitionTenantOffboarding(tenant.id, { lifecycleStatus: 'scheduled_for_deletion', etag: null }, { lifecycleStatus: 'purging' })).toBeNull();
    expect(await db.transitionTenantOffboarding(tenant.id, { lifecycleStatus: null, etag: 'e0' }, { lifecycleStatus: 'scheduled_for_deletion', offboarding: off('x') })).toBeNull();
    expect(await db.transitionTenantOffboarding(tenant.id, { lifecycleStatus: null, etag: null }, { lifecycleStatus: 'scheduled_for_deletion', offboarding: off('e1') }))
      .toMatchObject({ lifecycleStatus: 'scheduled_for_deletion', offboarding: off('e1') });
    // Scheduled: the status and the etag must both match.
    expect(await db.transitionTenantOffboarding(tenant.id, { lifecycleStatus: null, etag: 'e1' }, { lifecycleStatus: 'purging' })).toBeNull();
    expect(await db.transitionTenantOffboarding(tenant.id, { lifecycleStatus: 'scheduled_for_deletion', etag: null }, { lifecycleStatus: 'purging' })).toBeNull();
    expect(await db.transitionTenantOffboarding(tenant.id, { lifecycleStatus: 'scheduled_for_deletion', etag: 'e0' }, { lifecycleStatus: 'purging' })).toBeNull();
    expect((await reload()).lifecycleStatus).toBe('scheduled_for_deletion');
    // Cancelled back to active, the record kept: "active, no record" never matches again.
    const cancelled = off('e2', { cancelledAt: '2026-11-15T11:00:00.000Z', cancelledBy: 'crm' });
    expect(await db.transitionTenantOffboarding(tenant.id, { lifecycleStatus: 'scheduled_for_deletion', etag: 'e1' }, { lifecycleStatus: null, offboarding: cancelled }))
      .toMatchObject({ offboarding: cancelled });
    expect(await db.transitionTenantOffboarding(tenant.id, { lifecycleStatus: null, etag: null }, { lifecycleStatus: 'scheduled_for_deletion', offboarding: off('stale') })).toBeNull();
    expect(await reload()).toMatchObject({ offboarding: { etag: 'e2' } });
    // Two writes expecting the same state: one lands, the other finds the tenant moved on.
    const both = await Promise.all([1, 2].map((n) => db.transitionTenantOffboarding(
      tenant.id, { lifecycleStatus: null, etag: 'e2' }, { lifecycleStatus: 'scheduled_for_deletion', offboarding: off(`e3-${n}`) },
    )));
    expect(both.filter((row) => row !== null)).toHaveLength(1);
    expect((await reload()).lifecycleStatus).toBe('scheduled_for_deletion');
  });

  /** Stops a run right before it stores the tenant as closed (after its read of the tenant), until `release()`. */
  function pauseBeforeClosing() {
    const write = db.transitionTenantOffboarding.bind(db);
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const atGate = new Promise<void>((resolve) => { reached = resolve; });
    const spy = vi.spyOn(db, 'transitionTenantOffboarding').mockImplementation(async (id, expected, patch) => {
      if (patch.lifecycleStatus === 'purging') {
        reached();
        await gate;
      }
      return write(id, expected, patch);
    });
    return { atGate, release: () => release(), restore: () => spy.mockRestore() };
  }

  /** As if the run's lock were lost (it expired, or the nodes share no cache): every acquire succeeds. */
  async function loseLocks() {
    const cache = await getCache();
    return vi.spyOn(cache, 'acquireLock').mockImplementation(async () => `lost-${Math.random()}`);
  }

  it('a cancel that lands while a run is between its read and its write wins: the run stores nothing and deletes nothing', async () => {
    await seed();
    const t0 = new Date(Date.now() + MINUTE);
    await requestTenantOffboarding(tenant.id, { requestedBy: 'crm', origin: 'crm', windowDays: 0 }, t0);
    const locks = await loseLocks();
    const pause = pauseBeforeClosing();
    try {
      const running = runTenantOffboarding(tenant.id, () => new Date(t0.getTime() + MINUTE));
      await pause.atGate;
      const cancelled = await cancelTenantOffboarding(tenant.id, { cancelledBy: 'crm:renewed' }, t0);
      expect(cancelled.lifecycleStatus).toBeUndefined();
      pause.release();
      expect(await running).toBe('changed');
    } finally {
      pause.restore();
      locks.mockRestore();
    }

    const row = await reload();
    expect(row.lifecycleStatus).toBeUndefined();
    expect(row.offboarding).toMatchObject({ cancelledBy: 'crm:renewed' });
    expect(isTenantDbClosed(tenant.dbName)).toBe(false);
    // Later runs find nothing to do: the workspace and its data stay.
    expect(await runTenantOffboarding(tenant.id, () => new Date(t0.getTime() + 2 * DAY))).toBe('idle');
    expect(await inTenant(() => db.listUsers())).toHaveLength(1);
    expect(await db.listTenantApiTokens(tenant.id)).toHaveLength(1);
  });

  it('a run that read one request never closes a newer one', async () => {
    await seed();
    const t0 = new Date(Date.now() + MINUTE);
    await requestTenantOffboarding(tenant.id, { requestedBy: 'crm', origin: 'crm', windowDays: 0 }, t0);
    const first = (await reload()).offboarding?.requestId;
    expect(first).toEqual(expect.any(String));
    const locks = await loseLocks();
    const pause = pauseBeforeClosing();
    try {
      const running = runTenantOffboarding(tenant.id, () => new Date(t0.getTime() + MINUTE));
      await pause.atGate;
      // Cancelled and asked for again, with a 30-day window, while the run waits with the first request in hand.
      await cancelTenantOffboarding(tenant.id, { cancelledBy: 'crm' }, t0);
      await requestTenantOffboarding(tenant.id, { requestedBy: 'crm', origin: 'crm', windowDays: 30 }, t0);
      pause.release();
      expect(await running).toBe('changed');
    } finally {
      pause.restore();
      locks.mockRestore();
    }

    const row = await reload();
    expect(row).toMatchObject({ lifecycleStatus: 'scheduled_for_deletion', offboarding: { windowDays: 30 } });
    expect(row.offboarding?.requestId).not.toBe(first);
    expect(isTenantDbClosed(tenant.dbName)).toBe(false);
    expect(await inTenant(() => db.listUsers())).toHaveLength(1);
  });

  it('a request prepared before another request and its cancel never lands, with the lock lost', async () => {
    await seed();
    const t0 = new Date(Date.now() + MINUTE);
    const locks = await loseLocks();
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const atGate = new Promise<void>((resolve) => { reached = resolve; });
    try {
      // The old decision read the tenant (active, never offboarded) and waits on its confirmation check.
      const old = requestTenantOffboarding(tenant.id, {
        requestedBy: 'old-decision', origin: 'crm', confirm: async () => { reached(); await gate; return 0; },
      }, t0).catch((error: unknown) => error);
      await atGate;
      await requestTenantOffboarding(tenant.id, { requestedBy: 'new-decision', origin: 'crm', windowDays: 30 }, t0);
      const cancelled = await cancelTenantOffboarding(tenant.id, { cancelledBy: 'crm:renewed' }, t0);
      expect(cancelled.lifecycleStatus).toBeUndefined();
      release();
      expect(await old).toMatchObject({ status: 409, code: 'offboarding_busy' });
    } finally {
      locks.mockRestore();
    }

    const row = await reload();
    expect(row.lifecycleStatus).toBeUndefined();
    expect(row.offboarding).toMatchObject({ requestedBy: 'new-decision', cancelledBy: 'crm:renewed' });
    expect(await runTenantOffboarding(tenant.id, () => new Date(t0.getTime() + 2 * DAY))).toBe('idle');
    expect(await inTenant(() => db.listUsers())).toHaveLength(1);
  });

  it('a table deleted before a later table failed is counted once, through to the certificate', async () => {
    await seed();
    const t0 = new Date(Date.now() + MINUTE);
    await requestTenantOffboarding(tenant.id, { requestedBy: 'crm', origin: 'crm', windowDays: 0 }, t0);
    const remove = db.deleteTenantMainRowsByKeys.bind(db);
    let failed = false;
    const spy = vi.spyOn(db, 'deleteTenantMainRowsByKeys').mockImplementation(async (table, field, id, keys) => {
      if (table === 'tenant_user_directory' && !failed) {
        failed = true;
        throw new Error('directory unavailable');
      }
      return remove(table, field, id, keys);
    });
    const t1 = new Date(t0.getTime() + MINUTE);
    try {
      await expect(runTenantOffboarding(tenant.id, () => t1)).rejects.toThrow('directory unavailable');
      // The token is gone, and so recorded; the directory row is claimed by its key, not yet counted.
      expect(await db.listTenantApiTokens(tenant.id)).toEqual([]);
      expect((await reload()).offboarding?.progress).toMatchObject({
        step: 'access', counts: { api_tokens: 1 }, pending: { table: 'tenant_user_directory', keys: [expect.any(String)] },
      });
      expect(await runTenantOffboarding(tenant.id, () => t1)).toBe('waiting');
    } finally {
      spy.mockRestore();
    }
    expect((await reload()).offboarding?.steps?.access?.counts).toMatchObject({ api_tokens: 1, tenant_user_directory: 1, plan_limit_events: 0 });

    const t2 = new Date(t1.getTime() + 16 * MINUTE);
    expect(await runTenantOffboarding(tenant.id, () => t2)).toBe('waiting');
    expect(await runTenantOffboarding(tenant.id, () => new Date(t2.getTime() + 61 * MINUTE))).toBe('deleted');
    const certificate = (await reload()).offboarding!.certificate!;
    expect(certificate.steps.access.counts).toMatchObject({ api_tokens: 1, tenant_user_directory: 1, plan_limit_events: 0 });
    expect(certificate.steps.data.counts.users).toBe(1);
    expect(certificate.digest).toBe(certificateDigest(certificate));
  });

  it('a purge call that died before its count was stored is counted from its claim, once', async () => {
    await seed();
    const t0 = new Date(Date.now() + MINUTE);
    await requestTenantOffboarding(tenant.id, { requestedBy: 'crm', origin: 'crm', windowDays: 0 }, t0);
    const t1 = new Date(t0.getTime() + MINUTE);
    expect(await runTenantOffboarding(tenant.id, () => t1)).toBe('waiting');
    // The data step's purge runs, then the write that counts it fails (as if the process died there).
    const write = db.transitionTenantOffboarding.bind(db);
    const spy = vi.spyOn(db, 'transitionTenantOffboarding').mockImplementation(async (id, expected, patch) => {
      const progress = patch.offboarding?.progress;
      if (progress?.step === 'data' && !progress.pending && progress.counts.users) throw new Error('process died');
      return write(id, expected, patch);
    });
    const t2 = new Date(t1.getTime() + 16 * MINUTE);
    try {
      await expect(runTenantOffboarding(tenant.id, () => t2)).rejects.toThrow('process died');
    } finally {
      spy.mockRestore();
    }
    expect(await usersLeft()).toEqual([]);
    expect((await reload()).offboarding?.progress).toMatchObject({ step: 'data', pending: { rows: expect.objectContaining({ users: 1 }) } });

    expect(await runTenantOffboarding(tenant.id, () => t2)).toBe('waiting');
    expect((await reload()).offboarding?.steps?.data?.counts.users).toBe(1);
  });

  it('with the lock, a cancel waits for the run in progress, and is refused once that run has closed the tenant', async () => {
    await seed();
    const t0 = new Date(Date.now() + MINUTE);
    await requestTenantOffboarding(tenant.id, { requestedBy: 'crm', origin: 'crm', windowDays: 0 }, t0);
    const pause = pauseBeforeClosing();
    try {
      const running = runTenantOffboarding(tenant.id, () => new Date(t0.getTime() + MINUTE));
      await pause.atGate;
      const cancelling = cancelTenantOffboarding(tenant.id, { cancelledBy: 'crm' }, t0).catch((e: unknown) => e);
      // The cancel now waits for the run's lock.
      await new Promise((resolve) => setTimeout(resolve, 300));
      pause.release();
      expect(await running).toBe('waiting');
      expect(await cancelling).toMatchObject({ status: 409, code: 'already_purging' });
    } finally {
      pause.restore();
    }
    expect((await reload()).lifecycleStatus).toBe('purging');
  });

  it('previews what the deletion removes and keeps, and its token refuses a preview that is no longer true', async () => {
    await seed();
    const t0 = new Date(Date.now() + MINUTE);
    const preview = await previewTenantOffboarding(await reload(), { windowDays: 30 }, t0);
    expect(preview).toMatchObject({
      tenantId: tenant.id, slug: tenant.slug, companyName: 'Acme', status: 'active', windowDays: 30,
      purgeAfter: new Date(t0.getTime() + 30 * DAY).toISOString(), stores: [], holds: [], blockers: [], auditKeepDays: 365,
    });
    // The tenant database: the user goes, the audit trail stays (until its floor).
    expect(preview.database.deleted.users).toBe(1);
    expect(preview.database.deleted.audit_logs).toBeUndefined();
    expect(preview.database.retained).toEqual({ audit_logs: 1 });
    // The main database: access rows go with the purge, billing rows stay their years.
    expect(preview.mainRows.access).toMatchObject({ api_tokens: 1, tenant_user_directory: 1 });
    expect(preview.mainRows.billing).toMatchObject({ plan_usage_monthly: 1 });
    expect(preview.confirmation.expiresAt).toBe(new Date(t0.getTime() + 15 * MINUTE).toISOString());
    // A preview reads only.
    expect((await reload()).lifecycleStatus).toBeUndefined();
    expect(await inTenant(() => db.listUsers())).toHaveLength(1);

    const token = preview.confirmation.token;
    expect(await verifyConfirmationToken(await reload(), token, {}, t0)).toBe(30);
    expect(await verifyConfirmationToken(await reload(), token, { windowDays: 30 }, t0)).toBe(30);
    await expect(verifyConfirmationToken(await reload(), token, { windowDays: 14 }, t0)).rejects.toMatchObject({ status: 409, code: 'preview_mismatch' });
    await expect(verifyConfirmationToken({ ...(await reload()), _id: 'another-tenant' }, token, {}, t0)).rejects.toMatchObject({ code: 'preview_mismatch' });
    await expect(verifyConfirmationToken(await reload(), token, {}, new Date(t0.getTime() + 16 * MINUTE))).rejects.toMatchObject({ code: 'confirmation_expired' });
    // A token whose claims were changed (a shorter window) no longer carries a valid signature.
    const [version, claims, signature] = token.split('.');
    const forged = [version, Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')), w: 0 })).toString('base64url'), signature].join('.');
    await expect(verifyConfirmationToken(await reload(), forged, {}, t0)).rejects.toMatchObject({ status: 400, code: 'confirmation_invalid' });
    await expect(verifyConfirmationToken(await reload(), 'not-a-token', {}, t0)).rejects.toMatchObject({ code: 'confirmation_invalid' });

    // A hold placed since the preview makes it stale; the new preview shows the hold, which the purge would wait for.
    await inTenant(() => db.iamDocPut('retention_policies', 'hold:case-9', { id: 'case-9', name: 'Case 9', origin: 'operator' }));
    await expect(verifyConfirmationToken(await reload(), token, {}, t0)).rejects.toMatchObject({ status: 409, code: 'preview_stale' });
    const again = await previewTenantOffboarding(await reload(), { windowDays: 30 }, t0);
    expect(again.holds).toEqual([{ id: 'case-9', name: 'Case 9', origin: 'operator' }]);
    expect(again.blockers).toEqual(['legal_hold']);
    expect(await verifyConfirmationToken(await reload(), again.confirmation.token, {}, t0)).toBe(30);

    // A request and a cancel since the preview make it stale too: a token is good for one decision.
    await requestTenantOffboarding(tenant.id, { requestedBy: 'crm', origin: 'crm', windowDays: 30 }, t0);
    await cancelTenantOffboarding(tenant.id, { cancelledBy: 'crm' }, t0);
    await expect(verifyConfirmationToken(await reload(), again.confirmation.token, {}, t0)).rejects.toMatchObject({ code: 'preview_stale' });

    // Once the purge has started there is nothing left to preview.
    await requestTenantOffboarding(tenant.id, { requestedBy: 'ops', origin: 'operator', windowDays: 0 }, t0);
    await inTenant(() => db.iamDocDelete('retention_policies', 'hold:case-9'));
    await runTenantOffboarding(tenant.id, () => new Date(t0.getTime() + MINUTE));
    await expect(previewTenantOffboarding(await reload(), {}, t0)).rejects.toMatchObject({ status: 409, code: 'already_purging' });
  });

  it('keeps every audit collection the registry knows', () => {
    expect(auditCollections()).toEqual(expect.arrayContaining(['audit_logs', 'config_audit_logs', 'mcp_audit_logs']));
  });
});
