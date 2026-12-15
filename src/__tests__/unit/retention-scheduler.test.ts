/**
 * Retention jobs: the scheduled sweep (dry-run records at most daily), per-class
 * enforcement (RETENTION_ENFORCE_CLASSES, pilot tenants, records with per-target
 * cut-offs, watermark reset), and the purge lifecycle - queued, run in slices,
 * cancelled, waiting on the tenant lock, and treated as failed once its process
 * is gone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockDb, type MockDb } from '../helpers/db.mock';

const h = vi.hoisted(() => {
  const store = new Map<string, unknown>();
  const locks = new Set<string>();
  return {
    db: null as unknown,
    store,
    locks,
    published: [] as Array<{ queue: string; job: string; payload: Record<string, unknown>; opts: Record<string, unknown> }>,
    /** A cache key prefix whose writes fail (fault injection). */
    failSetPrefix: null as string | null,
    /** A cache key prefix whose reads fail (fault injection). */
    failGetPrefix: null as string | null,
    // Plan limits (hosted) off unless a test turns them on with retention caps.
    plansOn: false,
    planRetention: {} as Record<string, number>,
  };
});

vi.mock('@/lib/limits/mode', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/limits/mode')>()),
  planLimitsActive: () => h.plansOn,
}));
vi.mock('@/lib/limits/tenantLimits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/limits/tenantLimits')>()),
  resolveTenantPlan: async (tenantId: string) => ({ tenantId, mode: 'on', limits: { retention: h.planRetention } }),
}));

vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(async () => h.db),
  runWithTenantScope: vi.fn(async (_name: string, fn: (db: unknown) => unknown) => fn(h.db)),
}));
vi.mock('@/lib/core/cache', () => ({
  getCache: vi.fn(async () => ({
    name: 'memory',
    get: async (key: string) => {
      if (h.failGetPrefix && key.startsWith(h.failGetPrefix)) throw new Error('cache read down');
      return h.store.get(key);
    },
    set: async (key: string, value: unknown) => {
      if (h.failSetPrefix && key.startsWith(h.failSetPrefix)) throw new Error('cache down');
      h.store.set(key, JSON.parse(JSON.stringify(value)));
    },
    del: async (key: string) => { h.store.delete(key); },
    acquireLock: async (key: string) => (h.locks.has(key) ? undefined : (h.locks.add(key), 'token')),
    releaseLock: async (key: string) => { h.locks.delete(key); },
  })),
}));
vi.mock('@/lib/core/queue', () => ({
  getQueue: vi.fn(async () => ({
    publish: async (queue: string, job: string, payload: Record<string, unknown>, opts: Record<string, unknown> = {}) => {
      h.published.push({ queue, job, payload, opts });
      return 'job-id';
    },
  })),
}));

import { getConfig, reloadConfig } from '@/lib/core/config';
import type { RetentionFilter } from '@/lib/database/provider/types.extended';
import { planWork } from '@/lib/retention/engine';
import {
  RetentionPurgeConflictError,
  cancelPurge,
  enforcedClasses,
  getLastSweep,
  getPurgeStatus,
  previewOperatorPurge,
  requestPurge,
  resetWatermarks,
  runOperatorPurge,
  runPurgeSlice,
  sweepTenant,
} from '@/lib/retention/scheduler';

const tenant = { tenantDbName: 'tenant_acme', tenantId: 'tenant-1', tenantSlug: 'acme' };
const AUDIT_COLLECTIONS = ['audit_logs', 'config_audit_logs', 'mcp_audit_logs'];
const DAY = 86_400_000;
let db: MockDb;

const deletedFrom = () => (db.retentionDeleteBatch.mock.calls as unknown as Array<[string, { before: Date; where?: unknown }]>);
/** The retention documents listed as the stores list them: by id prefix (a hold is not a cleanup record). */
const listing = (docs: Array<{ id: string; updatedAt: Date; data: Record<string, unknown> }>) =>
  async (_collection: string, options: { idPrefix?: string } = {}) => docs.filter((doc) => doc.id.startsWith(options.idPrefix ?? ''));
const auditRecords = () => db.createAuditLog.mock.calls
  .map((call) => call[0] as { event: string; metadata: Record<string, unknown> })
  .filter((entry) => entry.event === 'retention.audit.deleted');

beforeEach(() => {
  h.store.clear();
  h.locks.clear();
  h.published.length = 0;
  h.failSetPrefix = null;
  h.failGetPrefix = null;
  h.plansOn = false;
  h.planRetention = {};
  db = createMockDb();
  h.db = db;
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.RETENTION_DRY_RUN;
  reloadConfig();
});

describe('sweepTenant', () => {
  it('in dry run counts, keeps the summary and leaves a record at most once a day', async () => {
    db.retentionCount.mockResolvedValue(4);

    expect(await sweepTenant(tenant)).toBe(true);
    expect(await sweepTenant(tenant)).toBe(true);

    expect(db.retentionDeleteBatch).not.toHaveBeenCalled();
    expect(db.createAuditLog).toHaveBeenCalledTimes(1);
    expect(db.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      service: 'retention', event: 'retention.sweep', actorType: 'system',
      metadata: expect.objectContaining({ dryRun: true }),
    }));
    expect(await getLastSweep('tenant_acme')).toMatchObject({ dryRun: true, done: true });
    // Nothing was deleted: no audit deletion record.
    expect(auditRecords()).toEqual([]);
  });

  it('a sweep that deletes audit rows writes a record of the audit deletion itself', async () => {
    process.env.RETENTION_DRY_RUN = 'false';
    reloadConfig();
    const now = new Date('2026-10-23T10:00:00.000Z');
    // Two audit rows are past their 365 days (the destruction records, also in audit_logs, are a separate target).
    let auditLeft = 2;
    db.retentionDeleteBatch.mockImplementation(async (collection: string, filter: RetentionFilter) => {
      const isAuditLog = collection === 'audit_logs' && filter.where?.some((w) => w.notIn?.includes('retention'));
      if (!isAuditLog || auditLeft === 0) return 0;
      const n = auditLeft;
      auditLeft = 0;
      return n;
    });

    await sweepTenant(tenant, now);

    const records = auditRecords();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      service: 'retention', actorType: 'system',
      metadata: {
        mechanism: 'sweep', deleted: 2,
        lines: [{ target: 'audit_logs', collection: 'audit_logs', days: 365, deleted: 2, before: new Date(now.getTime() - 365 * DAY).toISOString() }],
      },
    });
  });

  describe('the audit deletion receipt survives a failure after the delete (fault injection)', () => {
    const now = new Date('2026-10-23T10:00:00.000Z');
    beforeEach(() => {
      process.env.RETENTION_DRY_RUN = 'false';
      reloadConfig();
      let auditLeft = 2;
      db.retentionDeleteBatch.mockImplementation(async (collection: string, filter: RetentionFilter) => {
        const isAuditLog = collection === 'audit_logs' && filter.where?.some((w) => w.notIn?.includes('retention'));
        if (!isAuditLog || auditLeft === 0) return 0;
        const n = auditLeft;
        auditLeft = 0;
        return n;
      });
    });

    it('the sweep record fails: the receipt was written first', async () => {
      db.createAuditLog.mockImplementation((async (row: { event: string }) => {
        if (row.event === 'retention.sweep') throw new Error('audit store down');
        return undefined;
      }) as never);

      await expect(sweepTenant(tenant, now)).rejects.toThrow('audit store down');
      expect(auditRecords()).toEqual([expect.objectContaining({ metadata: expect.objectContaining({ mechanism: 'sweep', deleted: 2 }) })]);
    });

    it('the summary cache write fails: the receipt was written first', async () => {
      h.failSetPrefix = 'retention:last-sweep:';

      await expect(sweepTenant(tenant, now)).rejects.toThrow('cache down');
      expect(auditRecords()).toEqual([expect.objectContaining({ metadata: expect.objectContaining({ mechanism: 'sweep', deleted: 2 }) })]);
    });

    it('a watermark read fails after the audit rows are deleted: the run goes on, and the receipt and the record are written', async () => {
      // The deletes run first; the redactions read their watermark after them.
      h.failGetPrefix = 'retention:wm:';

      await sweepTenant(tenant, now);

      expect(auditRecords()).toEqual([expect.objectContaining({ metadata: expect.objectContaining({ mechanism: 'sweep', deleted: 2 }) })]);
      const sweep = db.createAuditLog.mock.calls
        .map(([row]) => row as unknown as { event: string; outcome: string; metadata: { errors: number; deleted: number } })
        .find((row) => row.event === 'retention.sweep');
      // The record keeps what was deleted and counts each redaction whose watermark could not be read as an error.
      expect(sweep?.metadata.deleted).toBe(2);
      expect(sweep?.metadata.errors).toBeGreaterThan(0);
      expect(await getLastSweep('tenant_acme')).toMatchObject({ deleted: 2 });
    });
  });

  it('writes nothing when there is nothing to do', async () => {
    await sweepTenant(tenant);
    expect(db.createAuditLog).not.toHaveBeenCalled();
  });

  it('leaves held data out and names the holds in the summary and the record', async () => {
    db.iamDocList.mockImplementation(listing([{
      id: 'hold:h1',
      updatedAt: new Date(),
      data: {
        name: 'Case 42', scope: { kind: 'tenant' }, classes: ['telemetry'], reason: null, ref: 'CASE-42', origin: 'tenant',
        placedBy: 'owner@acme.test', placedAt: new Date().toISOString(), releasedBy: null, releasedAt: null,
      },
    }]) as never);
    db.retentionCount.mockResolvedValue(4);
    db.retentionCountRedactable.mockResolvedValue(2);

    await sweepTenant(tenant);

    const hold = { id: 'h1', name: 'Case 42', scope: { kind: 'tenant' }, classes: ['telemetry'], origin: 'tenant' };
    const summary = await getLastSweep('tenant_acme');
    expect(summary).toMatchObject({ holds: [hold] });
    expect(summary?.byClass.telemetry).toBeUndefined();
    // A dry run: content is counted, not cleared.
    expect(summary?.byClass.content?.wouldRedact).toBeGreaterThan(0);
    expect(db.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ holds: [hold] }) }));
  });

  it('skips a tenant another job holds', async () => {
    h.locks.add('retention:lock:tenant_acme');
    expect(await sweepTenant(tenant)).toBe(true);
    expect(db.retentionCount).not.toHaveBeenCalled();
  });

  it('cuts at the plan cap in force, starts the grace of a lower one and saves it', async () => {
    const now = new Date('2026-11-15T12:00:00.000Z');
    const contentCutoffs = () => db.retentionCountRedactable.mock.calls
      .filter(([collection]) => collection === 'model_usage_logs')
      .map(([, filter]) => (filter as { before: Date }).before.toISOString());
    h.plansOn = true;
    h.planRetention = { content: 7 };
    const docs = new Map<string, Record<string, unknown>>([['plan-caps', { caps: { content: 14 }, pending: {} }]]);
    db.iamDocGet.mockImplementation(async (_c: string, id: string) => (docs.has(id) ? { id, data: docs.get(id)!, updatedAt: now } : null));
    db.iamDocPut.mockImplementation(async (_c: string, id: string, data: Record<string, unknown>) => {
      docs.set(id, data);
      return { id, data, updatedAt: now };
    });

    await sweepTenant(tenant, now);
    // The plan now caps content at 7, but 14 stays in force for the grace: the default 30 comes down to 14.
    expect(contentCutoffs()).toEqual([new Date(now.getTime() - 14 * 86_400_000).toISOString()]);
    expect(docs.get('plan-caps')).toMatchObject({
      caps: { content: 14 }, pending: { content: { days: 7, effectiveAt: new Date(now.getTime() + 14 * 86_400_000).toISOString() } },
    });

    db.retentionCountRedactable.mockClear();
    await sweepTenant(tenant, new Date(now.getTime() + 15 * 86_400_000));
    expect(contentCutoffs()).toEqual([new Date(now.getTime() + 8 * 86_400_000).toISOString()]);
  });
});

describe('per-class enforcement', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    reloadConfig();
  });

  const configure = (env: Record<string, string>) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    reloadConfig();
  };

  it('enforces RETENTION_ENFORCE_CLASSES plus a pilot tenant\'s classes, and every class outside a dry run', () => {
    configure({ RETENTION_DRY_RUN: 'true', RETENTION_ENFORCE_CLASSES: 'content', RETENTION_ENFORCE_TENANTS: 'acme:telemetry,content;tenant_beta:jobs' });
    expect(enforcedClasses(tenant)).toEqual(['content', 'telemetry']);
    expect(enforcedClasses({ tenantDbName: 'tenant_beta', tenantSlug: 'beta' })).toEqual(['content', 'jobs']);
    expect(enforcedClasses({ tenantDbName: 'tenant_other', tenantSlug: 'other' })).toEqual(['content']);

    configure({ RETENTION_DRY_RUN: 'false' });
    expect(enforcedClasses(tenant)).toBe('all');
  });

  it('refuses start-up on an unknown class or a malformed pilot entry', () => {
    configure({ RETENTION_ENFORCE_CLASSES: 'content,contnet', RETENTION_ENFORCE_TENANTS: 'acme' });
    const { errors } = getConfig().settings;
    expect(errors.filter((e) => e.key.startsWith('RETENTION_ENFORCE')).map((e) => [e.key, e.alwaysFatal])).toEqual([
      ['RETENTION_ENFORCE_CLASSES', true],
      ['RETENTION_ENFORCE_TENANTS', true],
    ]);
    expect(getConfig().retention.enforceClasses).toEqual(['content']);
  });

  it('a sweep acts on the enforced class, counts the rest, and records every acting sweep with per-target cut-offs', async () => {
    configure({ RETENTION_DRY_RUN: 'true', RETENTION_ENFORCE_CLASSES: 'content' });
    db.retentionRedactBatch.mockResolvedValueOnce(2).mockResolvedValue(0);
    db.retentionCount.mockResolvedValue(4);

    await sweepTenant(tenant);
    db.retentionRedactBatch.mockResolvedValueOnce(1).mockResolvedValue(0);
    // A day later: the redaction cut-off has moved past the first sweep's watermark.
    await sweepTenant(tenant, new Date(Date.now() + 86_400_000));

    // The one delete of the content class (the session event log, past its floor) acts; no other delete does.
    expect(new Set(db.retentionDeleteBatch.mock.calls.map(([collection]) => collection))).toEqual(new Set(['agent_session_events']));
    expect(db.retentionSelectValues).not.toHaveBeenCalled();
    // Two sweeps that acted: two records, no daily throttle.
    expect(db.createAuditLog).toHaveBeenCalledTimes(2);
    const metadata = db.createAuditLog.mock.calls[0][0].metadata as Record<string, unknown>;
    expect(metadata).toMatchObject({ dryRun: false, enforced: ['content'], redacted: 2, deleted: 0 });
    expect(metadata.wouldDelete).toBeGreaterThan(0);
    const targets = metadata.targets as Array<Record<string, unknown>>;
    expect(targets.find((t) => t.affected === 2)).toMatchObject({ class: 'content', action: 'redact', before: expect.any(String) });
    expect(targets.filter((t) => t.dryRun).every((t) => t.action === 'delete' && t.would === 4)).toBe(true);
    expect(await getLastSweep('tenant_acme')).toMatchObject({ dryRun: false, enforced: ['content'], redacted: 1, deleted: 0 });
  });

  it('a sweep that only counted leaves a record at most once a day, even with a class enforced', async () => {
    configure({ RETENTION_DRY_RUN: 'true', RETENTION_ENFORCE_CLASSES: 'content' });
    db.retentionCount.mockResolvedValue(4);

    await sweepTenant(tenant);
    await sweepTenant(tenant);

    expect(db.createAuditLog).toHaveBeenCalledTimes(1);
    expect(await getLastSweep('tenant_acme')).toMatchObject({ dryRun: false, redacted: 0, deleted: 0, wouldDelete: expect.any(Number) });
  });

  it('reads a pilot entry by own name only: a tenant called like an Object property has no pilot classes', () => {
    configure({ RETENTION_DRY_RUN: 'true', RETENTION_ENFORCE_CLASSES: 'content', RETENTION_ENFORCE_TENANTS: '__proto__:telemetry;constructor:jobs' });
    expect(getConfig().settings.errors.filter((e) => e.key === 'RETENTION_ENFORCE_TENANTS')).toEqual([]);
    expect(enforcedClasses({ tenantDbName: 'tenant_x', tenantSlug: '__proto__' })).toEqual(['content', 'telemetry']);
    expect(enforcedClasses({ tenantDbName: 'tenant_y', tenantSlug: 'constructor' })).toEqual(['content', 'jobs']);
    for (const name of ['toString', 'hasOwnProperty', 'valueOf']) {
      expect(enforcedClasses({ tenantDbName: name, tenantSlug: name })).toEqual(['content']);
    }
    // The reported case: the default dry run with no pilot entries at all.
    configure({ RETENTION_DRY_RUN: 'true', RETENTION_ENFORCE_CLASSES: '', RETENTION_ENFORCE_TENANTS: '' });
    expect(enforcedClasses({ tenantDbName: 'constructor', tenantSlug: 'constructor' })).toEqual([]);
  });

  describe('watermark reset', () => {
    /** Watermark keys and the generation they belong to. */
    const marks = () => [...h.store.keys()].filter((k) => k.startsWith('retention:wm:tenant_acme:'));
    const generation = () => h.store.get('retention:wm-gen:tenant_acme') as string;
    const current = () => marks().filter((k) => k.startsWith(`retention:wm:tenant_acme:${generation()}:`));
    /** The `after` the content redaction of model logs ran with (the watermark's cut-off when it used one). */
    const redactAfter = () => db.retentionRedactBatch.mock.calls
      .filter(([collection]) => collection === 'model_usage_logs')
      .map(([, filter]) => (filter as { after?: Date }).after?.toISOString() ?? null);

    beforeEach(() => {
      db.retentionRedactBatch.mockResolvedValue(0);
      configure({ RETENTION_DRY_RUN: 'false' });
    });

    it('forgets every watermark, whatever scope wrote it, so the next sweep scans every range again', async () => {
      // Written for a policy with a project exception: `rest-…` and `p-…` scopes.
      db.iamDocGet.mockResolvedValue({ id: 'tenant', updatedAt: new Date(), data: { preset: 'custom', classes: {}, projects: { p1: { content: 10 } }, version: 1 } });
      await sweepTenant(tenant);
      // Then the exception is gone: the `all` scope is used.
      db.iamDocGet.mockResolvedValue(null);
      await sweepTenant(tenant, new Date(Date.now() + 3_600_000));
      expect(current().some((k) => k.includes(':model_usage_logs:1:rest-'))).toBe(true);
      // The key ends with the redaction's definition (redactionWatermarkKey).
      expect(current().some((k) => /:model_usage_logs:1:all:[0-9a-f]{12}$/.test(k))).toBe(true);

      await resetWatermarks('tenant_acme');

      expect(current()).toEqual([]);
      db.retentionRedactBatch.mockClear();
      await sweepTenant(tenant, new Date(Date.now() + 7_200_000));
      // A full range again: the clamp at the telemetry cut-off, not a watermark.
      const telemetryCutoff = new Date(Date.now() + 7_200_000 - 90 * 86_400_000).toISOString().slice(0, 13);
      expect(redactAfter().length).toBeGreaterThan(0);
      expect(redactAfter().every((after) => after?.slice(0, 13) === telemetryCutoff)).toBe(true);
    });

    it('a sweep running when the reset comes cannot bring its watermarks back', async () => {
      // The reset lands in the middle of the sweep's first redaction.
      db.retentionRedactBatch.mockImplementationOnce(async () => {
        await resetWatermarks('tenant_acme');
        return 0;
      });

      await sweepTenant(tenant);
      expect(marks().length).toBeGreaterThan(0);
      expect(current()).toEqual([]);

      // The next sweep scans the full range: the clamp at the telemetry cut-off, not the first sweep's watermark.
      db.retentionRedactBatch.mockClear();
      const later = new Date(Date.now() + 3_600_000);
      await sweepTenant(tenant, later);
      const telemetryCutoff = new Date(later.getTime() - 90 * 86_400_000).toISOString().slice(0, 13);
      expect(redactAfter().length).toBeGreaterThan(0);
      expect(redactAfter().every((after) => after?.slice(0, 13) === telemetryCutoff)).toBe(true);
    });
  });

  it('reads a summary cached by an earlier version: dry-run counts become would-counts', async () => {
    h.store.set('retention:last-sweep:tenant_acme', {
      at: '2026-11-14T10:00:00.000Z', dryRun: true, done: true, deleted: 40, redacted: 12, errors: 0,
      byClass: { content: { deleted: 0, redacted: 12 }, telemetry: { deleted: 40, redacted: 0 } },
    });
    expect(await getLastSweep('tenant_acme')).toEqual({
      at: '2026-11-14T10:00:00.000Z', dryRun: true, done: true, errors: 0,
      enforced: [], deleted: 0, redacted: 0, wouldDelete: 40, wouldRedact: 12,
      byClass: { content: { deleted: 0, redacted: 0, wouldDelete: 0, wouldRedact: 12 }, telemetry: { deleted: 0, redacted: 0, wouldDelete: 40, wouldRedact: 0 } },
    });

    h.store.set('retention:last-sweep:tenant_acme', { at: 'x', dryRun: false, done: true, deleted: 3, redacted: 1, errors: 0, byClass: {} });
    expect(await getLastSweep('tenant_acme')).toMatchObject({ enforced: 'all', deleted: 3, redacted: 1, wouldDelete: 0, wouldRedact: 0 });
  });
});

describe('purge', () => {
  it('queues once, then refuses a second purge while the first is active', async () => {
    const status = await requestPurge(tenant, { mode: { kind: 'policy' } }, 'owner@acme.test', 12);
    expect(status).toMatchObject({ state: 'queued', estimate: 12, requestedBy: 'owner@acme.test' });
    expect(h.published).toEqual([expect.objectContaining({ queue: 'retention', job: 'purge', payload: expect.objectContaining({ purgeId: status.id }) })]);

    await expect(requestPurge(tenant, { mode: { kind: 'policy' } }, null, 0)).rejects.toBeInstanceOf(RetentionPurgeConflictError);
  });

  it('runs regardless of dry run, finishes and leaves a destruction record', async () => {
    db.retentionDeleteBatch.mockResolvedValueOnce(3).mockResolvedValue(0);
    const status = await requestPurge(tenant, { mode: { kind: 'olderThan', days: 7 }, classes: ['telemetry'] }, 'owner@acme.test', 3);

    await runPurgeSlice(tenant, status.id, 0);

    const done = await getPurgeStatus('tenant_acme');
    expect(done).toMatchObject({ state: 'done', deleted: 3, byClass: { telemetry: { deleted: 3, redacted: 0 } } });
    expect(db.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      event: 'retention.purge', actorType: 'user', actorEmail: 'owner@acme.test',
      metadata: expect.objectContaining({ deleted: 3, state: 'done', dryRun: false }),
    }));
    // The record names the target and its cut-off: 7 days before the request.
    const cutoff = new Date(Date.parse(done!.requestedAt) - 7 * 86_400_000).toISOString();
    const metadata = db.createAuditLog.mock.calls[0][0].metadata as { targets: Array<Record<string, unknown>> };
    expect(metadata.targets).toEqual([expect.objectContaining({ class: 'telemetry', action: 'delete', days: 7, before: cutoff, affected: 3 })]);
    // A finished purge does not block the next one.
    await expect(requestPurge(tenant, { mode: { kind: 'policy' } }, null, 0)).resolves.toMatchObject({ state: 'queued' });
  });

  it('re-reads the holds in every slice and names them in the record', async () => {
    db.retentionDeleteBatch.mockResolvedValue(0);
    db.iamDocList.mockImplementation(listing([{
      id: 'hold:h2',
      updatedAt: new Date(),
      data: {
        name: 'Project p1', scope: { kind: 'project', projectId: 'p1' }, classes: 'all', reason: null, ref: null, origin: 'operator',
        placedBy: 'ops', placedAt: new Date().toISOString(), releasedBy: null, releasedAt: null,
      },
    }]) as never);
    const status = await requestPurge(tenant, { mode: { kind: 'olderThan', days: 7 }, classes: ['telemetry'] }, 'owner@acme.test', 0);

    await runPurgeSlice(tenant, status.id, 0);

    expect(db.retentionDeleteBatch).toHaveBeenCalledWith('model_usage_logs', expect.objectContaining({ projectNotIn: ['p1'] }), expect.any(Number));
    expect(await getPurgeStatus('tenant_acme')).toMatchObject({ state: 'done', holds: [expect.objectContaining({ id: 'h2', origin: 'operator' })] });
    expect(db.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      event: 'retention.purge', metadata: expect.objectContaining({ holds: [expect.objectContaining({ id: 'h2' })] }),
    }));
  });

  it('keeps a line per cut-off window when the policy changes between slices', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // Slice 1 deletes one model log at 90 days and runs out of time.
    db.retentionDeleteBatch
      .mockImplementationOnce(async () => { vi.setSystemTime(new Date(Date.now() + 300_000)); return 1; })
      .mockResolvedValueOnce(1)
      .mockResolvedValue(0);
    const status = await requestPurge(tenant, { mode: { kind: 'policy' }, classes: ['telemetry'] }, null, 2);

    await runPurgeSlice(tenant, status.id, 0);
    expect(await getPurgeStatus('tenant_acme')).toMatchObject({ state: 'running', deleted: 1 });

    // Telemetry goes to 365 days before slice 2, which deletes one more row under the new cut-off.
    db.iamDocGet.mockResolvedValue({ id: 'tenant', updatedAt: new Date(), data: { preset: 'custom', classes: { telemetry: 365 }, projects: {}, version: 2 } });
    await runPurgeSlice(tenant, status.id, 1);

    const requested = Date.parse(status.requestedAt);
    const lines = (db.createAuditLog.mock.calls[0][0].metadata as { targets: Array<Record<string, unknown>> }).targets
      .filter((line) => line.target === 'model_usage_logs');
    expect(lines).toEqual([
      expect.objectContaining({ days: 90, before: new Date(requested - 90 * 86_400_000).toISOString(), affected: 1 }),
      expect.objectContaining({ days: 365, before: new Date(requested - 365 * 86_400_000).toISOString(), affected: 1 }),
    ]);
  });

  it('stops when cancelled', async () => {
    const status = await requestPurge(tenant, { mode: { kind: 'policy' } }, null, 0);
    await cancelPurge('tenant_acme');

    await runPurgeSlice(tenant, status.id, 0);

    expect(await getPurgeStatus('tenant_acme')).toMatchObject({ state: 'cancelled' });
    expect(db.retentionDeleteBatch).not.toHaveBeenCalled();
  });

  it('waits and re-queues itself while a sweep holds the tenant', async () => {
    const status = await requestPurge(tenant, { mode: { kind: 'policy' } }, null, 0);
    h.locks.add('retention:lock:tenant_acme');

    await runPurgeSlice(tenant, status.id, 0);

    expect(await getPurgeStatus('tenant_acme')).toMatchObject({ state: 'waiting' });
    expect(h.published.at(-1)).toMatchObject({ job: 'purge', payload: { slice: 1 }, opts: { delayMs: 30_000 } });
  });

  it('a tenant purge never touches the audit trail, whatever its mode and classes', async () => {
    db.retentionDeleteBatch.mockResolvedValue(0);
    for (const request of [{ mode: { kind: 'policy' as const } }, { mode: { kind: 'olderThan' as const, days: 400 } }]) {
      const status = await requestPurge(tenant, request, 'owner@acme.test', 0);
      await runPurgeSlice(tenant, status.id, 0);
      expect(await getPurgeStatus('tenant_acme')).toMatchObject({ state: 'done' });
    }
    expect(deletedFrom().length).toBeGreaterThan(0);
    expect(deletedFrom().filter(([collection]) => AUDIT_COLLECTIONS.includes(collection))).toEqual([]);
    expect(auditRecords()).toEqual([]);
  });

  it('reports an active purge that stopped writing as failed, so a new one can start', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-23T10:00:00.000Z'));
    await requestPurge(tenant, { mode: { kind: 'policy' } }, null, 0);
    vi.setSystemTime(new Date('2026-10-23T11:00:00.000Z'));

    expect(await getPurgeStatus('tenant_acme')).toMatchObject({ state: 'failed', error: expect.stringContaining('Interrupted') });
    await expect(requestPurge(tenant, { mode: { kind: 'policy' } }, null, 0)).resolves.toMatchObject({ state: 'queued' });
  });
});

describe('planning: who may purge the audit trail', () => {
  const policy = { preset: 'standard' as const, classes: {}, projects: {} };
  const now = new Date('2026-10-23T10:00:00.000Z');
  const auditItems = (options: Parameters<typeof planWork>[1]) => planWork(policy, options).filter((item) => item.class === 'audit');

  it('the scheduled sweep applies audit retention; a tenant purge leaves audit out, in either mode', () => {
    expect(auditItems({ mode: { kind: 'policy' }, now }).map((item) => item.targetId))
      .toEqual(expect.arrayContaining(['audit_logs', 'retention_records', 'config_audit_logs', 'mcp_audit_logs']));
    expect(auditItems({ mode: { kind: 'policy' }, purgeBy: 'tenant', now })).toEqual([]);
    expect(auditItems({ mode: { kind: 'olderThan', days: 0 }, now })).toEqual([]);
    expect(auditItems({ mode: { kind: 'olderThan', days: 0 }, classes: ['audit'], now })).toEqual([]);
  });

  it('an operator purge may take audit, never below its floor, and never the destruction records', () => {
    const items = auditItems({ mode: { kind: 'olderThan', days: 0 }, classes: ['audit'], purgeBy: 'operator', now });
    expect(items.map((item) => item.targetId).sort()).toEqual(['audit_logs', 'config_audit_logs', 'mcp_audit_logs']);
    for (const item of items) {
      expect(item.days).toBe(365);
      expect(item.filter.before).toEqual(new Date(now.getTime() - 365 * DAY));
    }
    expect(auditItems({ mode: { kind: 'olderThan', days: 800 }, classes: ['audit'], purgeBy: 'operator', now })[0].days).toBe(800);
  });

  it('no purge takes the destruction records in policy mode either; only the scheduled sweep ages them out', () => {
    const records = (options: Parameters<typeof planWork>[1]) => planWork(policy, options).filter((item) => item.targetId === 'retention_records');
    expect(records({ mode: { kind: 'policy' }, classes: ['audit'], purgeBy: 'operator', now })).toEqual([]);
    expect(records({ mode: { kind: 'policy' }, purgeBy: 'operator', now })).toEqual([]);
    expect(records({ mode: { kind: 'policy' }, purgeBy: 'tenant', now })).toEqual([]);
    expect(records({ mode: { kind: 'policy' }, now })).toHaveLength(1);
  });
});

describe('operator purge', () => {
  const now = new Date('2026-10-23T10:00:00.000Z');

  it('counts first, then deletes audit above the floor and leaves both records with who and why', async () => {
    db.retentionCount.mockResolvedValue(5);
    const preview = await previewOperatorPurge(tenant, { mode: { kind: 'olderThan', days: 400 }, classes: ['audit'] }, now);
    expect(preview.items.map((item) => [item.targetId, item.affected])).toEqual(expect.arrayContaining([['audit_logs', 5]]));
    expect(preview.holds).toEqual([]);
    expect(db.retentionDeleteBatch).not.toHaveBeenCalled();

    let left = 4;
    db.retentionDeleteBatch.mockImplementation(async (collection: string) => {
      if (collection !== 'audit_logs' || left === 0) return 0;
      const n = left;
      left = 0;
      return n;
    });
    const result = await runOperatorPurge(
      tenant,
      { mode: { kind: 'olderThan', days: 400 }, classes: ['audit'], by: 'ops on-call', reason: 'CASE-7 request' },
      { now },
    );

    expect(result).toMatchObject({ deleted: 4, errors: 0, byClass: { audit: { deleted: 4, redacted: 0 } } });
    expect(deletedFrom().every(([collection, filter]) =>
      AUDIT_COLLECTIONS.includes(collection) && filter.before.getTime() === now.getTime() - 400 * DAY)).toBe(true);
    const events = db.createAuditLog.mock.calls.map((call) => call[0] as { event: string; actorType: string; metadata: Record<string, unknown> });
    expect(events.find((e) => e.event === 'retention.purge')).toMatchObject({
      actorType: 'system',
      metadata: { origin: 'operator', operator: 'ops on-call', reason: 'CASE-7 request', deleted: 4, dryRun: false },
    });
    expect(auditRecords()).toEqual([expect.objectContaining({
      metadata: expect.objectContaining({ mechanism: 'purge', origin: 'operator', operator: 'ops on-call', deleted: 4 }),
    })]);
  });

  it('in policy mode (`--classes audit --policy`) leaves the destruction records alone, in the preview and the run', async () => {
    db.retentionCount.mockResolvedValue(3);
    const preview = await previewOperatorPurge(tenant, { mode: { kind: 'policy' }, classes: ['audit'] }, now);
    expect(preview.items.map((item) => item.targetId)).not.toContain('retention_records');

    // A destruction record past its fixed duration is there to be found: the purge must not ask for it.
    db.retentionDeleteBatch.mockResolvedValue(0);
    await runOperatorPurge(tenant, { mode: { kind: 'policy' }, classes: ['audit'], by: 'ops on-call' }, { now });
    const recordDeletes = deletedFrom().filter(([collection, filter]) =>
      collection === 'audit_logs' && (filter as unknown as RetentionFilter).where?.some((w) => w.in?.includes('retention')));
    expect(recordDeletes).toEqual([]);
    expect(deletedFrom().length).toBeGreaterThan(0);
  });

  it('in policy mode cuts at the plan cap in force, as a tenant purge does; only the run brings the stored caps up to date', async () => {
    const contentCutoffs = () => db.retentionCountRedactable.mock.calls
      .filter(([collection]) => collection === 'model_usage_logs')
      .map(([, filter]) => (filter as { before: Date }).before.toISOString());
    h.plansOn = true;
    h.planRetention = { content: 7 };
    const docs = new Map<string, Record<string, unknown>>([['plan-caps', { caps: { content: 14 }, pending: {} }]]);
    db.iamDocGet.mockImplementation(async (_c: string, id: string) => (docs.has(id) ? { id, data: docs.get(id)!, updatedAt: now } : null));
    db.iamDocPut.mockImplementation(async (_c: string, id: string, data: Record<string, unknown>) => {
      docs.set(id, data);
      return { id, data, updatedAt: now };
    });

    // The cap in force is 14 (the lower 7 waits out its grace): the default 30 comes down to 14.
    await previewOperatorPurge(tenant, { mode: { kind: 'policy' }, classes: ['content'] }, now);
    expect(contentCutoffs()).toEqual([new Date(now.getTime() - 14 * DAY).toISOString()]);
    expect(db.iamDocPut).not.toHaveBeenCalledWith(expect.anything(), 'plan-caps', expect.anything());

    await runOperatorPurge(tenant, { mode: { kind: 'policy' }, classes: ['content'], by: 'ops on-call' }, { now });
    expect(docs.get('plan-caps')).toMatchObject({ caps: { content: 14 }, pending: { content: { days: 7 } } });
  });

  it('leaves data under a legal hold alone, in the preview and the run, and names the holds in the record', async () => {
    const hold = (id: string, scope: Record<string, unknown>, classes: unknown) => ({
      id: `hold:${id}`,
      updatedAt: now,
      data: {
        name: `Case ${id}`, scope, classes, reason: null, ref: null, origin: 'tenant',
        placedBy: 'owner@acme.test', placedAt: now.toISOString(), releasedBy: null, releasedAt: null,
      },
    });
    // Listed by id prefix, as the stores do: answered for every list, the holds would read as owed cleanups of the
    // conversation and memory targets, whose resume loads the agent and memory services (seconds of module loading).
    db.iamDocList.mockImplementation(listing([
      hold('h1', { kind: 'tenant' }, ['audit']),
      hold('h2', { kind: 'project', projectId: 'p1' }, ['telemetry']),
    ]) as never);
    db.retentionCount.mockResolvedValue(5);

    const preview = await previewOperatorPurge(tenant, { mode: { kind: 'olderThan', days: 400 }, classes: ['audit', 'telemetry'] }, now);
    expect(preview.items.some((item) => AUDIT_COLLECTIONS.includes(item.collection))).toBe(false);
    expect(preview.holds.map((ref) => ref.id)).toEqual(['h1', 'h2']);

    db.retentionDeleteBatch.mockResolvedValue(0);
    const result = await runOperatorPurge(
      tenant,
      { mode: { kind: 'olderThan', days: 400 }, classes: ['audit', 'telemetry'], by: 'ops on-call' },
      { now },
    );

    // The workspace hold keeps every audit row; the project hold keeps p1's telemetry only.
    expect(deletedFrom().some(([collection]) => AUDIT_COLLECTIONS.includes(collection))).toBe(false);
    expect(db.retentionDeleteBatch).toHaveBeenCalledWith('model_usage_logs', expect.objectContaining({ projectNotIn: ['p1'] }), expect.any(Number));
    expect(result.holds?.map((ref) => ref.id)).toEqual(['h1', 'h2']);
    expect(db.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      event: 'retention.purge',
      metadata: expect.objectContaining({ origin: 'operator', holds: [expect.objectContaining({ id: 'h1' }), expect.objectContaining({ id: 'h2' })] }),
    }));
  });

  it('names who runs it and which classes, and gives up while another job keeps the tenant locked', async () => {
    await expect(runOperatorPurge(tenant, { mode: { kind: 'policy' }, classes: ['audit'], by: ' ' })).rejects.toThrow('names who');
    await expect(runOperatorPurge(tenant, { mode: { kind: 'policy' }, classes: [], by: 'ops' })).rejects.toThrow('names its classes');
    h.locks.add('retention:lock:tenant_acme');
    await expect(runOperatorPurge(tenant, { mode: { kind: 'policy' }, classes: ['audit'], by: 'ops' }, { lockWaitMs: 0 }))
      .rejects.toBeInstanceOf(RetentionPurgeConflictError);
    expect(db.retentionDeleteBatch).not.toHaveBeenCalled();
  });
});
