/**
 * `redactedAt`: when the retention engine cleared a row's content. The content redaction sets it in the same
 * statement as it clears the fields, on every table that has the column (SQLite, Postgres), and on the document
 * (MongoDB). Rows the engine never touched read NULL / absent.
 *
 * The column comes with tenant migration 9 (SQLite and Postgres) on the core tables below, and with enterprise
 * migration 1008 on the enterprise ones. FROZEN: this list is what migration 9 added; a content target registered
 * later adds the column in a migration of its own.
 */
export const REDACTED_AT_COLUMN = 'redactedAt';

export const REDACTED_AT_CORE_TABLES: readonly string[] = [
  'model_usage_logs',
  'guardrail_evaluation_logs',
  'mcp_request_logs',
  'tool_request_logs',
  'rag_query_logs',
  'reranker_run_logs',
  'websearch_run_logs',
  'agent_tracing_sessions',
  'agent_tracing_events',
  'agent_runs',
  'browser_session_events',
  'browser_sessions',
  'crawl_results',
  'batch_job_items',
  'ocr_job_items',
];
