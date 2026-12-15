/**
 * SQL of the daily tracing rollup (`agent_tracing_daily`) shared by the SQLite and Postgres providers (the Postgres
 * dialect translates these SQLite statements). See services/tracing/tracingDailyRollup.ts for what the rows hold.
 */

import {
  AGENT_TRACING_DAILY_COUNTERS,
  AGENT_TRACING_DAILY_DIMS,
  type AgentTracingDailyGroupField,
  type AgentTracingDailyQuery,
  type AgentTracingSessionRollupFields,
  type IAgentTracingDailyGroup,
  type IAgentTracingDailyRow,
} from './types.base';

export const AGENT_TRACING_DAILY_TABLE = 'agent_tracing_daily';

const ROW_COLUMNS = [
  'id', 'tenantId', 'kind', 'day', 'dayDate',
  ...AGENT_TRACING_DAILY_DIMS,
  'flowOwned',
  ...AGENT_TRACING_DAILY_COUNTERS,
  'lastActivityMs', 'compactedAtMs',
] as const;

export const AGENT_TRACING_DAILY_INSERT_SQL = `
  INSERT INTO ${AGENT_TRACING_DAILY_TABLE} (${ROW_COLUMNS.join(', ')})
  VALUES (${ROW_COLUMNS.map((column) => `@${column}`).join(', ')})
`;

export const AGENT_TRACING_DAILY_DELETE_DAY_SQL = `DELETE FROM ${AGENT_TRACING_DAILY_TABLE} WHERE day = @day`;

/** The parameters of one row for AGENT_TRACING_DAILY_INSERT_SQL. */
export function agentTracingDailyParams(row: IAgentTracingDailyRow, id: string): Record<string, unknown> {
  const params: Record<string, unknown> = {
    id,
    tenantId: row.tenantId,
    kind: row.kind,
    day: row.day,
    dayDate: row.dayDate.toISOString(),
    flowOwned: row.flowOwned ? 1 : 0,
    lastActivityMs: row.lastActivityMs,
    compactedAtMs: row.compactedAtMs,
  };
  for (const dim of AGENT_TRACING_DAILY_DIMS) params[dim] = row[dim] ?? '';
  for (const counter of AGENT_TRACING_DAILY_COUNTERS) params[counter] = row[counter] ?? 0;
  return params;
}

/** The latest compacted day's marker; `settledBeforeMs` leaves out the markers written after it. */
export function agentTracingDailyCoverageSql(settledBeforeMs?: number): { sql: string; params: Record<string, unknown> } {
  const settled = settledBeforeMs !== undefined;
  return {
    sql: `SELECT MAX(day) AS day FROM ${AGENT_TRACING_DAILY_TABLE} WHERE kind = 'day'`
      + (settled ? ' AND compactedAtMs <= @settledBeforeMs' : ''),
    params: settled ? { settledBeforeMs } : {},
  };
}

/** The midnight after a 'YYYY-MM-DD' day; null for anything else. */
export function dayAfter(day: unknown): Date | null {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const midnight = Date.parse(`${day}T00:00:00.000Z`);
  return Number.isFinite(midnight) ? new Date(midnight + 86_400_000) : null;
}

const GROUP_FIELDS: readonly AgentTracingDailyGroupField[] = [
  'startDay', 'agentName', 'agentVersion', 'agentModel', 'source', 'status', 'key', 'flowOwned',
];

/** The group fields of a query, whitelisted and without repeats. */
export function agentTracingDailyGroupFields(query: AgentTracingDailyQuery): AgentTracingDailyGroupField[] {
  return GROUP_FIELDS.filter((field) => query.groupBy.includes(field));
}

/** SELECT … GROUP BY of a rollup query (sums of every counter, the latest activity). */
export function agentTracingDailyAggregateSql(query: AgentTracingDailyQuery): { sql: string; params: Record<string, unknown> } {
  const groupBy = agentTracingDailyGroupFields(query);
  const clauses = ['kind = @kind', 'day < @beforeDay'];
  const params: Record<string, unknown> = { kind: query.kind, beforeDay: query.beforeDay };
  if (query.projectId !== undefined) {
    clauses.push('projectId = @projectId');
    params.projectId = query.projectId;
  }
  if (query.startFromDay) {
    clauses.push('startDay >= @startFromDay');
    params.startFromDay = query.startFromDay;
  }
  if (query.startToDay) {
    clauses.push('startDay <= @startToDay');
    params.startToDay = query.startToDay;
  }
  if (query.agentName !== undefined) {
    clauses.push('agentName = @agentName');
    params.agentName = query.agentName;
  }
  if (query.key !== undefined) {
    clauses.push('key = @key');
    params.key = query.key;
  }
  if (query.excludeFlowOwned) clauses.push('flowOwned = 0');

  const select = [
    ...groupBy,
    ...AGENT_TRACING_DAILY_COUNTERS.map((counter) => `SUM(${counter}) AS ${counter}`),
    'MAX(lastActivityMs) AS lastActivityMs',
  ];
  return {
    sql: `SELECT ${select.join(', ')} FROM ${AGENT_TRACING_DAILY_TABLE} WHERE ${clauses.join(' AND ')}`
      + (groupBy.length > 0 ? ` GROUP BY ${groupBy.join(', ')}` : ''),
    params,
  };
}

function num(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** A result row of agentTracingDailyAggregateSql; null for the empty group an ungrouped query returns. */
export function toAgentTracingDailyGroup(
  row: Record<string, unknown>,
  groupBy: readonly AgentTracingDailyGroupField[],
): IAgentTracingDailyGroup | null {
  const counters = Object.fromEntries(AGENT_TRACING_DAILY_COUNTERS.map((counter) => [counter, num(row[counter])]));
  if (num(row.sessions) <= 0) return null;
  const group: IAgentTracingDailyGroup = {
    ...(counters as Record<(typeof AGENT_TRACING_DAILY_COUNTERS)[number], number>),
    lastActivityMs: num(row.lastActivityMs),
  };
  for (const field of groupBy) {
    if (field === 'flowOwned') group.flowOwned = row.flowOwned === true || num(row.flowOwned) === 1;
    else group[field] = row[field] == null ? '' : String(row[field]);
  }
  return group;
}

/** Columns the compactor reads from a session row, in keyset order (createdAt, id). */
export const AGENT_TRACING_ROLLUP_SESSION_SQL = (after: boolean) => `
  SELECT id, CAST(createdAt AS TEXT) AS cursorAt, sessionId, projectId, agentName, agentVersion, agentModel, source,
    status, metadata, startedAt, createdAt, durationMs, modelsUsed, toolsUsed, totalEvents, totalInputTokens,
    totalOutputTokens, totalCachedInputTokens, totalReasoningTokens, errorEvents, toolErrors, aiErrors,
    truncatedEvents
  FROM agent_tracing_sessions
  WHERE createdAt >= @from AND createdAt < @to
  ${after ? 'AND (createdAt > @afterAt OR (createdAt = @afterAt AND id > @afterId))' : ''}
  ORDER BY createdAt, id
  LIMIT @limit
`;

function parsed(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function stringList(value: unknown): string[] | undefined {
  const list = parsed(value);
  return Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function optionalDate(value: unknown): Date | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function optionalText(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

/** A session row of AGENT_TRACING_ROLLUP_SESSION_SQL as the compactor reads it. */
export function toRollupSession(row: Record<string, unknown>): AgentTracingSessionRollupFields {
  const metadata = parsed(row.metadata);
  return {
    sessionId: String(row.sessionId ?? ''),
    projectId: optionalText(row.projectId),
    agentName: optionalText(row.agentName),
    agentVersion: optionalText(row.agentVersion),
    agentModel: optionalText(row.agentModel),
    source: optionalText(row.source) as AgentTracingSessionRollupFields['source'],
    status: optionalText(row.status),
    metadata: metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      ? metadata as Record<string, string>
      : undefined,
    startedAt: optionalDate(row.startedAt),
    createdAt: optionalDate(row.createdAt),
    durationMs: optionalNumber(row.durationMs),
    modelsUsed: stringList(row.modelsUsed),
    toolsUsed: stringList(row.toolsUsed),
    totalEvents: optionalNumber(row.totalEvents),
    totalInputTokens: optionalNumber(row.totalInputTokens),
    totalOutputTokens: optionalNumber(row.totalOutputTokens),
    totalCachedInputTokens: optionalNumber(row.totalCachedInputTokens),
    totalReasoningTokens: optionalNumber(row.totalReasoningTokens),
    errorEvents: optionalNumber(row.errorEvents),
    toolErrors: optionalNumber(row.toolErrors),
    aiErrors: optionalNumber(row.aiErrors),
    truncatedEvents: optionalNumber(row.truncatedEvents),
  };
}

/** Sessions read per page by the compactor. */
export const AGENT_TRACING_ROLLUP_PAGE = 1000;
