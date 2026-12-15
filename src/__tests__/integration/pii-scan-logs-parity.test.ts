/**
 * The PII API's call log (`pii_scan_logs`) on every provider (SQLite, MongoDB, and Postgres when PARITY_POSTGRES_URL
 * is set):
 * - a row reads back as written, with an unset field absent (not null), newest first, one policy at a time, paged and
 *   bounded by date;
 * - the retention engine deletes rows past the telemetry days and keeps the others;
 * - the offboarding count and purge reach the table (Postgres goes through a list of tenant tables);
 * - the indexes the list and the retention batches walk exist.
 */
import { beforeEach, expect, it, vi } from 'vitest';

import type { DatabaseProvider, IPiiScanLog } from '@/lib/database';
import { planWork, runWork } from '@/lib/retention/engine';
import { emptyPolicy, type RetentionPolicyInput } from '@/lib/retention/policy';
import { markTenantDbClosed, resetClosedTenantsForTests, runAsTenantPurge } from '@/lib/database/tenantClosure';
import { describeForEachProvider, listTenantIndexNames, parityKindOf } from './db-parity.helper';

const DAY = 86_400_000;
const NOW = new Date('2026-12-09T12:00:00.000Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
const POLICY: RetentionPolicyInput = { ...emptyPolicy(), classes: { telemetry: 30 } };

async function at<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

describeForEachProvider('PII scan logs', (getDb) => {
  let tenantId = '';
  let tenantDbName = '';
  let run = 0;

  beforeEach(async () => {
    run += 1;
    const db = getDb();
    const slug = `piiscan-${Date.now()}-${run}-${Math.random().toString(36).slice(2, 6)}`;
    tenantId = `t-${slug}`;
    tenantDbName = `tenant_${slug}`;
    await db.createTenant({ companyName: 'PII scans', slug, dbName: tenantDbName, licenseType: 'ENTERPRISE', ownerId: 'pending' });
    await db.switchToTenant(tenantDbName);
  });

  const scan = (over: Partial<IPiiScanLog> = {}): Omit<IPiiScanLog, '_id' | 'createdAt'> => ({
    tenantId,
    projectId: 'proj-1',
    policyId: 'p-1',
    policyKey: 'default-pii',
    policyName: 'Default PII',
    operation: 'redact',
    action: 'redact',
    inputLength: 120,
    findingCount: 3,
    categories: { email: 2, tr_tckn: 1 },
    hasBlocking: false,
    languages: ['global', 'tr'],
    latencyMs: 4,
    source: 'api',
    requestId: 'req-1',
    userId: 'user-1',
    apiTokenId: 'tok-1',
    actorType: 'api_token',
    ...over,
  });

  const write = (db: DatabaseProvider, iso: string, over: Partial<IPiiScanLog> = {}) =>
    at(iso, () => db.createPiiScanLog(scan(over)));

  it('reads a row back as written, newest first, one policy at a time, paged and bounded by date', async () => {
    const db = getDb();
    await write(db, ago(3), { requestId: 'old' });
    await write(db, ago(2), { requestId: 'mid', operation: 'tokenize', action: 'tokenize', hasBlocking: true });
    await write(db, ago(1), {
      requestId: 'new', source: 'dashboard', operation: 'scan', action: 'detect',
      apiTokenId: undefined, actorType: 'user', languages: undefined, latencyMs: undefined, projectId: undefined,
    });
    await write(db, ago(1), { policyId: 'p-2', requestId: 'other-policy' });
    await write(db, ago(1), {
      policyId: undefined, policyKey: undefined, policyName: undefined, action: undefined,
      operation: 'detokenize', categories: {}, findingCount: 2, requestId: 'detokenize',
    });

    const rows = await db.listPiiScanLogs('p-1');
    expect(rows.map((r) => r.requestId)).toEqual(['new', 'mid', 'old']);

    const { _id, createdAt, ...mid } = rows[1];
    expect(typeof _id).toBe('string');
    expect(createdAt).toEqual(new Date(ago(2)));
    expect(mid).toEqual(scan({ requestId: 'mid', operation: 'tokenize', action: 'tokenize', hasBlocking: true }));

    // Unset fields read back absent on every provider.
    const newest = rows[0] as unknown as Record<string, unknown>;
    for (const field of ['apiTokenId', 'languages', 'latencyMs', 'projectId']) {
      expect(field in newest && newest[field] !== undefined, field).toBe(false);
    }
    expect(newest).toMatchObject({ source: 'dashboard', operation: 'scan', action: 'detect', actorType: 'user' });

    expect((await db.listPiiScanLogs('p-1', { limit: 1, skip: 1 })).map((r) => r.requestId)).toEqual(['mid']);
    expect((await db.listPiiScanLogs('p-1', { from: new Date(ago(2.5)), to: new Date(ago(1.5)) })).map((r) => r.requestId))
      .toEqual(['mid']);
    expect((await db.listPiiScanLogs('p-2')).map((r) => r.requestId)).toEqual(['other-policy']);
    expect(await db.listPiiScanLogs('missing')).toEqual([]);
  });

  it('is deleted by the retention engine past the telemetry days, and only then', async () => {
    const db = getDb();
    await write(db, ago(40), { requestId: 'expired' });
    await write(db, ago(31), { policyId: undefined, operation: 'detokenize', action: undefined, requestId: 'expired-detokenize' });
    await write(db, ago(10), { requestId: 'kept' });

    const summary = await runWork(
      db,
      planWork(POLICY, { mode: { kind: 'policy' }, now: NOW }),
      { dryRun: false, batchSize: 1, deadline: Date.now() + 60_000, tenant: { tenantDbName, tenantId } },
    );
    expect(JSON.stringify(summary)).toContain('pii_scan_logs');
    expect((await db.listPiiScanLogs('p-1')).map((r) => r.requestId)).toEqual(['kept']);
    expect((await db.countTenantDatabase(tenantDbName)).pii_scan_logs).toBe(1);
  });

  it('is counted and removed when the tenant is purged', async () => {
    const db = getDb();
    await write(db, ago(1));
    await write(db, ago(1), { policyId: undefined, operation: 'detokenize', action: undefined });
    // Postgres goes through a list of tenant tables, not what the database holds: a table left off it keeps a closed tenant's rows.
    expect((await db.countTenantDatabase(tenantDbName)).pii_scan_logs).toBe(2);
    markTenantDbClosed(tenantDbName);
    try {
      const result = await runAsTenantPurge(tenantDbName, () => db.purgeTenantDatabase(tenantDbName, { keep: [], batchSize: 100, maxBatches: 100 }));
      expect(result.done).toBe(true);
      expect(result.removed.pii_scan_logs).toBe(2);
    } finally {
      resetClosedTenantsForTests();
    }
  });

  it('has the indexes the list and the retention batches walk', async () => {
    const db = getDb();
    await write(db, ago(1));
    const kind = parityKindOf(db) ?? 'sqlite';
    if (kind === 'mongodb') return; // MongoDB builds its manifest indexes in the background (indexManifest.ts).
    const present = await listTenantIndexNames(db, 'pii_scan_logs');
    expect(present).toEqual(expect.arrayContaining(['idx_pii_scan_logs_policy', 'idx_pii_scan_logs_retention']));
  });
});
