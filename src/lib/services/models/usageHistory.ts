/**
 * Model usage over any range, including days whose log rows retention has deleted.
 *
 * The model Usage tab, the Model Hub dashboard and the spend report aggregate
 * `model_usage_logs`, which the `telemetry` class deletes (90 days by default,
 * and a manual purge can delete more). Every logged call is also counted in the
 * daily rollup `usage_daily` (service `models`, refKey = the model key), which
 * the `usage` class keeps far longer. The range is split at a line:
 *
 *   - from the line on: the log rows, exactly as before (hourly detail, latency);
 *   - before the line: the rollup, one row per UTC day.
 *
 * THE LINE is the telemetry class's history line (retention/historyLine.ts).
 * Log rows older than the latest of these may already be deleted: the policy
 * cut-off (now − the shortest telemetry duration among the tenant and the
 * projects the report covers, within the plan caps the sweeps delete under), a
 * manual purge of telemetry (its destruction record, or the purge running now),
 * and how far telemetry was already deleted (retention/deletionMarks.ts,
 * recorded before each delete: raising the duration or removing a shorter
 * project override does not move the line back behind deleted rows). The line
 * is the first UTC midnight at or after that cut-off plus `MODEL_LOG_SAFETY_MS`,
 * so a day is read whole from one side, and rows near the cut-off are never
 * read from a log a sweep may be deleting. Rows the reaper has not reached yet
 * (dry run, a sweep behind schedule) are simply read from the rollup instead.
 * Deletions made before the marks existed are not recorded: a duration raised
 * before then leaves the calls the shorter one deleted missing until the line
 * passes them.
 *
 * ONE DAY RULE. The usage logger books a call on one instant on both sides: the
 * log row's `createdAt` and the rollup's `occurredAt` (usageLogger.ts). So a
 * call logged around midnight falls on the same UTC day in both, and a day on
 * either side of the line is counted once. Calls logged before this release
 * were booked in the rollup before the PII scan of their payloads and stamped
 * in the log after it (milliseconds, at most seconds, later). Such a call that
 * straddled the one midnight that is the line is counted twice (its rollup day
 * before the line, its log row after it); none is dropped. This ends once the
 * line passes the release, one telemetry duration (90 days by default) after it.
 *
 * WHAT THE ROLLUP DAYS CARRY. Calls, outcomes, tokens, tool calls, cost and
 * latency (as a sum and a count) are complete. Cache hits and misses, cancelled
 * calls and the cost split are units the logger writes from this release on:
 * days logged before it count them as 0 (the totals stay right; successful calls
 * then include the rare cancelled ones). Rows of source `tracing` are usage
 * observed by tracing, not calls the gateway served: they have no log row and
 * are left out. A range that starts or ends on a rollup day counts that whole
 * UTC day. Hourly reports read the log rows only.
 *
 * No result cap on either side: both are aggregated in the database (the
 * rollup side returns one row per day).
 */

import { createLogger } from '@/lib/core/logger';
import type { DatabaseProvider, IModelUsageAggregate, IModelUsageCostSnapshot, IUsageDailyDayTotals } from '@/lib/database';
import { retentionHistoryLine } from '@/lib/retention/historyLine';
import { MODEL_COST_PARTS, MODEL_REPORT_UNITS } from './usageHistoryUnits';

const log = createLogger('model-usage-history');

/** How far after the telemetry cut-off the log rows are read from (see the line, above). */
export const MODEL_LOG_SAFETY_MS = 6 * 3_600_000;
/** usage_daily rows of these sources are not calls the gateway logged. */
const OBSERVED_SOURCES = ['tracing'];

export type ModelUsageGroupBy = 'hour' | 'day' | 'month';

export interface ModelUsageHistoryOptions {
  from?: Date;
  to?: Date;
  groupBy?: ModelUsageGroupBy;
  /** The model's pricing currency, for a range read from the rollup alone (the log rows carry their own). */
  currency?: string;
  /** A line already computed for the same tenant and project scope (`modelUsageRetentionLine`). */
  line?: Date;
  now?: Date;
}

function utcDayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * The instant from which model log rows are read: before it, the days come from usage_daily. For one project
 * (`projectId`), or for every project of the tenant (the shortest duration and any purge count). The telemetry
 * class's history line (retention/historyLine.ts), shared with the tracing reports.
 */
export async function modelUsageRetentionLine(
  db: DatabaseProvider,
  tenantDbName: string,
  projectId: string | undefined,
  now = new Date(),
): Promise<Date> {
  return retentionHistoryLine(db, tenantDbName, 'telemetry', projectId, now, MODEL_LOG_SAFETY_MS);
}

function periodOf(day: string, groupBy: 'day' | 'month'): string {
  return groupBy === 'month' ? `${day.slice(0, 7)}-01T00:00:00.000Z` : `${day}T00:00:00.000Z`;
}

/** Periods as ISO instants with milliseconds, whatever the provider returned, so the two sides merge. */
function normalizeTimeseries(aggregate: IModelUsageAggregate): IModelUsageAggregate {
  if (!aggregate.timeseries) return aggregate;
  return {
    ...aggregate,
    timeseries: aggregate.timeseries.map((point) => {
      const at = Date.parse(point.period);
      return Number.isFinite(at) ? { ...point, period: new Date(at).toISOString() } : point;
    }),
  };
}

function emptyAggregate(modelKey: string): IModelUsageAggregate {
  return {
    modelKey,
    totalCalls: 0,
    successCalls: 0,
    errorCalls: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCachedInputTokens: 0,
    totalCachedWriteTokens: 0,
    totalTokens: 0,
    totalToolCalls: 0,
    cacheHits: 0,
    cacheMisses: 0,
    avgLatencyMs: null,
    latencySamples: 0,
    timeseries: [],
  };
}

function merge(
  raw: IModelUsageAggregate,
  days: IUsageDailyDayTotals[],
  groupBy: 'day' | 'month',
  currency: string | undefined,
  rolledUpBefore: string,
): IModelUsageAggregate {
  const unit = (d: IUsageDailyDayTotals, name: string) => d.units[name] ?? 0;
  const sum = (pick: (d: IUsageDailyDayTotals) => number) => days.reduce((acc, d) => acc + pick(d), 0);

  const rawSamples = raw.latencySamples ?? (raw.avgLatencyMs != null ? raw.totalCalls : 0);
  const samples = rawSamples + sum((d) => d.latencyCount);
  const latencySum = (raw.avgLatencyMs ?? 0) * rawSamples + sum((d) => d.latencyMsSum);

  const totalCost = (raw.costSummary?.totalCost ?? 0) + sum((d) => d.costUsd);
  const parts = Object.fromEntries(
    MODEL_COST_PARTS.map((part) => [part, (raw.costSummary?.[part] ?? 0) + sum((d) => unit(d, part))]),
  ) as Pick<IModelUsageCostSnapshot, typeof MODEL_COST_PARTS[number]>;
  const costSummary: IModelUsageCostSnapshot | undefined = totalCost
    ? { currency: raw.costSummary?.currency || currency || 'USD', totalCost, ...parts }
    : undefined;

  const periods = new Map((raw.timeseries ?? []).map((point) => [point.period, { ...point }]));
  for (const d of days) {
    const period = periodOf(d.day, groupBy);
    const point = periods.get(period) ?? {
      period, callCount: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cachedWriteTokens: 0, totalTokens: 0, totalCost: 0, cacheHits: 0,
    };
    point.callCount += d.requests;
    point.inputTokens += d.inputTokens;
    point.outputTokens += d.outputTokens;
    point.cachedInputTokens += d.cachedInputTokens;
    point.cachedWriteTokens = (point.cachedWriteTokens ?? 0) + d.cachedWriteTokens;
    point.totalTokens += d.totalTokens;
    point.totalCost = (point.totalCost ?? 0) + d.costUsd;
    point.cacheHits = (point.cacheHits ?? 0) + unit(d, 'cacheHit');
    periods.set(period, point);
  }

  const rest: IModelUsageAggregate = { ...raw };
  delete rest.costSummary;
  return {
    ...rest,
    totalCalls: raw.totalCalls + sum((d) => d.requests),
    successCalls: raw.successCalls + sum((d) => Math.max(0, d.requests - d.errors - unit(d, 'cancelled'))),
    errorCalls: raw.errorCalls + sum((d) => d.errors),
    totalInputTokens: raw.totalInputTokens + sum((d) => d.inputTokens),
    totalOutputTokens: raw.totalOutputTokens + sum((d) => d.outputTokens),
    totalCachedInputTokens: raw.totalCachedInputTokens + sum((d) => d.cachedInputTokens),
    totalCachedWriteTokens: (raw.totalCachedWriteTokens ?? 0) + sum((d) => d.cachedWriteTokens),
    totalTokens: raw.totalTokens + sum((d) => d.totalTokens),
    totalToolCalls: raw.totalToolCalls + sum((d) => unit(d, 'toolCalls')),
    cacheHits: raw.cacheHits + sum((d) => unit(d, 'cacheHit')),
    cacheMisses: raw.cacheMisses + sum((d) => unit(d, 'cacheMiss')),
    avgLatencyMs: samples > 0 ? latencySum / samples : null,
    latencySamples: samples,
    ...(costSummary ? { costSummary } : {}),
    timeseries: [...periods.values()].sort((a, b) => a.period.localeCompare(b.period)),
    rolledUpBefore,
  };
}

/** `aggregateModelUsage` over a range that may reach past the log rows retention keeps (see the header). */
export async function aggregateModelUsageWithHistory(
  db: DatabaseProvider,
  tenantDbName: string,
  modelKey: string,
  projectId: string | undefined,
  options: ModelUsageHistoryOptions = {},
): Promise<IModelUsageAggregate> {
  const groupBy = options.groupBy ?? 'day';
  const range = { from: options.from, to: options.to, groupBy };
  if (groupBy === 'hour') return normalizeTimeseries(await db.aggregateModelUsage(modelKey, range, projectId));

  let line = options.line;
  if (!line) {
    try {
      line = await modelUsageRetentionLine(db, tenantDbName, projectId, options.now);
    } catch (error) {
      // The log rows alone, as before this split existed.
      log.warn('model usage retention line unavailable; reading the log rows only', {
        error: error instanceof Error ? error.message : String(error),
      });
      return normalizeTimeseries(await db.aggregateModelUsage(modelKey, range, projectId));
    }
  }
  const lineMs = line.getTime();
  const fromMs = options.from?.getTime() ?? Number.NEGATIVE_INFINITY;
  const toMs = options.to?.getTime() ?? Number.POSITIVE_INFINITY;
  if (fromMs >= lineMs) return normalizeTimeseries(await db.aggregateModelUsage(modelKey, range, projectId));

  const raw = toMs >= lineMs
    ? normalizeTimeseries(await db.aggregateModelUsage(modelKey, { ...range, from: line }, projectId))
    : emptyAggregate(modelKey);
  const days = await db.aggregateUsageDailyByDay({
    service: 'models',
    refKey: modelKey,
    ...(projectId ? { projectId } : {}),
    excludeSources: OBSERVED_SOURCES,
    ...(options.from ? { fromDay: utcDayOf(fromMs) } : {}),
    toDay: utcDayOf(Math.min(toMs, lineMs - 1)),
    units: [...MODEL_REPORT_UNITS],
  });
  return merge(raw, days, groupBy, options.currency, utcDayOf(lineMs));
}
