/**
 * Audit retention on every backend, with the real stores:
 *
 *   - the operator purge takes audit rows past the asked age (never below the floor) and never the destruction
 *     records; it leaves a `retention.purge` record (origin operator, who and why) and a `retention.audit.deleted`;
 *   - the scheduled sweep ages audit out past its class days and records that too;
 *   - a tenant purge leaves the audit trail alone.
 *
 * Rows are written now; the runs look at them from a later "now".
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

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

import { reloadConfig } from '@/lib/core/config';
import type { DatabaseProvider } from '@/lib/database';
import { planWork, runWork } from '@/lib/retention/engine';
import { runOperatorPurge, sweepTenant } from '@/lib/retention/scheduler';
import { describeForEachProvider } from './db-parity.helper';

const DAY = 86_400_000;

describeForEachProvider('retention: the audit trail', (getDb) => {
  let db: DatabaseProvider;
  let tenant: { tenantDbName: string; tenantId: string; tenantSlug: string };
  let run = 0;
  const inTenant = <T,>(fn: () => Promise<T>) => db.runWithTenant!(tenant.tenantDbName, fn);

  beforeEach(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    run += 1;
    const slug = `raud-${Date.now()}-${run}-${Math.random().toString(36).slice(2, 6)}`;
    const created = await db.createTenant({ companyName: 'T', slug, dbName: `tenant_${slug}`, licenseType: 'ENTERPRISE', ownerId: 'pending' });
    tenant = { tenantDbName: `tenant_${slug}`, tenantId: String(created._id), tenantSlug: slug };
  });

  afterEach(() => {
    delete process.env.RETENTION_DRY_RUN;
    reloadConfig();
  });

  const seed = () => inTenant(async () => {
    await db.createAuditLog({ tenantId: tenant.tenantId, actorType: 'user', actorEmail: 'a@acme.test', service: 'agents', action: 'write', event: 'agent.updated', outcome: 'success' } as never);
    // A destruction record from an earlier run: it has its own, longer duration and is never purged by hand.
    await db.createAuditLog({ tenantId: tenant.tenantId, actorType: 'system', service: 'retention', action: 'admin', event: 'retention.sweep', outcome: 'success', metadata: { deleted: 1 } } as never);
  });
  const logs = () => inTenant(() => db.listAuditLogs({ limit: 100 }));

  it('the operator purge deletes audit past the asked age, keeps the destruction records, and records both', async () => {
    await seed();
    const later = new Date(Date.now() + 500 * DAY);

    const result = await runOperatorPurge(tenant, {
      mode: { kind: 'olderThan', days: 400 }, classes: ['audit'], by: 'ops on-call', reason: 'CASE-7',
    }, { now: later, lockWaitMs: 0 });

    expect(result).toMatchObject({ deleted: 1, errors: 0 });
    const rows = await logs();
    expect(rows.filter((row) => row.service === 'agents')).toEqual([]);
    expect(rows.filter((row) => row.event === 'retention.sweep')).toHaveLength(1);
    const purge = rows.find((row) => row.event === 'retention.purge');
    expect(purge?.metadata).toMatchObject({ origin: 'operator', operator: 'ops on-call', reason: 'CASE-7', deleted: 1 });
    const audit = rows.find((row) => row.event === 'retention.audit.deleted');
    expect(audit?.metadata).toMatchObject({
      mechanism: 'purge', origin: 'operator', operator: 'ops on-call', deleted: 1,
      lines: [expect.objectContaining({ target: 'audit_logs', collection: 'audit_logs', days: 400, deleted: 1 })],
    });
  });

  it('the operator purge takes a row\'s stored file first (the file remover runs in its slices), then the row', async () => {
    // The pointer names a file record that is gone: nothing left to remove, so the row may go.
    await inTenant(() => db.createBrowserSessionEvent({
      tenantId: tenant.tenantId, projectId: 'p1', sessionId: 'op-files', sequence: 1, type: 'screenshot', status: 'success',
      artifact: { bucketKey: 'shots', fileId: 'no-such-file', objectKey: 'browser/x.png', contentType: 'image/png' },
    } as never));
    const result = await runOperatorPurge(tenant, {
      mode: { kind: 'olderThan', days: 1 }, classes: ['trace'], by: 'ops',
    }, { now: new Date(Date.now() + 10 * DAY), lockWaitMs: 0 });

    // Without the remover the row would stay and the item would fail ("No file remover").
    expect(result.errors).toBe(0);
    expect(await inTenant(() => db.listBrowserSessionEvents('op-files'))).toEqual([]);
  });

  it('the operator purge never goes below the floor', async () => {
    await seed();
    const result = await runOperatorPurge(tenant, {
      mode: { kind: 'olderThan', days: 0 }, classes: ['audit'], by: 'ops',
    }, { now: new Date(Date.now() + 100 * DAY), lockWaitMs: 0 });

    expect(result.deleted).toBe(0);
    expect((await logs()).filter((row) => row.service === 'agents')).toHaveLength(1);
    expect((await logs()).some((row) => row.event === 'retention.audit.deleted')).toBe(false);
  });

  it('the scheduled sweep ages audit out past its class days and records it', async () => {
    process.env.RETENTION_DRY_RUN = 'false';
    reloadConfig();
    await seed();

    await sweepTenant(tenant, new Date(Date.now() + 400 * DAY));

    const rows = await logs();
    expect(rows.filter((row) => row.service === 'agents')).toEqual([]);
    const audit = rows.find((row) => row.event === 'retention.audit.deleted');
    expect(audit?.metadata).toMatchObject({ mechanism: 'sweep', deleted: 1, lines: [expect.objectContaining({ target: 'audit_logs', days: 365 })] });
    // The earlier destruction record (the seeded one: no dryRun key) outlives the audit class; this sweep wrote its own.
    const sweeps = rows.filter((row) => row.event === 'retention.sweep').map((row) => row.metadata as { dryRun?: boolean; deleted?: number });
    expect(sweeps.filter((m) => m.dryRun === undefined)).toHaveLength(1);
    expect(sweeps.filter((m) => m.dryRun === false && m.deleted === 1)).toHaveLength(1);
  });

  it('a tenant purge leaves the audit trail alone, whatever the age', async () => {
    await seed();
    const later = new Date(Date.now() + 2000 * DAY);
    for (const mode of [{ kind: 'policy' as const }, { kind: 'olderThan' as const, days: 0 }]) {
      const items = planWork({ preset: 'standard', classes: {}, projects: {} }, { mode, purgeBy: 'tenant', now: later });
      await inTenant(() => runWork(db, items, { dryRun: false, batchSize: 100, deadline: Date.now() + 60_000 }));
    }
    expect((await logs()).filter((row) => row.service === 'agents')).toHaveLength(1);
  });
});
