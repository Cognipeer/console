/**
 * The daily tracing rollup's compactor (services/tracing/tracingDailyRollup.ts)
 * and the coverage retention waits for (retention/builtinRollups.ts), without a
 * database. The end-to-end parity of the reports, on every database, is
 * src/__tests__/integration/tracing-daily-rollup-parity.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  ENTITY_LATENCY_BUCKET_FIELDS,
  type AgentTracingSessionRollupFields,
  type DatabaseProvider,
  type IAgentTracingDailyRow,
} from '@/lib/database';
import { TRACING_ROLLUP_DELETE_GRACE_MS } from '@/lib/retention/builtinRollups';
import { resolveRollupCoverage } from '@/lib/retention/rollupCoverage';
import { TRACING_DAILY_ROLLUP } from '@/lib/retention/targets';
import { bucketIndex } from '@/lib/services/entityMetrics/latencyHistogram';
import {
  compactTracingDaily,
  sessionCounters,
  TracingDayAccumulator,
} from '@/lib/services/tracing/tracingDailyRollup';

function session(over: Partial<AgentTracingSessionRollupFields>): AgentTracingSessionRollupFields {
  return {
    sessionId: 's', projectId: 'p1', agentName: 'A', agentVersion: 'v1', status: 'completed',
    createdAt: new Date('2026-05-10T10:00:00.000Z'), startedAt: new Date('2026-05-10T10:00:00.000Z'),
    totalEvents: 3, totalInputTokens: 10, totalOutputTokens: 5, totalCachedInputTokens: 1, durationMs: 1500,
    modelsUsed: [], toolsUsed: [],
    ...over,
  } as AgentTracingSessionRollupFields;
}

const histogram = (row: Pick<IAgentTracingDailyRow, (typeof ENTITY_LATENCY_BUCKET_FIELDS)[number]>) =>
  ENTITY_LATENCY_BUCKET_FIELDS.reduce((n, field) => n + row[field], 0);

describe('sessionCounters', () => {
  it('counts a duration in the sum and the histogram, a negative one in the sum only, a missing one in neither', () => {
    const timed = sessionCounters(session({ durationMs: 1500 }));
    expect(timed).toMatchObject({ sessions: 1, events: 3, inputTokens: 10, outputTokens: 5, cachedInputTokens: 1, durationMsSum: 1500, durationCount: 1 });
    expect(timed[ENTITY_LATENCY_BUCKET_FIELDS[bucketIndex(1500)]]).toBe(1);
    expect(histogram(timed)).toBe(1);

    const negative = sessionCounters(session({ durationMs: -20 }));
    expect(negative).toMatchObject({ durationMsSum: -20, durationCount: 1 });
    expect(histogram(negative)).toBe(0);

    for (const durationMs of [undefined, Number.NaN]) {
      const missing = sessionCounters(session({ durationMs }));
      expect(missing).toMatchObject({ sessions: 1, durationMsSum: 0, durationCount: 0 });
      expect(histogram(missing)).toBe(0);
    }
  });
});

describe('TracingDayAccumulator', () => {
  it('groups sessions per dimension, counts every model and tool row with the whole session, and writes the marker last', () => {
    const acc = new TracingDayAccumulator('t1', '2026-05-10');
    acc.add(session({ modelsUsed: ['m1', 'm2', 'm1', ''], toolsUsed: ['t1'] }));
    acc.add(session({ startedAt: new Date('2026-05-10T12:00:00.000Z'), modelsUsed: ['m1'], totalInputTokens: 30 }));
    acc.add(session({ agentName: undefined, status: undefined, agentVersion: undefined, metadata: { flowOwned: 'true' } }));
    const rows = acc.rows(42);

    expect(rows.at(-1)).toMatchObject({ kind: 'day', day: '2026-05-10', sessions: 0, compactedAtMs: 42 });
    expect(rows.every((row) => row.compactedAtMs === 42 && row.tenantId === 't1')).toBe(true);
    expect(rows[0].dayDate.toISOString()).toBe('2026-05-10T00:00:00.000Z');

    const sessionRows = rows.filter((row) => row.kind === 'session');
    // The first two share every dimension: one row. The third is flow-owned with no name, status or version.
    expect(sessionRows).toHaveLength(2);
    expect(sessionRows[0]).toMatchObject({
      agentName: 'A', status: 'completed', startDay: '2026-05-10', flowOwned: false, sessions: 2, inputTokens: 40,
      lastActivityMs: Date.parse('2026-05-10T12:00:00.000Z'),
    });
    expect(sessionRows[1]).toMatchObject({ agentName: '', status: '', agentVersion: '', flowOwned: true, sessions: 1 });

    const models = rows.filter((row) => row.kind === 'model');
    // m1 once per session (a repeated name is one use), m2 for the first session only, '' never.
    expect(models.map((row) => [row.key, row.sessions, row.inputTokens])).toEqual([['m1', 2, 40], ['m2', 1, 10]]);
    expect(rows.filter((row) => row.kind === 'tool').map((row) => [row.key, row.sessions, row.events])).toEqual([['t1', 1, 3]]);
  });

  it('puts a session on the day it started (else the day it was created), and skips one with neither time', () => {
    const acc = new TracingDayAccumulator('t1', '2026-05-11');
    acc.add(session({ createdAt: new Date('2026-05-11T00:00:30.000Z'), startedAt: new Date('2026-05-10T23:59:50.000Z') }));
    acc.add(session({ createdAt: new Date('2026-05-11T09:00:00.000Z'), startedAt: undefined, agentName: 'B' }));
    acc.add(session({ createdAt: undefined, startedAt: undefined, agentName: 'C' }));
    const rows = acc.rows(1).filter((row) => row.kind === 'session');
    expect(rows.map((row) => [row.agentName, row.day, row.startDay])).toEqual([
      ['A', '2026-05-11', '2026-05-10'],
      ['B', '2026-05-11', '2026-05-11'],
    ]);
  });
});

describe('compactTracingDaily', () => {
  function fakeDb(options: { earliest?: string | null; coverage?: string | null }) {
    const sessionsOf = (from: Date) => [session({ createdAt: from, startedAt: from })];
    const replaced: string[] = [];
    const db = {
      getAgentTracingDailyCoverage: vi.fn(async () => (options.coverage ? new Date(options.coverage) : null)),
      getEarliestAgentTracingSessionCreatedAt: vi.fn(async () => (options.earliest ? new Date(options.earliest) : null)),
      forEachAgentTracingSessionCreated: vi.fn(async (range: { from: Date }, onBatch: (batch: AgentTracingSessionRollupFields[]) => void) => {
        onBatch(sessionsOf(range.from));
      }),
      replaceAgentTracingDailyDay: vi.fn(async (day: string, rows: IAgentTracingDailyRow[]) => {
        expect(rows.at(-1)?.kind).toBe('day');
        replaced.push(day);
      }),
    };
    return { db: db as unknown as DatabaseProvider, replaced };
  }

  it('compacts every settled day from the earliest session, in order: a day settles a full day after it ends', async () => {
    const { db, replaced } = fakeDb({ earliest: '2026-05-10T15:00:00.000Z' });
    // 05-13 ended at 05-14 00:00; it settles at 05-15 00:00. At 05-14 23:59 it has not.
    const result = await compactTracingDaily(db, { tenantId: 't1', now: new Date('2026-05-14T23:59:59.999Z') });
    expect(replaced).toEqual(['2026-05-10', '2026-05-11', '2026-05-12']);
    expect(result).toMatchObject({ days: replaced, sessions: 3, caughtUp: true });
    expect(result.coverage?.toISOString()).toBe('2026-05-13T00:00:00.000Z');
  });

  it('resumes after the coverage, and stops at maxDays without claiming to be caught up', async () => {
    const { db, replaced } = fakeDb({ coverage: '2026-05-12T00:00:00.000Z', earliest: '2026-05-01T00:00:00.000Z' });
    const result = await compactTracingDaily(db, { tenantId: 't1', now: new Date('2026-05-20T12:00:00.000Z'), maxDays: 2 });
    expect(replaced).toEqual(['2026-05-12', '2026-05-13']);
    expect(result.caughtUp).toBe(false);
    expect(result.coverage?.toISOString()).toBe('2026-05-14T00:00:00.000Z');
  });

  it('does nothing past its deadline, and nothing for a tenant without sessions', async () => {
    const late = fakeDb({ earliest: '2026-05-01T00:00:00.000Z' });
    expect((await compactTracingDaily(late.db, { tenantId: 't1', now: new Date('2026-05-20T00:00:00.000Z'), deadline: Date.now() - 1 })).days).toEqual([]);
    expect(late.replaced).toEqual([]);

    const empty = fakeDb({ earliest: null });
    expect(await compactTracingDaily(empty.db, { tenantId: 't1', now: new Date('2026-05-20T00:00:00.000Z') }))
      .toEqual({ days: [], sessions: 0, coverage: null, caughtUp: true });
  });
});

describe('the coverage retention waits for', () => {
  it('counts only the days whose marker was written at least 10 minutes ago', async () => {
    const getAgentTracingDailyCoverage = vi.fn(async () => new Date('2026-05-12T00:00:00.000Z'));
    const db = { getAgentTracingDailyCoverage } as unknown as DatabaseProvider;
    const now = new Date('2026-05-20T12:00:00.000Z');
    const coverage = await resolveRollupCoverage(db, [TRACING_DAILY_ROLLUP], now);
    expect(coverage[TRACING_DAILY_ROLLUP]?.toISOString()).toBe('2026-05-12T00:00:00.000Z');
    expect(TRACING_ROLLUP_DELETE_GRACE_MS).toBe(10 * 60_000);
    expect(getAgentTracingDailyCoverage).toHaveBeenCalledWith({ settledBefore: new Date(now.getTime() - TRACING_ROLLUP_DELETE_GRACE_MS) });
  });
});
