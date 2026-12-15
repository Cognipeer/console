/**
 * Agent tracing reports over days whose sessions retention has deleted.
 *
 * Retention deletes agent_tracing_sessions by `createdAt` (trace class). Before
 * it may delete a day, the compactor (tracingDailyRollup.ts) has counted every
 * session created that UTC day into agent_tracing_daily (retention holds the
 * deletes until then: builtinRollups.ts). A reader splits the sessions at a
 * LINE, by `createdAt`:
 *   - the sessions created from the line on are read raw, as before;
 *   - the ones created before it come from the rollup's days before the line's
 *     day (a row's `day` is its sessions' created day), so each session is
 *     counted once, wherever the line is.
 * The line is the earlier of the rollup's coverage (the midnight after its
 * latest compacted day) and the trace class's history line (retentionHistory-
 * Line: the first UTC midnight at least 6 h after the latest cut-off: policy,
 * manual purge, or how far the class was already deleted, deletionMarks.ts).
 * Before both, every raw session is still there and compacted.
 * No compacted day yet: raw only. Otherwise both parts take the range (by
 * activity time, below), whichever side of the line it is on: the split is by
 * creation, so a session created before the line that started in a range after
 * it is still counted, from the rollup.
 *
 * What the rollup cannot answer the same way:
 *   - it has no per-session time, so its rows are filtered by the UTC day the
 *     session started (`startDay`, `startedAt` else `createdAt`): a range that
 *     starts or ends mid-day counts that whole day for the rolled part;
 *   - it has no session list: recent sessions, the latest session's status and
 *     the insights come from the raw sessions only;
 *   - a session that changes after its day was compacted (a day is compacted
 *     a day after it ends, plus a day to settle) keeps its compacted figures;
 *   - a session without a `startedAt` is placed by its `createdAt`, as the
 *     SQLite and PostgreSQL readers do; MongoDB's raw readers filter a range by
 *     `startedAt` alone, so there such a session is left out of a ranged raw
 *     read but not of the rollup's (the ingest always sets `startedAt`).
 */
import type { AgentTracingDailyQuery, DatabaseProvider, IAgentTracingDailyGroup } from '@/lib/database';
import type { IAgentTracingAgentAggregate, IAgentTracingDashboardAggregate } from '@/lib/database/provider/types.base';
import { retentionHistoryLine } from '@/lib/retention/historyLine';

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const average = (sum: number, count: number) => (count > 0 ? Math.round(sum / count) : 0);
const orUnknown = (value?: string) => value || 'unknown';

/** Where one read splits its sessions between the raw rows and the rollup. */
export interface TracingHistorySplit {
  /** Sessions created from this instant (a UTC midnight) on are read raw. */
  line: Date;
  /** The rollup query bounds: its days before the line's day, its start days in the range. */
  rollup: Pick<AgentTracingDailyQuery, 'projectId' | 'beforeDay' | 'startFromDay' | 'startToDay'>;
}

/**
 * The split of a read over [from, to] (activity time, either end open), or
 * null when it reads the raw sessions only (nothing compacted, or a range the
 * raw path rejects).
 */
export async function resolveTracingHistorySplit(
  db: DatabaseProvider,
  tenantDbName: string,
  projectId: string | undefined,
  range: { from?: string; to?: string },
  now: Date = new Date(),
): Promise<TracingHistorySplit | null> {
  const fromMs = range.from ? Date.parse(range.from) : Number.NaN;
  const toMs = range.to ? Date.parse(range.to) : Number.NaN;
  // An unparsable or inverted range is the raw path's to answer, as before.
  if ((range.from && !Number.isFinite(fromMs)) || (range.to && !Number.isFinite(toMs))) return null;
  if (Number.isFinite(fromMs) && Number.isFinite(toMs) && fromMs > toMs) return null;
  const coverage = await db.getAgentTracingDailyCoverage();
  if (!coverage) return null;
  const policyLine = await retentionHistoryLine(db, tenantDbName, 'trace', projectId, now);
  const lineMs = Math.min(coverage.getTime(), policyLine.getTime());
  if (!Number.isFinite(lineMs)) return null;
  // No raw-only shortcut for a range that starts after the line: the line splits by `createdAt`, the range is of
  // `startedAt`. A session created before the line can have started in the range (its start reported late, or a
  // producer clock ahead); its raw row may be gone, and its start day is in the rollup.
  return {
    line: new Date(lineMs),
    rollup: {
      ...(projectId ? { projectId } : {}),
      beforeDay: dayOf(lineMs),
      ...(Number.isFinite(fromMs) ? { startFromDay: dayOf(fromMs) } : {}),
      ...(Number.isFinite(toMs) ? { startToDay: dayOf(toMs) } : {}),
    },
  };
}

const tokensOf = (g: IAgentTracingDailyGroup) => g.inputTokens + g.outputTokens;

/** Adds rollup groups into a list keyed by `keyOf`, creating entries with `create`. */
function mergeInto<T>(
  list: T[],
  groups: IAgentTracingDailyGroup[],
  keyOfItem: (item: T) => string,
  keyOfGroup: (group: IAgentTracingDailyGroup) => string,
  create: (key: string) => T,
  add: (item: T, group: IAgentTracingDailyGroup) => void,
): T[] {
  const byKey = new Map(list.map((item) => [keyOfItem(item), { ...item }]));
  for (const group of groups) {
    const key = keyOfGroup(group);
    let item = byKey.get(key);
    if (!item) {
      item = create(key);
      byKey.set(key, item);
    }
    add(item, group);
  }
  return [...byKey.values()];
}

interface TotalsLike {
  sessionsCount: number;
  totalEvents: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCachedInputTokens: number;
  totalTokens: number;
  totalDurationMs: number;
  averageInputTokensPerSession: number;
  averageOutputTokensPerSession: number;
  averageCachedInputTokensPerSession: number;
  averageTokensPerSession: number;
  averageDurationMs: number;
}

/** Raw totals plus the rollup's (missing durations count 0, as the raw sums do). */
export function mergeTotals<T extends TotalsLike>(raw: T, group: IAgentTracingDailyGroup | undefined): T {
  if (!group) return raw;
  const sessionsCount = raw.sessionsCount + group.sessions;
  const totalInputTokens = raw.totalInputTokens + group.inputTokens;
  const totalOutputTokens = raw.totalOutputTokens + group.outputTokens;
  const totalCachedInputTokens = raw.totalCachedInputTokens + group.cachedInputTokens;
  const totalTokens = raw.totalTokens + tokensOf(group);
  const totalDurationMs = raw.totalDurationMs + group.durationMsSum;
  return {
    ...raw,
    sessionsCount,
    totalEvents: raw.totalEvents + group.events,
    totalInputTokens,
    totalOutputTokens,
    totalCachedInputTokens,
    totalTokens,
    totalDurationMs,
    averageInputTokensPerSession: average(totalInputTokens, sessionsCount),
    averageOutputTokensPerSession: average(totalOutputTokens, sessionsCount),
    averageCachedInputTokensPerSession: average(totalCachedInputTokens, sessionsCount),
    averageTokensPerSession: average(totalTokens, sessionsCount),
    averageDurationMs: average(totalDurationMs, sessionsCount),
  };
}

/** Status counts, most first. */
export function mergeStatuses(raw: Array<{ status: string; count: number }>, groups: IAgentTracingDailyGroup[]) {
  return mergeInto(raw, groups, (s) => s.status, (g) => orUnknown(g.status), (status) => ({ status, count: 0 }),
    (s, g) => { s.count += g.sessions; })
    .sort((a, b) => b.count - a.count);
}

/** Sessions per model (or per any `key`), most first. */
export function mergeModels(raw: Array<{ model: string; sessionsCount: number }>, groups: IAgentTracingDailyGroup[]) {
  return mergeInto(raw, groups, (m) => m.model, (g) => g.key ?? '', (model) => ({ model, sessionsCount: 0 }),
    (m, g) => { m.sessionsCount += g.sessions; })
    .sort((a, b) => b.sessionsCount - a.sessionsCount);
}

type ToolItem = { toolName: string; totalCalls: number; errorCalls: number; successCalls: number; errorRate: number };

/**
 * Tool usage: a "call" is a session that used the tool, an error one whose
 * session ended in error (the raw readers' own definition). `groups` are tool
 * rows grouped by key and status.
 */
export function mergeTools(raw: ToolItem[], groups: IAgentTracingDailyGroup[]) {
  const items = mergeInto(raw, groups, (t) => t.toolName, (g) => g.key ?? '',
    (toolName) => ({ toolName, totalCalls: 0, errorCalls: 0, successCalls: 0, errorRate: 0 }),
    (t, g) => {
      t.totalCalls += g.sessions;
      if (g.status === 'error') t.errorCalls += g.sessions;
      else t.successCalls += g.sessions;
    })
    .map((t) => ({ ...t, errorRate: t.totalCalls > 0 ? t.errorCalls / t.totalCalls : 0 }))
    .sort((a, b) => b.totalCalls - a.totalCalls);
  const totals = {
    totalCalls: items.reduce((n, t) => n + t.totalCalls, 0),
    errorCalls: items.reduce((n, t) => n + t.errorCalls, 0),
    successCalls: items.reduce((n, t) => n + t.successCalls, 0),
    errorRate: 0,
  };
  totals.errorRate = totals.totalCalls > 0 ? totals.errorCalls / totals.totalCalls : 0;
  return { totals, items };
}

type DailyItem = {
  date: string;
  sessionsCount: number;
  totalEvents: number;
  totalTokens: number;
  averageDurationMs: number;
  totalDurationMs?: number;
};

/** The daily series by UTC start day, oldest first, the last `keep` days. */
export function mergeDaily(raw: DailyItem[], groups: IAgentTracingDailyGroup[], keep = 30): DailyItem[] {
  const withTotals = raw.map((d) => ({ ...d, totalDurationMs: d.totalDurationMs ?? d.averageDurationMs * d.sessionsCount }));
  return mergeInto(withTotals, groups, (d) => d.date, (g) => g.startDay ?? '',
    (date) => ({ date, sessionsCount: 0, totalEvents: 0, totalTokens: 0, averageDurationMs: 0, totalDurationMs: 0 }),
    (d, g) => {
      d.sessionsCount += g.sessions;
      d.totalEvents += g.events;
      d.totalTokens += tokensOf(g);
      d.totalDurationMs = (d.totalDurationMs ?? 0) + g.durationMsSum;
    })
    .map((d) => ({ ...d, averageDurationMs: average(d.totalDurationMs ?? 0, d.sessionsCount) }))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-keep);
}

/** Per-agent figures (`groups` grouped by agent name). */
export function mergeAgents(raw: IAgentTracingAgentAggregate[], groups: IAgentTracingDailyGroup[]): IAgentTracingAgentAggregate[] {
  const withTotals = raw.map((a) => ({ ...a, totalDurationMs: a.totalDurationMs ?? a.averageDurationMs * a.sessionsCount }));
  return mergeInto<IAgentTracingAgentAggregate>(withTotals, groups, (a) => a.name, (g) => orUnknown(g.agentName),
    (name): IAgentTracingAgentAggregate => ({
      name, label: name, latestSessionAt: undefined, latestStatus: undefined, sessionsCount: 0, totalEvents: 0,
      totalInputTokens: 0, totalOutputTokens: 0, totalCachedInputTokens: 0, totalTokens: 0, totalDurationMs: 0,
      averageInputTokensPerSession: 0, averageOutputTokensPerSession: 0, averageCachedInputTokensPerSession: 0,
      averageTokensPerSession: 0, averageDurationMs: 0,
    }),
    (a, g) => {
      a.sessionsCount += g.sessions;
      a.totalEvents += g.events;
      a.totalInputTokens += g.inputTokens;
      a.totalOutputTokens += g.outputTokens;
      a.totalCachedInputTokens += g.cachedInputTokens;
      a.totalTokens += tokensOf(g);
      a.totalDurationMs = (a.totalDurationMs ?? 0) + g.durationMsSum;
      if (g.lastActivityMs > 0 && (!a.latestSessionAt || g.lastActivityMs > new Date(a.latestSessionAt).getTime())) {
        a.latestSessionAt = new Date(g.lastActivityMs);
      }
    })
    .map((a) => ({
      ...a,
      averageInputTokensPerSession: average(a.totalInputTokens, a.sessionsCount),
      averageOutputTokensPerSession: average(a.totalOutputTokens, a.sessionsCount),
      averageCachedInputTokensPerSession: average(a.totalCachedInputTokens, a.sessionsCount),
      averageTokensPerSession: average(a.totalTokens, a.sessionsCount),
      averageDurationMs: average(a.totalDurationMs ?? 0, a.sessionsCount),
    }));
}

/** Sessions per agent name, most first (a model's agents). */
export function mergeAgentNames(raw: Array<{ name: string; sessionsCount: number }>, groups: IAgentTracingDailyGroup[]) {
  return mergeInto(raw, groups, (a) => a.name, (g) => orUnknown(g.agentName), (name) => ({ name, sessionsCount: 0 }),
    (a, g) => { a.sessionsCount += g.sessions; })
    .sort((a, b) => b.sessionsCount - a.sessionsCount);
}

/** Sessions per agent version (null: none), most first. */
export function mergeVersions(raw: Array<{ version: string | null; sessionsCount: number }>, groups: IAgentTracingDailyGroup[]) {
  return mergeInto(raw, groups, (v) => v.version ?? '', (g) => g.agentVersion ?? '',
    (version) => ({ version: version || null, sessionsCount: 0 }),
    (v, g) => { v.sessionsCount += g.sessions; })
    .sort((a, b) => b.sessionsCount - a.sessionsCount);
}

/** The group with the latest activity (its status and version are the latest session's, as far as the rollup knows). */
export function latestGroup(groups: IAgentTracingDailyGroup[]): IAgentTracingDailyGroup | undefined {
  return groups.reduce<IAgentTracingDailyGroup | undefined>(
    (best, g) => (g.lastActivityMs > 0 && (!best || g.lastActivityMs > best.lastActivityMs) ? g : best),
    undefined,
  );
}

/** One agent's overview, rollup part. */
export async function readAgentRollup(db: DatabaseProvider, split: TracingHistorySplit, agentName: string) {
  const q = (kind: AgentTracingDailyQuery['kind'], groupBy: AgentTracingDailyQuery['groupBy']) =>
    db.aggregateAgentTracingDaily({ ...split.rollup, agentName, kind, groupBy });
  const [totals, statuses, versions, daily, models, tools, latest] = await Promise.all([
    q('session', []), q('session', ['status']), q('session', ['agentVersion']), q('session', ['startDay']),
    q('model', ['key']), q('tool', ['key', 'status']), q('session', ['status', 'agentVersion']),
  ]);
  return {
    totals: totals[0],
    statuses,
    versions,
    daily,
    models,
    tools,
    /** Newest first: the versions the rollup saw, and its latest session's status and version. */
    byActivity: latest.slice().sort((a, b) => b.lastActivityMs - a.lastActivityMs),
  };
}

/** One model's overview (the sessions that used it), rollup part. */
export async function readModelRollup(db: DatabaseProvider, split: TracingHistorySplit, model: string) {
  const q = (groupBy: AgentTracingDailyQuery['groupBy']) =>
    db.aggregateAgentTracingDaily({ ...split.rollup, key: model, kind: 'model', groupBy });
  const [totals, statuses, agents] = await Promise.all([q([]), q(['status']), q(['agentName'])]);
  return { totals: totals[0], statuses, agents, latest: latestGroup(statuses) };
}

/** The agent directory's rollup part: per agent and status, flow-owned sessions left out. */
export async function readAgentDirectoryRollup(db: DatabaseProvider, split: TracingHistorySplit) {
  return db.aggregateAgentTracingDaily({ ...split.rollup, kind: 'session', excludeFlowOwned: true, groupBy: ['agentName', 'status'] });
}

/** The dashboard's rollup part: one query per figure, over the same days. */
export async function readDashboardRollup(db: DatabaseProvider, split: TracingHistorySplit) {
  const q = (kind: AgentTracingDailyQuery['kind'], groupBy: AgentTracingDailyQuery['groupBy']) =>
    db.aggregateAgentTracingDaily({ ...split.rollup, kind, groupBy });
  const [totals, statuses, agents, daily, models, tools] = await Promise.all([
    q('session', []), q('session', ['status']), q('session', ['agentName']), q('session', ['startDay']),
    q('model', ['key']), q('tool', ['key', 'status']),
  ]);
  return { totals: totals[0], statuses, agents, daily, models, tools };
}

/** The raw dashboard (sessions from the line on) plus the rollup's days before it. */
export function mergeDashboard(
  raw: IAgentTracingDashboardAggregate,
  part: Awaited<ReturnType<typeof readDashboardRollup>>,
  split: TracingHistorySplit,
): IAgentTracingDashboardAggregate {
  const agents = mergeAgents(raw.analytics.agents ?? [], part.agents);
  return {
    ...raw,
    recentAgents: agents
      .slice()
      .sort((a, b) => (b.latestSessionAt ? new Date(b.latestSessionAt).getTime() : 0) - (a.latestSessionAt ? new Date(a.latestSessionAt).getTime() : 0))
      .slice(0, 20),
    recentAgentsTotal: agents.length,
    analytics: {
      ...raw.analytics,
      totals: mergeTotals(raw.analytics.totals, part.totals),
      tools: mergeTools(raw.analytics.tools.items, part.tools),
      statuses: mergeStatuses(raw.analytics.statuses, part.statuses),
      models: mergeModels(raw.analytics.models, part.models),
      agents: agents
        .slice()
        .sort((a, b) => b.totalTokens - a.totalTokens || b.sessionsCount - a.sessionsCount || a.name.localeCompare(b.name)),
      daily: mergeDaily(raw.analytics.daily, part.daily),
    },
    rolledUpBefore: split.rollup.beforeDay,
  };
}
