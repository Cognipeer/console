/**
 * Model usage history (models/usageHistory.ts) without a database: which side
 * each part of a range is read from, how the two sides merge, the retention
 * line (policy, project overrides, purges), and the usage logger booking a call
 * on one instant with the units the rollup side reads.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DatabaseProvider, IModelUsageAggregate, IUsageDailyDayTotals, UsageDailyDayQuery } from '@/lib/database';

vi.mock('@/lib/database', () => {
  const getDatabase = vi.fn();
  return {
    getDatabase,
    runWithTenantScope: async (_tenant: string, fn: (db: unknown) => unknown) => fn(await getDatabase()),
  };
});
vi.mock('@/lib/services/models/dynamicRoutingState', () => ({ recordRoutedUsage: vi.fn().mockResolvedValue(undefined) }));
const recordUsageEvent = vi.hoisted(() => vi.fn());
vi.mock('@/lib/services/usage/usageEvents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/usage/usageEvents')>();
  recordUsageEvent.mockImplementation((event) => actual.recordUsageEvent(event));
  return { ...actual, recordUsageEvent };
});

import { getDatabase } from '@/lib/database';
import { logModelUsage } from '@/lib/services/models/usageLogger';
import { MODEL_LOG_SAFETY_MS, aggregateModelUsageWithHistory, modelUsageRetentionLine } from '@/lib/services/models/usageHistory';
import { MODEL_REPORT_UNITS, modelReportUnits } from '@/lib/services/models/usageHistoryUnits';

const DAY = 86_400_000;
const NOW = new Date('2026-06-15T10:00:00.000Z');
const LINE = new Date('2026-03-18T00:00:00.000Z');

function rawAggregate(overrides: Partial<IModelUsageAggregate> = {}): IModelUsageAggregate {
  return {
    modelKey: 'm', totalCalls: 0, successCalls: 0, errorCalls: 0, totalInputTokens: 0, totalOutputTokens: 0, totalCachedInputTokens: 0,
    totalCachedWriteTokens: 0, totalTokens: 0, totalToolCalls: 0, cacheHits: 0, cacheMisses: 0, avgLatencyMs: null, latencySamples: 0,
    timeseries: [], ...overrides,
  };
}

function day(d: string, overrides: Partial<IUsageDailyDayTotals> = {}): IUsageDailyDayTotals {
  return {
    day: d, requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cachedWriteTokens: 0, reasoningTokens: 0,
    totalTokens: 0, costUsd: 0, latencyMsSum: 0, latencyCount: 0, units: {}, ...overrides,
  };
}

function fakeDb(policy: unknown = null, auditLogs: unknown[] = []) {
  return {
    aggregateModelUsage: vi.fn(async () => rawAggregate()),
    aggregateUsageDailyByDay: vi.fn<(query: UsageDailyDayQuery) => Promise<IUsageDailyDayTotals[]>>(async () => []),
    iamDocGet: vi.fn(async () => (policy ? { data: policy } : null)),
    listAuditLogs: vi.fn(async () => auditLogs),
  };
}
const asDb = (db: ReturnType<typeof fakeDb>) => db as unknown as DatabaseProvider;

describe('which side a range is read from', () => {
  it('reads an hourly report from the log rows only', async () => {
    const db = fakeDb();
    await aggregateModelUsageWithHistory(asDb(db), 't', 'm', 'p1', { from: new Date(0), groupBy: 'hour', line: LINE });
    expect(db.aggregateModelUsage).toHaveBeenCalledTimes(1);
    expect(db.aggregateUsageDailyByDay).not.toHaveBeenCalled();
  });

  it('reads a range that starts at or after the line from the log rows only, unchanged', async () => {
    const db = fakeDb();
    const result = await aggregateModelUsageWithHistory(asDb(db), 't', 'm', 'p1', { from: LINE, to: NOW, line: LINE });
    expect(db.aggregateModelUsage).toHaveBeenCalledWith('m', { from: LINE, to: NOW, groupBy: 'day' }, 'p1');
    expect(db.aggregateUsageDailyByDay).not.toHaveBeenCalled();
    expect(result.rolledUpBefore).toBeUndefined();
  });

  it('reads a range that ends before the line from usage_daily only', async () => {
    const db = fakeDb();
    db.aggregateUsageDailyByDay.mockResolvedValue([day('2026-01-02', { requests: 2, costUsd: 3 })]);
    const result = await aggregateModelUsageWithHistory(asDb(db), 't', 'm', 'p1', {
      from: new Date('2026-01-01T05:00:00.000Z'), to: new Date('2026-01-31T12:00:00.000Z'), line: LINE, currency: 'EUR',
    });
    expect(db.aggregateModelUsage).not.toHaveBeenCalled();
    expect(db.aggregateUsageDailyByDay).toHaveBeenCalledWith({
      service: 'models', refKey: 'm', projectId: 'p1', excludeSources: ['tracing'], fromDay: '2026-01-01', toDay: '2026-01-31',
      units: [...MODEL_REPORT_UNITS],
    });
    expect(result).toMatchObject({ totalCalls: 2, costSummary: { currency: 'EUR', totalCost: 3 }, rolledUpBefore: '2026-03-18' });
  });

  it('splits a range across the line: the log rows from the line, usage_daily up to the day before', async () => {
    const db = fakeDb();
    await aggregateModelUsageWithHistory(asDb(db), 't', 'm', undefined, { to: NOW, groupBy: 'month', line: LINE });
    expect(db.aggregateModelUsage).toHaveBeenCalledWith('m', { from: LINE, to: NOW, groupBy: 'month' }, undefined);
    const query = db.aggregateUsageDailyByDay.mock.calls[0][0];
    expect(query).toMatchObject({ toDay: '2026-03-17' });
    expect(query).not.toHaveProperty('fromDay');
    expect(query).not.toHaveProperty('projectId');
  });

  it('falls back to the log rows alone when the line cannot be read', async () => {
    const db = fakeDb();
    db.iamDocGet.mockRejectedValue(new Error('down'));
    await aggregateModelUsageWithHistory(asDb(db), 't', 'm', 'p1', { from: new Date(0), to: NOW });
    expect(db.aggregateModelUsage).toHaveBeenCalledTimes(1);
    expect(db.aggregateUsageDailyByDay).not.toHaveBeenCalled();
  });
});

describe('merging the two sides', () => {
  it('adds every counter, weighs latency by samples, and merges a month that spans the line', async () => {
    const db = fakeDb();
    db.aggregateModelUsage.mockResolvedValue(rawAggregate({
      totalCalls: 4, successCalls: 3, errorCalls: 1, totalInputTokens: 40, totalTokens: 60, totalToolCalls: 1, cacheHits: 1, cacheMisses: 2,
      avgLatencyMs: 100, latencySamples: 2,
      costSummary: { currency: 'USD', totalCost: 2, inputCost: 1, outputCost: 1, cachedCost: 0, cacheWriteCost: 0 },
      // SQLite and PostgreSQL format periods without milliseconds.
      timeseries: [{ period: '2026-03-01T00:00:00Z', callCount: 4, inputTokens: 40, outputTokens: 20, cachedInputTokens: 0, totalTokens: 60, totalCost: 2, cacheHits: 1 }],
    }));
    db.aggregateUsageDailyByDay.mockResolvedValue([
      day('2026-02-27', { requests: 5, errors: 1, inputTokens: 50, totalTokens: 70, costUsd: 3, latencyMsSum: 400, latencyCount: 2,
        units: { cancelled: 1, cacheHit: 2, cacheMiss: 1, toolCalls: 3, inputCost: 2, outputCost: 1 } }),
      day('2026-03-10', { requests: 1, inputTokens: 10, totalTokens: 10, costUsd: 1, units: { cacheMiss: 1, inputCost: 1 } }),
    ]);

    const result = await aggregateModelUsageWithHistory(asDb(db), 't', 'm', 'p1', { from: new Date('2026-02-01T00:00:00.000Z'), to: NOW, groupBy: 'month', line: LINE });

    expect(result).toMatchObject({
      totalCalls: 10,
      successCalls: 3 + (5 - 1 - 1) + 1,
      errorCalls: 2,
      totalInputTokens: 100,
      totalTokens: 140,
      totalToolCalls: 4,
      cacheHits: 3,
      cacheMisses: 4,
      latencySamples: 4,
      costSummary: { currency: 'USD', totalCost: 6, inputCost: 4, outputCost: 2, cachedCost: 0, cacheWriteCost: 0 },
      rolledUpBefore: '2026-03-18',
    });
    expect(result.avgLatencyMs).toBeCloseTo((100 * 2 + 400) / 4, 9);
    expect(result.timeseries?.map((p) => [p.period, p.callCount, p.totalCost, p.cacheHits])).toEqual([
      ['2026-02-01T00:00:00.000Z', 5, 3, 2],
      ['2026-03-01T00:00:00.000Z', 5, 3, 1],
    ]);
  });
});

describe('the retention line', () => {
  const ceilDay = (ms: number) => Math.ceil(ms / DAY) * DAY;

  it('is the first midnight at or after the telemetry cut-off plus the safety margin', async () => {
    const line = await modelUsageRetentionLine(asDb(fakeDb()), 't', 'p1', NOW);
    expect(line.getTime()).toBe(ceilDay(NOW.getTime() - 90 * DAY + MODEL_LOG_SAFETY_MS));
    expect(line.getUTCHours()).toBe(0);
    // Never closer than six hours to the cut-off: a sweep in progress may be deleting the rows just above it.
    expect(MODEL_LOG_SAFETY_MS).toBeGreaterThanOrEqual(6 * 3_600_000);
    expect(line.getTime() - (NOW.getTime() - 90 * DAY)).toBeGreaterThanOrEqual(6 * 3_600_000);
  });

  it('uses the shortest duration of the projects a tenant-wide report covers, and a project its own', async () => {
    const policy = { preset: 'custom', classes: { telemetry: 200 }, projects: { short: { telemetry: 40 }, long: { telemetry: 300 } } };
    const db = fakeDb(policy);
    expect((await modelUsageRetentionLine(asDb(db), 't', undefined, NOW)).getTime()).toBe(ceilDay(NOW.getTime() - 40 * DAY + MODEL_LOG_SAFETY_MS));
    expect((await modelUsageRetentionLine(asDb(db), 't', 'long', NOW)).getTime()).toBe(ceilDay(NOW.getTime() - 300 * DAY + MODEL_LOG_SAFETY_MS));
    expect((await modelUsageRetentionLine(asDb(db), 't', 'other', NOW)).getTime()).toBe(ceilDay(NOW.getTime() - 200 * DAY + MODEL_LOG_SAFETY_MS));
  });

  it('moves to the latest manual purge that deleted telemetry rows of the scope', async () => {
    const record = (request: unknown, requestedAt: string, event = 'retention.purge') => ({ event, metadata: { request, requestedAt } });
    const at = new Date(NOW.getTime() - 2 * DAY).toISOString();
    const db = fakeDb(null, [
      record({ mode: { kind: 'olderThan', days: 10 }, classes: ['content'] }, at),
      record({ mode: { kind: 'olderThan', days: 5 } }, at, 'retention.sweep'),
      record({ mode: { kind: 'policy' } }, at),
      record({ mode: { kind: 'olderThan', days: 30 }, classes: ['telemetry', 'trace'] }, at),
      record({ mode: { kind: 'olderThan', days: 7 }, projectId: 'p2' }, at),
      record({ mode: { kind: 'olderThan', days: 1 } }, 'not a date'),
    ]);

    const p1 = await modelUsageRetentionLine(asDb(db), 't', 'p1', NOW);
    const all = await modelUsageRetentionLine(asDb(db), 't', undefined, NOW);

    expect(db.listAuditLogs).toHaveBeenCalledWith(expect.objectContaining({ service: 'retention', q: 'retention.purge' }));
    expect(p1.getTime()).toBe(ceilDay(NOW.getTime() - 2 * DAY - 30 * DAY + MODEL_LOG_SAFETY_MS));
    expect(all.getTime()).toBe(ceilDay(NOW.getTime() - 2 * DAY - 7 * DAY + MODEL_LOG_SAFETY_MS));
  });
});

describe('the usage logger books a call once, on one instant, with the units the report reads', () => {
  const model = { _id: 'model-1', tenantId: 'tenant-1', projectId: 'p1', key: 'gpt', name: 'GPT', pricing: { currency: 'USD', inputTokenPer1M: 1, outputTokenPer1M: 2 } };
  let db: { switchToTenant: ReturnType<typeof vi.fn>; createModelUsageLog: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    recordUsageEvent.mockClear();
    db = { switchToTenant: vi.fn(), createModelUsageLog: vi.fn(async (log) => log) };
    (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  });

  it('passes the same instant as the log row createdAt and the rollup occurredAt, across midnight', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-13T23:59:59.999Z'));
    // The insert happens after the call has crossed midnight; the row keeps the instant the call was logged on.
    db.createModelUsageLog.mockImplementation(async (log) => {
      vi.setSystemTime(new Date('2026-05-14T00:00:00.300Z'));
      return log;
    });
    try {
      await logModelUsage('tenant_t', model as never, {
        requestId: 'r', route: '/chat', status: 'success', providerRequest: {}, providerResponse: {},
        usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, totalTokens: 2_000_000 },
      });
    } finally {
      vi.useRealTimers();
    }
    const row = db.createModelUsageLog.mock.calls[0][0];
    const event = recordUsageEvent.mock.calls[0][0];
    expect(row.createdAt).toBeInstanceOf(Date);
    expect(row.createdAt.toISOString()).toBe('2026-05-13T23:59:59.999Z');
    expect(event.occurredAt).toBe(row.createdAt);
    expect(event.units).toMatchObject({ cacheMiss: 1, inputCost: 1, outputCost: 2 });
  });

  it('writes the cache, cancelled and cost-split units as the log row counts them', async () => {
    expect(modelReportUnits({ status: 'success', cacheHit: true })).toEqual({ cacheHit: 1 });
    expect(modelReportUnits({ status: 'success' })).toEqual({ cacheMiss: 1 });
    expect(modelReportUnits({ status: 'error', cacheHit: false })).toEqual({});
    expect(modelReportUnits({ status: 'cancelled' })).toEqual({ cancelled: 1 });
    expect(modelReportUnits({ status: 'error', costs: { inputCost: 0.5, outputCost: 0, cachedCost: Number.NaN, cacheWriteCost: 0.1 } }))
      .toEqual({ inputCost: 0.5, cacheWriteCost: 0.1 });
  });
});
