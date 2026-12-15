/**
 * Coverage readers of the rollups built by a compactor (see ./rollupCoverage). Loaded by the engine, so every
 * planner (sweep, purge, preview) sees them.
 */

import { registerRollupCoverage } from './rollupCoverage';
import { TRACING_DAILY_ROLLUP } from './targets';

/**
 * A compacted day's raw rows are deleted only this long after its marker is written. A report reads the rollup for
 * the compacted days and the raw rows from the coverage it saw on; a sweep that compacts a day and deletes its rows
 * at once could take that day from a report still running. Reports take seconds; this is the margin.
 */
export const TRACING_ROLLUP_DELETE_GRACE_MS = 10 * 60_000;

// agent_tracing_daily (services/tracing/tracingDailyRollup.ts): the midnight after the latest day whose marker has
// settled. Read from the tenant database, never from a cache.
registerRollupCoverage(TRACING_DAILY_ROLLUP, (db, now) =>
  db.getAgentTracingDailyCoverage({ settledBefore: new Date(now.getTime() - TRACING_ROLLUP_DELETE_GRACE_MS) }));
