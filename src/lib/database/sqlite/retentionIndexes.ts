/**
 * Retention time indexes of the SQLite provider (R4): the retention engine's batches walk each target's time field
 * (`ORDER BY "<time>" LIMIT n`, ./retention.mixin), so every target needs an index that leads with it. A tenant
 * database is one tenant, so the index is on the time field alone (Postgres prefixes `_tenant`).
 *
 * Tenant migration 7 builds the ones of the tables in ./schema; tables that other migrations or modules create add
 * theirs where they are created (`createRetentionTimeIndexes`), since migration 7 runs before them on a new database.
 */
import type Database from 'better-sqlite3';

/** (table, time field) of the retention targets in ./schema that had no index leading with the time field. */
export const SQLITE_RETENTION_TIME_INDEXES: ReadonlyArray<readonly [table: string, column: string]> = [
  ['rag_query_logs', 'createdAt'],
  ['reranker_run_logs', 'createdAt'],
  ['websearch_run_logs', 'createdAt'],
  ['vector_query_logs', 'timestamp'],
  ['inference_server_metrics', 'createdAt'],
  ['gpu_fleet_events', 'createdAt'],
  ['sandbox_events', 'receivedAt'],
  ['agent_tracing_sessions', 'createdAt'],
  ['agent_tracing_events', 'createdAt'],
  ['browser_sessions', 'createdAt'],
  ['browser_session_events', 'createdAt'],
  ['realtime_sessions', 'createdAt'],
  ['crawl_results', 'createdAt'],
  ['browser_flow_runs', 'createdAt'],
  ['batch_job_items', 'createdAt'],
  ['batch_jobs', 'completedAt'],
  ['ocr_job_items', 'createdAt'],
  ['vector_migration_logs', 'createdAt'],
  ['rag_reindex_runs', 'createdAt'],
  ['sandbox_commands', 'issuedAt'],
  ['gpu_fleet_commands', 'issuedAt'],
  ['prescription_reports', 'createdAt'],
  ['alert_events', 'firedAt'],
  ['incidents', 'firedAt'],
  ['usage_daily', 'day'],
  ['config_audit_logs', 'createdAt'],
  ['agent_conversations', 'updatedAt'],
  ['memory_items', 'expiresAt'],
];

const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The index name of a table's retention time index (the same name as on Postgres). */
export function retentionIndexName(table: string): string {
  return `idx_${table}_retention`;
}

/**
 * Creates `idx_<table>_retention ON <table>("<column>")` for each pair whose table exists and has the column (a
 * database created by an older release may lack either). Idempotent.
 */
export function createRetentionTimeIndexes(
  db: Database.Database,
  indexes: ReadonlyArray<readonly [table: string, column: string]>,
): void {
  for (const [table, column] of indexes) {
    if (!IDENTIFIER_RE.test(table) || !IDENTIFIER_RE.test(column)) continue;
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === column)) continue;
    db.exec(`CREATE INDEX IF NOT EXISTS ${retentionIndexName(table)} ON ${table}("${column}")`);
  }
}
