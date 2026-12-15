/**
 * Retention batches on every provider (SQLite, MongoDB, and Postgres when PARITY_POSTGRES_URL is set):
 * - the in-place content redaction of model usage logs through the real engine (planWork + runWork, two rows a
 *   batch): content cleared, metadata kept, a project override honoured, a second run changes nothing;
 * - the batches take the oldest rows first and report how far they got (the redaction cursor), on SQLite and Postgres;
 * - every registered retention target has an index that leads with its time field (Postgres: `(_tenant, time)`), which
 *   is what those batches walk.
 */
import { beforeEach, expect, it, vi } from 'vitest';

import type { DatabaseProvider } from '@/lib/database';
import type { RetentionBatchCursor } from '@/lib/database/provider/types';
import { planWork, runWork } from '@/lib/retention/engine';
import { emptyPolicy, type RetentionPolicyInput } from '@/lib/retention/policy';
import { getRetentionTargets } from '@/lib/retention/targets';
import { describeForEachProvider, parityKindOf } from './db-parity.helper';

const DAY = 86_400_000;
const NOW = new Date('2026-10-23T12:00:00.000Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
const CONTENT = [
  { field: 'providerRequest', clearTo: 'null' as const },
  { field: 'providerResponse', clearTo: 'null' as const },
];

/** A cleared payload reads back absent (MongoDB) or as the mapper's empty object for NULL (SQLite, Postgres). */
const cleared = (value: unknown) => value == null || (typeof value === 'object' && Object.keys(value as object).length === 0);

async function at<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

type RawHandle = {
  prepare?: (sql: string) => { all: (params?: unknown) => unknown[] };
  query?: (sql: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
  schema?: string;
  name?: string;
};

describeForEachProvider('retention batches', (getDb) => {
  let run = 0;
  let dbName = '';

  beforeEach(async () => {
    run += 1;
    const db = getDb();
    const slug = `retention-${Date.now()}-${run}-${Math.random().toString(36).slice(2, 6)}`;
    dbName = `tenant_${slug}`;
    await db.createTenant({ companyName: 'Retention', slug, dbName, licenseType: 'ENTERPRISE', ownerId: 'pending' });
    await db.switchToTenant(dbName);
  });

  async function usageLog(db: DatabaseProvider, days: number, projectId: string, requestId: string): Promise<void> {
    await at(ago(days), () => db.createModelUsageLog({
      tenantId: 't1',
      projectId,
      modelKey: 'm1',
      requestId,
      route: 'chat.completions',
      status: 'success',
      providerRequest: { prompt: `secret ${requestId}` },
      providerResponse: { answer: `reply ${requestId}` },
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      userId: 'u1',
    } as never));
  }

  async function readLogs(db: DatabaseProvider) {
    const logs = await db.listModelUsageLogs('m1', { limit: 100 });
    return new Map(logs.map((log) => [log.requestId, log]));
  }

  // (inside the tenant's scope and with the tenant, as the scheduler runs it: the engine's deletion marks and the
  // targets deleted through their service need them)
  const runPolicy = (db: DatabaseProvider, policy: RetentionPolicyInput) => db.runWithTenant!(dbName, () => runWork(
    db,
    planWork(policy, { mode: { kind: 'policy' }, now: NOW }),
    { dryRun: false, batchSize: 2, deadline: Date.now() + 60_000, tenant: { tenantDbName: dbName, tenantId: 't1' } },
  ));

  it('clears model usage content in place past 30 days, keeps the metadata, honours a project override, and is idempotent', async () => {
    const db = getDb();
    // p1: seven rows past the 30-day content line (four batches of two), one inside it, one past the 90-day delete.
    for (let i = 0; i < 7; i += 1) await usageLog(db, 31 + i, 'p1', `old-${i}`);
    await usageLog(db, 10, 'p1', 'fresh');
    await usageLog(db, 100, 'p1', 'expired');
    // p2 keeps content 60 days: 40 days old stays, 70 days old is cleared.
    await usageLog(db, 40, 'p2', 'p2-40');
    await usageLog(db, 70, 'p2', 'p2-70');

    const policy = { ...emptyPolicy(), projects: { p2: { content: 60 } } } as RetentionPolicyInput;
    const first = await runPolicy(db, policy);
    expect(first.items.filter((item) => item.error).map((item) => `${item.targetId}: ${item.error}`)).toEqual([]);
    expect(first.errors).toBe(0);
    expect(first.done).toBe(true);
    expect(first.redacted).toBe(8);
    expect(first.deleted).toBe(1);

    const logs = await readLogs(db);
    expect(logs.has('expired')).toBe(false);
    for (const id of [...Array.from({ length: 7 }, (_, i) => `old-${i}`), 'p2-70']) {
      const log = logs.get(id);
      expect(log, id).toBeDefined();
      expect(cleared(log?.providerRequest), id).toBe(true);
      expect(cleared(log?.providerResponse), id).toBe(true);
      // The row stays, with everything but the content.
      expect([log?.modelKey, log?.status, log?.inputTokens, log?.outputTokens, log?.totalTokens, log?.userId], id)
        .toEqual(['m1', 'success', 10, 5, 15, 'u1']);
    }
    for (const id of ['fresh', 'p2-40']) {
      expect(logs.get(id)?.providerRequest, id).toEqual({ prompt: `secret ${id}` });
      expect(logs.get(id)?.providerResponse, id).toEqual({ answer: `reply ${id}` });
    }
    // In the table itself the content columns are NULL (the mapper reads NULL back as {}).
    const kind = parityKindOf(db) ?? 'sqlite';
    if (kind !== 'mongodb') {
      const handle = (db as unknown as { getTenantDb(): RawHandle }).getTenantDb();
      const sql = 'SELECT COUNT(*) AS n FROM model_usage_logs WHERE "providerRequest" IS NULL AND "providerResponse" IS NULL';
      const nulls = kind === 'sqlite'
        ? Number((handle.prepare!(sql).all()[0] as { n: number }).n)
        : Number((await handle.query!(sql)).rows[0]?.n);
      expect(nulls).toBe(8);
    }

    const second = await runPolicy(db, policy);
    expect([second.errors, second.redacted, second.deleted]).toEqual([0, 0, 0]);
  });

  it('takes the oldest rows first and reports the last cleared time as the cursor (SQLite, Postgres)', async () => {
    const db = getDb();
    for (const days of [35, 33, 37, 31, 36]) await usageLog(db, days, 'p1', `d${days}`);
    const filter = { timeField: 'createdAt', before: new Date(ago(30)) };

    const cursor: RetentionBatchCursor = {};
    expect(await db.retentionRedactBatch('model_usage_logs', filter, CONTENT, 2, cursor)).toBe(2);
    const done = [...(await readLogs(db)).values()].filter((log) => cleared(log.providerRequest)).map((log) => log.requestId).sort();
    if (parityKindOf(db) === 'mongodb') {
      // MongoDB batches in natural order and leaves the cursor unset (the engine then re-reads from the filter).
      expect(cursor.after).toBeUndefined();
      expect(done).toHaveLength(2);
      return;
    }
    expect(done).toEqual(['d36', 'd37']);
    expect(cursor.after?.toISOString()).toBe(ago(36));

    // From the cursor on, the next batches take the rest, oldest first; a batch with nothing left reports nothing.
    const next: RetentionBatchCursor = {};
    expect(await db.retentionRedactBatch('model_usage_logs', { ...filter, after: cursor.after }, CONTENT, 2, next)).toBe(2);
    expect(next.after?.toISOString()).toBe(ago(33));
    const last: RetentionBatchCursor = {};
    expect(await db.retentionRedactBatch('model_usage_logs', { ...filter, after: next.after }, CONTENT, 2, last)).toBe(1);
    expect(last.after?.toISOString()).toBe(ago(31));
    const none: RetentionBatchCursor = {};
    expect(await db.retentionRedactBatch('model_usage_logs', { ...filter, after: last.after }, CONTENT, 2, none)).toBe(0);
    expect(none.after).toBeUndefined();
  });

  it('every registered retention target has an index that leads with its time field', async () => {
    const db = getDb();
    const kind = parityKindOf(db) ?? 'sqlite';
    if (kind === 'mongodb') return;
    const handle = (db as unknown as { getTenantDb(): RawHandle }).getTenantDb();
    const missing: string[] = [];
    for (const target of getRetentionTargets()) {
      if (kind === 'sqlite') {
        const exists = handle.prepare!(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${target.collection}'`).all();
        if (exists.length === 0) continue; // a table this provider does not have (MongoDB only)
        const indexes = handle.prepare!(`PRAGMA index_list(${target.collection})`).all() as Array<{ name: string }>;
        const leads = indexes.some((index) => {
          const columns = handle.prepare!(`PRAGMA index_info(${index.name})`).all() as Array<{ seqno: number; name: string }>;
          return columns.find((c) => c.seqno === 0)?.name === target.timeField;
        });
        if (!leads) missing.push(`${target.collection}(${target.timeField})`);
      } else {
        const { rows } = await handle.query!(
          'SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2',
          [handle.schema ?? handle.name, target.collection],
        );
        const tableExists = (await handle.query!(
          'SELECT 1 FROM pg_tables WHERE schemaname = $1 AND tablename = $2',
          [handle.schema ?? handle.name, target.collection],
        )).rows.length > 0;
        if (!tableExists) continue;
        const leading = new RegExp(`USING btree \\(_tenant, "?${target.timeField}"?[ ,)]`);
        if (!rows.some((row) => leading.test(String(row.indexdef)))) missing.push(`${target.collection}(${target.timeField})`);
      }
    }
    expect(missing).toEqual([]);
  });
});
