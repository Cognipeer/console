/**
 * The history line of a class never moves back behind rows retention already deleted, on every backend: the sweeps
 * and purges record how far they delete before deleting (retention/deletionMarks.ts, in the IAM document store), and
 * the line (retention/historyLine.ts) reads it. Raising a duration or removing a shorter project override after a
 * sweep leaves the line where the shorter one deleted to; without the mark it would follow the new, longer duration
 * back into days whose raw rows are gone.
 */
import { beforeEach, expect, it, vi } from 'vitest';

import type { DatabaseProvider } from '@/lib/database';
import { planWork, runWork } from '@/lib/retention/engine';
import { retentionHistoryLine } from '@/lib/retention/historyLine';
import { loadPolicy, savePolicy, type RetentionPolicyInput } from '@/lib/retention/policy';
import { describeForEachProvider } from './db-parity.helper';

const DAY = 86_400_000;
const NOW = new Date('2026-06-15T12:00:00.000Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const telemetry = (days: number, projects: RetentionPolicyInput['projects'] = {}): RetentionPolicyInput => ({
  preset: 'custom',
  classes: { telemetry: days },
  projects,
});

describeForEachProvider('retention: the history line never moves back behind deleted rows', (getDb) => {
  let db: DatabaseProvider;
  let dbName: string;
  let tenantId: string;
  let run = 0;

  const inTenant = <T>(fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  beforeEach(async () => {
    run += 1;
    db = getDb();
    const slug = `rdm-${Date.now()}-${run}-${Math.random().toString(36).slice(2, 6)}`;
    dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'T', slug, dbName, licenseType: 'ENTERPRISE', ownerId: 'pending' });
    tenantId = String(tenant._id);
  });

  async function logAt(when: Date, actionKey: string, projectId?: string): Promise<void> {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(when);
    try {
      await inTenant(() => db.createToolRequestLog({
        tenantId, toolKey: 'rdm', actionKey, actionName: actionKey, status: 'success', ...(projectId ? { projectId } : {}),
      } as never));
    } finally {
      vi.useRealTimers();
    }
  }

  const logKeys = async () => (await inTenant(() => db.listToolRequestLogs('rdm', { limit: 10 }))).map((log) => log.actionKey).sort();

  /** A shortening waits out its delay: saved ten days ago, it is in force now. */
  const saveShortened = (input: RetentionPolicyInput) => inTenant(() => savePolicy(db, input, null, ago(10)));
  /** A lengthening is immediate. */
  const saveLonger = (input: RetentionPolicyInput) => inTenant(() => savePolicy(db, input, null, NOW));

  /** The scheduled sweep (telemetry only) or a manual purge of telemetry older than `days`. */
  const sweep = (purgeDays?: number) => inTenant(async () => {
    const policy = await loadPolicy(db, NOW);
    const mode = purgeDays === undefined ? { kind: 'policy' as const } : { kind: 'olderThan' as const, days: purgeDays };
    const items = planWork(policy, { mode, now: NOW, classes: ['telemetry'] });
    return runWork(db, items, { dryRun: false, batchSize: 10, deadline: Date.now() + 60_000 });
  });

  const line = async (projectId?: string) =>
    (await inTenant(() => retentionHistoryLine(db, dbName, 'telemetry', projectId, NOW))).toISOString();

  it('raising the duration after a sweep keeps the line where the shorter one deleted to', async () => {
    await logAt(ago(45), 'old');
    await logAt(ago(5), 'fresh');
    await saveShortened(telemetry(30));
    await sweep();
    expect(await logKeys()).toEqual(['fresh']);
    // 30 days: cut-off 05-16 12:00, + 6 h, next midnight.
    expect(await line()).toBe('2026-05-17T00:00:00.000Z');

    await saveLonger(telemetry(90));

    // Without the mark: 90 days, 03-18. The rows between were deleted under the 30 days.
    expect(await line()).toBe('2026-05-17T00:00:00.000Z');
    expect(await line('any')).toBe('2026-05-17T00:00:00.000Z');
  });

  it('removing a shorter project override after a sweep keeps that project\'s line', async () => {
    await logAt(ago(60), 'p1-old', 'p1');
    await logAt(ago(60), 'p2-old', 'p2');
    await saveShortened(telemetry(90, { p1: { telemetry: 40 } }));
    await sweep();
    expect(await logKeys()).toEqual(['p2-old']);
    expect(await line('p1')).toBe('2026-05-07T00:00:00.000Z');

    await saveLonger(telemetry(90));

    expect(await line('p1')).toBe('2026-05-07T00:00:00.000Z');
    expect(await line()).toBe('2026-05-07T00:00:00.000Z');
    // The other projects were deleted at 90 days only.
    expect(await line('p2')).toBe('2026-03-18T00:00:00.000Z');
  });

  it('a manual purge moves the line by itself, before any destruction record is written', async () => {
    await logAt(ago(40), 'old');
    await sweep(35);
    expect(await logKeys()).toEqual([]);
    // Default 90 days would put the line at 03-18; the purge deleted to 05-11 12:00.
    expect(await line()).toBe('2026-05-12T00:00:00.000Z');
  });
});
