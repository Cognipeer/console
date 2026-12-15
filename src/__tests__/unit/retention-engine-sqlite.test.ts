/**
 * The retention engine on a REAL SQLite provider: what each class deletes or
 * redacts, project overrides, status guards, the trace cascade and its rollup
 * interlock, destruction records, dry run, watermarks and a manual "older
 * than" purge.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { SQLiteProvider } from '@/lib/database/sqlite.provider';
import { classDeletedThrough } from '@/lib/retention/deletionMarks';
import {
  classActs,
  planWork,
  recordTargets,
  redactionWatermarkKey,
  runWork,
  totalsByClass,
  type WatermarkStore,
} from '@/lib/retention/engine';
import { emptyPolicy, type RetentionPolicyInput } from '@/lib/retention/policy';
import { SESSION_EVENT_MIN_DAYS, TRACING_DAILY_ROLLUP, getRetentionTargets } from '@/lib/retention/targets';

/** Where the model log content redaction (phase 1, all projects) keeps its watermark. */
const MODEL_LOG = getRetentionTargets().find((t) => t.id === 'model_usage_logs')!;
const MODEL_LOG_MARK = redactionWatermarkKey('model_usage_logs:1:all', MODEL_LOG, MODEL_LOG.phases[1].fields ?? []);

const DAY = 86_400_000;
const NOW = new Date('2026-10-23T12:00:00.000Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();

let tmpDir = '';
let db: SQLiteProvider;
let raw: Database.Database;
let seq = 0;

function insert(table: string, row: Record<string, unknown>): string {
  const columns = raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown }>;
  const full: Record<string, unknown> = { id: `r${++seq}`, tenantId: 't1', ...row };
  for (const col of columns) {
    if (full[col.name] !== undefined || !col.notnull || col.dflt_value !== null) continue;
    full[col.name] = /INT|REAL/i.test(col.type) ? 0 : 'x';
  }
  const names = Object.keys(full).filter((k) => columns.some((c) => c.name === k));
  raw.prepare(`INSERT INTO ${table} (${names.map((n) => `"${n}"`).join(', ')}) VALUES (${names.map((n) => `@${n}`).join(', ')})`).run(
    Object.fromEntries(names.map((n) => [n, full[n]])),
  );
  return String(full.id);
}

const rows = (table: string) => raw.prepare(`SELECT * FROM ${table} ORDER BY createdAt`).all() as Array<Record<string, unknown>>;
const ids = (table: string) => rows(table).map((r) => r.id);

type PlanOpts = Parameters<typeof planWork>[1];

/** Plans and runs like the scheduler: the plan knows which classes act. */
function run(
  policy: RetentionPolicyInput,
  opts: Partial<Parameters<typeof runWork>[2]> & Partial<Pick<PlanOpts, 'mode' | 'classes' | 'rollupCoverage'>> = {},
) {
  const items = planWork(policy, {
    mode: opts.mode ?? { kind: 'policy' },
    classes: opts.classes,
    rollupCoverage: opts.rollupCoverage,
    now: NOW,
    acts: classActs(opts.dryRun ?? false, opts.enforce),
  });
  return runWork(db as never, items, { dryRun: false, batchSize: 2, deadline: Date.now() + 60_000, ...opts });
}

/** The daily tracing rollup holds every day before this one. */
const tracingCoveredBefore = (days: number) => ({ [TRACING_DAILY_ROLLUP]: new Date(ago(days)) });

function memoryWatermarks(): WatermarkStore & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => { map.set(k, JSON.parse(JSON.stringify(v))); } };
}

beforeAll(async () => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'cognipeer-retention-'));
  db = new SQLiteProvider(tmpDir, 'retention_main');
  await db.connect();
  await db.switchToTenant('retention_tenant');
  raw = (db as unknown as { getTenantDb(): Database.Database }).getTenantDb();
});

afterAll(async () => {
  await db.disconnect();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  for (const table of ['model_usage_logs', 'rag_query_logs', 'batch_job_items', 'audit_logs', 'agent_tracing_sessions', 'agent_tracing_events']) {
    raw.prepare(`DELETE FROM ${table}`).run();
  }
});

describe('retention engine (sqlite)', () => {
  it('deletes telemetry past 90 days and clears content past 30 under the default policy', async () => {
    const old = insert('model_usage_logs', { createdAt: ago(100), providerRequest: '{"p":1}', providerResponse: '{"r":1}' });
    const mid = insert('model_usage_logs', { createdAt: ago(40), providerRequest: '{"p":1}', providerResponse: '{"r":1}' });
    const fresh = insert('model_usage_logs', { createdAt: ago(5), providerRequest: '{"p":1}' });
    insert('rag_query_logs', { createdAt: ago(40), query: 'secret question' });

    const result = await run(emptyPolicy());

    expect(result.done).toBe(true);
    expect(ids('model_usage_logs')).toEqual([mid, fresh]);
    expect(ids('model_usage_logs')).not.toContain(old);
    const [midRow, freshRow] = rows('model_usage_logs');
    expect(midRow.providerRequest).toBeNull();
    expect(midRow.providerResponse).toBeNull();
    expect(freshRow.providerRequest).toBe('{"p":1}');
    // NOT NULL column: cleared to '', not NULL.
    expect(rows('rag_query_logs')[0].query).toBe('');
    expect(result.deleted).toBe(1);
    expect(result.redacted).toBe(2);
  });

  it('keeps a project longer when its override says so, and rows without a project follow the tenant', async () => {
    const kept = insert('model_usage_logs', { createdAt: ago(100), projectId: 'p2' });
    insert('model_usage_logs', { createdAt: ago(100), projectId: 'p1' });
    insert('model_usage_logs', { createdAt: ago(100) });

    await run({ ...emptyPolicy(), projects: { p2: { telemetry: 365 } } });

    expect(ids('model_usage_logs')).toEqual([kept]);
  });

  it('never touches a batch item that is still running', async () => {
    const running = insert('batch_job_items', { createdAt: ago(200), status: 'running', requestBody: '{"a":1}' });
    insert('batch_job_items', { createdAt: ago(200), status: 'succeeded', requestBody: '{"a":1}' });

    await run(emptyPolicy());

    expect(ids('batch_job_items')).toEqual([running]);
    expect(rows('batch_job_items')[0].requestBody).toBe('{"a":1}');
  });

  // Thread rollups (agent_tracing_threads) exist on MongoDB only; on SQLite that target is a no-op.
  it('deletes old trace sessions with their events once the daily rollup holds their day', async () => {
    insert('agent_tracing_sessions', { sessionId: 's-old', createdAt: ago(40), updatedAt: ago(40) });
    insert('agent_tracing_sessions', { sessionId: 's-new', createdAt: ago(2), updatedAt: ago(2) });
    insert('agent_tracing_events', { sessionId: 's-old', createdAt: ago(40) });
    insert('agent_tracing_events', { sessionId: 's-old', createdAt: ago(40) });
    insert('agent_tracing_events', { sessionId: 's-new', createdAt: ago(2) });

    const result = await run(emptyPolicy(), { rollupCoverage: tracingCoveredBefore(1) });

    expect(rows('agent_tracing_sessions').map((r) => r.sessionId)).toEqual(['s-new']);
    expect(rows('agent_tracing_events').map((r) => r.sessionId)).toEqual(['s-new']);
    const sessions = result.items.find((i) => i.targetId === 'agent_tracing_sessions');
    expect(sessions).toMatchObject({ affected: 1, cascaded: 2 });
    expect(sessions?.heldBy).toBeUndefined();
  });

  it('keeps trace sessions and their events the daily rollup does not hold yet, in a sweep and in a purge', async () => {
    insert('agent_tracing_sessions', { sessionId: 's-covered', createdAt: ago(50), updatedAt: ago(50) });
    insert('agent_tracing_sessions', { sessionId: 's-uncovered', createdAt: ago(40), updatedAt: ago(40) });
    insert('agent_tracing_events', { sessionId: 's-covered', createdAt: ago(50) });
    insert('agent_tracing_events', { sessionId: 's-uncovered', createdAt: ago(40) });
    const sessionIds = () => rows('agent_tracing_sessions').map((r) => r.sessionId);

    // No rollup yet: the trace class deletes nothing, and the result says why.
    const sweep = await run(emptyPolicy());
    expect(sessionIds()).toEqual(['s-covered', 's-uncovered']);
    expect(rows('agent_tracing_events')).toHaveLength(2);
    expect(sweep.items.find((i) => i.targetId === 'agent_tracing_sessions')).toMatchObject({
      affected: 0, cascaded: 0, heldBy: TRACING_DAILY_ROLLUP,
    });
    const purge = await run(emptyPolicy(), { mode: { kind: 'olderThan', days: 1 }, classes: ['trace'] });
    expect(purge.deleted).toBe(0);
    expect(sessionIds()).toEqual(['s-covered', 's-uncovered']);

    // The rollup holds everything before 45 days ago: the policy cut-off (30 days) waits there.
    await run(emptyPolicy(), { rollupCoverage: tracingCoveredBefore(45) });
    expect(sessionIds()).toEqual(['s-uncovered']);
    expect(rows('agent_tracing_events').map((r) => r.sessionId)).toEqual(['s-uncovered']);
  });

  it('still clears trace content while the delete of the same rows is held (production targets)', async () => {
    // No target is registered here: the production session target deletes by trace and clears its error text and
    // client records by content; the step target clears its sections, metadata and error by content.
    const SECRET = { errors: '["secret"]', config: '{"secret":1}', agent: '{"secret":1}' };
    insert('agent_tracing_sessions', { sessionId: 's-old', createdAt: ago(60), ...SECRET });
    insert('agent_tracing_sessions', { sessionId: 's-mid', createdAt: ago(10), ...SECRET });
    insert('agent_tracing_sessions', { sessionId: 's-new', createdAt: ago(2), ...SECRET });
    insert('agent_tracing_events', { sessionId: 's-old', createdAt: ago(60), sections: '[{"kind":"message","content":"secret"}]' });
    const contentBySession = () => Object.fromEntries(rows('agent_tracing_sessions').map((r) => [r.sessionId, [r.errors, r.config, r.agent]]));
    const kept = [SECRET.errors, SECRET.config, SECRET.agent];
    const cleared = [null, null, null];
    const restore = () => raw.prepare(`UPDATE agent_tracing_sessions SET errors = @errors, config = @config, agent = @agent`).run(SECRET);

    // A content-only purge: content goes, rows stay (two sessions and the step).
    const contentOnly = await run(emptyPolicy(), { mode: { kind: 'olderThan', days: 5 }, classes: ['content'] });
    expect(contentOnly).toMatchObject({ deleted: 0, redacted: 3, errors: 0 });
    expect(contentBySession()).toEqual({ 's-old': cleared, 's-mid': cleared, 's-new': kept });
    expect(rows('agent_tracing_events').map((r) => r.sections)).toEqual([null]);

    // A trace + content purge: the delete is held, the redaction still runs (and reaches the rows the delete keeps).
    restore();
    const both = await run(emptyPolicy(), { mode: { kind: 'olderThan', days: 5 }, classes: ['trace', 'content'] });
    expect(both).toMatchObject({ deleted: 0, redacted: 2, errors: 0 });
    expect(both.items.filter((i) => i.action === 'delete' && i.collection === 'agent_tracing_sessions').every((i) => i.heldBy === TRACING_DAILY_ROLLUP)).toBe(true);
    expect(contentBySession()).toEqual({ 's-old': cleared, 's-mid': cleared, 's-new': kept });
    expect(rows('agent_tracing_events')).toHaveLength(1);

    // The policy sweep: trace (30 days) held, content (30 days) clears the 60-day row it keeps.
    restore();
    const sweep = await run(emptyPolicy());
    expect(sweep.deleted).toBe(0);
    expect(contentBySession()).toEqual({ 's-old': cleared, 's-mid': kept, 's-new': kept });
  });

  it('keeps destruction records for three years while the audit class ages out at one', async () => {
    const record = insert('audit_logs', { createdAt: ago(400), service: 'retention', event: 'retention.sweep' });
    insert('audit_logs', { createdAt: ago(400), service: 'members', event: 'members.update' });
    const recent = insert('audit_logs', { createdAt: ago(100), service: 'members', event: 'members.update' });

    await run(emptyPolicy());

    expect(ids('audit_logs').sort()).toEqual([record, recent].sort());
  });

  it('only counts in a dry run', async () => {
    insert('model_usage_logs', { createdAt: ago(100) });
    insert('model_usage_logs', { createdAt: ago(40), providerRequest: '{"p":1}' });

    const result = await run(emptyPolicy(), { dryRun: true });

    // Each class counts what enforcing it would do: no delete acts, so the 100-day row counts for redaction too.
    expect(result).toMatchObject({ dryRun: true, done: true, deleted: 0, redacted: 0, wouldDelete: 1, wouldRedact: 2 });
    expect(result.items.every((item) => item.dryRun)).toBe(true);
    expect(rows('model_usage_logs')).toHaveLength(2);
    expect(rows('model_usage_logs')[1].providerRequest).toBe('{"p":1}');
  });

  it('in a dry run acts on the enforced classes only, and clears content past a delete that only counts', async () => {
    const old = insert('model_usage_logs', { createdAt: ago(100), providerRequest: '{"p":"old"}' });
    const mid = insert('model_usage_logs', { createdAt: ago(40), providerRequest: '{"p":"mid"}' });
    const fresh = insert('model_usage_logs', { createdAt: ago(5), providerRequest: '{"p":"fresh"}' });
    const marks = memoryWatermarks();

    const result = await run(emptyPolicy(), { dryRun: true, enforce: new Set(['content']), watermarks: marks });

    // No row is deleted (telemetry only counts), and the 100-day row loses its content too.
    expect(ids('model_usage_logs')).toEqual([old, mid, fresh]);
    expect(rows('model_usage_logs').map((r) => r.providerRequest)).toEqual([null, null, '{"p":"fresh"}']);
    expect(result).toMatchObject({ dryRun: false, done: true, deleted: 0, redacted: 2, wouldDelete: 1 });
    const usage = result.items.filter((i) => i.targetId === 'model_usage_logs');
    expect(usage.find((i) => i.action === 'delete')).toMatchObject({ class: 'telemetry', dryRun: true, affected: 1 });
    expect(usage.find((i) => i.action === 'redact')).toMatchObject({ class: 'content', affected: 2, before: ago(30) });
    expect(usage.find((i) => i.action === 'redact')).not.toHaveProperty('after');
    expect(usage.find((i) => i.action === 'redact')).not.toHaveProperty('dryRun');
    expect(totalsByClass(result.items).telemetry).toEqual({ deleted: 0, redacted: 0, wouldDelete: 1 });
    expect(totalsByClass(result.items).content).toMatchObject({ redacted: 2 });
    // Only the acting redaction leaves a watermark.
    expect([...marks.map.keys()].some((k) => k.startsWith('model_usage_logs:1:'))).toBe(true);
    expect([...marks.map.keys()].some((k) => k.startsWith('model_usage_logs:0:'))).toBe(false);
  });

  it('a redaction stops at the cut-off of a delete that acts', () => {
    const plan = (acts?: ReturnType<typeof classActs>) => planWork(emptyPolicy(), { mode: { kind: 'policy' }, now: NOW, ...(acts ? { acts } : {}) })
      .find((i) => i.targetId === 'model_usage_logs' && i.action === 'redact');
    expect(plan()?.filter.after?.toISOString()).toBe(ago(90));
    expect(plan(classActs(true, new Set(['content', 'telemetry'])))?.filter.after?.toISOString()).toBe(ago(90));
    expect(plan(classActs(true, new Set(['content'])))?.filter.after).toBeUndefined();
  });

  it('records each touched target with its scope and cut-off', async () => {
    insert('model_usage_logs', { createdAt: ago(100), projectId: 'p2' });
    insert('model_usage_logs', { createdAt: ago(40), providerRequest: '{"p":1}' });

    const result = await run({ ...emptyPolicy(), projects: { p2: { telemetry: 60 } } }, { dryRun: true, enforce: new Set(['content']) });
    const lines = recordTargets(result.items).filter((l) => l.target === 'model_usage_logs');

    expect(lines).toEqual([
      { target: 'model_usage_logs', scope: 'p-p2', class: 'telemetry', action: 'delete', days: 60, before: ago(60), dryRun: true, would: 1 },
      // Content has no project override: one tenant-wide item, and nothing deletes, so both rows lose their content.
      { target: 'model_usage_logs', scope: 'all', class: 'content', action: 'redact', days: 30, before: ago(30), affected: 2 },
    ]);
    // Items that touched nothing are left out.
    expect(lines.every((l) => (l.affected ?? l.would) as number > 0)).toBe(true);
  });

  it('remembers how far redaction got and starts from there next time', async () => {
    insert('model_usage_logs', { createdAt: ago(40), providerRequest: '{"p":1}' });
    const marks = memoryWatermarks();

    await run(emptyPolicy(), { watermarks: marks });
    const key = [...marks.map.keys()].find((k) => k.startsWith('model_usage_logs:1:'));
    // Clamped at the telemetry cut-off: the watermark covers [90 days, 30 days) only.
    expect(marks.map.get(key!)).toEqual({ after: ago(90), before: ago(30) });

    // A row older than the watermark that still holds content is left to the delete phase.
    insert('model_usage_logs', { createdAt: ago(50), providerRequest: '{"late":1}' });
    const second = await run(emptyPolicy(), { watermarks: marks });
    expect(second.redacted).toBe(0);
  });

  it('a watermark of a clamped redaction does not cover the rows below the clamp once the delete stops acting', async () => {
    const old = insert('model_usage_logs', { createdAt: ago(100), providerRequest: '{"p":"old"}' });
    const mid = insert('model_usage_logs', { createdAt: ago(40), providerRequest: '{"p":"mid"}' });
    const marks = memoryWatermarks();
    const key = 'model_usage_logs:1:all';

    // Everything enforced, and the model log delete fails: the 100-day row stays, the redaction stops at 90 days.
    const realDelete = db.retentionDeleteBatch.bind(db);
    const failing = async (...args: Parameters<typeof db.retentionDeleteBatch>) => {
      if (args[0] === 'model_usage_logs') throw new Error('delete failed');
      return realDelete(...args);
    };
    db.retentionDeleteBatch = failing as typeof db.retentionDeleteBatch;
    try {
      const first = await run(emptyPolicy(), { watermarks: marks });
      expect(first.errors).toBeGreaterThan(0);
    } finally {
      db.retentionDeleteBatch = realDelete;
    }
    expect(marks.map.get(MODEL_LOG_MARK)).toEqual({ after: ago(90), before: ago(30) });
    expect(rows('model_usage_logs').map((r) => r.providerRequest)).toEqual(['{"p":"old"}', null]);

    // Content only: no delete acts, so no clamp, and the stored watermark does not reach down far enough.
    const second = await run(emptyPolicy(), { dryRun: true, enforce: new Set(['content']), watermarks: marks });

    expect(second).toMatchObject({ errors: 0, deleted: 0, redacted: 1 });
    expect(ids('model_usage_logs')).toEqual([old, mid]);
    expect(rows('model_usage_logs').map((r) => r.providerRequest)).toEqual([null, null]);
    // The new watermark covers every row before the cut-off, and the next sweep starts from it.
    expect(marks.map.get(MODEL_LOG_MARK)).toEqual({ after: null, before: ago(30) });
    const third = await run(emptyPolicy(), { dryRun: true, enforce: new Set(['content']), watermarks: marks });
    expect(third.items.find((i) => i.key === key)).toMatchObject({ affected: 0, after: ago(30) });

    // Back to everything enforced: a watermark from the oldest row covers the clamped range too.
    const fourth = await run(emptyPolicy(), { watermarks: marks });
    expect(fourth.items.find((i) => i.key === key)).toMatchObject({ affected: 0, after: ago(30) });
  });

  it('ignores a watermark in the format of an earlier version and scans the range again', async () => {
    insert('model_usage_logs', { createdAt: ago(60), providerRequest: '{"p":1}' });
    const marks = memoryWatermarks();
    marks.map.set(MODEL_LOG_MARK, ago(30));

    const result = await run(emptyPolicy(), { dryRun: true, enforce: new Set(['content']), watermarks: marks });

    expect(result.redacted).toBe(1);
    expect(marks.map.get(MODEL_LOG_MARK)).toEqual({ after: null, before: ago(30) });
  });

  it('stops at the deadline and reports it is not done', async () => {
    for (let i = 0; i < 5; i += 1) insert('model_usage_logs', { createdAt: ago(100) });

    const result = await run(emptyPolicy(), { deadline: Date.now() - 1 });

    expect(result.done).toBe(false);
    expect(rows('model_usage_logs')).toHaveLength(5);
  });

  it('a manual purge removes everything older than N days but never takes audit below its floor', async () => {
    insert('model_usage_logs', { createdAt: ago(3) });
    const today = insert('model_usage_logs', { createdAt: new Date(NOW.getTime() - 3_600_000).toISOString() });
    const audit = insert('audit_logs', { createdAt: ago(100), service: 'members', event: 'x' });

    await run(emptyPolicy(), { mode: { kind: 'olderThan', days: 1 } });

    expect(ids('model_usage_logs')).toEqual([today]);
    expect(ids('audit_logs')).toEqual([audit]);
  });

  it('plans a phase with its own floor (the session event log) never below it, in a policy run or a manual purge', () => {
    const daysOf = (policy: RetentionPolicyInput, mode: Parameters<typeof planWork>[1]['mode']) => planWork(policy, { mode, now: NOW })
      .filter((item) => item.targetId === 'agent_session_events')
      .map((item) => item.days);
    const short = { ...emptyPolicy(), classes: { content: 7 }, projects: { p2: { content: 3 } } };
    expect(daysOf(short, { kind: 'policy' })).toEqual([SESSION_EVENT_MIN_DAYS, SESSION_EVENT_MIN_DAYS]);
    expect(daysOf(short, { kind: 'olderThan', days: 1 })).toEqual([SESSION_EVENT_MIN_DAYS]);
    // A longer duration than the floor is the policy's.
    expect(daysOf({ ...emptyPolicy(), classes: { content: 60 } }, { kind: 'policy' })).toEqual([60]);
    // The other content targets follow the class.
    expect(planWork(short, { mode: { kind: 'policy' }, now: NOW }).find((item) => item.targetId === 'agent_runs')?.days).toBe(7);
  });

  it('stops when cancelled', async () => {
    for (let i = 0; i < 5; i += 1) insert('model_usage_logs', { createdAt: ago(100) });

    const result = await run(emptyPolicy(), { isCancelled: async () => true });

    expect(result.cancelled).toBe(true);
    expect(rows('model_usage_logs')).toHaveLength(5);
  });

  it('records how far each acting delete goes before it runs, per scope; a class that only counts records nothing', async () => {
    await db.iamDocPut('retention_policies', 'deleted-through', {});
    const policy: RetentionPolicyInput = { preset: 'custom', classes: { telemetry: 60, trace: 30 }, projects: { p1: { telemetry: 40 } } };

    await run(policy, { classes: ['telemetry', 'trace'], dryRun: true, enforce: new Set(['telemetry']) });

    expect(await classDeletedThrough(db, 'telemetry', 'p1')).toBe(Date.parse(ago(40)));
    expect(await classDeletedThrough(db, 'telemetry', 'p2')).toBe(Date.parse(ago(60)));
    expect(await classDeletedThrough(db, 'trace')).toBeNull();
  });

  it('deletes nothing when how far it deletes cannot be recorded', async () => {
    await db.iamDocPut('retention_policies', 'deleted-through', {});
    const old = insert('model_usage_logs', { createdAt: ago(100) });
    const failing = new Proxy(db, {
      get(target, key) {
        if (key === 'iamDocPut') return async () => { throw new Error('store down'); };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const items = planWork(emptyPolicy(), { mode: { kind: 'policy' }, now: NOW, classes: ['telemetry'] });

    await expect(runWork(failing as never, items, { dryRun: false, batchSize: 2, deadline: Date.now() + 60_000 })).rejects.toThrow('store down');
    expect(ids('model_usage_logs')).toEqual([old]);
  });
});
