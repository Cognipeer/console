/**
 * Repeating reminders end to end on a real provider (SQLite; `TEST_DB_PROVIDER=mongodb` for MongoDB): every
 * transition of a series (agentReminderSeries.ts) — create, fire / promote, skip, pause, resume, stop, expire,
 * fail / auto-pause, the ends, crash recovery — and the races between them, with the invariant each one keeps.
 * Also the per-person and monthly caps, the owner check and the provider primitives the series is built on.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  publish: vi.fn(),
  recordAuditLog: vi.fn(),
  resolveEffectiveLimits: vi.fn(),
}));

vi.mock('@/lib/quota/quotaGuard', () => ({ resolveEffectiveLimits: hoisted.resolveEffectiveLimits }));
vi.mock('@/lib/core/queue', () => ({ getQueue: vi.fn(async () => ({ publish: hoisted.publish })) }));
vi.mock('@/lib/services/audit/auditService', () => ({ recordAuditLog: hoisted.recordAuditLog }));
vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    runWithTenantScope: vi.fn(async (_tenant: string, fn: (db: unknown) => unknown) => fn(await hoisted.getDatabase())),
  };
});

import { getDatabase, type IAgentConfig, type IAgentReminderSeries, type IAgentRun } from '@/lib/database';
import type { SQLiteProvider } from '@/lib/database/sqlite.provider';
import { openTestDatabase, type TestDatabase } from '@/__tests__/helpers/testDatabase';
import { reloadConfig } from '@/lib/core/config';
import { triggerAgentRunReconcilerRun } from '@/lib/services/agents/agentRunReconciler';
import { storedRuntimeContextOf } from '@/lib/services/agents/agentRunService';
import { encodeRecurrence, OCCURRENCE_MIN_GAP_MS, resolveRepeat } from '@/lib/services/agents/agentReminderRecurrence';
import {
  cancelReminder,
  fireReminderNow,
  listReminders,
  REMINDER_META,
  reminderSeriesRunKey,
  scheduleReminder,
  seriesMetadata,
  type ReminderScope,
} from '@/lib/services/agents/agentReminders';
import { resolveRemindersConfig } from '@/lib/services/agents/agentRemindersConfig';
import { deleteConversation } from '@/lib/services/agents/agentConversations';
import {
  afterReminderOccurrenceStarted,
  applyReminderSeriesGate,
  cancelReminderSeries,
  confirmPromotedReminderOccurrence,
  dropReminderOccurrence,
  findReminderSeries,
  foldReminderSeriesBeforeRetention,
  listReminderSeries,
  newReminderSeriesId,
  pauseReminderSeries,
  reminderPromotionOptions,
  resumeReminderSeries,
  SERIES_HANDOVER_ATTEMPTS,
  serializeReminderSeries,
  skipReminderOccurrence,
  sweepReminderSeries,
} from '@/lib/services/agents/agentReminderSeries';

let db: SQLiteProvider;
let testDb: TestDatabase<SQLiteProvider>;
let scope: ReminderScope;
// A tenant DB of its own per test: MongoDB's required indexes are made once per DB name per process.
let dbName = 'tenant_series';
let dbCount = 0;
const PROJECT_ID = 'proj-1';
const AGENT_KEY = 'assistant';
const OWNER = 'user-1';
const actor = { userId: OWNER, via: 'portal' as const };

const T0 = new Date('2026-11-18T06:00:00Z');
const at = (iso: string) => vi.setSystemTime(new Date(iso));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits (real time; only Date is faked) until `reached()` holds: a change held half-way has got to its hold. */
async function until(reached: () => boolean) {
  for (let tries = 0; tries < 600 && !reached(); tries += 1) await sleep(5);
  if (!reached()) throw new Error('the change never got to its hold');
}

const recurringConfig = (recurring: Record<string, unknown> = {}, reminders: Record<string, unknown> = {}): IAgentConfig => ({
  modelKey: 'gpt-4o',
  reminders: { enabled: true, ...reminders, recurring: { enabled: true, quietHours: { enabled: false }, ...recurring } },
} as IAgentConfig);

async function createAgent(config: IAgentConfig = recurringConfig()) {
  await db.createAgent({ tenantId: scope.tenantId, projectId: PROJECT_ID, key: AGENT_KEY, name: 'Assistant', status: 'active', createdBy: OWNER, config });
}

async function newConversation(runtimeStatus?: string) {
  const conversation = await db.createAgentConversation({
    tenantId: scope.tenantId, projectId: PROJECT_ID, agentKey: AGENT_KEY, title: 'S', createdBy: OWNER,
    ...(runtimeStatus ? { runtimeStatus: runtimeStatus as never } : {}),
  });
  return String(conversation._id);
}

/** What `reminder_set` with `repeat` does: a new series and its first occurrence (set in `portalId`, when given). */
async function setSeries(conversationId: string, repeat: Record<string, unknown> = { repeat: 'daily', time: '09:00' }, config = recurringConfig(), userId = OWNER, portalId?: string) {
  const settings = resolveRemindersConfig(config.reminders);
  const now = new Date();
  const resolved = resolveRepeat(repeat, { settings: settings.recurring, earliest: new Date(now.getTime() + 60_000), now });
  if (!resolved.ok) throw new Error(resolved.error);
  const id = newReminderSeriesId();
  const outcome = await scheduleReminder({
    scope, agentKey: AGENT_KEY, conversationId, agentConfig: config, settings,
    fireAt: resolved.firstFireAt, message: 'Send me the morning summary.',
    creator: { userId, ...(portalId ? { portalId } : {}) },
    series: { stamp: { id, repeat: encodeRecurrence(resolved.recurrence), occurrence: 1, slot: resolved.firstSlot }, maxActiveSeriesPerUser: settings.recurring.maxActiveSeriesPerUser },
  });
  return { id, outcome };
}

/** Every run of the series, newest first. */
async function occurrences(seriesId: string): Promise<IAgentRun[]> {
  return db.listAgentRuns({ tenantId: scope.tenantId, projectId: PROJECT_ID, channel: 'reminder', metadata: { [REMINDER_META.series]: seriesId }, limit: 50 });
}

/** The runs of the series still waiting (whatever the series says of them). */
const waiting = async (id: string) => (await occurrences(id)).filter((run) => run.status === 'scheduled');

const rowOf = (id: string) => db.getAgentReminderSeries(id, scope.tenantId, PROJECT_ID);

async function seriesOf(seriesId: string) {
  const row = await findReminderSeries(scope, seriesId);
  return row ? serializeReminderSeries(row) : null;
}

const runOf = async (run: IAgentRun) => db.getAgentRunById(String(run._id), scope.tenantId, PROJECT_ID);

/** What the reconciler does after a promotion, up to its hand-over: the check commits the publication, then the job is queued. */
async function letThrough(promoted: IAgentRun) {
  expect(await confirmPromotedReminderOccurrence(db, promoted)).toBe('publish');
  await db.markAgentRunPublished(String(promoted._id), scope.tenantId, new Date());
}

/**
 * Counts every publication commit of `runId` that is tried: a compare-and-set on the series row that writes
 * `data.published = runId`, whether it lands or not. Zero means no code path got as far as the commit.
 */
function publicationCommits(runId: string) {
  let tried = 0;
  const original = db.updateAgentReminderSeriesIf.bind(db);
  const spy = vi.spyOn(db, 'updateAgentReminderSeriesIf').mockImplementation(async (...args: Parameters<typeof db.updateAgentReminderSeriesIf>) => {
    const data = args[4].data as { published?: string | null } | undefined;
    if (data?.published === runId) tried += 1;
    return original(...args);
  });
  return { tried: () => tried, restore: () => spy.mockRestore() };
}

/** The agent's repeating reminders turned off. */
async function turnRecurringOff() {
  const agent = await db.findAgentByKey(AGENT_KEY, PROJECT_ID);
  await db.updateAgent(String(agent!._id), { config: recurringConfig({ enabled: false }) });
}

/** The series audit entries recorded so far (they are written in the background). */
async function audited(event: string): Promise<Array<Record<string, unknown>>> {
  await sleep(20);
  return hoisted.recordAuditLog.mock.calls.map(([, entry]) => entry as Record<string, unknown>).filter((entry) => entry.event === event);
}

/** Holds the first `first` new runs until `release()`, so another change runs while one is half-way. */
function holdCreates(first = Number.POSITIVE_INFINITY) {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const original = db.createAgentRun.bind(db);
  let asked = 0;
  const spy = vi.spyOn(db, 'createAgentRun').mockImplementation(async (...args: Parameters<typeof db.createAgentRun>) => {
    asked += 1;
    if (asked <= first) await gate;
    return original(...args);
  });
  return { release: () => open(), asked: () => asked, restore: () => spy.mockRestore() };
}

/** Holds the cap counts of the next `parties` callers until all of them have counted: they all see the same places taken. */
function countTogether(parties: number) {
  let arrived = 0;
  let open!: () => void;
  const all = new Promise<void>((resolve) => { open = resolve; });
  const original = db.listAgentReminderSeries.bind(db);
  const spy = vi.spyOn(db, 'listAgentReminderSeries').mockImplementation(async (filter) => {
    const rows = await original(filter);
    if (filter.holdingCapSlot && arrived < parties) {
      arrived += 1;
      if (arrived === parties) open();
      await all;
    }
    return rows;
  });
  return () => spy.mockRestore();
}

/** A new series (set at T0) paused, the clock two days on. */
async function pausedSeries(config?: IAgentConfig) {
  if (!(await db.findAgentByKey(AGENT_KEY, PROJECT_ID))) await createAgent(config);
  at(T0.toISOString());
  const { id, outcome } = await setSeries(await newConversation(), undefined, config);
  if (!outcome.ok) throw new Error(outcome.reason);
  await pauseReminderSeries(scope, id, { actor });
  at('2026-11-20T10:00:00Z');
  return id;
}

/** A series written directly: `done` occurrences at their slot, then the current one waiting. */
async function fabricatedSeries(done: Array<[number, string, IAgentRun['status']]>, current: [number, string]) {
  const conversationId = await newConversation();
  const id = newReminderSeriesId();
  const repeat = encodeRecurrence({ cron: '0 9 * * *', timezone: 'UTC', label: 'every day at 09:00', until: new Date('2026-12-18T00:00:00Z') });
  const record = (occurrence: number, slot: string, status: IAgentRun['status'], seq: number) => ({
    mode: 'background' as const, tenantId: scope.tenantId, tenantDbName: dbName, projectId: PROJECT_ID, agentKey: AGENT_KEY,
    conversationId, userMessage: 'x', userId: OWNER, callbackAttempts: 0, channel: 'reminder' as const, status,
    ...(status === 'failed' ? { errorReason: 'agent_error' as const } : {}),
    notBefore: new Date(slot),
    idempotencyKey: reminderSeriesRunKey(id, seq),
    metadata: seriesMetadata({ id, repeat, occurrence, slot: new Date(slot), seq }),
  });
  // The counts the hand-overs from these occurrences wrote: failures in a row before the last one, starts by day.
  let seq = 0;
  let failures = 0;
  let lastFired: IAgentRun | null = null;
  const fired: Record<string, number> = {};
  for (const [n, slot, status] of done) {
    at(slot);
    seq += 1;
    const made = await db.createAgentRun(record(n, slot, status, seq));
    if (lastFired?.status === 'succeeded') failures = 0;
    else if (lastFired?.status === 'failed') failures += 1;
    lastFired = made;
    fired[slot.slice(0, 10)] = (fired[slot.slice(0, 10)] ?? 0) + 1;
  }
  at('2026-11-18T05:00:00Z');
  seq += 1;
  const run = await db.createAgentRun(record(current[0], current[1], 'scheduled', seq));
  await db.createAgentReminderSeries({
    _id: id, tenantId: scope.tenantId, projectId: PROJECT_ID, userId: OWNER, agentKey: AGENT_KEY, conversationId,
    state: 'active', capSlot: 1, pendingAt: new Date(current[1]), expiresAt: null,
    data: {
      tenantDbName: dbName, repeat, message: 'x', template: { userId: OWNER, metadata: {} },
      runId: String(run._id), seq, lastSeq: seq, occurrence: current[0], slot: new Date(current[1]).toISOString(),
      fireAt: new Date(current[1]).toISOString(), pending: null, reason: null,
      lastFired: lastFired ? String(lastFired._id) : null, failures, fired, previous: null,
    },
  });
  return id;
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: T0, toFake: ['Date'] });
  testDb = await openTestDatabase<SQLiteProvider>();
  db = testDb.db;
  dbCount += 1;
  dbName = `tenant_series_${dbCount}`;
  (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  const tenant = await db.createTenant({ companyName: 'Acme', slug: 'acme-series', dbName, licenseType: 'FREE', ownerId: OWNER });
  scope = { tenantDbName: dbName, tenantId: String(tenant._id), projectId: PROJECT_ID };
  await db.switchToTenant(dbName);
  process.env.AGENT_DURABLE_RUNS = 'false';
  reloadConfig();
  hoisted.publish.mockResolvedValue(undefined);
  hoisted.recordAuditLog.mockResolvedValue(undefined);
  hoisted.resolveEffectiveLimits.mockResolvedValue({ quotas: {} });
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.AGENT_DURABLE_RUNS;
  vi.useRealTimers();
  reloadConfig();
  await testDb.close();
});

// Invariant: an active series holds one place under the per-person cap and has exactly one current occurrence.
describe('create', () => {
  it('makes the series row and its first occurrence, which the reconciler fires once', async () => {
    await createAgent();
    const conversationId = await newConversation();
    const { id, outcome } = await setSeries(conversationId);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(await rowOf(id)).toMatchObject({ state: 'active', capSlot: 1, userId: OWNER, data: expect.objectContaining({ runId: String(outcome.run._id), pending: null }) });
    expect(outcome.run.metadata).toMatchObject({ [REMINDER_META.seq]: '1' });
    expect(outcome.run.idempotencyKey).toBe(reminderSeriesRunKey(id, 1));
    expect(await audited('agent.reminder.series.created')).toHaveLength(1);
    expect(await seriesOf(id)).toMatchObject({
      object: 'agent.reminder.series', status: 'active', occurrence: 1, cron: '0 9 * * *', timezone: 'UTC',
      next_fire_at: Date.parse('2026-11-18T09:00:00Z') / 1000, reminder_id: `run_${String(outcome.run._id)}`,
    });

    at('2026-11-18T09:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(1);
    const [second, first] = await occurrences(id);
    expect(first.status).toBe('queued');
    expect(second).toMatchObject({ status: 'scheduled', userId: OWNER, userMessage: 'Send me the morning summary.' });
    expect(second.metadata).toMatchObject({ [REMINDER_META.occurrence]: '2', [REMINDER_META.slot]: '2026-11-19T09:00:00.000Z' });
    expect(new Date(second.notBefore!).toISOString()).toBe('2026-11-19T09:00:00.000Z');
    expect(await audited('agent.reminder.series.fired')).toHaveLength(1);
    expect(hoisted.publish).toHaveBeenCalledTimes(1);

    // Another tick makes no second copy.
    at('2026-11-18T09:30:00Z');
    await triggerAgentRunReconcilerRun();
    expect(await occurrences(id)).toHaveLength(2);
    expect(await seriesOf(id)).toMatchObject({ status: 'active', occurrence: 2 });
  });

  it('stamps the portal it was set in on every occurrence\'s run (and on a one-time reminder\'s), none when set elsewhere', async () => {
    const PORTAL = '65f0c2a9e4b0a1b2c3d4e5f6';
    await createAgent();
    const { id, outcome } = await setSeries(await newConversation(), undefined, undefined, OWNER, PORTAL);
    if (!outcome.ok) throw new Error(outcome.reason);
    expect(storedRuntimeContextOf((await runOf(outcome.run))!)).toMatchObject({ source: 'reminder', userId: OWNER, reminderPortalId: PORTAL });
    at('2026-11-18T09:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(1);
    const [second] = await occurrences(id);
    expect(second!.metadata).toMatchObject({ [REMINDER_META.occurrence]: '2' });
    expect(storedRuntimeContextOf(second!)).toMatchObject({ source: 'reminder', userId: OWNER, reminderPortalId: PORTAL });

    const elsewhere = await setSeries(await newConversation());
    if (!elsewhere.outcome.ok) throw new Error(elsewhere.outcome.reason);
    expect(storedRuntimeContextOf((await runOf(elsewhere.outcome.run))!)).not.toHaveProperty('reminderPortalId');

    const config = recurringConfig();
    const once = await scheduleReminder({
      scope, agentKey: AGENT_KEY, conversationId: await newConversation(), agentConfig: config, settings: resolveRemindersConfig(config.reminders),
      fireAt: new Date(Date.now() + 120_000), message: 'Check the deploy.', creator: { userId: OWNER, portalId: PORTAL },
    });
    if (!once.ok) throw new Error(once.reason);
    expect(storedRuntimeContextOf((await runOf(once.run))!)).toMatchObject({ source: 'reminder', reminderPortalId: PORTAL });
  });

  it('a person has at most maxActiveSeriesPerUser series with the agent, and a resume counts', async () => {
    const config = recurringConfig({ maxActiveSeriesPerUser: 2 }, { maxActivePerSession: 10 });
    await createAgent(config);
    const conversationId = await newConversation();
    const a = await setSeries(conversationId, undefined, config);
    expect((await setSeries(conversationId, undefined, config)).outcome.ok).toBe(true);
    const third = await setSeries(conversationId, undefined, config);
    expect(third.outcome).toEqual({ ok: false, reason: expect.stringContaining('already has 2 repeating reminder(s)') });
    expect(await rowOf(third.id)).toBeNull();
    // Someone else is not counted against this person.
    expect((await setSeries(conversationId, undefined, config, 'user-2')).outcome.ok).toBe(true);

    await pauseReminderSeries(scope, a.id, { actor });
    expect(await rowOf(a.id)).toMatchObject({ state: 'paused', capSlot: null });
    expect((await setSeries(conversationId, undefined, config)).outcome.ok).toBe(true);
    expect(await resumeReminderSeries(scope, a.id, { actor })).toMatchObject({ kind: 'conflict', code: 'series_refused', message: expect.stringContaining('the limit is 2') });
  });

  it('two creations at once take the last place once', async () => {
    const config = recurringConfig({ maxActiveSeriesPerUser: 1 });
    await createAgent(config);
    const restore = countTogether(2);
    const both = await Promise.all([setSeries(await newConversation(), undefined, config), setSeries(await newConversation(), undefined, config)]);
    restore();
    expect(both.map((one) => one.outcome.ok).sort()).toEqual([false, true]);
    expect(both.find((one) => !one.outcome.ok)?.outcome).toMatchObject({ reason: expect.stringContaining('the limit is 1') });
    expect(await db.listAgentReminderSeries({ tenantId: scope.tenantId, projectId: PROJECT_ID, userId: OWNER, holdingCapSlot: true })).toHaveLength(1);
  });

  it('a series whose first occurrence cannot be made is not set and holds no place', async () => {
    const config = recurringConfig({ maxActiveSeriesPerUser: 1 });
    await createAgent(config);
    const conversationId = await newConversation();
    const spy = vi.spyOn(db, 'createAgentRun').mockRejectedValueOnce(new Error('store down'));
    const failed = await setSeries(conversationId, undefined, config);
    spy.mockRestore();
    expect(failed.outcome).toEqual({ ok: false, reason: expect.any(String) });
    expect(await rowOf(failed.id)).toMatchObject({ state: 'ended', capSlot: null, data: expect.objectContaining({ runId: null }) });
    expect(await listReminderSeries(scope, { userId: OWNER })).toEqual([]);
    expect((await setSeries(conversationId, undefined, config)).outcome.ok).toBe(true);
  });

  it('a series whose turn stopped half-way is ended by the sweep, never started late', async () => {
    await createAgent();
    const hold = holdCreates();
    const setting = setSeries(await newConversation());
    await until(() => hold.asked() >= 1);
    const [row] = await db.listAgentReminderSeries({ tenantId: scope.tenantId, projectId: PROJECT_ID, userId: OWNER });
    expect(row).toMatchObject({ state: 'active', data: expect.objectContaining({ pending: expect.objectContaining({ kind: 'create' }) }) });

    at('2026-11-18T06:11:00Z');
    await triggerAgentRunReconcilerRun();
    expect(await rowOf(row._id)).toMatchObject({ state: 'ended', capSlot: null });
    // The turn goes on after all: the run it makes is canceled, and the series stays ended.
    hold.release();
    const { outcome } = await setting;
    hold.restore();
    expect(outcome.ok).toBe(false);
    expect(await waiting(row._id)).toHaveLength(0);
    expect((await occurrences(row._id))[0]?.metadata).toMatchObject({ [REMINDER_META.seriesState]: 'orphaned' });
    expect(await listReminderSeries(scope, { userId: OWNER })).toEqual([]);
  });
});

// Invariant: a run of a series starts only as the current occurrence of an active series with no change in progress,
// checked before the promotion and again after it; the next occurrence keeps the minimum interval after it.
describe('fire', () => {
  it('ends after its last occurrence', async () => {
    await createAgent();
    const { id } = await setSeries(await newConversation(), { repeat: 'daily', time: '09:00', count: 1 });
    at('2026-11-18T09:00:30Z');
    await triggerAgentRunReconcilerRun();
    expect(await occurrences(id)).toHaveLength(1);
    expect(await rowOf(id)).toMatchObject({ state: 'ended', capSlot: null, data: expect.objectContaining({ reason: 'finished' }) });
  });

  it('fire now starts the current occurrence and the next one keeps the schedule', async () => {
    await createAgent();
    const { id, outcome } = await setSeries(await newConversation());
    if (!outcome.ok) throw new Error(outcome.reason);
    at('2026-11-18T07:00:00Z');
    expect(await fireReminderNow(scope, `run_${String(outcome.run._id)}`, { actor })).toMatchObject({ kind: 'fired' });
    const [next] = await occurrences(id);
    expect(next).toMatchObject({ status: 'scheduled', metadata: expect.objectContaining({ [REMINDER_META.occurrence]: '2' }) });
    expect(new Date(next.notBefore!).toISOString()).toBe('2026-11-19T09:00:00.000Z');
    expect(await seriesOf(id)).toMatchObject({ status: 'active', occurrence: 2 });
  });

  // PR review (round 8), finding 1: fire now checked only the fence and the minimum interval, so it started an
  // occurrence the reconciler refuses (over the monthly cap; the agent's repeating reminders turned off). It now goes
  // through the same gate (reminderSeriesGate, manual mode) and changes nothing when it refuses; the reconciler then
  // applies that gate's decision when the occurrence comes due.
  it.each([
    ['the monthly cap is used up', 'monthly_limit'],
    ['the agent turned repeating reminders off', 'disabled'],
    ['the last 3 occurrences failed', 'failures'],
  ] as const)('fire now is refused when %s, and the occurrence then meets the same gate when due', async (_case, reason) => {
    await createAgent(reason === 'monthly_limit' ? recurringConfig({ maxPerMonth: 1 }) : reason === 'disabled' ? recurringConfig({ enabled: false }) : recurringConfig());
    const id = reason === 'failures'
      ? await fabricatedSeries([[1, '2026-11-15T09:00:00Z', 'failed'], [2, '2026-11-16T09:00:00Z', 'failed'], [3, '2026-11-17T09:00:00Z', 'failed']], [4, '2026-11-18T09:00:00Z'])
      : await fabricatedSeries([[1, '2026-11-17T09:00:00Z', 'succeeded']], [2, '2026-11-18T09:00:00Z']);
    const [current] = await waiting(id);
    const runId = String(current._id);
    const publications = () => hoisted.publish.mock.calls.filter((call) => JSON.stringify(call).includes(runId)).length;
    const before = (await rowOf(id))!;

    at('2026-11-18T07:00:00Z');
    const refused = await fireReminderNow(scope, `run_${runId}`, { actor });
    expect(refused).toMatchObject({ kind: 'busy' });
    expect((refused as { message: string }).message).toMatch({ monthly_limit: /30 days/, disabled: /turned off/, failures: /failed/ }[reason]);
    // Nothing changed: not promoted, not published, the row as it was.
    expect(publications()).toBe(0);
    expect(await runOf(current)).toMatchObject({ status: 'scheduled' });
    expect((await rowOf(id))!.version).toBe(before.version);

    // When it comes due the reconciler's gate (the same function) decides the same, and applies it.
    at('2026-11-18T09:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    expect(publications()).toBe(0);
    if (reason === 'monthly_limit') {
      expect(await runOf(current)).toMatchObject({ status: 'canceled', metadata: expect.objectContaining({ [REMINDER_META.seriesStateReason]: 'monthly_limit' }) });
      expect(await seriesOf(id)).toMatchObject({ status: 'active', occurrence: 3 });
    } else {
      expect(await rowOf(id)).toMatchObject({ state: reason === 'disabled' ? 'ended' : 'paused', data: expect.objectContaining({ reason }) });
    }
  });

  it('fire now is not held by quiet hours: they place the scheduled times, and fire now is a start asked for now', async () => {
    await createAgent(recurringConfig({ quietHours: { enabled: true, start: '22:00', end: '07:00' } }));
    const { id, outcome } = await setSeries(await newConversation());
    if (!outcome.ok) throw new Error(outcome.reason);
    // 06:00 UTC, inside the series' quiet hours (22:00–07:00 UTC).
    at('2026-11-18T06:30:00Z');
    expect(await fireReminderNow(scope, `run_${String(outcome.run._id)}`, { actor })).toMatchObject({ kind: 'fired' });
    expect(await seriesOf(id)).toMatchObject({ status: 'active', occurrence: 2, next_fire_at: Date.parse('2026-11-19T09:00:00Z') / 1000 });
  });

  it('a run of the series that is not its current occurrence never starts and is not listed', async () => {
    await createAgent();
    const conversationId = await newConversation();
    const { id, outcome } = await setSeries(conversationId);
    if (!outcome.ok) throw new Error(outcome.reason);
    const repeat = String((await rowOf(id))!.data.repeat);
    const stray = await db.createAgentRun({
      mode: 'background', tenantId: scope.tenantId, tenantDbName: dbName, projectId: PROJECT_ID, agentKey: AGENT_KEY,
      conversationId, userMessage: 'x', userId: OWNER, callbackAttempts: 0, channel: 'reminder', status: 'scheduled',
      notBefore: new Date('2026-11-18T08:00:00Z'),
      metadata: seriesMetadata({ id, repeat, occurrence: 2, slot: new Date('2026-11-18T08:00:00Z'), seq: 7 }),
    });
    expect((await listReminders(scope, { conversationId, active: true })).map((run) => String(run._id))).toEqual([String(outcome.run._id)]);
    expect(await fireReminderNow(scope, `run_${String(stray._id)}`, { actor })).toMatchObject({ kind: 'not_scheduled' });

    at('2026-11-18T08:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    expect(await runOf(stray)).toMatchObject({ status: 'canceled', metadata: expect.objectContaining({ [REMINDER_META.seriesState]: 'orphaned' }) });
    expect(hoisted.publish).not.toHaveBeenCalled();
    expect(await seriesOf(id)).toMatchObject({ status: 'active', occurrence: 1 });
  });

  it('paused between the check and the promotion: canceled before it is published', async () => {
    await createAgent();
    const { id, outcome } = await setSeries(await newConversation());
    if (!outcome.ok) throw new Error(outcome.reason);
    const original = db.promoteScheduledAgentRun.bind(db);
    const spy = vi.spyOn(db, 'promoteScheduledAgentRun').mockImplementation(async (...args: Parameters<typeof db.promoteScheduledAgentRun>) => {
      const promoted = await original(...args);
      await pauseReminderSeries(scope, id, { actor });
      return promoted;
    });
    at('2026-11-18T09:00:30Z');
    await triggerAgentRunReconcilerRun();
    spy.mockRestore();
    expect(hoisted.publish).not.toHaveBeenCalled();
    expect(await runOf(outcome.run)).toMatchObject({ status: 'canceled', metadata: expect.objectContaining({ [REMINDER_META.seriesState]: 'paused' }) });
    expect(await occurrences(id)).toHaveLength(1);
    // That occurrence never ran: resumed, it takes its slot again (the next day's, the first still ahead).
    expect((await resumeReminderSeries(scope, id, { actor })).kind).toBe('ok');
    expect(await seriesOf(id)).toMatchObject({ status: 'active', occurrence: 1, next_fire_at: Date.parse('2026-11-19T09:00:00Z') / 1000 });
  });

  // PR review (round 3), finding 3: the check after the promotion failed open when the series could not be read, and
  // the requeue sweep / deferred dispatcher published an unstarted occurrence without asking at all. (An occurrence
  // runs in the immediate class whatever the agent's reminders say, so both agents below take the same path now.)
  it.each(['deferred', 'default'] as const)(
    'stopped after the promotion while the series cannot be read: held, then canceled, never published (agent set to %s class)',
    async (runClass) => {
      await createAgent(recurringConfig({}, { runClass }));
      const { id, outcome } = await setSeries(await newConversation(), undefined, recurringConfig({}, { runClass }));
      if (!outcome.ok) throw new Error(outcome.reason);
      expect(outcome.run.runClass).toBe('default');
      const runId = String(outcome.run._id);
      const read = db.getAgentReminderSeries.bind(db);
      let unreadable = 0;
      vi.spyOn(db, 'getAgentReminderSeries').mockImplementation(async (...args: Parameters<typeof db.getAgentReminderSeries>) => {
        if (unreadable > 0) {
          unreadable -= 1;
          throw new Error('series store unavailable');
        }
        return read(...args);
      });
      const promote = db.promoteScheduledAgentRun.bind(db);
      vi.spyOn(db, 'promoteScheduledAgentRun').mockImplementation(async (...args: Parameters<typeof db.promoteScheduledAgentRun>) => {
        const promoted = await promote(...args);
        expect((await cancelReminderSeries(scope, id, { actor })).kind).toBe('ok');
        unreadable = 1;
        return promoted;
      });
      const published = () => hoisted.publish.mock.calls.some((call) => JSON.stringify(call).includes(runId));

      at('2026-11-18T09:00:30Z');
      expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(1);
      // Held at the promotion (never published); the requeue sweep asked again: stopped.
      expect(published()).toBe(false);
      expect(await runOf(outcome.run)).toMatchObject({ status: 'canceled', metadata: expect.objectContaining({ [REMINDER_META.seriesState]: 'stopped' }) });
      expect(await occurrences(id)).toHaveLength(1);

      // The check itself: an unreadable series is never a yes.
      unreadable = 1;
      expect(await confirmPromotedReminderOccurrence(db, { ...outcome.run, status: 'queued' })).toBe('hold');
    },
  );

  // PR review (round 4), finding 1: the last occurrence was let through, its hand-over then ended the series, and the
  // deferred dispatcher's check refused it as an occurrence of an ended series: never published. An occurrence runs in
  // the immediate class now (published at its promotion, before its hand-over), and one published was let through.
  it.each(['deferred', 'default'] as const)('the last occurrence goes out exactly once as its series ends (agent set to %s class)', async (runClass) => {
    const config = recurringConfig({}, { runClass });
    await createAgent(config);
    const { id, outcome } = await setSeries(await newConversation(), { repeat: 'daily', time: '09:00', count: 1 }, config);
    if (!outcome.ok) throw new Error(outcome.reason);
    const runId = String(outcome.run._id);
    const publications = () => hoisted.publish.mock.calls.filter((call) => JSON.stringify(call).includes(runId)).length;

    at('2026-11-18T09:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(1);
    expect(publications()).toBe(1);
    expect(await runOf(outcome.run)).toMatchObject({ status: 'queued', runClass: 'default' });
    expect(await rowOf(id)).toMatchObject({ state: 'ended', capSlot: null, data: expect.objectContaining({ reason: 'finished' }) });
    expect(await occurrences(id)).toHaveLength(1);

    // A stop now finds the series over: ok, and its occurrence goes out like a running turn.
    expect(await cancelReminderSeries(scope, id, { actor })).toMatchObject({ kind: 'ok', series: expect.objectContaining({ state: 'ended' }) });
    expect(await runOf(outcome.run)).toMatchObject({ status: 'queued' });
    // No worker took it within the requeue window: the requeue sweep sends its job again, it is not taken back.
    at('2026-11-18T09:05:00Z');
    await triggerAgentRunReconcilerRun();
    expect(await runOf(outcome.run)).toMatchObject({ status: 'queued' });
    expect(publications()).toBe(2);
  });

  // PR review (round 5), finding 1: a stop after the series ended, while its last occurrence still waited for the
  // deferred dispatcher, said ok and left that occurrence let through: it was published once capacity came back. No
  // occurrence waits for that dispatcher now: with no deferred capacity at all it is published at its promotion, and a
  // stop that comes before its promotion takes it back.
  it('no occurrence waits for the deferred dispatcher: a stop finds it waiting (taken back) or already published', async () => {
    const config = recurringConfig({ maxActiveSeriesPerUser: 5 }, { runClass: 'deferred' });
    await createAgent(config);
    const sent = await setSeries(await newConversation(), { repeat: 'daily', time: '09:00', count: 1 }, config);
    const later = await setSeries(await newConversation(), { repeat: 'daily', time: '10:00', count: 1 }, config);
    if (!sent.outcome.ok || !later.outcome.ok) throw new Error('not set');
    const published = (run: IAgentRun) => hoisted.publish.mock.calls.some((call) => JSON.stringify(call).includes(String(run._id)));

    // No deferred dispatch capacity at all.
    vi.spyOn(db, 'listQueuedDeferredAgentRuns').mockResolvedValue([]);
    at('2026-11-18T09:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(1);
    expect(published(sent.outcome.run)).toBe(true);
    expect(await rowOf(sent.id)).toMatchObject({ state: 'ended', data: expect.objectContaining({ reason: 'finished' }) });

    expect(await cancelReminderSeries(scope, sent.id, { actor })).toMatchObject({ kind: 'ok' });
    expect(await cancelReminderSeries(scope, later.id, { actor })).toMatchObject({ kind: 'ok', series: expect.objectContaining({ state: 'canceled' }) });
    expect(await runOf(later.outcome.run)).toMatchObject({ status: 'canceled', metadata: expect.objectContaining({ [REMINDER_META.seriesState]: 'stopped' }) });
    at('2026-11-18T10:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    expect(published(later.outcome.run)).toBe(false);
    expect(await audited('agent.reminder.series.cancelled')).toHaveLength(1);
  });

  // PR review (round 5), finding 2: the gate read the occurrence before still waiting; it started (and ended) while the
  // next one was being promoted, and the check after the promotion did not look at the interval again.
  it.each(['its promotion', 'the requeue sweep'] as const)(
    'the one before starts while the next one is let through: the next one is skipped, never published (caught at %s)',
    async (where) => {
      const config = recurringConfig({}, { runClass: 'deferred' });
      await createAgent(config);
      const { id, outcome } = await setSeries(await newConversation(), { repeat: '0 9,10 * * *' }, config);
      if (!outcome.ok) throw new Error(outcome.reason);
      const first = String(outcome.run._id);
      // Let through at 09:00:10; no worker takes it before 10:00, so it waits, queued.
      at('2026-11-18T09:00:10Z');
      await triggerAgentRunReconcilerRun();
      const [second] = await occurrences(id);
      const secondId = String(second._id);
      expect(new Date(second.notBefore!).toISOString()).toBe('2026-11-18T10:00:00.000Z');

      const read = db.getAgentReminderSeries.bind(db);
      let unreadable = 0;
      vi.spyOn(db, 'getAgentReminderSeries').mockImplementation(async (...args: Parameters<typeof db.getAgentReminderSeries>) => {
        if (unreadable > 0) {
          unreadable -= 1;
          throw new Error('series store unavailable');
        }
        return read(...args);
      });
      const promote = db.promoteScheduledAgentRun.bind(db);
      vi.spyOn(db, 'promoteScheduledAgentRun').mockImplementation(async (...args: Parameters<typeof db.promoteScheduledAgentRun>) => {
        if (args[0] === secondId) {
          // After the gate let the second one through: a worker starts the first one at 10:00:31 and it ends.
          at('2026-11-18T10:00:31Z');
          await db.claimAgentRun(first, scope.tenantId, 'worker-1', new Date('2026-11-18T10:00:31Z'));
          await db.finalizeAgentRun(first, scope.tenantId, { status: 'succeeded', completedAt: new Date('2026-11-18T10:00:35Z') });
          at('2026-11-18T10:00:36Z');
          // (the check right after the promotion cannot read the series, so it is held unpublished: the requeue
          // sweep's check catches it)
          if (where === 'the requeue sweep') unreadable = 1;
        }
        return promote(...args);
      });
      hoisted.publish.mockClear();
      at('2026-11-18T10:00:30Z');
      expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(1);

      expect(hoisted.publish.mock.calls.some((call) => JSON.stringify(call).includes(secondId))).toBe(false);
      expect(await runOf(second)).toMatchObject({
        status: 'canceled',
        metadata: expect.objectContaining({ [REMINDER_META.seriesState]: 'skipped', [REMINDER_META.seriesStateReason]: 'min_interval' }),
      });
      // The series goes on at the first slot at or after 11:00:31.
      const [next] = await occurrences(id);
      expect(next).toMatchObject({ status: 'scheduled', metadata: expect.objectContaining({ [REMINDER_META.occurrence]: '3' }) });
      expect(new Date(next.notBefore!).toISOString()).toBe('2026-11-19T09:00:00.000Z');
      expect(await seriesOf(id)).toMatchObject({ status: 'active', occurrence: 3 });
    },
  );

  // PR review (round 4), finding 2: the minimum interval was counted from the slot of the occurrence before, not from
  // when it was let through or started.
  it('the minimum interval counts from when the last occurrence was let through, not from its slot', async () => {
    await createAgent();
    const { id, outcome } = await setSeries(await newConversation(), { repeat: '0 9,10 * * *' });
    if (!outcome.ok) throw new Error(outcome.reason);

    // Let through a minute late (09:01): 10:00 is 59 minutes on. That one is held to 10:01, not started at 10:00.
    at('2026-11-18T09:01:00Z');
    await triggerAgentRunReconcilerRun();
    let [next] = await occurrences(id);
    expect(new Date(next.notBefore!).toISOString()).toBe('2026-11-18T10:00:00.000Z');
    // (its turn runs at once and ends, so the session is free at 10:00)
    await db.claimAgentRun(String(outcome.run._id), scope.tenantId, 'worker-1', new Date('2026-11-18T09:01:00Z'));
    await db.finalizeAgentRun(String(outcome.run._id), scope.tenantId, { status: 'succeeded', completedAt: new Date('2026-11-18T09:02:00Z') });
    at('2026-11-18T10:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    expect(await runOf(next)).toMatchObject({ status: 'scheduled' });
    at('2026-11-18T10:01:10Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(1);
    const second = (await runOf(next))!;
    expect(second.status).toBe('queued');
    expect(new Date(second.notBefore!).getTime() - Date.parse('2026-11-18T09:01:00Z')).toBeGreaterThanOrEqual(60 * 60_000);

    // Let through ten minutes late (09:10): the 10:00 slot is passed over; the next one is the first slot after 10:10.
    await db.claimAgentRun(String(second._id), scope.tenantId, 'worker-1', new Date('2026-11-18T10:01:10Z'));
    await db.finalizeAgentRun(String(second._id), scope.tenantId, { status: 'succeeded', completedAt: new Date('2026-11-18T10:02:00Z') });
    [next] = await occurrences(id);
    expect(new Date(next.notBefore!).toISOString()).toBe('2026-11-19T09:00:00.000Z');
    // Fire now is refused within the interval too, and nothing changes.
    at('2026-11-18T10:30:00Z');
    expect(await fireReminderNow(scope, `run_${String(next._id)}`, { actor })).toMatchObject({ kind: 'busy', message: expect.stringContaining('minimum interval') });
    expect(await runOf(next)).toMatchObject({ status: 'scheduled' });
    at('2026-11-19T09:10:00Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(1);
    [next] = await occurrences(id);
    expect(next.metadata).toMatchObject({ [REMINDER_META.occurrence]: '4', [REMINDER_META.slot]: '2026-11-20T09:00:00.000Z' });
  });

  it('…and from when the last occurrence actually started, when a worker took it later', async () => {
    await createAgent();
    const { id, outcome } = await setSeries(await newConversation(), { repeat: '0 9,10 * * *' });
    if (!outcome.ok) throw new Error(outcome.reason);
    at('2026-11-18T09:00:10Z');
    await triggerAgentRunReconcilerRun();
    const [next] = await occurrences(id);
    expect(new Date(next.notBefore!).toISOString()).toBe('2026-11-18T10:00:00.000Z');
    // A worker took it only at 09:30 (none free before) and finished at 09:40.
    expect(await db.claimAgentRun(String(outcome.run._id), scope.tenantId, 'worker-1', new Date('2026-11-18T09:30:00Z'))).not.toBeNull();
    await db.finalizeAgentRun(String(outcome.run._id), scope.tenantId, { status: 'succeeded', completedAt: new Date('2026-11-18T09:40:00Z') });

    // 10:00 is 30 minutes after that start: skipped, and the series goes on at the first slot from 10:30.
    at('2026-11-18T10:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    expect(await runOf(next)).toMatchObject({
      status: 'canceled',
      metadata: expect.objectContaining({ [REMINDER_META.seriesState]: 'skipped', [REMINDER_META.seriesStateReason]: 'min_interval' }),
    });
    const [after] = await occurrences(id);
    expect(after).toMatchObject({ status: 'scheduled', metadata: expect.objectContaining({ [REMINDER_META.occurrence]: '3' }) });
    expect(new Date(after.notBefore!).toISOString()).toBe('2026-11-19T09:00:00.000Z');
    expect(await seriesOf(id)).toMatchObject({ status: 'active', occurrence: 3 });

    // A pause and a resume do not reset that bound: the next day's 09:00 one starts at 09:50, the series is paused and
    // resumed at 09:53, and the 10:00 one it makes is skipped the same way.
    at('2026-11-19T09:00:10Z');
    await triggerAgentRunReconcilerRun();
    expect(await db.claimAgentRun(String(after._id), scope.tenantId, 'worker-1', new Date('2026-11-19T09:50:00Z'))).not.toBeNull();
    await db.finalizeAgentRun(String(after._id), scope.tenantId, { status: 'succeeded', completedAt: new Date('2026-11-19T09:51:00Z') });
    at('2026-11-19T09:52:00Z');
    expect((await pauseReminderSeries(scope, id, { actor })).kind).toBe('ok');
    at('2026-11-19T09:53:00Z');
    expect((await resumeReminderSeries(scope, id, { actor })).kind).toBe('ok');
    const [resumed] = await occurrences(id);
    expect(new Date(resumed.notBefore!).toISOString()).toBe('2026-11-19T10:00:00.000Z');
    at('2026-11-19T10:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    expect(await runOf(resumed)).toMatchObject({ status: 'canceled', metadata: expect.objectContaining({ [REMINDER_META.seriesStateReason]: 'min_interval' }) });
    const [last] = await occurrences(id);
    expect(new Date(last.notBefore!).toISOString()).toBe('2026-11-20T09:00:00.000Z');
  });
});

// Invariant: a skip cancels the occurrence that was waiting when it came, once, and the series goes on at the slot
// after it; one that started first is handed over as fired instead.
describe('skip', () => {
  it('drops the waiting occurrence and schedules the next one', async () => {
    await createAgent();
    const { id } = await setSeries(await newConversation());
    expect((await skipReminderOccurrence(scope, id, { within: { userId: OWNER }, actor })).kind).toBe('ok');
    const [next, skipped] = await occurrences(id);
    expect(skipped).toMatchObject({ status: 'canceled', metadata: expect.objectContaining({ [REMINDER_META.seriesState]: 'skipped', [REMINDER_META.seriesStateReason]: 'person' }) });
    expect(new Date(next.notBefore!).toISOString()).toBe('2026-11-19T09:00:00.000Z');
    expect(await seriesOf(id)).toMatchObject({ status: 'active', occurrence: 2 });
    expect(await audited('agent.reminder.series.skipped')).toHaveLength(1);
  });

  it('two skips at once skip one occurrence', async () => {
    await createAgent();
    const { id } = await setSeries(await newConversation());
    const hold = holdCreates();
    const both = Promise.all([skipReminderOccurrence(scope, id, { actor }), skipReminderOccurrence(scope, id, { actor })]);
    await until(() => hold.asked() >= 1);
    await sleep(100);
    expect(hold.asked()).toBe(1);
    hold.release();
    const outcomes = await both;
    hold.restore();
    expect(outcomes.map((outcome) => outcome.kind)).toEqual(['ok', 'ok']);
    const [next, skipped] = await occurrences(id);
    expect(skipped.metadata?.[REMINDER_META.seriesState]).toBe('skipped');
    expect(next).toMatchObject({ status: 'scheduled', metadata: expect.objectContaining({ [REMINDER_META.occurrence]: '2' }) });
    expect(await occurrences(id)).toHaveLength(2);
    expect(await audited('agent.reminder.series.skipped')).toHaveLength(1);
  });

  it('skips an occurrence over the monthly cap and keeps the series', async () => {
    // The cap is checked again when an occurrence is due (here lowered after the series was set).
    await createAgent(recurringConfig({ maxPerMonth: 1 }));
    const id = await fabricatedSeries([[1, '2026-11-17T09:00:00Z', 'succeeded']], [2, '2026-11-18T09:00:00Z']);
    at('2026-11-18T09:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    const [next, skipped] = await occurrences(id);
    expect(skipped).toMatchObject({
      status: 'canceled',
      metadata: expect.objectContaining({ [REMINDER_META.seriesState]: 'skipped', [REMINDER_META.seriesStateReason]: 'monthly_limit' }),
    });
    expect(next).toMatchObject({ status: 'scheduled', metadata: expect.objectContaining({ [REMINDER_META.occurrence]: '3' }) });
    expect(new Date(next.notBefore!).toISOString()).toBe('2026-11-19T09:00:00.000Z');
  });

  it('an occurrence dropped for a busy session is skipped, the series goes on', async () => {
    const config = recurringConfig({}, { whenBusy: 'skip' });
    await createAgent(config);
    const conversationId = await newConversation();
    const { id } = await setSeries(conversationId, undefined, config);
    await db.updateAgentConversationRuntime(conversationId, { runtimeStatus: 'budget_paused' as never });
    at('2026-11-18T09:00:30Z');
    await triggerAgentRunReconcilerRun();
    const [next, dropped] = await occurrences(id);
    expect(dropped).toMatchObject({ status: 'canceled', metadata: expect.objectContaining({ [REMINDER_META.seriesState]: 'skipped', [REMINDER_META.seriesStateReason]: 'busy' }) });
    expect(next).toMatchObject({ status: 'scheduled', metadata: expect.objectContaining({ [REMINDER_META.occurrence]: '2' }) });
  });

  it('a stop during a skip wins: nothing waits', async () => {
    await createAgent();
    const { id } = await setSeries(await newConversation());
    const hold = holdCreates();
    const skipping = skipReminderOccurrence(scope, id, { actor });
    await until(() => hold.asked() >= 1);
    const stopped = await cancelReminderSeries(scope, id, { actor });
    hold.release();
    const skipped = await skipping;
    hold.restore();
    expect(skipped.kind).toBe('ok');
    expect(stopped.kind).toBe('ok');
    expect(await seriesOf(id)).toMatchObject({ status: 'canceled' });
    expect(await waiting(id)).toHaveLength(0);
  });
});

// Invariant: a paused series holds no place and has no occurrence that can start; a resume takes a place and claims
// the hand-over in one compare-and-set, so two resumes, a resume and a creation, or a resume and a stop never both win.
describe('pause and resume', () => {
  it('nothing waits while paused, and it goes on from the next slot', async () => {
    await createAgent();
    const { id } = await setSeries(await newConversation());
    expect((await pauseReminderSeries(scope, id, { within: { userId: OWNER }, actor })).kind).toBe('ok');
    expect(await seriesOf(id)).toMatchObject({ status: 'paused', paused_reason: 'person', next_fire_at: null });
    expect(await rowOf(id)).toMatchObject({ capSlot: null, pendingAt: null, expiresAt: expect.any(Date) });
    expect(await waiting(id)).toHaveLength(0);
    expect(await audited('agent.reminder.series.paused')).toHaveLength(1);
    // Paused twice is still paused; skip needs an active series.
    expect((await pauseReminderSeries(scope, id, { actor })).kind).toBe('ok');
    expect(await skipReminderOccurrence(scope, id, { actor })).toMatchObject({ kind: 'conflict', code: 'series_not_active' });

    at('2026-11-20T10:00:00Z');
    expect((await resumeReminderSeries(scope, id, { within: { userId: OWNER }, actor })).kind).toBe('ok');
    expect(await seriesOf(id)).toMatchObject({ status: 'active', occurrence: 1, next_fire_at: Date.parse('2026-11-21T09:00:00Z') / 1000 });
    expect(await rowOf(id)).toMatchObject({ capSlot: 1, expiresAt: null });
    expect(await audited('agent.reminder.series.resumed')).toHaveLength(1);
    expect(await resumeReminderSeries(scope, id, { actor })).toMatchObject({ kind: 'ok' });
    expect(await waiting(id)).toHaveLength(1);
  });

  it('a pause or a stop while an occurrence runs: it finishes, and nothing follows it until resumed', async () => {
    await createAgent();
    // (one running turn per session: two sessions)
    const stopped = await setSeries(await newConversation());
    const paused = await setSeries(await newConversation());
    if (!stopped.outcome.ok || !paused.outcome.ok) throw new Error('not set');
    at('2026-11-18T09:00:30Z');
    // Promoted and published, the way the reconciler does, but its next occurrence not made yet.
    const a = await db.promoteScheduledAgentRun(String(stopped.outcome.run._id), scope.tenantId);
    const b = await db.promoteScheduledAgentRun(String(paused.outcome.run._id), scope.tenantId);
    expect([a?.status, b?.status]).toEqual(['queued', 'queued']);
    await letThrough(a!);
    await letThrough(b!);
    expect((await cancelReminderSeries(scope, stopped.id, { actor })).kind).toBe('ok');
    expect((await pauseReminderSeries(scope, paused.id, { actor })).kind).toBe('ok');
    await afterReminderOccurrenceStarted(db, a!);
    await afterReminderOccurrenceStarted(db, b!);
    expect(await occurrences(stopped.id)).toHaveLength(1);
    expect(await occurrences(paused.id)).toHaveLength(1);
    // The running turns were not canceled.
    expect((await runOf(a!))?.status).toBe('queued');
    expect(await seriesOf(stopped.id)).toMatchObject({ status: 'canceled' });
    expect(await seriesOf(paused.id)).toMatchObject({ status: 'paused' });

    // Resumed: the one after the occurrence that ran.
    expect((await resumeReminderSeries(scope, paused.id, { actor })).kind).toBe('ok');
    expect(await seriesOf(paused.id)).toMatchObject({ status: 'active', occurrence: 2, next_fire_at: Date.parse('2026-11-19T09:00:00Z') / 1000 });
  });

  it('two resumes at once make one next occurrence, both answer ok', async () => {
    const id = await pausedSeries();
    const hold = holdCreates();
    const both = Promise.all([resumeReminderSeries(scope, id, { actor }), resumeReminderSeries(scope, id, { actor })]);
    await until(() => hold.asked() >= 1);
    await sleep(100);
    // Only the caller whose compare-and-set won creates.
    expect(hold.asked()).toBe(1);
    hold.release();
    const outcomes = await both;
    hold.restore();
    expect(outcomes.map((outcome) => outcome.kind)).toEqual(['ok', 'ok']);
    expect(await occurrences(id)).toHaveLength(2);
    expect(await waiting(id)).toHaveLength(1);
    expect(await audited('agent.reminder.series.resumed')).toHaveLength(1);

    // PR review (round 4), finding 3: while the winner's occurrence is not linked yet (the row active, its resume
    // hand-over pending), another resume is not acknowledged: it asks again a few times, then answers series_firing.
    await pauseReminderSeries(scope, id, { actor });
    at('2026-11-21T10:00:00Z');
    const stall = holdCreates();
    const winner = resumeReminderSeries(scope, id, { actor });
    await until(() => stall.asked() >= 1);
    expect(await rowOf(id)).toMatchObject({ state: 'active', data: expect.objectContaining({ pending: expect.objectContaining({ kind: 'resume' }) }) });
    expect(await resumeReminderSeries(scope, id, { actor })).toMatchObject({ kind: 'conflict', code: 'series_firing' });
    stall.release();
    expect((await winner).kind).toBe('ok');
    stall.restore();
    // Linked: now a resume says ok.
    expect(await resumeReminderSeries(scope, id, { actor })).toMatchObject({ kind: 'ok' });
    expect(await waiting(id)).toHaveLength(1);

    // Many at once, without a hold: still one.
    await pauseReminderSeries(scope, id, { actor });
    at('2026-11-22T10:00:00Z');
    const many = await Promise.all(Array.from({ length: 5 }, () => resumeReminderSeries(scope, id, { actor })));
    expect(many.every((outcome) => outcome.kind === 'ok')).toBe(true);
    expect(await occurrences(id)).toHaveLength(4);
    expect(await waiting(id)).toHaveLength(1);
  });

  // PR review (round 2), finding 2: two resumes read "0 running" before either reserved a place.
  it('resumes of two series at once take the last place once, and so do a resume and a creation', async () => {
    const config = recurringConfig({ maxActiveSeriesPerUser: 1 });
    await createAgent(config);
    const a = await pausedSeries(config);
    const b = await pausedSeries(config);
    const restore = countTogether(2);
    const outcomes = await Promise.all([resumeReminderSeries(scope, a, { actor }), resumeReminderSeries(scope, b, { actor })]);
    restore();
    expect(outcomes.map((outcome) => outcome.kind).sort()).toEqual(['conflict', 'ok']);
    expect(outcomes.find((outcome) => outcome.kind === 'conflict')).toMatchObject({ code: 'series_refused', message: expect.stringContaining('the limit is 1') });
    const holding = () => db.listAgentReminderSeries({ tenantId: scope.tenantId, projectId: PROJECT_ID, userId: OWNER, holdingCapSlot: true });
    expect(await holding()).toHaveLength(1);
    expect((await waiting(a)).length + (await waiting(b)).length).toBe(1);

    const running = outcomes[0].kind === 'ok' ? a : b;
    await pauseReminderSeries(scope, running, { actor });
    const restoreAgain = countTogether(2);
    const [resumed, created] = await Promise.all([resumeReminderSeries(scope, running, { actor }), setSeries(await newConversation(), undefined, config)]);
    restoreAgain();
    expect([resumed.kind === 'ok', created.outcome.ok].filter(Boolean)).toHaveLength(1);
    expect(await holding()).toHaveLength(1);
  });

  it('a resume that cannot make its occurrence leaves the series paused', async () => {
    const id = await pausedSeries();
    const spy = vi.spyOn(db, 'createAgentRun').mockRejectedValue(new Error('store down'));
    // A store error is tried again (the sweep), so the call says so; the series is active with the hand-over kept.
    expect(await resumeReminderSeries(scope, id, { actor })).toMatchObject({ kind: 'conflict', code: 'series_firing' });
    spy.mockRestore();
    expect(await rowOf(id)).toMatchObject({ state: 'active', data: expect.objectContaining({ pending: expect.objectContaining({ kind: 'resume', attempts: 1 }) }) });
    // The agent turned repeating reminders off meanwhile: the sweep's try pauses it again.
    const agent = await db.findAgentByKey(AGENT_KEY, PROJECT_ID);
    await db.updateAgent(String(agent!._id), { config: recurringConfig({ enabled: false }) });
    at('2026-11-20T10:11:00Z');
    await triggerAgentRunReconcilerRun();
    expect(await rowOf(id)).toMatchObject({ state: 'paused', capSlot: null, data: expect.objectContaining({ pending: null, reason: 'person' }) });
    expect(await waiting(id)).toHaveLength(0);
  });
});

// Invariant: stop is final. Nothing moves a canceled series again, and a hand-over that was half-way when it came
// cancels what it made instead of linking it.
describe('the tenant limit maxActiveReminderSeries', () => {
  const limit = (maxActiveReminderSeries?: number) =>
    hoisted.resolveEffectiveLimits.mockResolvedValue({ quotas: maxActiveReminderSeries === undefined ? {} : { maxActiveReminderSeries } });
  const config = recurringConfig({ maxActiveSeriesPerUser: 5 }, { maxActivePerSession: 10 });

  it('refuses a new series at the limit, counting every person, and frees a place when one is paused', async () => {
    await createAgent(config);
    limit(2);
    const conversationId = await newConversation();
    const a = await setSeries(conversationId, undefined, config);
    expect((await setSeries(conversationId, undefined, config, 'user-2')).outcome.ok).toBe(true);
    const third = await setSeries(conversationId, undefined, config);
    expect(third.outcome).toEqual({ ok: false, reason: 'The workspace has reached its limit of repeating reminders. Try again later.' });
    expect(await rowOf(third.id)).toBeNull();

    await pauseReminderSeries(scope, a.id, { actor });
    expect((await setSeries(conversationId, undefined, config)).outcome.ok).toBe(true);
  });

  it('refuses a resume at the limit; the series stays paused and resumes once a place is free', async () => {
    await createAgent(config);
    const conversationId = await newConversation();
    const a = await setSeries(conversationId, undefined, config);
    const b = await setSeries(conversationId, undefined, config);
    await pauseReminderSeries(scope, a.id, { actor });
    limit(1);
    expect(await resumeReminderSeries(scope, a.id, { actor })).toMatchObject({
      kind: 'conflict', code: 'series_refused', message: 'The workspace has reached its limit of repeating reminders. Try again later.',
    });
    expect(await rowOf(a.id)).toMatchObject({ state: 'paused', capSlot: null });
    await pauseReminderSeries(scope, b.id, { actor });
    expect((await resumeReminderSeries(scope, a.id, { actor })).kind).toBe('ok');
  });

  it('no limit set (or 0) changes nothing', async () => {
    await createAgent(config);
    const conversationId = await newConversation();
    for (const value of [undefined, 0]) {
      limit(value);
      expect((await setSeries(conversationId, undefined, config)).outcome.ok).toBe(true);
    }
    expect(await db.listAgentReminderSeries({ tenantId: scope.tenantId, states: ['active'] })).toHaveLength(2);
  });

  it('a series already running is untouched by a lowered limit; pause, skip and stop still work', async () => {
    await createAgent(config);
    const conversationId = await newConversation();
    const ids = [(await setSeries(conversationId, undefined, config)).id, (await setSeries(conversationId, undefined, config)).id, (await setSeries(conversationId, undefined, config)).id];
    limit(1);
    for (const id of ids) expect(await rowOf(id)).toMatchObject({ state: 'active' });
    expect((await skipReminderOccurrence(scope, ids[0], { actor })).kind).toBe('ok');
    expect((await pauseReminderSeries(scope, ids[1], { actor })).kind).toBe('ok');
    expect((await cancelReminderSeries(scope, ids[2], { actor })).kind).toBe('ok');
    expect(await rowOf(ids[0])).toMatchObject({ state: 'active' });
    expect(await rowOf(ids[1])).toMatchObject({ state: 'paused' });
    expect(await rowOf(ids[2])).toMatchObject({ state: 'canceled' });
  });

  it('does not limit a single (non repeating) reminder', async () => {
    await createAgent(config);
    limit(1);
    const conversationId = await newConversation();
    await setSeries(conversationId, undefined, config);
    const once = await scheduleReminder({
      scope, agentKey: AGENT_KEY, conversationId, agentConfig: config, settings: resolveRemindersConfig(config.reminders),
      fireAt: new Date(Date.now() + 120_000), message: 'Check the deploy.', creator: { userId: OWNER },
    });
    expect(once.ok).toBe(true);
  });
});

describe('stop', () => {
  it('by the series, by canceling its waiting reminder, or while paused', async () => {
    await createAgent();
    const conversationId = await newConversation();
    const first = await setSeries(conversationId);
    expect((await cancelReminderSeries(scope, first.id, { within: { userId: OWNER }, actor })).kind).toBe('ok');
    expect(await seriesOf(first.id)).toMatchObject({ status: 'canceled' });
    expect(await rowOf(first.id)).toMatchObject({ capSlot: null });
    expect(await resumeReminderSeries(scope, first.id, { actor })).toMatchObject({ kind: 'conflict', code: 'series_not_paused' });

    const second = await setSeries(conversationId);
    if (!second.outcome.ok) throw new Error(second.outcome.reason);
    const canceled = await cancelReminder(scope, `run_${String(second.outcome.run._id)}`, { conversationId, actor });
    expect(canceled.kind).toBe('canceled');
    expect(await seriesOf(second.id)).toMatchObject({ status: 'canceled' });

    // A paused series can be stopped too.
    const third = await setSeries(conversationId);
    await pauseReminderSeries(scope, third.id, { actor });
    await cancelReminderSeries(scope, third.id, { actor });
    expect(await seriesOf(third.id)).toMatchObject({ status: 'canceled' });
    expect(await audited('agent.reminder.series.cancelled')).toHaveLength(3);

    // Nothing is left waiting.
    expect((await listReminderSeries(scope, { userId: OWNER })).map((row) => serializeReminderSeries(row).status)).toEqual(['canceled', 'canceled', 'canceled']);
    for (const { id } of [first, second, third]) expect(await waiting(id)).toHaveLength(0);
  });

  it('a stop during a resume wins: the series stays stopped, nothing waits, the resume does not say ok', async () => {
    const id = await pausedSeries();
    const hold = holdCreates();
    const resuming = resumeReminderSeries(scope, id, { actor });
    await until(() => hold.asked() >= 1);
    const stopped = await cancelReminderSeries(scope, id, { actor });
    hold.release();
    const resumed = await resuming;
    hold.restore();
    expect(resumed.kind).toBe('conflict');
    expect(stopped.kind).toBe('ok');
    expect(await seriesOf(id)).toMatchObject({ status: 'canceled' });
    expect(await waiting(id)).toHaveLength(0);

    // And in whichever order they land without a hold.
    const other = await pausedSeries();
    const [late, first] = await Promise.all([resumeReminderSeries(scope, other, { actor }), cancelReminderSeries(scope, other, { actor })]);
    expect(first.kind).toBe('ok');
    expect(['ok', 'conflict']).toContain(late.kind);
    expect(await seriesOf(other)).toMatchObject({ status: 'canceled' });
    expect(await waiting(other)).toHaveLength(0);
  });

  // PR review (round 2), finding 1: a resume worker past the claim timeout made an occurrence after the stop and
  // the series read as active again.
  it('a resume stalled past the claim timeout cannot undo a stop', async () => {
    const id = await pausedSeries();
    const hold = holdCreates();
    const resuming = resumeReminderSeries(scope, id, { actor });
    await until(() => hold.asked() >= 1);
    expect(hold.asked()).toBe(1);
    at('2026-11-20T10:11:00Z');
    expect((await cancelReminderSeries(scope, id, { actor })).kind).toBe('ok');
    hold.release();
    const resumed = await resuming;
    hold.restore();
    expect(resumed.kind).toBe('conflict');
    expect(await rowOf(id)).toMatchObject({ state: 'canceled', capSlot: null });
    expect(await waiting(id)).toHaveLength(0);
    const [late] = await occurrences(id);
    expect(late).toMatchObject({ status: 'canceled', metadata: expect.objectContaining({ [REMINDER_META.seriesState]: 'orphaned' }) });
    expect(await audited('agent.reminder.series.resumed')).toHaveLength(0);
    // Nothing of the series starts at that occurrence's time.
    at('2026-11-21T09:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    expect(await seriesOf(id)).toMatchObject({ status: 'canceled' });
  });

  it('…and when the sweep took the stalled resume over first, the stop still wins', async () => {
    const id = await pausedSeries();
    const hold = holdCreates(1);
    const resuming = resumeReminderSeries(scope, id, { actor });
    await until(() => hold.asked() >= 1);
    at('2026-11-20T10:11:00Z');
    await triggerAgentRunReconcilerRun();
    expect(await rowOf(id)).toMatchObject({ state: 'active', data: expect.objectContaining({ pending: null }) });
    expect(await waiting(id)).toHaveLength(1);
    expect((await cancelReminderSeries(scope, id, { actor })).kind).toBe('ok');
    hold.release();
    const resumed = await resuming;
    hold.restore();
    expect(resumed.kind).toBe('conflict');
    expect(await seriesOf(id)).toMatchObject({ status: 'canceled' });
    expect(await waiting(id)).toHaveLength(0);
    // One run for that hand-over, whoever made it.
    expect(await occurrences(id)).toHaveLength(2);
  });
});

// Invariant: an occurrence that expires counts as skipped; the series goes on at the slot after it.
describe('expire', () => {
  it('an occurrence that waited too long for a busy session expires, and the series goes on', async () => {
    await createAgent();
    const conversationId = await newConversation();
    const { id, outcome } = await setSeries(conversationId);
    if (!outcome.ok) throw new Error(outcome.reason);
    await db.updateAgentConversationRuntime(conversationId, { runtimeStatus: 'requires_action' as never });
    at('2026-11-18T09:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    at('2026-11-19T09:00:40Z');
    await triggerAgentRunReconcilerRun();
    expect(await runOf(outcome.run)).toMatchObject({ status: 'failed', errorReason: 'expired' });
    const [next] = await occurrences(id);
    expect(next).toMatchObject({ status: 'scheduled', metadata: expect.objectContaining({ [REMINDER_META.occurrence]: '2' }) });
    expect(new Date(next.notBefore!).toISOString()).toBe('2026-11-20T09:00:00.000Z');
  });
});

// Invariant: the gate before an occurrence pauses or ends the series first, then cancels the occurrence.
describe('fail, auto-pause and the ends', () => {
  it('pauses after 3 failed occurrences in a row; a resume starts a fresh count', async () => {
    await createAgent();
    const id = await fabricatedSeries([
      [1, '2026-11-15T09:00:00Z', 'failed'], [2, '2026-11-16T09:00:00Z', 'failed'], [3, '2026-11-17T09:00:00Z', 'failed'],
    ], [4, '2026-11-18T09:00:00Z']);

    at('2026-11-18T09:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    expect(await seriesOf(id)).toMatchObject({ status: 'paused', paused_reason: 'failures' });
    expect(await rowOf(id)).toMatchObject({ capSlot: null });
    expect(await occurrences(id)).toHaveLength(4);
    expect((await audited('agent.reminder.series.paused'))[0]).toMatchObject({ resourceId: id, metadata: expect.objectContaining({ reason: 'failures' }) });

    expect((await resumeReminderSeries(scope, id, { actor })).kind).toBe('ok');
    at('2026-11-19T09:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(1);
  });

  it('a success breaks the failure streak', async () => {
    await createAgent();
    const id = await fabricatedSeries([
      [1, '2026-11-15T09:00:00Z', 'failed'], [2, '2026-11-16T09:00:00Z', 'succeeded'], [3, '2026-11-17T09:00:00Z', 'failed'],
    ], [4, '2026-11-18T09:00:00Z']);
    at('2026-11-18T09:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(1);
    expect(await seriesOf(id)).toMatchObject({ status: 'active', occurrence: 5 });
  });

  it('ends when the agent no longer allows repeating reminders', async () => {
    await createAgent();
    const { id } = await setSeries(await newConversation());
    const agent = await db.findAgentByKey(AGENT_KEY, PROJECT_ID);
    await db.updateAgent(String(agent!._id), { config: recurringConfig({ enabled: false }) });
    at('2026-11-18T09:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    expect(await seriesOf(id)).toMatchObject({ status: 'ended' });
    expect(await occurrences(id)).toHaveLength(1);
    expect(await waiting(id)).toHaveLength(0);
    expect((await audited('agent.reminder.series.cancelled'))[0]).toMatchObject({ metadata: expect.objectContaining({ reason: 'disabled' }) });
  });

  it('ends with its session', async () => {
    await createAgent();
    const conversationId = await newConversation();
    const { id, outcome } = await setSeries(conversationId);
    if (!outcome.ok) throw new Error(outcome.reason);
    await db.deleteAgentConversation(conversationId);
    at('2026-11-18T09:00:30Z');
    await triggerAgentRunReconcilerRun();
    expect(await rowOf(id)).toMatchObject({ state: 'ended', capSlot: null, data: expect.objectContaining({ reason: 'session_gone' }) });
    expect(await runOf(outcome.run)).toMatchObject({
      status: 'canceled',
      metadata: expect.objectContaining({ [REMINDER_META.seriesState]: 'ended', [REMINDER_META.seriesStateReason]: 'session_gone' }),
    });
  });

  it('an occurrence canceled through the run API stops the series (found by the sweep)', async () => {
    await createAgent();
    const { id, outcome } = await setSeries(await newConversation());
    if (!outcome.ok) throw new Error(outcome.reason);
    await db.requestAgentRunCancel(String(outcome.run._id), scope.tenantId, PROJECT_ID);
    at('2026-11-18T09:11:00Z');
    await triggerAgentRunReconcilerRun();
    expect(await rowOf(id)).toMatchObject({ state: 'canceled', capSlot: null });
    expect(await occurrences(id)).toHaveLength(1);
  });

  // PR review (round 7), finding 1: the check after the promotion read an active row, and a stop landed before that
  // read returned. The stop canceled only scheduled runs, so the promoted occurrence stayed queued, and the stale read
  // let it be published and claimed by a worker after the stop succeeded. A pause did the same. The publication is now
  // a compare-and-set on the row: the change that wrote it first makes that fail, and it cancels what was not let through.
  it.each([
    ['stop', 'the series', 'canceled', 'stopped'],
    ['pause', 'the series', 'paused', 'paused'],
    ['skip', 'the series', 'active', 'skipped'],
    // Both reads stale (the row active, the run queued): only the compare-and-set of the publication stands between.
    ['stop', 'its run', 'canceled', 'stopped'],
    ['pause', 'its run', 'paused', 'paused'],
    ['skip', 'its run', 'active', 'skipped'],
  ] as const)('a %s while the check after the promotion reads %s: canceled, never published or claimed', async (action, held, state, mark) => {
    await createAgent();
    const { id, outcome } = await setSeries(await newConversation());
    if (!outcome.ok) throw new Error(outcome.reason);
    const runId = String(outcome.run._id);
    const publications = () => hoisted.publish.mock.calls.filter((call) => JSON.stringify(call).includes(runId)).length;
    // After the promotion, the first read of the row (or of the run) takes its snapshot, then the change goes through,
    // then the read returns the snapshot it took.
    const readSeries = db.getAgentReminderSeries.bind(db);
    const readRun = db.getAgentRunById.bind(db);
    const promote = db.promoteScheduledAgentRun.bind(db);
    let promoted = false;
    let snapshot: string | undefined;
    let changed: unknown;
    const change = async (taken: string | undefined) => {
      snapshot = taken;
      changed = 'in progress';
      changed = action === 'stop'
        ? await cancelReminderSeries(scope, id, { actor })
        : action === 'pause' ? await pauseReminderSeries(scope, id, { actor }) : await skipReminderOccurrence(scope, id, { actor });
    };
    vi.spyOn(db, 'promoteScheduledAgentRun').mockImplementation(async (...args: Parameters<typeof db.promoteScheduledAgentRun>) => {
      const run = await promote(...args);
      promoted = Boolean(run);
      return run;
    });
    vi.spyOn(db, 'getAgentReminderSeries').mockImplementation(async (...args: Parameters<typeof db.getAgentReminderSeries>) => {
      const row = await readSeries(...args);
      if (held === 'the series' && promoted && changed === undefined) await change(row?.state);
      return row;
    });
    vi.spyOn(db, 'getAgentRunById').mockImplementation(async (...args: Parameters<typeof db.getAgentRunById>) => {
      const run = await readRun(...args);
      if (held === 'its run' && promoted && changed === undefined && args[0] === runId) await change(run?.status);
      return run;
    });

    at('2026-11-18T09:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(1);
    expect(snapshot).toBe(held === 'the series' ? 'active' : 'queued');
    expect(changed).toMatchObject({ kind: 'ok' });
    expect(publications()).toBe(0);
    expect(await runOf(outcome.run)).toMatchObject({ status: 'canceled', metadata: expect.objectContaining({ [REMINDER_META.seriesState]: mark }) });
    // Its conversation slot is free and no worker can take it.
    expect(await db.claimAgentRun(runId, scope.tenantId, 'worker-1', new Date())).toBeNull();
    expect(await rowOf(id)).toMatchObject({ state });
    if (action === 'skip') expect(await seriesOf(id)).toMatchObject({ status: 'active', occurrence: 2, next_fire_at: Date.parse('2026-11-19T09:00:00Z') / 1000 });
    else expect(await rowOf(id)).toMatchObject({ capSlot: null });
    // The requeue sweep never sends it later either.
    at('2026-11-18T09:06:00Z');
    await triggerAgentRunReconcilerRun();
    expect(publications()).toBe(0);
    expect(await occurrences(id)).toHaveLength(action === 'skip' ? 2 : 1);
  });

  it.each([['stop', 'canceled', 'stopped'], ['pause', 'paused', 'paused']] as const)(
    'a %s after a promotion whose process was lost before its check: the occurrence is canceled at once, its slot freed',
    async (action, state, mark) => {
      await createAgent();
      const conversationId = await newConversation();
      const { id, outcome } = await setSeries(conversationId);
      if (!outcome.ok) throw new Error(outcome.reason);
      at('2026-11-18T09:00:30Z');
      await db.promoteScheduledAgentRun(String(outcome.run._id), scope.tenantId, reminderPromotionOptions(outcome.run, new Date()));
      const done = action === 'stop' ? await cancelReminderSeries(scope, id, { actor }) : await pauseReminderSeries(scope, id, { actor });
      expect(done).toMatchObject({ kind: 'ok', series: expect.objectContaining({ state }) });
      expect(await runOf(outcome.run)).toMatchObject({ status: 'canceled', metadata: expect.objectContaining({ [REMINDER_META.seriesState]: mark }) });
      // The session's run slot is free: another reminder of the session can be promoted.
      const other = await scheduleReminder({
        scope, agentKey: AGENT_KEY, conversationId, agentConfig: recurringConfig(), settings: resolveRemindersConfig(recurringConfig().reminders),
        fireAt: new Date('2026-11-18T09:02:00Z'), message: 'One-time.', creator: { userId: OWNER },
      });
      if (!other.ok) throw new Error(other.reason);
      expect(await db.promoteScheduledAgentRun(String(other.run._id), scope.tenantId)).toMatchObject({ status: 'queued' });
    },
  );

  it('a stop after the publication was committed: let through, published once, and nothing follows it', async () => {
    await createAgent();
    const { id, outcome } = await setSeries(await newConversation());
    if (!outcome.ok) throw new Error(outcome.reason);
    const runId = String(outcome.run._id);
    const publications = () => hoisted.publish.mock.calls.filter((call) => JSON.stringify(call).includes(runId)).length;
    // The commit's last write is the publication mark on the run (round 11): the stop comes right after it.
    const write = db.updateAgentRunMetadataIf.bind(db);
    let stopped: unknown;
    vi.spyOn(db, 'updateAgentRunMetadataIf').mockImplementation(async (...args: Parameters<typeof db.updateAgentRunMetadataIf>) => {
      const result = await write(...args);
      if (result && args[4][REMINDER_META.published] && stopped === undefined) {
        stopped = 'in progress';
        stopped = await cancelReminderSeries(scope, id, { actor });
      }
      return result;
    });

    at('2026-11-18T09:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(1);
    expect(stopped).toMatchObject({ kind: 'ok', series: expect.objectContaining({ state: 'canceled' }) });
    // Committed before the stop: the stop sees it let through and leaves it, like a running turn.
    expect(publications()).toBe(1);
    expect(await runOf(outcome.run)).toMatchObject({ status: 'queued' });
    expect(await db.claimAgentRun(runId, scope.tenantId, 'worker-1', new Date())).toMatchObject({ status: 'running' });
    expect(await rowOf(id)).toMatchObject({ state: 'canceled', capSlot: null });
    expect(await occurrences(id)).toHaveLength(1);
  });

  it('a stop between the commit\'s row write and its mark on the run: the mark loses to the cancel, never published', async () => {
    await createAgent();
    const { id, outcome } = await setSeries(await newConversation());
    if (!outcome.ok) throw new Error(outcome.reason);
    const runId = String(outcome.run._id);
    const publications = () => hoisted.publish.mock.calls.filter((call) => JSON.stringify(call).includes(runId)).length;
    const write = db.updateAgentReminderSeriesIf.bind(db);
    let stopped: unknown;
    vi.spyOn(db, 'updateAgentReminderSeriesIf').mockImplementation(async (...args: Parameters<typeof db.updateAgentReminderSeriesIf>) => {
      const result = await write(...args);
      const data = args[4].data as { published?: unknown } | undefined;
      if (result && data?.published === runId && stopped === undefined) {
        stopped = 'in progress';
        stopped = await cancelReminderSeries(scope, id, { actor });
      }
      return result;
    });
    at('2026-11-18T09:00:30Z');
    await triggerAgentRunReconcilerRun();
    expect(stopped).toMatchObject({ kind: 'ok' });
    expect(publications()).toBe(0);
    expect(await runOf(outcome.run)).toMatchObject({ status: 'canceled', metadata: expect.objectContaining({ [REMINDER_META.seriesState]: 'stopped' }) });
  });
});

// Invariant: a hand-over claimed more than SERIES_CLAIM_STALE_MS ago is taken over with the same key (so the same run),
// and a current occurrence that started or ended with nobody handing over is handed over; never twice.
describe('crash recovery', () => {
  // PR review (round 2), finding 4: a claim committed by a process that then stopped read as "ended" 10 minutes on.
  it('a hand-over claimed by a process that stopped is taken over by the sweep', async () => {
    await createAgent();
    const { id, outcome } = await setSeries(await newConversation());
    if (!outcome.ok) throw new Error(outcome.reason);
    at('2026-11-18T09:00:30Z');
    // What the reconciler does up to the claim, then the process stops: promoted, published, claimed, nothing made.
    await letThrough((await db.promoteScheduledAgentRun(String(outcome.run._id), scope.tenantId))!);
    const row = (await rowOf(id))!;
    const seq = Number(row.data.lastSeq) + 1;
    expect(await db.updateAgentReminderSeriesIf(id, scope.tenantId, PROJECT_ID, row.version, {
      pendingAt: new Date(),
      data: { ...row.data, lastSeq: seq, pending: { kind: 'next', seq, at: new Date().toISOString(), attempts: 0 } },
    })).toBeTruthy();
    expect(await seriesOf(id)).toMatchObject({ status: 'active', next_fire_at: null });

    // Not stale yet: left alone.
    at('2026-11-18T09:05:00Z');
    await triggerAgentRunReconcilerRun();
    expect(await occurrences(id)).toHaveLength(1);
    at('2026-11-18T09:11:00Z');
    await triggerAgentRunReconcilerRun();
    const [next] = await occurrences(id);
    expect(next).toMatchObject({ status: 'scheduled', metadata: expect.objectContaining({ [REMINDER_META.occurrence]: '2', [REMINDER_META.seq]: String(seq) }) });
    expect(await seriesOf(id)).toMatchObject({ status: 'active', occurrence: 2, next_fire_at: Date.parse('2026-11-19T09:00:00Z') / 1000 });
    // Once.
    at('2026-11-18T09:30:00Z');
    await triggerAgentRunReconcilerRun();
    expect(await occurrences(id)).toHaveLength(2);
  });

  it('a process that stopped between the start and the hand-over: the sweep hands over', async () => {
    await createAgent();
    const { id, outcome } = await setSeries(await newConversation());
    if (!outcome.ok) throw new Error(outcome.reason);
    at('2026-11-18T09:00:30Z');
    await db.promoteScheduledAgentRun(String(outcome.run._id), scope.tenantId);
    // Its turn ran and ended (a queued one never published is the requeue sweep's: it publishes it and hands over).
    await db.claimAgentRun(String(outcome.run._id), scope.tenantId, 'worker-1', new Date('2026-11-18T09:00:31Z'));
    await db.finalizeAgentRun(String(outcome.run._id), scope.tenantId, { status: 'succeeded', completedAt: new Date('2026-11-18T09:01:00Z') });
    at('2026-11-18T09:05:00Z');
    await triggerAgentRunReconcilerRun();
    expect(await occurrences(id)).toHaveLength(1);
    at('2026-11-18T09:11:00Z');
    await triggerAgentRunReconcilerRun();
    expect(await seriesOf(id)).toMatchObject({ status: 'active', occurrence: 2, next_fire_at: Date.parse('2026-11-19T09:00:00Z') / 1000 });
    expect(await waiting(id)).toHaveLength(1);
  });

  it('a hand-over taken over while its first holder was still at it: one occurrence between them', async () => {
    await createAgent();
    const { id } = await setSeries(await newConversation());
    const hold = holdCreates(1);
    const skipping = skipReminderOccurrence(scope, id, { actor });
    await until(() => hold.asked() >= 1);
    expect(hold.asked()).toBe(1);
    at('2026-11-18T06:11:00Z');
    await triggerAgentRunReconcilerRun();
    hold.release();
    const skipped = await skipping;
    hold.restore();
    expect(skipped.kind).toBe('ok');
    expect(await occurrences(id)).toHaveLength(2);
    expect(await waiting(id)).toHaveLength(1);
    expect(await seriesOf(id)).toMatchObject({ status: 'active', occurrence: 2 });
  });

  it(`a hand-over that keeps failing ends the series after ${SERIES_HANDOVER_ATTEMPTS} tries`, async () => {
    await createAgent();
    const { id } = await setSeries(await newConversation());
    const spy = vi.spyOn(db, 'createAgentRun').mockRejectedValue(new Error('store down'));
    expect(await skipReminderOccurrence(scope, id, { actor })).toMatchObject({ kind: 'conflict', code: 'series_firing' });
    const sweepAt = (minutes: number) => at(new Date(T0.getTime() + minutes * 60_000).toISOString());
    for (let tries = 2; tries < SERIES_HANDOVER_ATTEMPTS; tries += 1) {
      sweepAt(11 * tries);
      await triggerAgentRunReconcilerRun();
      expect(await rowOf(id)).toMatchObject({ state: 'active', data: expect.objectContaining({ pending: expect.objectContaining({ attempts: tries }) }) });
    }
    sweepAt(11 * SERIES_HANDOVER_ATTEMPTS);
    await triggerAgentRunReconcilerRun();
    spy.mockRestore();
    expect(await rowOf(id)).toMatchObject({ state: 'ended', capSlot: null, data: expect.objectContaining({ reason: 'schedule_failed' }) });
    expect(await waiting(id)).toHaveLength(0);
  });

  /** Fails the link of the next hand-over once (the run is made, then the process stops before the row names it). */
  function crashAtLink() {
    const write = db.updateAgentReminderSeriesIf.bind(db);
    let crashed = false;
    const spy = vi.spyOn(db, 'updateAgentReminderSeriesIf').mockImplementation(async (...args: Parameters<typeof db.updateAgentReminderSeriesIf>) => {
      const data = args[4].data as { pending?: unknown; runId?: unknown } | undefined;
      // The link sets the check time too (the publication commit does not).
      if (!crashed && data && data.pending === null && data.runId && args[4].pendingAt) {
        crashed = true;
        throw new Error('process stopped');
      }
      return write(...args);
    });
    return { crashed: () => crashed, restore: () => spy.mockRestore() };
  }

  // PR review (round 3), finding 2: recovery recalculated the place from its own later clock while it reused the run
  // the first holder had made, so the row and its run disagreed.
  it('recovered days later, the series records the occurrence its run is, and a missed one never fires late', async () => {
    await createAgent();
    const { id, outcome } = await setSeries(await newConversation());
    if (!outcome.ok) throw new Error(outcome.reason);
    const crash = crashAtLink();
    at('2026-11-18T09:00:30Z');
    await triggerAgentRunReconcilerRun();
    crash.restore();
    expect(crash.crashed()).toBe(true);
    const [made] = await occurrences(id);
    expect(made.metadata).toMatchObject({ [REMINDER_META.occurrence]: '2', [REMINDER_META.slot]: '2026-11-19T09:00:00.000Z' });
    // The place was fixed in the claim before the run was made.
    expect((await rowOf(id))!.data.pending).toMatchObject({ seq: 2, place: { index: 2, slot: '2026-11-19T09:00:00.000Z', fireAt: '2026-11-19T09:00:00.000Z', from: 'fired' } });

    // Every process down until Nov 21, 08:00: the sweep takes the claim over and links the run that exists, as it is.
    at('2026-11-21T08:00:00Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    const row = (await rowOf(id))!;
    expect(row.data).toMatchObject({ runId: String(made._id), occurrence: 2, slot: '2026-11-19T09:00:00.000Z', fireAt: '2026-11-19T09:00:00.000Z', pending: null });
    expect(new Date(row.pendingAt!).toISOString()).toBe('2026-11-19T09:00:00.000Z');
    expect(await occurrences(id)).toHaveLength(2);
    // Missed by more than AGENT_DEFERRED_MAX_WAIT_MS: it expired instead of firing two days late.
    expect(await runOf(made)).toMatchObject({ status: 'failed', errorReason: 'expired' });

    // The series goes on at the slot after it, counted as skipped.
    at('2026-11-21T08:01:00Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    expect(await seriesOf(id)).toMatchObject({ status: 'active', occurrence: 3, next_fire_at: Date.parse('2026-11-21T09:00:00Z') / 1000 });
    const [next] = await waiting(id);
    expect(next.metadata).toMatchObject({ [REMINDER_META.occurrence]: '3', [REMINDER_META.slot]: '2026-11-21T09:00:00.000Z' });
    expect(new Date(next.notBefore!).toISOString()).toBe('2026-11-21T09:00:00.000Z');
  });

  it('a claim whose run was never made: made at the place it fixed, or, that time missed, skipped and never made late', async () => {
    await createAgent();
    const { id, outcome } = await setSeries(await newConversation());
    if (!outcome.ok) throw new Error(outcome.reason);
    const spy = vi.spyOn(db, 'createAgentRun').mockRejectedValueOnce(new Error('store down'));
    at('2026-11-18T09:00:30Z');
    await triggerAgentRunReconcilerRun();
    spy.mockRestore();
    expect(await occurrences(id)).toHaveLength(1);
    expect((await rowOf(id))!.data.pending).toMatchObject({ attempts: 1, place: { index: 2, slot: '2026-11-19T09:00:00.000Z' } });

    // Taken over on Nov 21: Nov 19 09:00 was missed by more than AGENT_DEFERRED_MAX_WAIT_MS, so occurrence 2 is
    // skipped and the series goes on at the slot after it from now.
    at('2026-11-21T08:00:00Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    const runs = await occurrences(id);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({ status: 'scheduled', metadata: expect.objectContaining({ [REMINDER_META.occurrence]: '3', [REMINDER_META.slot]: '2026-11-21T09:00:00.000Z' }) });
    expect(new Date(runs[0].notBefore!).toISOString()).toBe('2026-11-21T09:00:00.000Z');
    expect(await seriesOf(id)).toMatchObject({ status: 'active', occurrence: 3, next_fire_at: Date.parse('2026-11-21T09:00:00Z') / 1000 });
  });

  // PR review (round 7), finding 2: the sweep took a promoted occurrence that was never published for one that had
  // fired. Its hand-over ended a `count: 1` series, and the requeue sweep's check then canceled the occurrence as one of
  // an ended series: the reminder was never delivered. The sweep now hands over only from an occurrence let through.
  it.each(['before its check', 'after its check committed the publication'] as const)(
    'a process lost after the promotion, %s, recovered 10 minutes on: published once, then handed over (count: 1)',
    async (when) => {
      await createAgent();
      const { id, outcome } = await setSeries(await newConversation(), { repeat: 'daily', time: '09:00', count: 1 });
      if (!outcome.ok) throw new Error(outcome.reason);
      const runId = String(outcome.run._id);
      const publications = () => hoisted.publish.mock.calls.filter((call) => JSON.stringify(call).includes(runId)).length;
      at('2026-11-18T09:00:30Z');
      // What the reconciler does up to there, then the process is lost: promoted (its admission stamped), nothing published.
      const promoted = await db.promoteScheduledAgentRun(runId, scope.tenantId, reminderPromotionOptions(outcome.run, new Date()));
      expect(promoted).toMatchObject({ status: 'queued' });
      if (when !== 'before its check') {
        expect(await confirmPromotedReminderOccurrence(db, promoted!)).toBe('publish');
        expect((await rowOf(id))!.data.published).toBe(runId);
      }
      expect(publications()).toBe(0);
      const before = (await rowOf(id))!;

      // Every process down until 09:11: the series sweep (it runs before the requeue sweep) finds the occurrence's
      // check time 10 minutes past. Not let through: it claims nothing. Let through: it hands over (the series ends),
      // and the occurrence is still to be published.
      at('2026-11-18T09:11:00Z');
      await sweepReminderSeries(db, scope.tenantId, { now: new Date() });
      if (when === 'before its check') {
        expect(await rowOf(id)).toMatchObject({ state: 'active', data: expect.objectContaining({ lastSeq: before.data.lastSeq, pending: null, runId }) });
      } else {
        expect(await rowOf(id)).toMatchObject({ state: 'ended', data: expect.objectContaining({ reason: 'finished' }) });
      }
      expect(await runOf(outcome.run)).toMatchObject({ status: 'queued' });
      expect(publications()).toBe(0);
      // The reconciler's tick: the sweep, then the requeue sweep checks the occurrence and publishes it.
      await triggerAgentRunReconcilerRun();
      expect(publications()).toBe(1);
      expect(await runOf(outcome.run)).toMatchObject({ status: 'queued' });
      expect(await rowOf(id)).toMatchObject({ state: 'ended', capSlot: null, data: expect.objectContaining({ reason: 'finished', published: runId }) });
      // A worker takes it: delivered.
      expect(await db.claimAgentRun(runId, scope.tenantId, 'worker-1', new Date())).toMatchObject({ status: 'running' });
      expect(await occurrences(id)).toHaveLength(1);
    },
  );

  // PR review (round 9): a promotion whose process was lost before its check was recovered by the requeue sweep, whose
  // check committed the publication with only the fence and the minimum interval: an occurrence was published after the
  // agent turned repeating reminders off, or over the monthly cap. The commit now takes an admission (`admit`, the
  // reconciler's and fire now's gate) made on the row version it writes, with the agent's current settings. The first
  // two cases are the review's probes. Let through before the crash, it is only its job again (no new admission).
  const changes = [
    ['the agent turns repeating reminders off', 'disabled'],
    ['the monthly cap is used up (maxPerMonth: 1, one occurrence before)', 'monthly_limit'],
    ['the last 3 occurrences failed', 'failures'],
  ] as const;
  it.each(changes)('a process lost after the promotion, before its check; %s: recovery never publishes it, cancels it and applies the gate', async (_case, reason) => {
    await createAgent(reason === 'monthly_limit' ? recurringConfig({ maxPerMonth: 1 }) : recurringConfig());
    const id = reason === 'failures'
      ? await fabricatedSeries([[1, '2026-11-15T09:00:00Z', 'failed'], [2, '2026-11-16T09:00:00Z', 'failed'], [3, '2026-11-17T09:00:00Z', 'failed']], [4, '2026-11-18T09:00:00Z'])
      : await fabricatedSeries([[1, '2026-11-17T09:00:00Z', 'succeeded']], [2, '2026-11-18T09:00:00Z']);
    const [current] = await waiting(id);
    const runId = String(current._id);
    const publications = () => hoisted.publish.mock.calls.filter((call) => JSON.stringify(call).includes(runId)).length;
    at('2026-11-18T09:00:30Z');
    // Promoted (its admission stamped), then the process is lost: no check, nothing committed, nothing published.
    expect(await db.promoteScheduledAgentRun(runId, scope.tenantId, reminderPromotionOptions(current, new Date()))).toMatchObject({ status: 'queued' });
    if (reason === 'disabled') await turnRecurringOff();
    const commits = publicationCommits(runId);

    // Every process down until 09:11; the reconciler's tick (the series sweep, then the requeue sweep's check).
    at('2026-11-18T09:11:00Z');
    await triggerAgentRunReconcilerRun();
    expect(commits.tried()).toBe(0);
    expect(publications()).toBe(0);
    expect((await rowOf(id))!.data.published).not.toBe(runId);
    // Canceled (its session's run slot freed), with what the gate decided for the series.
    const mark = { disabled: 'ended', monthly_limit: 'skipped', failures: 'paused' }[reason];
    expect(await runOf(current)).toMatchObject({
      status: 'canceled',
      metadata: expect.objectContaining({ [REMINDER_META.seriesState]: mark, [REMINDER_META.seriesStateReason]: reason }),
    });
    expect(await db.listQueuedAgentRuns(scope.tenantId, { limit: 10 })).toHaveLength(0);
    if (reason === 'monthly_limit') {
      // Skipped: the series goes on at its next slot, where the cap is checked again.
      expect(await seriesOf(id)).toMatchObject({ status: 'active', occurrence: 3 });
      expect(await waiting(id)).toHaveLength(1);
    } else {
      expect(await rowOf(id)).toMatchObject({ state: reason === 'disabled' ? 'ended' : 'paused', capSlot: null, data: expect.objectContaining({ reason }) });
      expect(await waiting(id)).toHaveLength(0);
    }
    // Ticks after it change nothing.
    at('2026-11-18T09:30:00Z');
    await triggerAgentRunReconcilerRun();
    expect(publications()).toBe(0);
    commits.restore();
  });

  it.each(changes)('a process lost after its check committed the publication; then %s: recovery publishes it once, as committed', async (_case, reason) => {
    await createAgent(reason === 'monthly_limit' ? recurringConfig({ maxPerMonth: 2 }) : recurringConfig());
    const id = await fabricatedSeries([[1, '2026-11-17T09:00:00Z', 'succeeded']], [2, '2026-11-18T09:00:00Z']);
    const [current] = await waiting(id);
    const runId = String(current._id);
    const publications = () => hoisted.publish.mock.calls.filter((call) => JSON.stringify(call).includes(runId)).length;
    at('2026-11-18T09:00:30Z');
    const promoted = await db.promoteScheduledAgentRun(runId, scope.tenantId, reminderPromotionOptions(current, new Date()));
    expect(await confirmPromotedReminderOccurrence(db, promoted!)).toBe('publish');
    // Then what would refuse it now: the switch off, the cap used up, a failure streak (written to the row).
    if (reason === 'disabled') await turnRecurringOff();
    const row = (await rowOf(id))!;
    if (reason === 'monthly_limit') await db.updateAgentReminderSeriesIf(id, scope.tenantId, PROJECT_ID, row.version, { data: { ...row.data, fired: { '2026-11-17': 2 } } });
    if (reason === 'failures') await db.updateAgentReminderSeriesIf(id, scope.tenantId, PROJECT_ID, row.version, { data: { ...row.data, failures: 3 } });

    at('2026-11-18T09:11:00Z');
    await triggerAgentRunReconcilerRun();
    expect(publications()).toBe(1);
    expect(await runOf(current)).toMatchObject({ status: 'queued' });
    expect(await db.claimAgentRun(runId, scope.tenantId, 'worker-1', new Date())).toMatchObject({ status: 'running' });
  });

  // The structure (round 9): every path that publishes an occurrence — the reconciler after its promotion, fire now —
  // meets a change made between its promotion and its check; neither gets as far as the publication commit.
  it.each(['the reconciler', 'fire now'] as const)('the agent turns repeating reminders off between the promotion by %s and its check: never committed, never published', async (path) => {
    await createAgent();
    const id = await fabricatedSeries([[1, '2026-11-17T09:00:00Z', 'succeeded']], [2, '2026-11-18T09:00:00Z']);
    const [current] = await waiting(id);
    const runId = String(current._id);
    const publications = () => hoisted.publish.mock.calls.filter((call) => JSON.stringify(call).includes(runId)).length;
    const promote = db.promoteScheduledAgentRun.bind(db);
    vi.spyOn(db, 'promoteScheduledAgentRun').mockImplementation(async (...args: Parameters<typeof db.promoteScheduledAgentRun>) => {
      const promoted = await promote(...args);
      await turnRecurringOff();
      return promoted;
    });
    const commits = publicationCommits(runId);
    if (path === 'the reconciler') {
      at('2026-11-18T09:00:30Z');
      expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(1);
    } else {
      at('2026-11-18T07:00:00Z');
      expect(await fireReminderNow(scope, `run_${runId}`, { actor })).toMatchObject({ kind: 'not_scheduled' });
    }
    expect(commits.tried()).toBe(0);
    expect(publications()).toBe(0);
    expect(await runOf(current)).toMatchObject({
      status: 'canceled',
      metadata: expect.objectContaining({ [REMINDER_META.seriesState]: 'ended', [REMINDER_META.seriesStateReason]: 'disabled' }),
    });
    expect(await rowOf(id)).toMatchObject({ state: 'ended', data: expect.objectContaining({ reason: 'disabled' }) });
  });

  it('a promotion left unchecked past the longest wait is never published late: skipped, and the series goes on', async () => {
    await createAgent();
    const id = await fabricatedSeries([[1, '2026-11-17T09:00:00Z', 'succeeded']], [2, '2026-11-18T09:00:00Z']);
    const [current] = await waiting(id);
    const runId = String(current._id);
    const publications = () => hoisted.publish.mock.calls.filter((call) => JSON.stringify(call).includes(runId)).length;
    at('2026-11-18T09:00:30Z');
    await db.promoteScheduledAgentRun(runId, scope.tenantId, reminderPromotionOptions(current, new Date()));
    // Every process down for more than a day (AGENT_DEFERRED_MAX_WAIT_MS, 24 h by default).
    at('2026-11-19T09:30:00Z');
    await triggerAgentRunReconcilerRun();
    expect(publications()).toBe(0);
    expect(await runOf(current)).toMatchObject({ status: 'canceled', metadata: expect.objectContaining({ [REMINDER_META.seriesState]: 'skipped' }) });
    expect(await rowOf(id)).toMatchObject({ state: 'active' });
    expect((await rowOf(id))!.data.runId).not.toBe(runId);
  });

  // PR review (round 10), finding 2: the longest wait was measured from the run's `notBefore`, which the promotion
  // replaces with its own time, so a promotion started the deadline again. It counts from `data.fireAt` now.
  it('the longest wait counts from the occurrence\'s own time, not from its promotion: due 09:00, promoted 09:09:50, checked 09:19:40 (wait 10 min)', async () => {
    process.env.AGENT_DEFERRED_MAX_WAIT_MS = '600000';
    reloadConfig();
    try {
      await createAgent();
      const id = await fabricatedSeries([[1, '2026-11-17T09:00:00Z', 'succeeded']], [2, '2026-11-18T09:00:00Z']);
      const [current] = await waiting(id);
      const runId = String(current._id);
      const publications = () => hoisted.publish.mock.calls.filter((call) => JSON.stringify(call).includes(runId)).length;
      // Promoted inside its 10 minutes, then the process is lost before its check.
      at('2026-11-18T09:09:50Z');
      await db.promoteScheduledAgentRun(runId, scope.tenantId, reminderPromotionOptions(current, new Date()));
      // First checked at 09:19:40, past its own deadline (09:10), 9 m 50 s after the promotion.
      at('2026-11-18T09:19:40Z');
      await triggerAgentRunReconcilerRun();
      expect(publications()).toBe(0);
      expect(await runOf(current)).toMatchObject({
        status: 'canceled',
        metadata: expect.objectContaining({ [REMINDER_META.seriesState]: 'skipped', [REMINDER_META.seriesStateReason]: 'missed' }),
      });
      expect(await rowOf(id)).toMatchObject({ state: 'active' });
      expect((await rowOf(id))!.data.runId).not.toBe(runId);
    } finally {
      delete process.env.AGENT_DEFERRED_MAX_WAIT_MS;
      reloadConfig();
    }
  });

  // PR review (round 10), finding 1: a check that refused on the minimum interval canceled the run before it claimed the
  // series row; that cancel (a compare-and-set on the run's status) is no fence for the publication, a write of the row.
  // Fire now's check, say, decides to skip and stalls; the interval passes and the recovery's check commits and
  // publishes; then the first check went on and canceled the occurrence that was let through. Every cancel now writes
  // the row first (a hand-over claim, a halt, or cancelBehindRow) and re-checks the publication on the version it wrote.
  it('a check that refused on the minimum interval and stalled before its write never cancels the occurrence a later check let through', async () => {
    await createAgent();
    const id = await fabricatedSeries([[1, '2026-11-17T09:00:00Z', 'succeeded']], [2, '2026-11-18T09:00:00Z']);
    const [current] = await waiting(id);
    const runId = String(current._id);
    const publications = () => hoisted.publish.mock.calls.filter((call) => JSON.stringify(call).includes(runId)).length;
    // The one before started so late that the minimum interval ends at 09:10:30.
    const row = (await rowOf(id))!;
    await db.updateAgentReminderSeriesIf(id, scope.tenantId, PROJECT_ID, row.version, {
      data: { ...row.data, lastStartAt: new Date(Date.parse('2026-11-18T09:10:30Z') - OCCURRENCE_MIN_GAP_MS).toISOString() },
    });
    at('2026-11-18T09:00:30Z');
    const promoted = await db.promoteScheduledAgentRun(runId, scope.tenantId, reminderPromotionOptions(current, new Date()));
    // The first check decides (too close: skip) and stalls at its first write, whichever it is (the run or the row).
    let writes = 0;
    let stalled = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const stall = async () => {
      writes += 1;
      if (writes === 1) {
        stalled = true;
        await held;
      }
    };
    const writeRow = db.updateAgentReminderSeriesIf.bind(db);
    const writeRun = db.updateAgentRunMetadataIf.bind(db);
    vi.spyOn(db, 'updateAgentReminderSeriesIf').mockImplementation(async (...args: Parameters<typeof db.updateAgentReminderSeriesIf>) => { await stall(); return writeRow(...args); });
    vi.spyOn(db, 'updateAgentRunMetadataIf').mockImplementation(async (...args: Parameters<typeof db.updateAgentRunMetadataIf>) => { await stall(); return writeRun(...args); });
    const first = confirmPromotedReminderOccurrence(db, promoted!);
    await until(() => stalled);

    // The interval passes; the reconciler's requeue sweep checks it again, commits the publication and publishes it.
    at('2026-11-18T09:11:00Z');
    await triggerAgentRunReconcilerRun();
    expect(publications()).toBe(1);
    expect((await rowOf(id))!.data.published).toBe(runId);

    // The first check goes on: its write is on the version before the commit, so it fails; read again, the occurrence
    // was let through, and it stays so.
    release();
    expect(await first).toBe('publish');
    expect(await runOf(current)).toMatchObject({ status: 'queued' });
    expect(await db.claimAgentRun(runId, scope.tenantId, 'worker-1', new Date())).toMatchObject({ status: 'running' });
  });

  // PR review (round 11): a stale skip holder (A) stalls at its cancel of the run; the sweep takes its claim over after
  // 10 minutes (B), whose cancel fails once (a store error), so B releases; the requeue sweep commits and publishes the
  // occurrence; then A's cancel lands. It was a compare-and-set on the run's status only, which a published run still
  // matches. Every cancel now also requires the run's publication mark absent, and the commit sets that mark only on a
  // queued, unmarked run: the two exclude each other on the run document, whatever the claims and takeovers did.
  it('a stale skip holder\'s cancel that lands after the occurrence was published is a no-op (takeover, store error, release, publish)', async () => {
    await createAgent();
    const id = await fabricatedSeries([[1, '2026-11-17T09:00:00Z', 'succeeded']], [2, '2026-11-18T09:00:00Z']);
    const [current] = await waiting(id);
    const runId = String(current._id);
    const publications = () => hoisted.publish.mock.calls.filter((call) => JSON.stringify(call).includes(runId)).length;
    at('2026-11-18T09:00:30Z');
    await db.promoteScheduledAgentRun(runId, scope.tenantId, reminderPromotionOptions(current, new Date()));
    // Cancels of the run (writes of its series mark): A's stalls, B's fails once.
    let cancels = 0;
    let stalled = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const writeRun = db.updateAgentRunMetadataIf.bind(db);
    vi.spyOn(db, 'updateAgentRunMetadataIf').mockImplementation(async (...args: Parameters<typeof db.updateAgentRunMetadataIf>) => {
      if (args[4][REMINDER_META.seriesState]) {
        cancels += 1;
        if (cancels === 1) {
          stalled = true;
          await held;
        } else if (cancels === 2) {
          throw new Error('store unavailable');
        }
      }
      return writeRun(...args);
    });
    at('2026-11-18T09:01:00Z');
    const skip = skipReminderOccurrence(scope, id, { actor });
    await until(() => stalled);

    // 11 minutes on: the sweep takes A's claim over and its cancel fails (released); the requeue sweep publishes.
    at('2026-11-18T09:12:00Z');
    await triggerAgentRunReconcilerRun();
    expect(cancels).toBe(2);
    expect(publications()).toBe(1);

    release();
    await skip;
    expect(await runOf(current)).toMatchObject({ status: 'queued' });
    expect(await db.claimAgentRun(runId, scope.tenantId, 'worker-1', new Date())).toMatchObject({ status: 'running' });
  });

  // Round 11: every way an occurrence is canceled, against one whose publication was committed (its job not queued yet:
  // a process lost right after the commit). None cancels it; the requeue sweep then publishes it, once.
  it.each([
    ['a pause', (id: string) => pauseReminderSeries(scope, id, { actor })],
    ['a stop', (id: string) => cancelReminderSeries(scope, id, { actor })],
    ['a skip by the person', (id: string) => skipReminderOccurrence(scope, id, { actor })],
    ['a cancel by its reminder id', (_id: string, run: IAgentRun) => cancelReminder(scope, `run_${String(run._id)}`, { conversationId: run.conversationId, actor })],
    ['the gate ending the series', (_id: string, run: IAgentRun) => applyReminderSeriesGate(db, run, { action: 'end', reason: 'disabled' })],
    ['the gate pausing it', (_id: string, run: IAgentRun) => applyReminderSeriesGate(db, run, { action: 'pause', reason: 'failures' })],
    ['the gate skipping it', (_id: string, run: IAgentRun) => applyReminderSeriesGate(db, run, { action: 'skip', reason: 'monthly_limit' })],
    ['the gate dropping it', (_id: string, run: IAgentRun) => applyReminderSeriesGate(db, run, { action: 'drop' })],
    ['a busy session', (_id: string, run: IAgentRun) => dropReminderOccurrence(db, run, 'busy')],
    ['a deleted session', (_id: string, run: IAgentRun) => dropReminderOccurrence(db, run, 'session_gone')],
  ] as const)('%s never cancels an occurrence whose publication was committed', async (_case, cancel) => {
    await createAgent();
    const id = await fabricatedSeries([[1, '2026-11-17T09:00:00Z', 'succeeded']], [2, '2026-11-18T09:00:00Z']);
    const [current] = await waiting(id);
    const runId = String(current._id);
    const publications = () => hoisted.publish.mock.calls.filter((call) => JSON.stringify(call).includes(runId)).length;
    at('2026-11-18T09:00:30Z');
    const promoted = await db.promoteScheduledAgentRun(runId, scope.tenantId, reminderPromotionOptions(current, new Date()));
    expect(await confirmPromotedReminderOccurrence(db, promoted!)).toBe('publish');
    // Whatever the row says (here: no publication, as a holder that read it before the commit would believe), the run
    // carries the mark, and no cancel can pass it.
    const row = (await rowOf(id))!;
    await db.updateAgentReminderSeriesIf(id, scope.tenantId, PROJECT_ID, row.version, { data: { ...row.data, published: null } });
    await cancel(id, (await runOf(current))!);
    expect(await runOf(current)).toMatchObject({ status: 'queued' });
    at('2026-11-18T09:11:00Z');
    await triggerAgentRunReconcilerRun();
    expect(publications()).toBe(1);
    expect(await db.claimAgentRun(runId, scope.tenantId, 'worker-1', new Date())).toMatchObject({ status: 'running' });
  });
});

// The structure (round 9): `data.published` (the publication commit) is written in one place, `commitPublication`,
// which takes an `Admission`; only `admit`, the admission controls, makes one, on the row version the commit writes.
describe('the publication commit (structure)', () => {
  const source = readFileSync(join(process.cwd(), 'src/lib/services/agents/agentReminderSeries.ts'), 'utf8');
  // The code without its comment lines (doc comments and `//` lines) and trailing `//` comments.
  const code = source
    .split('\n')
    .filter((line) => !/^\s*(\/\*\*?|\*|\/\/)/.test(line))
    .map((line) => line.replace(/\s\/\/\s.*$/, ''))
    .join('\n');
  const body = (name: string) => {
    const start = code.indexOf(`async function ${name}(`);
    expect(start).toBeGreaterThan(-1);
    const next = code.slice(start + 1).search(/\n(?:export )?(?:async )?function /);
    return code.slice(start, next < 0 ? undefined : start + 1 + next);
  };

  it('data.published gets a run id in one write only, in commitPublication, from its admission', () => {
    // `published: null` (a new series), `published: d.published ?? null` (reading a row) and the type are not commits.
    const writes = [...code.matchAll(/\bpublished\s*:\s*(?!\s)(?!null\b|string\b|d\.published\b)/g)];
    expect(writes).toHaveLength(1);
    expect(body('commitPublication')).toMatch(/published:\s*runId\b/);
    expect(body('commitPublication')).toMatch(/admission: Admission\)/);
  });

  it('an Admission is made only by admit, and commitPublication is called only with what admit decided', () => {
    expect([...code.matchAll(/\[ADMITTED\]:\s*true,/g)]).toHaveLength(1);
    expect(body('admit')).toMatch(/\[ADMITTED\]:\s*true,/);
    const calls = [...code.matchAll(/commitPublication\(([^)]*)\)/g)].map((match) => match[1]).filter((args) => !args.includes(':'));
    expect(calls).toEqual(['db, decision.admitted']);
  });

  // Round 10: one fence for the publication and for every cancel. An occurrence is canceled (`cancelUnpublished`) only
  // by `cancelWaiting`, on a series row version its caller wrote (a halt, a giveUp, a hand-over claim) or that
  // `cancelBehindRow` wrote just before, which re-checks the publication on it; with no row only in `cancelBehindRow`.
  it('an occurrence is canceled only behind a write of its series row', () => {
    const calls = (name: string, text = code) => [...text.matchAll(new RegExp(`\\b${name}\\(db, (\\w+)`, 'g'))].map((match) => match[1]);
    expect(calls('cancelUnpublished')).toHaveLength(2);
    expect(calls('cancelUnpublished', body('cancelWaiting'))).toHaveLength(1);
    expect(calls('cancelUnpublished', body('cancelBehindRow'))).toHaveLength(1);
    const behindWrites = ['halt', 'giveUp', 'currentOutcome', 'cancelBehindRow'].map((name) => calls('cancelWaiting', body(name))).flat();
    expect(calls('cancelWaiting').sort()).toEqual(behindWrites.sort());
    // cancelBehindRow cancels after its own compare-and-set on the row, and never a run the row still lets be committed.
    expect(body('cancelBehindRow')).toMatch(/const fenced = await cas\(db, row,[\s\S]*cancelWaiting\(db, fenced,/);
    expect(body('cancelBehindRow')).toMatch(/row\.state === 'active' && data\.runId === id && !data\.pending\) return null/);
  });

  // Round 11: on the run document, the cancel and the publication mark exclude each other.
  it('the cancel requires the publication mark absent, and the mark requires the run queued and unmarked', () => {
    expect(code).not.toMatch(/requestAgentRunCancel/);
    expect(body('cancelUnpublished')).toMatch(/metadata: \{ \[PUBLISHED\]: null \} \},[\s\S]*\{ cancel: true \}/);
    expect([...code.matchAll(/\[PUBLISHED\]: new Date\(\)/g)]).toHaveLength(1);
    expect(body('commitPublication')).toMatch(/\{ status: \['queued'\], metadata: \{ \[PUBLISHED\]: null \} \},\s*\{ \[PUBLISHED\]: new Date\(\)/);
  });
});

// Invariant: retention removes only what is over. A series row goes when it is paused or over and past its expiry,
// checked in the delete itself. Before run retention removes occurrence runs, every active or paused series folds what
// its gates read from them (the last outcome into the failure count, the last actual start) into its row, so a removed
// run never lowers the failure streak or the minimum interval; a run missing before that counts as a failure. A
// deleted session ends its series.
describe('retention', () => {
  // PR review (round 8), finding 2: a fold pass that read a full batch (1,000 rows) answered "not complete" even after
  // it folded every row, so with 1,000 series naming a run before each hourly pass, run retention never ran. The fold
  // now pages through the rows by id until a page comes back short.
  it('the fold before run retention completes for exactly 1,000 rows, more than 1,000, and a full batch every hour', async () => {
    const naming = { tenantId: scope.tenantId, states: ['active', 'paused'] as Array<'active' | 'paused'>, namingRun: true, limit: 1000 };
    const ids = Array.from({ length: 1001 }, () => newReminderSeriesId());
    // Each row names a last occurrence whose run is gone (folded as a failure, never as a reset).
    for (const id of ids) {
      await db.createAgentReminderSeries({
        _id: id, tenantId: scope.tenantId, projectId: PROJECT_ID, userId: OWNER, agentKey: AGENT_KEY, conversationId: 'c1',
        state: 'active', capSlot: null, pendingAt: null, expiresAt: null,
        data: { tenantDbName: dbName, runId: null, pending: null, failures: 0, lastFired: `gone-${id}`, lastStarted: `gone-${id}`, lastStartAt: '2026-11-18T05:00:00.000Z' },
      });
    }
    /** An occurrence of each of `which` started and ended since the last pass. */
    const nameAgain = async (which: string[], pass: number) => {
      for (const id of which) {
        const row = (await rowOf(id))!;
        await db.updateAgentReminderSeriesIf(id, scope.tenantId, PROJECT_ID, row.version, { data: { ...row.data, lastFired: `gone-${pass}-${id}`, lastStarted: `gone-${pass}-${id}` } });
      }
    };

    // More than 1,000 (two pages), then exactly 1,000, then a full batch again an hour later.
    expect(await foldReminderSeriesBeforeRetention(db, scope.tenantId)).toBe(true);
    expect(await db.listAgentReminderSeries(naming)).toHaveLength(0);
    expect((await rowOf(ids[1000]))!.data).toMatchObject({ failures: 1, lastFired: null, lastStarted: null, lastStartAt: '2026-11-18T05:00:00.000Z' });
    for (const pass of [2, 3]) {
      await nameAgain(ids.slice(0, 1000), pass);
      expect(await db.listAgentReminderSeries(naming)).toHaveLength(1000);
      expect(await foldReminderSeriesBeforeRetention(db, scope.tenantId)).toBe(true);
      expect(await db.listAgentReminderSeries(naming)).toHaveLength(0);
    }
    expect((await rowOf(ids[0]))!.data).toMatchObject({ failures: 3 });

    // Still fail closed: a row with a hand-over half-way cannot be folded this pass, the others are.
    await nameAgain(ids.slice(0, 1000), 4);
    const held = (await rowOf(ids[500]))!;
    await db.updateAgentReminderSeriesIf(ids[500], scope.tenantId, PROJECT_ID, held.version, { data: { ...held.data, pending: { kind: 'next', seq: 1, at: new Date().toISOString(), attempts: 0 } } });
    expect(await foldReminderSeriesBeforeRetention(db, scope.tenantId)).toBe(false);
    expect((await db.listAgentReminderSeries(naming)).map((row) => row._id)).toEqual([ids[500]]);
  }, 120_000);

  it('removes a paused or ended series past its expiry, never an active one', async () => {
    const id = await pausedSeries();
    expect(await db.deleteExpiredAgentReminderSeries(scope.tenantId, new Date(), 10)).toBe(0);
    // An active row whose expiry is in the past (never written so, but the delete does not rely on it).
    const { id: active } = await setSeries(await newConversation());
    const row = (await rowOf(active))!;
    await db.updateAgentReminderSeriesIf(active, scope.tenantId, PROJECT_ID, row.version, { expiresAt: new Date('2026-11-01T00:00:00Z') });
    at('2026-12-31T00:00:00Z');
    expect(await db.deleteExpiredAgentReminderSeries(scope.tenantId, new Date(), 10)).toBe(1);
    expect(await rowOf(id)).toBeNull();
    expect(await rowOf(active)).toMatchObject({ state: 'active' });
  });

  // PR review (round 3), finding 1: the delete removed the rows it had selected without checking them again.
  it.runIf(process.env.TEST_DB_PROVIDER === 'mongodb')('a resume between the selection and the delete keeps the series', async () => {
    await createAgent();
    at(T0.toISOString());
    const { id, outcome } = await setSeries(await newConversation(), { repeat: 'daily', time: '09:00', count: 90 });
    if (!outcome.ok) throw new Error(outcome.reason);
    await pauseReminderSeries(scope, id, { actor });
    at('2026-12-19T10:00:00Z');
    const { Collection } = await import('mongodb');
    const remove = Collection.prototype.deleteMany;
    let resumed: unknown;
    vi.spyOn(Collection.prototype, 'deleteMany').mockImplementation(async function deleteMany(this: InstanceType<typeof Collection>, ...args: unknown[]) {
      if (this.collectionName === 'agent_reminder_series' && resumed === undefined) {
        resumed = await resumeReminderSeries(scope, id, { actor });
      }
      return (remove as (...rest: unknown[]) => Promise<unknown>).apply(this, args);
    } as never);
    expect(await db.deleteExpiredAgentReminderSeries(scope.tenantId, new Date(), 10)).toBe(0);
    expect(resumed).toMatchObject({ kind: 'ok' });
    expect(await rowOf(id)).toMatchObject({ state: 'active', expiresAt: null, capSlot: 1 });
    expect(await waiting(id)).toHaveLength(1);
  });

  it('removing old occurrence runs keeps the failure count and the monthly count', async () => {
    await createAgent(recurringConfig({ maxPerMonth: 3 }));
    const id = await fabricatedSeries([
      [1, '2026-11-15T09:00:00Z', 'failed'], [2, '2026-11-16T09:00:00Z', 'failed'], [3, '2026-11-17T09:00:00Z', 'failed'],
    ], [4, '2026-11-18T09:00:00Z']);
    // All three runs removed, the last one's outcome never folded into the row (removed some other way than run
    // retention, which folds first): a missing last occurrence counts as a failure, never as a reset.
    const [, third, second, first] = await occurrences(id);
    expect((await rowOf(id))!.data).toMatchObject({ failures: 2, lastFired: String(third._id) });
    for (const run of [first, second, third]) expect(await db.deleteAgentRun(String(run._id))).toBe(true);
    at('2026-11-18T09:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    expect(await seriesOf(id)).toMatchObject({ status: 'paused', paused_reason: 'failures' });

    // The monthly count: three started this month, every run of them removed.
    const capped = await fabricatedSeries([
      [1, '2026-11-15T09:00:00Z', 'succeeded'], [2, '2026-11-16T09:00:00Z', 'succeeded'], [3, '2026-11-17T09:00:00Z', 'succeeded'],
    ], [4, '2026-11-18T10:00:00Z']);
    for (const run of (await occurrences(capped)).filter((run) => run.status === 'succeeded')) await db.deleteAgentRun(String(run._id));
    at('2026-11-18T10:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    const [next, skipped] = await occurrences(capped);
    expect(skipped.metadata).toMatchObject({ [REMINDER_META.seriesState]: 'skipped', [REMINDER_META.seriesStateReason]: 'monthly_limit' });
    expect(next).toMatchObject({ status: 'scheduled', metadata: expect.objectContaining({ [REMINDER_META.occurrence]: '5' }) });
  });

  it('a hand-over from a started occurrence counts it once in the row', async () => {
    await createAgent();
    const { id, outcome } = await setSeries(await newConversation());
    if (!outcome.ok) throw new Error(outcome.reason);
    at('2026-11-18T09:00:30Z');
    await triggerAgentRunReconcilerRun();
    expect((await rowOf(id))!.data).toMatchObject({ lastFired: String(outcome.run._id), failures: 0, fired: { '2026-11-18': 1 } });
    // Handed over again from the same run (a second start signal): counted once.
    await afterReminderOccurrenceStarted(db, (await runOf(outcome.run))!);
    expect((await rowOf(id))!.data).toMatchObject({ fired: { '2026-11-18': 1 } });
  });

  it('a deleted session ends its series and frees its place', async () => {
    await createAgent(recurringConfig({ maxActiveSeriesPerUser: 1 }));
    const conversationId = await newConversation();
    const { id, outcome } = await setSeries(conversationId, undefined, recurringConfig({ maxActiveSeriesPerUser: 1 }));
    if (!outcome.ok) throw new Error(outcome.reason);
    expect(await deleteConversation(dbName, conversationId)).toBe(true);
    expect(await rowOf(id)).toMatchObject({ state: 'ended', capSlot: null, data: expect.objectContaining({ reason: 'session_gone' }) });
    expect(await runOf(outcome.run)).toMatchObject({ status: 'canceled', metadata: expect.objectContaining({ [REMINDER_META.seriesState]: 'ended' }) });
    // Its place is free: the person can set one in another session.
    const again = await setSeries(await newConversation(), undefined, recurringConfig({ maxActiveSeriesPerUser: 1 }));
    expect(again.outcome.ok).toBe(true);
  });

  // The two tests below run the reconciler's hourly retention pass, which keeps the time of its last pass across tests:
  // their dates are later than every test before them (2027-01, then 2027-03), so each tick a day on is a pass.

  /** A worker took `run` at `startedAt` and it ended at `endedAt`; run retention may remove it a day after. */
  async function ran(run: IAgentRun, startedAt: string, endedAt: string, status: 'succeeded' | 'failed') {
    expect(await db.claimAgentRun(String(run._id), scope.tenantId, 'worker-1', new Date(startedAt))).not.toBeNull();
    const end = new Date(endedAt);
    expect(await db.finalizeAgentRun(String(run._id), scope.tenantId, {
      status, completedAt: end, expiresAt: new Date(end.getTime() + 86_400_000),
      ...(status === 'failed' ? { errorReason: 'agent_error' as const } : {}),
    })).not.toBeNull();
  }

  // PR review (round 6), finding 1: the failure count read the last occurrence's outcome from its run; run retention
  // removed that run before the next one was due, the failure was lost, and a 4th occurrence went out.
  it('run retention between a failed occurrence and the next one keeps the failure (weekly, 1-day retention)', async () => {
    await createAgent();
    at('2027-01-03T12:00:00Z');
    const { id, outcome } = await setSeries(await newConversation(), { repeat: '0 9 * * 1' });
    if (!outcome.ok) throw new Error(outcome.reason);
    let current = outcome.run;
    for (const [failures, day, dayAfter] of [[1, '04', '05'], [2, '11', '12'], [3, '18', '19']] as const) {
      at(`2027-01-${day}T09:00:30Z`);
      expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(1);
      const [next] = await occurrences(id);
      await ran(current, `2027-01-${day}T09:02:00Z`, `2027-01-${day}T09:03:00Z`, 'failed');
      // The next day's retention pass: its outcome folded into the row, then its run removed.
      at(`2027-01-${dayAfter}T10:00:00Z`);
      await triggerAgentRunReconcilerRun();
      expect(await runOf(current)).toBeNull();
      expect((await rowOf(id))!.data).toMatchObject({ failures, lastFired: null });
      current = next;
    }
    // Three failures in a row, every run of them gone: paused at the 4th, nothing goes out.
    at('2027-01-25T09:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    expect(await seriesOf(id)).toMatchObject({ status: 'paused', paused_reason: 'failures' });
    expect(await runOf(current)).toMatchObject({ status: 'canceled' });
  });

  // PR review (round 6), finding 2: the minimum interval read the last occurrence's actual start from its run; run
  // retention removed it, the bound was gone, and the next occurrence went out before the interval.
  it('run retention before the minimum-interval gate keeps the bound, across a pause and a resume', async () => {
    const config = recurringConfig({ minIntervalMinutes: 10080 });
    await createAgent(config);
    at('2027-02-28T12:00:00Z');
    const { id, outcome } = await setSeries(await newConversation(), { repeat: '0 9 * * 1' }, config);
    if (!outcome.ok) throw new Error(outcome.reason);

    // Let through at 09:00:30, taken by a worker at 09:02, removed by the next day's retention pass.
    at('2027-03-01T09:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(1);
    let [next] = await occurrences(id);
    expect(new Date(next.notBefore!).toISOString()).toBe('2027-03-08T09:00:00.000Z');
    await ran(outcome.run, '2027-03-01T09:02:00Z', '2027-03-01T09:03:00Z', 'succeeded');
    at('2027-03-02T10:00:00Z');
    await triggerAgentRunReconcilerRun();
    expect(await runOf(outcome.run)).toBeNull();
    expect((await rowOf(id))!.data).toMatchObject({ lastStarted: null, lastStartAt: '2027-03-01T09:02:00.000Z' });

    // Seven days after that start is 09:02: held until then, not let through at 09:00:40.
    at('2027-03-08T09:00:40Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    expect(await runOf(next)).toMatchObject({ status: 'scheduled' });
    at('2027-03-08T09:02:10Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(1);
    const second = next;
    [next] = await occurrences(id);
    expect(new Date(next.notBefore!).toISOString()).toBe('2027-03-15T09:00:00.000Z');

    // A worker takes that one only at 09:30; the next day's retention pass removes it; the series is paused and resumed.
    await ran(second, '2027-03-08T09:30:00Z', '2027-03-08T09:31:00Z', 'succeeded');
    at('2027-03-09T10:00:00Z');
    await triggerAgentRunReconcilerRun();
    expect(await runOf(second)).toBeNull();
    expect((await pauseReminderSeries(scope, id, { actor })).kind).toBe('ok');
    expect((await resumeReminderSeries(scope, id, { actor })).kind).toBe('ok');
    expect((await rowOf(id))!.data).toMatchObject({ lastStarted: null, lastStartAt: '2027-03-08T09:30:00.000Z' });
    const [resumed] = await waiting(id);
    expect(new Date(resumed.notBefore!).toISOString()).toBe('2027-03-15T09:00:00.000Z');

    // Fire now is refused within the interval; at 09:00 the gate skips it (09:30 is more than the hold after it), and
    // the series goes on at the first slot from 09:30.
    expect(await fireReminderNow(scope, `run_${String(resumed._id)}`, { actor })).toMatchObject({ kind: 'busy', message: expect.stringContaining('minimum interval') });
    at('2027-03-15T09:00:30Z');
    expect((await triggerAgentRunReconcilerRun()).promotedRuns).toBe(0);
    expect(await runOf(resumed)).toMatchObject({
      status: 'canceled',
      metadata: expect.objectContaining({ [REMINDER_META.seriesState]: 'skipped', [REMINDER_META.seriesStateReason]: 'min_interval' }),
    });
    const [after] = await waiting(id);
    expect(new Date(after.notBefore!).toISOString()).toBe('2027-03-22T09:00:00.000Z');
  });
});

describe('only the owner', () => {
  it('sees and acts on a series', async () => {
    await createAgent();
    const { id } = await setSeries(await newConversation());
    expect(await listReminderSeries(scope, { userId: 'user-2' })).toEqual([]);
    expect((await listReminderSeries(scope, { userId: OWNER })).map((row) => serializeReminderSeries(row).id)).toEqual([id]);
    expect(await listReminderSeries(scope, { userId: OWNER, agentKeys: new Set(['other-agent']) })).toEqual([]);
    const stranger = { within: { userId: 'user-2' }, actor: { userId: 'user-2', via: 'portal' as const } };
    expect(await pauseReminderSeries(scope, id, stranger)).toEqual({ kind: 'not_found' });
    expect(await skipReminderOccurrence(scope, id, stranger)).toEqual({ kind: 'not_found' });
    expect(await cancelReminderSeries(scope, id, stranger)).toEqual({ kind: 'not_found' });
    expect(await findReminderSeries(scope, 'rsr_../../x')).toBeNull();
    expect(await seriesOf(id)).toMatchObject({ status: 'active' });
  });

  it('another person cannot resume or skip it either', async () => {
    await createAgent();
    const { id } = await setSeries(await newConversation());
    await pauseReminderSeries(scope, id, { actor });
    const stranger = { within: { userId: 'user-2' }, actor: { userId: 'user-2', via: 'portal' as const } };
    expect(await resumeReminderSeries(scope, id, stranger)).toEqual({ kind: 'not_found' });
    expect(await seriesOf(id)).toMatchObject({ status: 'paused' });
    expect(await occurrences(id)).toHaveLength(1);
  });
});

describe('the series row (agent_reminder_series)', () => {
  const row = (id: string, capSlot: number | null, extra: Partial<IAgentReminderSeries> = {}) => ({
    _id: id, tenantId: scope.tenantId, projectId: PROJECT_ID, userId: OWNER, agentKey: AGENT_KEY, conversationId: 'c1',
    state: 'active' as const, capSlot, pendingAt: null, expiresAt: null, data: { n: 1, nested: { a: 'b' } }, ...extra,
  });

  it('a place under the cap is taken once, on insert and on update', async () => {
    const a = await db.createAgentReminderSeries(row('rsr_aaaaaaaa', 1));
    expect(a).toMatchObject({ _id: 'rsr_aaaaaaaa', version: 1, capSlot: 1, data: { n: 1, nested: { a: 'b' } } });
    expect(await db.createAgentReminderSeries(row('rsr_bbbbbbbb', 1))).toBe('slot_taken');
    expect(await rowOf('rsr_bbbbbbbb')).toBeNull();
    expect(await db.createAgentReminderSeries(row('rsr_bbbbbbbb', 2))).toMatchObject({ capSlot: 2 });
    // Another person, or no place at all, never collides.
    expect(await db.createAgentReminderSeries(row('rsr_cccccccc', 1, { userId: 'user-2' }))).toMatchObject({ capSlot: 1 });
    expect(await db.createAgentReminderSeries(row('rsr_dddddddd', null))).toMatchObject({ capSlot: null });
    expect(await db.createAgentReminderSeries(row('rsr_eeeeeeee', null))).toMatchObject({ capSlot: null });

    expect(await db.updateAgentReminderSeriesIf('rsr_bbbbbbbb', scope.tenantId, PROJECT_ID, 1, { capSlot: 1 })).toBe('slot_taken');
    expect(await rowOf('rsr_bbbbbbbb')).toMatchObject({ version: 1, capSlot: 2 });
    // Freed, the place can be taken.
    expect(await db.updateAgentReminderSeriesIf('rsr_aaaaaaaa', scope.tenantId, PROJECT_ID, 1, { state: 'paused', capSlot: null })).toMatchObject({ version: 2, capSlot: null });
    expect(await db.updateAgentReminderSeriesIf('rsr_dddddddd', scope.tenantId, PROJECT_ID, 1, { capSlot: 1 })).toMatchObject({ capSlot: 1 });
  });

  it('changes only at the version it read; the patch keeps what it does not name', async () => {
    await db.createAgentReminderSeries(row('rsr_aaaaaaaa', 1));
    const pendingAt = new Date('2026-11-18T07:00:00Z');
    const changed = await db.updateAgentReminderSeriesIf('rsr_aaaaaaaa', scope.tenantId, PROJECT_ID, 1, { pendingAt });
    expect(changed).toMatchObject({ version: 2, capSlot: 1, state: 'active', pendingAt, data: { n: 1, nested: { a: 'b' } } });
    expect(await db.updateAgentReminderSeriesIf('rsr_aaaaaaaa', scope.tenantId, PROJECT_ID, 1, { state: 'ended' })).toBeNull();
    const results = await Promise.all(Array.from({ length: 5 }, (_, i) => db.updateAgentReminderSeriesIf('rsr_aaaaaaaa', scope.tenantId, PROJECT_ID, 2, { data: { writer: i } })));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await rowOf('rsr_aaaaaaaa'))?.version).toBe(3);
    // Another tenant or project never matches.
    expect(await db.updateAgentReminderSeriesIf('rsr_aaaaaaaa', 'other-tenant', PROJECT_ID, 3, { state: 'ended' })).toBeNull();
    expect(await db.getAgentReminderSeries('rsr_aaaaaaaa', scope.tenantId, 'other-project')).toBeNull();
  });

  it('lists by person, state, place and stale check time; removes what is past retention', async () => {
    await db.createAgentReminderSeries(row('rsr_aaaaaaaa', 1, { pendingAt: new Date('2026-11-18T05:00:00Z') }));
    await db.createAgentReminderSeries(row('rsr_bbbbbbbb', null, { state: 'paused', expiresAt: new Date('2026-11-18T05:00:00Z') }));
    await db.createAgentReminderSeries(row('rsr_cccccccc', 1, { userId: 'user-2', pendingAt: new Date('2026-11-18T07:00:00Z') }));
    const ids = (rows: IAgentReminderSeries[]) => rows.map((one) => one._id).sort();
    expect(ids(await db.listAgentReminderSeries({ tenantId: scope.tenantId, userId: OWNER }))).toEqual(['rsr_aaaaaaaa', 'rsr_bbbbbbbb']);
    expect(ids(await db.listAgentReminderSeries({ tenantId: scope.tenantId, holdingCapSlot: true }))).toEqual(['rsr_aaaaaaaa', 'rsr_cccccccc']);
    expect(ids(await db.listAgentReminderSeries({ tenantId: scope.tenantId, states: ['paused'] }))).toEqual(['rsr_bbbbbbbb']);
    expect(ids(await db.listAgentReminderSeries({ tenantId: scope.tenantId, states: ['active'], pendingBefore: new Date('2026-11-18T06:00:00Z') }))).toEqual(['rsr_aaaaaaaa']);
    expect(await db.listAgentReminderSeries({ tenantId: 'other-tenant' })).toEqual([]);
    expect(await db.deleteExpiredAgentReminderSeries('other-tenant', new Date(), 10)).toBe(0);
    expect(await db.deleteExpiredAgentReminderSeries(scope.tenantId, new Date(), 10)).toBe(1);
    expect(ids(await db.listAgentReminderSeries({ tenantId: scope.tenantId }))).toEqual(['rsr_aaaaaaaa', 'rsr_cccccccc']);
  });
});

describe('updateAgentRunMetadataIf (how an occurrence is canceled with its mark)', () => {
  async function plainRun(status: IAgentRun['status'], metadata: Record<string, string> = {}) {
    const conversationId = await newConversation();
    return db.createAgentRun({
      mode: 'background', tenantId: scope.tenantId, tenantDbName: dbName, projectId: PROJECT_ID, agentKey: AGENT_KEY,
      conversationId, userMessage: 'x', userId: OWNER, callbackAttempts: 0, channel: 'reminder', status,
      notBefore: new Date('2026-11-18T09:00:00Z'), metadata,
    });
  }
  const change = (run: IAgentRun, ...rest: Parameters<typeof db.updateAgentRunMetadataIf> extends [string, string, string, ...infer R] ? R : never) =>
    db.updateAgentRunMetadataIf(String(run._id), scope.tenantId, PROJECT_ID, ...rest);

  it('writes only when the status and the keys match; null means absent, and deletes', async () => {
    const run = await plainRun('scheduled', { keep: '1', a: 'x' });
    expect(await change(run, { metadata: { a: 'y' } }, { a: 'z' })).toBeNull();
    expect(await change(run, { status: ['queued'] }, { a: 'z' })).toBeNull();
    expect(await change(run, { metadata: { b: 'x' } }, { a: 'z' })).toBeNull();
    const done = await change(run, { status: ['scheduled'], metadata: { a: 'x', b: null } }, { a: null, b: 'new' });
    expect(done?.metadata).toEqual({ keep: '1', b: 'new' });
    expect((await runOf(run))?.metadata).toEqual({ keep: '1', b: 'new' });
    // Another tenant or project never matches.
    expect(await db.updateAgentRunMetadataIf(String(run._id), 'other-tenant', PROJECT_ID, {}, { c: '1' })).toBeNull();
    expect(await db.updateAgentRunMetadataIf(String(run._id), scope.tenantId, 'other-project', {}, { c: '1' })).toBeNull();
    await expect(change(run, {}, { 'bad.key': '1' })).rejects.toThrow();
  });

  it('cancels in the same write, and only a run that has not started (scheduled or queued)', async () => {
    const running = await plainRun('running');
    expect(await change(running, {}, { mark: 'stopped' }, { cancel: true })).toBeNull();
    expect((await runOf(running))?.status).toBe('running');
    // Round 11: a queued one too, in one write with its condition (an occurrence: no publication mark).
    const queued = await plainRun('queued');
    expect(await change(queued, { metadata: { published: '1' } }, { mark: 'stopped' }, { cancel: true })).toBeNull();
    expect(await change(queued, { status: ['queued'], metadata: { published: null } }, { mark: 'stopped' }, { cancel: true }))
      .toMatchObject({ status: 'canceled', metadata: { mark: 'stopped' } });
    const scheduled = await plainRun('scheduled');
    const canceled = await change(scheduled, { status: ['scheduled'] }, { mark: 'stopped' }, { cancel: true });
    expect(canceled).toMatchObject({ status: 'canceled', errorReason: 'canceled_by_caller', metadata: { mark: 'stopped' } });
    expect(canceled?.completedAt).toBeTruthy();
  });

  it('of writers expecting the same value, exactly one wins', async () => {
    const run = await plainRun('scheduled');
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => change(run, { metadata: { mark: null } }, { mark: `w${i}` })));
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});
