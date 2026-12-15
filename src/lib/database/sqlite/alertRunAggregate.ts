/**
 * SQLite: averages over the persisted `aggregate` JSON of completed runs, shared
 * by the analysis and evaluation alert queries. `table` and the field names are
 * constants of the callers (the field types are closed unions), never user input.
 */
import type Database from 'better-sqlite3';
import type { AlertAverage, AlertMetricWindow } from '../provider/alertMetrics';

const ERROR_RATE_EXPR = `COALESCE(
  json_extract(aggregate, '$.errorRate'),
  CASE WHEN COALESCE(json_extract(aggregate, '$.total'), 0) > 0
    THEN 1.0 * COALESCE(json_extract(aggregate, '$.failed'), 0) / json_extract(aggregate, '$.total')
  END)`;

export function sqliteRunAggregateAverage(
  db: Database.Database,
  table: string,
  field: string,
  window: AlertMetricWindow,
): AlertAverage {
  const clauses = ['tenantId = @tenantId', 'createdAt >= @from', 'createdAt <= @to', "status = 'completed'"];
  const params: Record<string, unknown> = {
    tenantId: window.tenantId,
    from: window.from.toISOString(),
    to: window.to.toISOString(),
  };
  if (window.projectId) { clauses.push('projectId = @projectId'); params.projectId = window.projectId; }
  const expr = field === 'errorRate' && table === 'evaluation_runs'
    ? ERROR_RATE_EXPR
    : `json_extract(aggregate, '$.${field}')`;
  const row = db.prepare(
    `SELECT AVG(${expr}) AS avgVal, COUNT(${expr}) AS cnt FROM ${table} WHERE ${clauses.join(' AND ')}`,
  ).get(params) as { avgVal: number | null; cnt: number } | undefined;
  return { avg: row?.avgVal ?? null, count: row?.cnt ?? 0 };
}
