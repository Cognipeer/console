/**
 * The daily rollup of tracing sessions (`agent_tracing_daily`) and its closed-day compactor.
 *
 * Retention deletes tracing sessions (and their events) by `createdAt` (the trace class, 30 days by default). The
 * tracing dashboards keep their history from this rollup: one compaction unit is a UTC day of the sessions'
 * `createdAt`, the field retention deletes by, so a day is either in the rollup whole or not at all.
 *
 * COMPACTION. A day is compacted once it is closed and settled (`TRACING_ROLLUP_SETTLE_MS` after its end: the
 * stale-session finalizer has closed its abandoned sessions by then). Its sessions are read in batches and summed per
 * group in memory; the day's rows are then replaced together and its 'day' marker is written last. Days go in order
 * from the coverage on (from the oldest session's day the first time), so the markers are contiguous. A compaction
 * cut short (deadline, crash) leaves the day without its marker: the next run does it again from scratch.
 *
 * COVERAGE is the midnight after the latest marker. The usage class deletes the rollup's totals but never its markers
 * (retention/targets.ts), so the coverage only moves forward and the compactor never starts over at a day it already
 * did. Retention deletes a session only before the coverage (the
 * interlock of retention/rollupCoverage.ts, with the settle margin of retention/builtinRollups.ts); the dashboards
 * read the rollup only before it (services/tracing/tracingHistory.ts). The compactor runs before each retention
 * sweep and purge, under the tenant's retention lock (retention/scheduler.ts).
 *
 * WHAT A DAY HOLDS. The state of its sessions when it was compacted: a session that changes later (a late event, a
 * paused run answered days after) keeps its compacted figures in the rollup. Rows per kind:
 *   - 'session': per (project, start day, agent, version, model, source, status, flow-owned): sessions, events,
 *     tokens, durations (sum, count, histogram over entity_metrics' latency buckets), error counts, latest activity;
 *   - 'model' / 'tool': the same counters for the sessions that used a model / tool (`key`);
 *   - 'day': the marker.
 * The start day is the UTC day of `startedAt`, else `createdAt` (the dashboards' day); it can differ from the
 * compaction day for a session reported late.
 */

import { createLogger } from '@/lib/core/logger';
import {
  AGENT_TRACING_DAILY_COUNTERS,
  ENTITY_LATENCY_BUCKET_FIELDS,
  type AgentTracingDailyCounters,
  type AgentTracingDailyKind,
  type AgentTracingSessionRollupFields,
  type DatabaseProvider,
  type IAgentTracingDailyRow,
} from '@/lib/database';
import { bucketIndex } from '@/lib/services/entityMetrics/latencyHistogram';

const log = createLogger('tracing-daily-rollup');

const DAY_MS = 86_400_000;
/** A day is compacted this long after its end (the finalizer abandons stale sessions within 24 h). */
export const TRACING_ROLLUP_SETTLE_MS = DAY_MS;
/** Days one run compacts at most (the first run of a tenant with a long history continues at the next sweep). */
const MAX_DAYS_PER_RUN = 31;

export function utcDayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function floorUtcDay(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function timeOf(value: unknown): number | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'string' && value) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/** Same rule as agentTracing.isFlowOwnedTrace: a hidden agent a flow owns. */
function isFlowOwned(metadata: unknown): boolean {
  return Boolean(metadata && typeof metadata === 'object' && (metadata as Record<string, unknown>).flowOwned === 'true');
}

/** The distinct non-empty names of a session's model / tool list (the dashboards skip non-strings and ''). */
function names(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter((item): item is string => typeof item === 'string' && item !== ''))];
}

function emptyCounters(): AgentTracingDailyCounters {
  return Object.fromEntries(AGENT_TRACING_DAILY_COUNTERS.map((counter) => [counter, 0])) as AgentTracingDailyCounters;
}

/** The counters one session adds to every row it belongs to. */
export function sessionCounters(session: AgentTracingSessionRollupFields): AgentTracingDailyCounters {
  const counters = emptyCounters();
  counters.sessions = 1;
  counters.events = count(session.totalEvents);
  counters.inputTokens = count(session.totalInputTokens);
  counters.outputTokens = count(session.totalOutputTokens);
  counters.cachedInputTokens = count(session.totalCachedInputTokens);
  counters.reasoningTokens = count(session.totalReasoningTokens);
  counters.errorEvents = count(session.errorEvents);
  counters.toolErrors = count(session.toolErrors);
  counters.aiErrors = count(session.aiErrors);
  counters.truncatedEvents = count(session.truncatedEvents);
  const duration = session.durationMs;
  if (typeof duration === 'number' && Number.isFinite(duration)) {
    counters.durationMsSum = duration;
    counters.durationCount = 1;
    if (duration >= 0) counters[ENTITY_LATENCY_BUCKET_FIELDS[bucketIndex(duration)]] = 1;
  }
  return counters;
}

interface Group {
  row: IAgentTracingDailyRow;
}

/** Sums one compaction day's sessions into its rollup rows. */
export class TracingDayAccumulator {
  private readonly groups = new Map<string, Group>();
  private readonly dayDate: Date;

  constructor(private readonly tenantId: string, readonly day: string) {
    this.dayDate = new Date(`${day}T00:00:00.000Z`);
  }

  add(session: AgentTracingSessionRollupFields): void {
    const created = timeOf(session.createdAt);
    const activity = timeOf(session.startedAt) ?? created;
    if (activity === null) return;
    const counters = sessionCounters(session);
    const dims = {
      projectId: text(session.projectId),
      startDay: utcDayOf(activity),
      agentName: text(session.agentName),
      agentVersion: text(session.agentVersion),
      agentModel: text(session.agentModel),
      source: text(session.source),
      status: text(session.status),
      flowOwned: isFlowOwned(session.metadata),
    };
    this.addTo('session', '', dims, counters, activity);
    for (const model of names(session.modelsUsed)) this.addTo('model', model, dims, counters, activity);
    for (const tool of names(session.toolsUsed)) this.addTo('tool', tool, dims, counters, activity);
  }

  private addTo(
    kind: AgentTracingDailyKind,
    key: string,
    dims: Omit<IAgentTracingDailyRow, keyof AgentTracingDailyCounters | 'tenantId' | 'kind' | 'day' | 'dayDate' | 'key' | 'lastActivityMs' | 'compactedAtMs' | '_id'>,
    counters: AgentTracingDailyCounters,
    activityMs: number,
  ): void {
    const id = JSON.stringify([kind, key, dims.projectId, dims.startDay, dims.agentName, dims.agentVersion,
      dims.agentModel, dims.source, dims.status, dims.flowOwned]);
    let group = this.groups.get(id);
    if (!group) {
      group = {
        row: {
          tenantId: this.tenantId,
          kind,
          day: this.day,
          dayDate: this.dayDate,
          ...dims,
          key,
          ...emptyCounters(),
          lastActivityMs: 0,
          compactedAtMs: 0,
        },
      };
      this.groups.set(id, group);
    }
    for (const counter of AGENT_TRACING_DAILY_COUNTERS) group.row[counter] += counters[counter];
    if (activityMs > group.row.lastActivityMs) group.row.lastActivityMs = activityMs;
  }

  /** The day's rows, its 'day' marker last. */
  rows(compactedAtMs: number): IAgentTracingDailyRow[] {
    const rows = [...this.groups.values()].map(({ row }) => ({ ...row, compactedAtMs }));
    rows.push({
      tenantId: this.tenantId,
      kind: 'day',
      day: this.day,
      dayDate: this.dayDate,
      projectId: '',
      startDay: '',
      agentName: '',
      agentVersion: '',
      agentModel: '',
      source: '',
      status: '',
      key: '',
      flowOwned: false,
      ...emptyCounters(),
      lastActivityMs: 0,
      compactedAtMs,
    });
    return rows;
  }
}

/** Compacts one day (its sessions → its rows, replaced together, marker last). */
export async function compactTracingDay(db: DatabaseProvider, tenantId: string, dayStartMs: number, now: () => number = Date.now): Promise<number> {
  const day = utcDayOf(dayStartMs);
  const accumulator = new TracingDayAccumulator(tenantId, day);
  let sessions = 0;
  await db.forEachAgentTracingSessionCreated(
    { from: new Date(dayStartMs), to: new Date(dayStartMs + DAY_MS) },
    (batch) => {
      for (const session of batch) accumulator.add(session);
      sessions += batch.length;
    },
  );
  await db.replaceAgentTracingDailyDay(day, accumulator.rows(now()));
  return sessions;
}

export interface CompactionResult {
  /** Days compacted by this run. */
  days: string[];
  sessions: number;
  /** Coverage after the run (midnight after the latest compacted day); null when nothing is compacted. */
  coverage: Date | null;
  /** True when every settled day is compacted. */
  caughtUp: boolean;
}

/**
 * Compacts the settled days after the coverage, in order, until `deadline` (epoch ms) or `maxDays`. The caller holds
 * the tenant's retention lock, so one compactor runs per tenant.
 */
export async function compactTracingDaily(
  db: DatabaseProvider,
  options: { tenantId: string; now?: Date; deadline?: number; maxDays?: number },
): Promise<CompactionResult> {
  const now = options.now ?? new Date();
  const maxDays = options.maxDays ?? MAX_DAYS_PER_RUN;
  // The last day that may be compacted starts at or before this.
  const lastStart = floorUtcDay(now.getTime() - TRACING_ROLLUP_SETTLE_MS) - DAY_MS;

  let coverage = await db.getAgentTracingDailyCoverage();
  let next = coverage?.getTime() ?? null;
  if (next === null) {
    const earliest = await db.getEarliestAgentTracingSessionCreatedAt();
    if (!earliest) return { days: [], sessions: 0, coverage: null, caughtUp: true };
    next = floorUtcDay(earliest.getTime());
  }

  const days: string[] = [];
  let sessions = 0;
  while (next <= lastStart && days.length < maxDays) {
    if (options.deadline !== undefined && Date.now() >= options.deadline) break;
    sessions += await compactTracingDay(db, options.tenantId, next);
    days.push(utcDayOf(next));
    next += DAY_MS;
    coverage = new Date(next);
  }
  return { days, sessions, coverage, caughtUp: next > lastStart };
}

/** compactTracingDaily for the retention scheduler: a failure is logged, never thrown (coverage just stays). */
export async function compactTracingDailySafely(
  db: DatabaseProvider,
  options: { tenantId: string; tenantSlug?: string; now?: Date; deadline?: number },
): Promise<CompactionResult | null> {
  try {
    const result = await compactTracingDaily(db, options);
    if (result.days.length > 0) {
      log.info('Tracing days compacted', {
        tenant: options.tenantSlug,
        days: result.days.length,
        from: result.days[0],
        to: result.days[result.days.length - 1],
        sessions: result.sessions,
        caughtUp: result.caughtUp,
      });
    }
    return result;
  } catch (err) {
    log.warn('Tracing day compaction failed; trace deletes wait for the next run', {
      tenant: options.tenantSlug,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
