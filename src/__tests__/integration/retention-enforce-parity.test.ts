/**
 * Per-class enforcement on every backend: in a dry run only the enforced
 * classes act. With `content` enforced and `telemetry` only counting, an old
 * tool call keeps its row but loses its request and response bodies, even
 * past the telemetry cut-off: a redaction stops at a delete cut-off only when
 * that delete acts. With every class enforced, the old row is deleted and the
 * redaction stops at its cut-off as before.
 */
import { beforeEach, expect, it, vi } from 'vitest';

import type { DatabaseProvider } from '@/lib/database';
import type { RetentionClassId } from '@/lib/retention/classes';
import { classActs, planWork, runWork } from '@/lib/retention/engine';
import { emptyPolicy } from '@/lib/retention/policy';
import { describeForEachProvider } from './db-parity.helper';

const DAY = 86_400_000;
const NOW = new Date();
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

describeForEachProvider('retention: per-class enforcement', (getDb) => {
  let db: DatabaseProvider;
  let dbName: string;
  let tenantId: string;
  let run = 0;

  const inTenant = <T>(fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  beforeEach(async () => {
    run += 1;
    db = getDb();
    const slug = `ren-${Date.now()}-${run}-${Math.random().toString(36).slice(2, 6)}`;
    dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'T', slug, dbName, licenseType: 'ENTERPRISE', ownerId: 'pending' });
    tenantId = String(tenant._id);
  });

  async function logAt(when: Date, actionKey: string): Promise<void> {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(when);
    try {
      await inTenant(() => db.createToolRequestLog({
        tenantId, toolKey: 'enf', actionKey, actionName: actionKey, status: 'success',
        requestPayload: { q: 'SECRET request' }, responsePayload: { r: 'SECRET response' },
      } as never));
    } finally {
      vi.useRealTimers();
    }
  }

  async function seed(): Promise<void> {
    await logAt(ago(100), 'old');
    await logAt(ago(40), 'mid');
    await logAt(ago(5), 'fresh');
  }

  /** The scheduled sweep's plan and run, for the tool call target only. */
  const sweep = (dryRun: boolean, enforce?: ReadonlySet<RetentionClassId>) => inTenant(() => runWork(
    db,
    planWork(emptyPolicy(), { mode: { kind: 'policy' }, now: NOW, acts: classActs(dryRun, enforce) })
      .filter((item) => item.targetId === 'tool_request_logs'),
    { dryRun, enforce, batchSize: 1, deadline: Date.now() + 60_000 },
  ));

  const logs = async () => {
    const list = await inTenant(() => db.listToolRequestLogs('enf', { limit: 10 }));
    return Object.fromEntries(list.map((log) => [log.actionKey, log]));
  };
  const hasContent = (log: { requestPayload?: unknown; responsePayload?: unknown } | undefined) =>
    JSON.stringify([log?.requestPayload ?? null, log?.responsePayload ?? null]).includes('SECRET');

  it('content enforced, telemetry dry: every expired row loses its content and no row is deleted', async () => {
    await seed();

    const result = await sweep(true, new Set(['content']));

    expect(result).toMatchObject({ dryRun: false, done: true, deleted: 0, redacted: 2, wouldDelete: 1, wouldRedact: 0, errors: 0 });
    const after = await logs();
    expect(Object.keys(after).sort()).toEqual(['fresh', 'mid', 'old']);
    expect(hasContent(after.old)).toBe(false);
    expect(hasContent(after.mid)).toBe(false);
    expect(hasContent(after.fresh)).toBe(true);
  });

  it('nothing enforced: only counts', async () => {
    await seed();

    const result = await sweep(true);

    expect(result).toMatchObject({ dryRun: true, deleted: 0, redacted: 0, wouldDelete: 1, wouldRedact: 2 });
    const after = await logs();
    expect(Object.values(after).every(hasContent)).toBe(true);
  });

  it('every class enforced: the old row is deleted and the redaction stops at the delete cut-off', async () => {
    await seed();

    const result = await sweep(false);

    expect(result).toMatchObject({ dryRun: false, deleted: 1, redacted: 1, wouldDelete: 0, wouldRedact: 0 });
    const after = await logs();
    expect(Object.keys(after).sort()).toEqual(['fresh', 'mid']);
    expect(hasContent(after.mid)).toBe(false);
    expect(hasContent(after.fresh)).toBe(true);
  });
});
