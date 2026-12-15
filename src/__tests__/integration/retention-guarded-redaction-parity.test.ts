/**
 * Redaction under a guard, through scheduled sweeps that keep their watermarks, on every provider (SQLite, MongoDB,
 * and PostgreSQL when PARITY_POSTGRES_URL is set). Content class 7 days, trace 180.
 * - A row the guard skipped (a callback still owed, a run still going) is cleared by a later sweep once the guard lets
 *   it through: a guarded redaction never skips ahead with a watermark.
 * - A failed callback the reconciler still retries keeps its run's result and callback secret; once retries are
 *   exhausted (AGENT_RUN_CALLBACK_MAX_ATTEMPTS) the content goes.
 */
import { beforeEach, expect, it, vi } from 'vitest';

import type { DatabaseProvider } from '@/lib/database';
import { planWork, runWork, type Watermark, type WatermarkStore } from '@/lib/retention/engine';
import { emptyPolicy, type RetentionPolicyInput } from '@/lib/retention/policy';
import { AGENT_RUN_CALLBACK_MAX_ATTEMPTS } from '@/lib/services/agents/agentRunCallbackLimits';
import { describeForEachProvider, parityKindOf } from './db-parity.helper';

const DAY = 86_400_000;
const NOW = new Date('2026-10-23T12:00:00.000Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
const POLICY: RetentionPolicyInput = { ...emptyPolicy(), classes: { content: 7, trace: 180 } };

async function at<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

type Row = Record<string, unknown>;
type RawHandle = {
  prepare?: (sql: string) => { all: () => Row[] };
  query?: (sql: string) => Promise<{ rows: Row[] }>;
  collection?: (name: string) => { find: (q: object) => { toArray: () => Promise<Row[]> } };
};

/** The agent runs of this test's tenant as stored, by conversation id. */
async function storedRuns(db: DatabaseProvider, tenantId: string): Promise<Map<string, Row>> {
  const handle = (db as unknown as { getTenantDb(): RawHandle }).getTenantDb();
  const kind = parityKindOf(db) ?? 'sqlite';
  const rows = kind === 'mongodb'
    ? await handle.collection!('agent_runs').find({}).toArray()
    : kind === 'sqlite'
      ? handle.prepare!('SELECT * FROM agent_runs').all()
      : (await handle.query!('SELECT * FROM "agent_runs"')).rows;
  return new Map(rows.filter((row) => row.tenantId === tenantId).map((row) => [String(row.conversationId), row]));
}

const empty = (value: unknown) => value == null || value === '';

function memoryWatermarks(): WatermarkStore & { marks: Map<string, Watermark> } {
  const marks = new Map<string, Watermark>();
  return { marks, get: async (key) => marks.get(key), set: async (key, value) => { marks.set(key, value); } };
}

describeForEachProvider('retention: redaction under a guard', (getDb) => {
  let tenantId = '';
  let tenantDbName = '';
  let seq = 0;

  beforeEach(async () => {
    seq += 1;
    const db = getDb();
    const slug = `guard-${Date.now()}-${seq}-${Math.random().toString(36).slice(2, 6)}`;
    tenantId = `t-${slug}`;
    tenantDbName = `tenant_${slug}`;
    await db.createTenant({ companyName: 'Guard', slug, dbName: tenantDbName, licenseType: 'ENTERPRISE', ownerId: 'pending' });
    await db.switchToTenant(tenantDbName);
  });

  /** A scheduled sweep at `now`, with the watermarks it keeps between sweeps. */
  const sweep = (db: DatabaseProvider, watermarks: WatermarkStore, now: Date) => runWork(
    db,
    planWork(POLICY, { mode: { kind: 'policy' }, now }),
    { dryRun: false, batchSize: 2, deadline: Date.now() + 60_000, watermarks, tenant: { tenantDbName, tenantId } },
  );

  const makeRun = (db: DatabaseProvider, conversationId: string, extra: Row) => at(ago(20), () => db.createAgentRun({
    mode: 'background', tenantId, tenantDbName, projectId: 'p1', agentKey: 'bot', conversationId, status: 'succeeded',
    userMessage: `secret ${conversationId}`, result: { text: 'answer' }, variables: { name: 'Ada' }, callbackSecret: 'shh',
    callbackUrl: 'https://cb.example', callbackAttempts: 0, queueGeneration: 1,
    // The content days count from the run's end; a run still going has none.
    ...(extra.status && !['succeeded', 'failed', 'canceled'].includes(String(extra.status)) ? {} : { completedAt: new Date(ago(20)) }),
    ...extra,
  } as never));

  it('a run skipped while its callback was owed or its turn was running is cleared once that changes', async () => {
    const db = getDb();
    const owed = await makeRun(db, 'owed', { callbackStatus: 'pending' });
    const running = await makeRun(db, 'running', { status: 'running', callbackStatus: null, callbackUrl: null });
    const watermarks = memoryWatermarks();

    expect((await sweep(db, watermarks, NOW)).errors).toBe(0);
    let runs = await storedRuns(db, tenantId);
    expect(runs.get('owed')!.userMessage).toBe('secret owed');
    expect(runs.get('running')!.userMessage).toBe('secret running');
    // The guarded redaction kept no watermark that could hide them later.
    expect([...watermarks.marks.keys()].filter((key) => key.startsWith('agent_runs:'))).toEqual([]);

    // The callback is delivered and the turn ends; the next scheduled sweeps clear both.
    await db.updateAgentRunCallback(String(owed._id), tenantId, { callbackStatus: 'delivered', callbackAttempts: 1 });
    await db.finalizeAgentRun(String(running._id), tenantId, { status: 'succeeded', completedAt: new Date(ago(10)) });
    expect((await sweep(db, watermarks, new Date(NOW.getTime() + DAY))).errors).toBe(0);
    runs = await storedRuns(db, tenantId);
    for (const id of ['owed', 'running']) {
      const run = runs.get(id)!;
      expect([empty(run.userMessage), empty(run.result), empty(run.variables), empty(run.callbackSecret)], id).toEqual([true, true, true, true]);
      expect(run.status, id).toBe('succeeded');
    }
  });

  it('keeps the secret of a run that just ended while its old callback state still reads delivered, in a sweep and a 0-day purge (PR review)', async () => {
    const db = getDb();
    // Paused long ago; its requires_action callback was delivered.
    const run = await makeRun(db, 'resumed', { status: 'requires_action', callbackStatus: 'delivered', callbackAttempts: 1 });
    // It ends now: the terminal write lands, and the callback its end owes is not reserved yet (`delivered` still).
    await db.finalizeAgentRun(String(run._id), tenantId, { status: 'succeeded', completedAt: NOW });
    const purge = planWork(POLICY, { mode: { kind: 'olderThan', days: 0 }, now: NOW, classes: ['content'] });
    for (const items of [planWork(POLICY, { mode: { kind: 'policy' }, now: NOW }), purge]) {
      expect((await runWork(db, items, { dryRun: false, batchSize: 2, deadline: Date.now() + 60_000, tenant: { tenantDbName, tenantId } })).errors).toBe(0);
      const stored = (await storedRuns(db, tenantId)).get('resumed')!;
      expect([stored.callbackSecret, stored.userMessage, empty(stored.result)]).toEqual(['shh', 'secret resumed', false]);
    }

    // Its callback is reserved and delivered; the content goes at the content days after the end.
    await db.updateAgentRunCallback(String(run._id), tenantId, { callbackStatus: 'delivered', callbackAttempts: 1 });
    expect((await sweep(db, memoryWatermarks(), new Date(NOW.getTime() + 8 * DAY))).errors).toBe(0);
    const cleared = (await storedRuns(db, tenantId)).get('resumed')!;
    expect([empty(cleared.callbackSecret), empty(cleared.userMessage), cleared.status]).toEqual([true, true, 'succeeded']);
  });

  it('keeps a failed callback\'s result and secret while it is retried; clears them once retries are exhausted', async () => {
    const db = getDb();
    const max = AGENT_RUN_CALLBACK_MAX_ATTEMPTS;
    await makeRun(db, 'first-failure', { callbackStatus: 'failed', callbackAttempts: 1 });
    await makeRun(db, 'last-retry', { callbackStatus: 'failed', callbackAttempts: max - 1 });
    await makeRun(db, 'exhausted', { callbackStatus: 'failed', callbackAttempts: max });
    // A reconciler republish runs a fresh set of queue attempts on top of the stored count.
    await makeRun(db, 'past-limit', { callbackStatus: 'failed', callbackAttempts: max + 3 });
    await makeRun(db, 'delivered', { callbackStatus: 'delivered', callbackAttempts: 2 });
    await makeRun(db, 'no-callback', { callbackStatus: null, callbackUrl: null });

    expect((await sweep(db, memoryWatermarks(), NOW)).errors).toBe(0);
    const runs = await storedRuns(db, tenantId);
    for (const id of ['first-failure', 'last-retry']) {
      const run = runs.get(id)!;
      expect(run.userMessage, id).toBe(`secret ${id}`);
      expect(empty(run.result), id).toBe(false);
      expect(run.callbackSecret, id).toBe('shh');
    }
    for (const id of ['exhausted', 'past-limit', 'delivered', 'no-callback']) {
      const run = runs.get(id)!;
      expect([empty(run.userMessage), empty(run.result), empty(run.callbackSecret)], id).toEqual([true, true, true]);
      // What the run was stays: its status and callback bookkeeping.
      expect(run.status, id).toBe('succeeded');
    }
    expect(runs.get('exhausted')!.callbackStatus).toBe('failed');
    expect(Number(runs.get('exhausted')!.callbackAttempts)).toBe(max);
  });
});
