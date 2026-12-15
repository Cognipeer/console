/**
 * The thread list of the SQL providers (SQLite, and Postgres through its dialect), read from the sessions the way the
 * MongoDB provider lists its thread rollup (mongodb/tracing.mixin.ts `listAgentTracingThreads`): one entry per
 * threadId, with the same fields, filters and order.
 *
 * - Fields: threadId, sessionsCount, agents, statuses, latestStatus, startedAt (earliest session start), endedAt
 *   (latest session end), totalEvents, totalInputTokens, totalOutputTokens, totalDurationMs, modelsUsed.
 * - latestStatus: the status of the thread's newest session (startedAt, then createdAt, then insertion order); when
 *   that one has none, the newest status a session of the thread has; 'unknown' without any.
 * - Filters: `threadId` and `agentName` match a part of the value, ignoring the case of ASCII letters (MongoDB: an
 *   escaped case-insensitive regex); `status` is the thread's latestStatus; `from` / `to` bound the thread's
 *   startedAt; `metadataKey` / `metadataValue` keep the threads that have a session with that metadata value.
 * - Order: newest thread first (startedAt descending, threads without a start last), then threadId.
 * - `limit` 0 lists every thread (MongoDB's `.limit(0)`).
 */
import { clampSkip, sqlLimit, sqlLimitOffset } from './paging';

const METADATA_KEY = /^[a-zA-Z0-9_]{1,40}$/;

/** A LIKE "contains" pattern for the text (%, _ and \ escaped; the clause names '\' as the escape character). */
function containsPattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, '\\$&')}%`;
}

const trimmedText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export interface TracingThreadsSql {
  /** The page: one row per thread with its counters, latestStatus and `matchedThreads` (the count of every match). */
  pageSql: string;
  /** The number of matching threads, for a page that came back empty past the first row. */
  countSql: string;
  /** The thread's sessions in start order, for its agents, statuses and models: `@t0…` are the page's threadIds. */
  listsSql: (threadCount: number) => string;
  params: Record<string, unknown>;
  /** The page's offset (a page empty past the first row reads the total with `countSql`). */
  skip: number;
}

/** Threads whose session lists one statement reads (bounded bind parameters when the whole list is asked for). */
export const TRACING_THREAD_LIST_CHUNK = 500;

/** The statements of one thread-list read over `table` (agent_tracing_sessions). */
export function tracingThreadsSql(
  table: string,
  filters: Record<string, unknown> | undefined,
  projectId: string | undefined,
): TracingThreadsSql {
  const params: Record<string, unknown> = {};
  // Rows of the threads in scope. The threadId filter is on the group key, so it narrows the rows before grouping.
  const scope: string[] = ['threadId IS NOT NULL', "threadId != ''"];
  if (projectId) {
    scope.push('projectId = @projectId');
    params.projectId = projectId;
  }
  const threadId = trimmedText(filters?.threadId);
  if (threadId) {
    scope.push(`threadId LIKE @threadPattern ESCAPE '\\'`);
    params.threadPattern = containsPattern(threadId);
  }

  // Conditions on the whole thread (after grouping).
  const having: string[] = [];
  const agentName = trimmedText(filters?.agentName);
  if (agentName) {
    having.push(`MAX(CASE WHEN agentName LIKE @agentPattern ESCAPE '\\' THEN 1 ELSE 0 END) = 1`);
    params.agentPattern = containsPattern(agentName);
  }
  const metadataKey = trimmedText(filters?.metadataKey);
  const metadataValue = typeof filters?.metadataValue === 'string' ? filters.metadataValue : undefined;
  if (metadataKey && METADATA_KEY.test(metadataKey) && metadataValue !== undefined) {
    having.push('MAX(CASE WHEN json_extract(metadata, @metadataPath) = @metadataValue THEN 1 ELSE 0 END) = 1');
    params.metadataPath = `$.${metadataKey}`;
    params.metadataValue = metadataValue;
  }
  // A bound arrives as ISO text (the routes parse it once, see lib/utils/dateQueryParam.ts) or a Date.
  if (filters?.from) {
    having.push('MIN(startedAt) >= @from');
    params.from = new Date(filters.from as string | Date).toISOString();
  }
  if (filters?.to) {
    having.push('MIN(startedAt) <= @to');
    params.to = new Date(filters.to as string | Date).toISOString();
  }
  const status = trimmedText(filters?.status) ? String(filters?.status) : '';
  if (status) params.status = status;

  const where = scope.join(' AND ');
  const cte = `
    WITH threads AS (
      SELECT threadId,
             COUNT(*) AS sessionsCount,
             MIN(startedAt) AS startedAt,
             MAX(endedAt) AS endedAt,
             COALESCE(SUM(COALESCE(totalEvents, 0)), 0) AS totalEvents,
             COALESCE(SUM(COALESCE(totalInputTokens, 0)), 0) AS totalInputTokens,
             COALESCE(SUM(COALESCE(totalOutputTokens, 0)), 0) AS totalOutputTokens,
             COALESCE(SUM(COALESCE(durationMs, 0)), 0) AS totalDurationMs
        FROM ${table}
       WHERE ${where}
       GROUP BY threadId
       ${having.length > 0 ? `HAVING ${having.join(' AND ')}` : ''}
    ),
    latest AS (
      SELECT threadId, status FROM (
        SELECT threadId, TRIM(status) AS status,
               ROW_NUMBER() OVER (
                 PARTITION BY threadId ORDER BY startedAt DESC NULLS LAST, createdAt DESC, rowid DESC
               ) AS rn
          FROM ${table}
         WHERE ${where} AND status IS NOT NULL AND TRIM(status) != ''
      ) ranked
       WHERE rn = 1
    )`;
  const from = `
      FROM threads t
      LEFT JOIN latest l ON l.threadId = t.threadId
     ${status ? "WHERE COALESCE(l.status, 'unknown') = @status" : ''}`;

  const limit = sqlLimit(filters?.limit, 50);
  const skip = clampSkip(filters?.skip);
  return {
    pageSql: `${cte}
      SELECT t.threadId AS threadId, t.sessionsCount AS sessionsCount, t.startedAt AS startedAt, t.endedAt AS endedAt,
             t.totalEvents AS totalEvents, t.totalInputTokens AS totalInputTokens,
             t.totalOutputTokens AS totalOutputTokens, t.totalDurationMs AS totalDurationMs,
             COALESCE(l.status, 'unknown') AS latestStatus, COUNT(*) OVER () AS matchedThreads
      ${from}
      ORDER BY t.startedAt DESC NULLS LAST, t.threadId DESC${sqlLimitOffset(limit, skip)}`,
    countSql: `${cte}
      SELECT COUNT(*) AS cnt
      ${from}`,
    listsSql: (threadCount) => `
      SELECT threadId, agentName, status, modelsUsed
        FROM ${table}
       WHERE ${projectId ? 'projectId = @projectId AND ' : ''}threadId IN (${
         Array.from({ length: threadCount }, (_, i) => `@t${i}`).join(', ')
       })
       ORDER BY startedAt ASC NULLS FIRST, createdAt ASC, rowid ASC`,
    params,
    skip,
  };
}

/** The page's threadIds in chunks, each with the bind parameters of `listsSql(chunk.length)`. */
export function tracingThreadListChunks(
  threadIds: readonly string[],
  projectId: string | undefined,
): Array<{ count: number; params: Record<string, unknown> }> {
  const chunks: Array<{ count: number; params: Record<string, unknown> }> = [];
  for (let i = 0; i < threadIds.length; i += TRACING_THREAD_LIST_CHUNK) {
    const ids = threadIds.slice(i, i + TRACING_THREAD_LIST_CHUNK);
    chunks.push({
      count: ids.length,
      params: { ...(projectId ? { projectId } : {}), ...Object.fromEntries(ids.map((id, n) => [`t${n}`, id])) },
    });
  }
  return chunks;
}

/** Strings of a list (one level of nested lists flattened), trimmed, empty ones and repeats left out, in order. */
export function tracingStringList(values: readonly unknown[]): string[] {
  const out = new Set<string>();
  for (const value of values.flatMap((item) => (Array.isArray(item) ? item : [item]))) {
    if (typeof value !== 'string') continue;
    const text = value.trim();
    if (text) out.add(text);
  }
  return [...out];
}

/** One listed thread, in the shape MongoDB lists it. */
export type TracingThreadListItem = {
  threadId: string;
  sessionsCount: number;
  agents: string[];
  statuses: string[];
  latestStatus: string;
  startedAt: Date | null;
  endedAt: Date | null;
  totalEvents: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalDurationMs: number;
  modelsUsed: string[];
};

const count =(value: unknown): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/**
 * The listed threads from the page rows and the page's session rows (`listsSql`, in start order). `toDate` and
 * `parseList` are the provider's own readers of a stored date and of a stored JSON list.
 */
export function tracingThreadsFromRows(
  pageRows: ReadonlyArray<Record<string, unknown>>,
  sessionRows: ReadonlyArray<Record<string, unknown>>,
  toDate: (value: unknown) => Date | undefined,
  parseList: (value: unknown) => unknown[],
): TracingThreadListItem[] {
  const lists = new Map<string, { agents: unknown[]; statuses: unknown[]; models: unknown[] }>();
  for (const row of sessionRows) {
    const key = String(row.threadId);
    const entry = lists.get(key) ?? { agents: [], statuses: [], models: [] };
    entry.agents.push(row.agentName);
    entry.statuses.push(row.status);
    entry.models.push(parseList(row.modelsUsed));
    lists.set(key, entry);
  }
  return pageRows.map((row) => {
    const threadId = String(row.threadId);
    const entry = lists.get(threadId);
    return {
      threadId,
      sessionsCount: count(row.sessionsCount),
      agents: tracingStringList(entry?.agents ?? []),
      statuses: tracingStringList(entry?.statuses ?? []),
      latestStatus: typeof row.latestStatus === 'string' && row.latestStatus ? row.latestStatus : 'unknown',
      startedAt: toDate(row.startedAt) ?? null,
      endedAt: toDate(row.endedAt) ?? null,
      totalEvents: count(row.totalEvents),
      totalInputTokens: count(row.totalInputTokens),
      totalOutputTokens: count(row.totalOutputTokens),
      totalDurationMs: count(row.totalDurationMs),
      modelsUsed: tracingStringList(entry?.models ?? []),
    };
  });
}
