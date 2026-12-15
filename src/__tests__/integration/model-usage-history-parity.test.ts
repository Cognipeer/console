/**
 * Model usage history (models/usageHistory.ts) on every provider: the report
 * built from the log rows from the line on and from usage_daily before it
 * equals the report the log rows gave before retention deleted any of them.
 *
 * Both sides are written the way the usage logger writes them: one instant per
 * call (the log row's createdAt and the rollup day), the same units
 * (`modelReportUnits`). Each day has calls at 00:00:00.000 and 23:59:59.999,
 * an error, a cancelled call, a cache hit, and calls with a missing and a zero
 * latency. The range crosses a month. The line advances one day at a time
 * while a reaper deletes the log rows older than the line minus the safety
 * margin, so at every position some days are read from each side.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import type { DatabaseProvider, IModelUsageAggregate, IUsageDailyIncrement } from '@/lib/database';
import { planWork, runWork } from '@/lib/retention/engine';
import { loadPolicy, savePolicy, type RetentionPolicyInput } from '@/lib/retention/policy';
import { MODEL_LOG_SAFETY_MS, aggregateModelUsageWithHistory, modelUsageRetentionLine } from '@/lib/services/models/usageHistory';
import { modelReportUnits } from '@/lib/services/models/usageHistoryUnits';
import { describeForEachProvider } from './db-parity.helper';

const DAY = 86_400_000;
const MODEL = 'hist-model';
const T0 = Date.parse('2026-01-25T00:00:00.000Z');
const DAYS = 14;
const FROM = new Date(T0);
const TO = new Date(T0 + DAYS * DAY - 1);

interface Call {
  at: number;
  projectId: string;
  status: 'success' | 'error' | 'cancelled';
  cacheHit?: boolean;
  latencyMs?: number;
  input: number;
  output: number;
  cached: number;
  cacheWrite: number;
  toolCalls: number;
}

const costsOf = (c: Call) => ({ inputCost: c.input * 1e-6, outputCost: c.output * 3e-6, cachedCost: c.cached * 1e-7, cacheWriteCost: c.cacheWrite * 2e-6 });

function callsOfDay(day: number, projectId: string): Call[] {
  const start = T0 + day * DAY;
  const base = { projectId, input: 100 + day, output: 40 + day, cached: day % 3, cacheWrite: day % 2, toolCalls: 0 };
  return [
    { ...base, at: start, status: 'success', latencyMs: 120 + day },
    { ...base, at: start + 6.5 * 3_600_000, status: 'error' },
    { ...base, at: start + 12 * 3_600_000, status: 'success', cacheHit: true, latencyMs: 0 },
    { ...base, at: start + 18 * 3_600_000, status: 'cancelled', latencyMs: 300 },
    { ...base, at: start + DAY - 1, status: 'success', latencyMs: 50, toolCalls: 2 },
  ];
}

describeForEachProvider('Model usage history (log rows + usage_daily)', (getDb) => {
  let tenantId = '';
  let tenantDbName = '';
  let seq = 0;

  async function log(db: DatabaseProvider, calls: Call[], source = 'api'): Promise<void> {
    const rows: IUsageDailyIncrement[] = [];
    for (const c of calls) {
      const costs = costsOf(c);
      const totalCost = costs.inputCost + costs.outputCost + costs.cachedCost + costs.cacheWriteCost;
      if (source !== 'tracing') {
        await db.createModelUsageLog({
          createdAt: new Date(c.at),
          tenantId, projectId: c.projectId, modelKey: MODEL, requestId: `r${++seq}`, route: '/chat', status: c.status,
          providerRequest: {}, providerResponse: {}, latencyMs: c.latencyMs,
          inputTokens: c.input, outputTokens: c.output, cachedInputTokens: c.cached, cachedWriteTokens: c.cacheWrite,
          totalTokens: c.input + c.output, toolCalls: c.toolCalls, cacheHit: c.cacheHit,
          pricingSnapshot: { currency: 'USD', inputTokenPer1M: 1, outputTokenPer1M: 3, ...costs, totalCost },
        });
      }
      rows.push({
        tenantId, projectId: c.projectId, userId: '', apiTokenId: '', actorType: '', source, service: 'models', refKey: MODEL,
        day: new Date(c.at).toISOString().slice(0, 10),
        requests: 1, errors: c.status === 'error' ? 1 : 0,
        inputTokens: c.input, outputTokens: c.output, cachedInputTokens: c.cached, cachedWriteTokens: c.cacheWrite,
        totalTokens: c.input + c.output, costUsd: totalCost,
        latencyMsSum: typeof c.latencyMs === 'number' ? c.latencyMs : 0,
        latencyCount: typeof c.latencyMs === 'number' ? 1 : 0,
        units: { ...(c.toolCalls ? { toolCalls: c.toolCalls } : {}), ...modelReportUnits({ status: c.status, cacheHit: c.cacheHit, costs }) },
      });
    }
    await db.incrementUsageDaily(rows);
  }

  const reap = async (db: DatabaseProvider, before: Date) => {
    while (await db.retentionDeleteBatch('model_usage_logs', { timeField: 'createdAt', before }, 1000) > 0) { /* next batch */ }
  };
  const logRows = (db: DatabaseProvider) => db.retentionCount('model_usage_logs', { timeField: 'createdAt', before: new Date(T0 + 400 * DAY) });

  function expectSameReport(got: IModelUsageAggregate, want: IModelUsageAggregate, label: string) {
    const counts = ['totalCalls', 'successCalls', 'errorCalls', 'totalInputTokens', 'totalOutputTokens', 'totalCachedInputTokens',
      'totalCachedWriteTokens', 'totalTokens', 'totalToolCalls', 'cacheHits', 'cacheMisses'] as const;
    for (const field of counts) expect(got[field], `${label} ${field}`).toBe(want[field]);
    expect(got.avgLatencyMs, `${label} avgLatencyMs`).toBeCloseTo(want.avgLatencyMs ?? Number.NaN, 6);
    for (const part of ['totalCost', 'inputCost', 'outputCost', 'cachedCost', 'cacheWriteCost'] as const) {
      expect(got.costSummary?.[part], `${label} ${part}`).toBeCloseTo(want.costSummary?.[part] ?? Number.NaN, 9);
    }
    expect(got.costSummary?.currency).toBe(want.costSummary?.currency);
    const byPeriod = (a: IModelUsageAggregate) => new Map((a.timeseries ?? []).map((p) => [new Date(p.period).toISOString(), p]));
    const gotPeriods = byPeriod(got);
    const wantPeriods = byPeriod(want);
    expect([...gotPeriods.keys()], `${label} periods`).toEqual([...wantPeriods.keys()]);
    for (const [period, w] of wantPeriods) {
      const g = gotPeriods.get(period)!;
      for (const f of ['callCount', 'inputTokens', 'outputTokens', 'cachedInputTokens', 'cachedWriteTokens', 'totalTokens', 'cacheHits'] as const) {
        expect(g[f], `${label} ${period} ${f}`).toBe(w[f]);
      }
      expect(g.totalCost, `${label} ${period} totalCost`).toBeCloseTo(w.totalCost ?? Number.NaN, 9);
    }
  }

  beforeEach(async () => {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const db = getDb();
    const slug = `usagehist-${unique}`;
    tenantDbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'Usage history', slug, dbName: tenantDbName, licenseType: 'FREE', ownerId: 'pending' });
    await db.switchToTenant(tenantDbName);
    tenantId = String(tenant._id);
  });

  it('gives the report the log rows gave, at every line position while the reaper deletes behind it', async () => {
    const db = getDb();
    const calls = Array.from({ length: DAYS }, (_, d) => callsOfDay(d, 'p1')).flat();
    await log(db, calls);
    // Left out on every side: another project's calls, and usage tracing observed (no log row).
    await log(db, callsOfDay(3, 'p2'));
    await log(db, callsOfDay(4, 'p1').map((c) => ({ ...c, input: 9_999 })), 'tracing');

    const truth = {
      day: await db.aggregateModelUsage(MODEL, { from: FROM, to: TO, groupBy: 'day' }, 'p1'),
      month: await db.aggregateModelUsage(MODEL, { from: FROM, to: TO, groupBy: 'month' }, 'p1'),
    };
    expect(truth.day.totalCalls).toBe(DAYS * 5);
    expect(truth.month.timeseries?.length).toBe(2);

    let rawBefore = await logRows(db);
    for (let k = 0; k <= DAYS + 1; k += 1) {
      const line = new Date(T0 + k * DAY);
      await reap(db, new Date(line.getTime() - MODEL_LOG_SAFETY_MS));
      const rawNow = await logRows(db);
      // The reaper really deleted rows the report needed (from the second position on).
      if (k >= 2) expect(rawNow, `k=${k} reaped`).toBeLessThan(rawBefore);
      rawBefore = rawNow;

      for (const groupBy of ['day', 'month'] as const) {
        const got = await aggregateModelUsageWithHistory(db, tenantDbName, MODEL, 'p1', { from: FROM, to: TO, groupBy, line });
        expectSameReport(got, truth[groupBy], `k=${k} ${groupBy}`);
        if (k > 0) expect(got.rolledUpBefore).toBe(line.toISOString().slice(0, 10));
      }
    }
  });

  it('counts a call at each side of the line once: 23:59:59.999 from the rollup, 00:00:00.000 from the log rows', async () => {
    const db = getDb();
    const line = T0 + 2 * DAY;
    await log(db, [
      { at: line - 1, projectId: 'p1', status: 'success', latencyMs: 10, input: 1, output: 1, cached: 0, cacheWrite: 0, toolCalls: 0 },
      { at: line, projectId: 'p1', status: 'success', latencyMs: 30, input: 2, output: 2, cached: 0, cacheWrite: 0, toolCalls: 0 },
    ]);

    const got = await aggregateModelUsageWithHistory(db, tenantDbName, MODEL, 'p1', { from: FROM, to: TO, groupBy: 'day', line: new Date(line) });

    expect(got.totalCalls).toBe(2);
    expect(got.totalInputTokens).toBe(3);
    expect(got.avgLatencyMs).toBeCloseTo(20, 9);
    expect(got.timeseries?.map((p) => [p.period, p.callCount])).toEqual([
      [new Date(line - DAY).toISOString(), 1],
      [new Date(line).toISOString(), 1],
    ]);
  });

  it('weighs latency over the calls that have one: missing latencies count on neither side, zero counts on both', async () => {
    const db = getDb();
    const line = T0 + DAY;
    const call = { projectId: 'p1', status: 'success' as const, input: 1, output: 1, cached: 0, cacheWrite: 0, toolCalls: 0 };
    await log(db, [
      { ...call, at: T0 + 1_000, latencyMs: 0 },
      { ...call, at: T0 + 2_000 },
      { ...call, at: T0 + 3_000, latencyMs: 90 },
      { ...call, at: line + 1_000 },
      { ...call, at: line + 2_000, latencyMs: 0 },
      { ...call, at: line + 3_000, latencyMs: 60 },
    ]);
    const truth = await db.aggregateModelUsage(MODEL, { from: FROM, to: TO, groupBy: 'day' }, 'p1');
    await reap(db, new Date(line));

    const got = await aggregateModelUsageWithHistory(db, tenantDbName, MODEL, 'p1', { from: FROM, to: TO, groupBy: 'day', line: new Date(line) });

    expect(truth.avgLatencyMs).toBeCloseTo(37.5, 9);
    expect(got.avgLatencyMs).toBeCloseTo(37.5, 9);
    expect(got.latencySamples).toBe(4);
  });

  it('moves the line to a manual telemetry purge, for the projects the purge covered', async () => {
    const db = getDb();
    const now = new Date();
    const policyLine = await modelUsageRetentionLine(db, tenantDbName, 'p1', now);
    const ceilDay = (ms: number) => Math.ceil(ms / DAY) * DAY;
    expect(policyLine.getTime()).toBe(ceilDay(now.getTime() - 90 * DAY + MODEL_LOG_SAFETY_MS));

    const purge = (request: Record<string, unknown>, event = 'retention.purge') => db.createAuditLog({
      tenantId, actorType: 'system', service: 'retention', action: 'admin', event, outcome: 'success', resourceType: 'retention',
      metadata: { request, requestedAt: new Date(now.getTime() - DAY).toISOString() },
    });
    // Not telemetry, or not a purge: the line stays.
    await purge({ mode: { kind: 'olderThan', days: 5 }, classes: ['content'] });
    await purge({ mode: { kind: 'olderThan', days: 5 } }, 'retention.sweep');
    expect((await modelUsageRetentionLine(db, tenantDbName, 'p1', now)).getTime()).toBe(policyLine.getTime());

    // Another project's purge moves the tenant-wide line only.
    await purge({ mode: { kind: 'olderThan', days: 20 }, classes: ['telemetry'], projectId: 'p2' });
    const purgeLine = (days: number) => ceilDay(now.getTime() - DAY - days * DAY + MODEL_LOG_SAFETY_MS);
    expect((await modelUsageRetentionLine(db, tenantDbName, 'p1', now)).getTime()).toBe(policyLine.getTime());
    expect((await modelUsageRetentionLine(db, tenantDbName, undefined, now)).getTime()).toBe(purgeLine(20));

    // A purge of every class and project moves both.
    await purge({ mode: { kind: 'olderThan', days: 10 } });
    expect((await modelUsageRetentionLine(db, tenantDbName, 'p1', now)).getTime()).toBe(purgeLine(10));
    expect((await modelUsageRetentionLine(db, tenantDbName, undefined, now)).getTime()).toBe(purgeLine(10));
  });

  describe('after a sweep, the days it deleted stay on the rollup side', () => {
    const NOW = new Date('2026-06-15T12:00:00.000Z');
    const RANGE = { from: new Date('2026-04-01T00:00:00.000Z'), to: NOW, groupBy: 'day' as const, now: NOW };
    // One $2 call: 2M input tokens at $1 per 1M.
    const call = (at: string, projectId: string): Call => ({
      at: Date.parse(at), projectId, status: 'success', latencyMs: 10, input: 2_000_000, output: 0, cached: 0, cacheWrite: 0, toolCalls: 0,
    });
    const telemetry = (days: number, projects: RetentionPolicyInput['projects'] = {}): RetentionPolicyInput => ({ preset: 'custom', classes: { telemetry: days }, projects });

    /** The scheduled sweep of the telemetry class, as the scheduler plans and runs it. */
    async function sweep(db: DatabaseProvider): Promise<void> {
      const policy = await loadPolicy(db, NOW);
      await runWork(db, planWork(policy, { mode: { kind: 'policy' }, now: NOW, classes: ['telemetry'] }), {
        dryRun: false, batchSize: 100, deadline: Date.now() + 60_000,
      });
    }
    const report = (db: DatabaseProvider, projectId: string) => aggregateModelUsageWithHistory(db, tenantDbName, MODEL, projectId, RANGE);

    it('raising the telemetry duration does not send the report back to the deleted log rows', async () => {
      const db = getDb();
      await log(db, [call('2026-05-01T10:00:00.000Z', 'p1')]);
      // A shortening waits out its delay: saved ten days ago, it is in force now.
      await savePolicy(db, telemetry(30), null, new Date(NOW.getTime() - 10 * DAY));
      await sweep(db);
      expect(await logRows(db)).toBe(0);
      const before = await report(db, 'p1');
      expect(before.totalCalls).toBe(1);
      expect(before.costSummary?.totalCost).toBeCloseTo(2, 9);

      await savePolicy(db, telemetry(90), null, NOW);

      const after = await report(db, 'p1');
      expect(after.totalCalls).toBe(1);
      expect(after.costSummary?.totalCost).toBeCloseTo(2, 9);
    });

    it('removing a shorter project override does not either', async () => {
      const db = getDb();
      await log(db, [call('2026-05-01T10:00:00.000Z', 'p1'), call('2026-05-01T10:00:00.000Z', 'p2')]);
      await savePolicy(db, telemetry(90, { p1: { telemetry: 30 } }), null, new Date(NOW.getTime() - 10 * DAY));
      await sweep(db);
      // p1's call is gone, p2's kept (90 days).
      expect(await logRows(db)).toBe(1);

      await savePolicy(db, telemetry(90), null, NOW);

      for (const projectId of ['p1', 'p2']) {
        const got = await report(db, projectId);
        expect(got.totalCalls, projectId).toBe(1);
        expect(got.costSummary?.totalCost, projectId).toBeCloseTo(2, 9);
      }
    });
  });
});
