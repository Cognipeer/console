/**
 * Usage rollup buffer — aggregates usage events in memory and periodically
 * flushes them into the cross-service `usage_daily` table as additive
 * upserts ($inc). Multi-instance safe: increments are commutative, so
 * concurrent flushers from different processes never conflict.
 *
 * Loss window on crash = one flush interval; acceptable for report data
 * (raw per-request logs are written synchronously by each service).
 */

import { createLogger } from '@/lib/core/logger';
import { registerShutdownHandler } from '@/lib/core/lifecycle';
import { getDatabase, runWithTenantScope, type IUsageDailyIncrement } from '@/lib/database';
import { canonicalMetadataKey, sourceForActor, type UsageAttribution, type UsageEventInput } from './usageEvents';

const log = createLogger('usage-rollup');

const FLUSH_INTERVAL_MS = Number(process.env.USAGE_ROLLUP_FLUSH_MS ?? 30_000);
/** Backstop against unbounded growth if the DB is down for a long time. */
const MAX_BUFFERED_ROWS = 50_000;

interface BufferedRow extends IUsageDailyIncrement {
  units: Record<string, number>;
}

/** tenantDbName → dimension-key → accumulating row */
const buffer = new Map<string, Map<string, BufferedRow>>();
let bufferedRowCount = 0;
let flushTimer: NodeJS.Timeout | null = null;
let shutdownHookRegistered = false;

function utcDay(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

/** The UTC day an event is counted on: its `occurredAt` when valid, else today. */
function eventDay(occurredAt: string | Date | undefined): string {
  if (occurredAt === undefined) return utcDay();
  const at = occurredAt instanceof Date ? occurredAt : new Date(occurredAt);
  return Number.isFinite(at.getTime()) ? utcDay(at) : utcDay();
}

function ensureFlushLoop(): void {
  if (flushTimer) return;
  flushTimer = setInterval(() => {
    void flushUsageRollup();
  }, FLUSH_INTERVAL_MS);
  flushTimer.unref();

  if (!shutdownHookRegistered) {
    shutdownHookRegistered = true;
    registerShutdownHandler('usage-rollup', async () => {
      await flushUsageRollup();
    });
  }
}

/**
 * Add one event's counters to the in-memory buffer. Called (only) by
 * `recordUsageEvent` — never call this directly from services.
 */
export function bufferUsageIncrement(
  event: UsageEventInput,
  attribution: UsageAttribution,
): void {
  if (bufferedRowCount >= MAX_BUFFERED_ROWS) {
    // Drop rather than grow unbounded; raw logs still capture the event.
    return;
  }

  const dims = {
    tenantId: event.tenantId,
    projectId: event.projectId ?? attribution.projectId ?? '',
    userId: attribution.userId ?? '',
    apiTokenId: attribution.apiTokenId ?? '',
    actorType: attribution.actorType ?? '',
    source: event.source ?? sourceForActor(attribution.actorType) ?? '',
    service: event.service,
    refKey: event.refKey ?? '',
    agentKey: event.agentKey ?? '',
    metadataKey: canonicalMetadataKey(event.metadata),
    day: eventDay(event.occurredAt),
  };
  const key = [
    dims.projectId,
    dims.userId,
    dims.apiTokenId,
    dims.source,
    dims.service,
    dims.refKey,
    dims.agentKey,
    dims.metadataKey,
    dims.day,
  ].join('\u0000');

  let tenantRows = buffer.get(event.tenantDbName);
  if (!tenantRows) {
    tenantRows = new Map();
    buffer.set(event.tenantDbName, tenantRows);
  }

  let row = tenantRows.get(key);
  if (!row) {
    row = {
      ...dims,
      // Rows are keyed by metadataKey (the canonical serialization), so every
      // row sharing a key was built from the same metadata object.
      metadata: event.metadata ?? {},
      requests: 0,
      errors: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      latencyMsSum: 0,
      latencyCount: 0,
      units: {},
    };
    tenantRows.set(key, row);
    bufferedRowCount += 1;
  }

  row.requests = (row.requests ?? 0) + 1;
  if (event.status === 'error') {
    row.errors = (row.errors ?? 0) + 1;
  }
  row.inputTokens = (row.inputTokens ?? 0) + (event.inputTokens ?? 0);
  row.outputTokens = (row.outputTokens ?? 0) + (event.outputTokens ?? 0);
  row.cachedInputTokens =
    (row.cachedInputTokens ?? 0) + (event.cachedInputTokens ?? 0);
  // Cache-write subset of inputTokens — additive, never folded into totalTokens.
  row.cachedWriteTokens =
    (row.cachedWriteTokens ?? 0) + (event.cachedWriteTokens ?? 0);
  // Subset of outputTokens — additive like cachedInputTokens, but never
  // folded into totalTokens or costUsd (see UsageEventInput doc comment).
  row.reasoningTokens =
    (row.reasoningTokens ?? 0) + (event.reasoningTokens ?? 0);
  row.totalTokens = (row.totalTokens ?? 0) + (event.totalTokens ?? 0);
  row.costUsd = (row.costUsd ?? 0) + (event.costUsd ?? 0);
  if (typeof event.latencyMs === 'number') {
    row.latencyMsSum = (row.latencyMsSum ?? 0) + event.latencyMs;
    // latencySamples lets an aggregated event (e.g. trace-derived usage
    // covering N model calls) weight the average correctly.
    row.latencyCount = (row.latencyCount ?? 0) + Math.max(1, Math.round(event.latencySamples ?? 1));
  }
  for (const [unit, value] of Object.entries(event.units ?? {})) {
    if (typeof value === 'number' && value !== 0) {
      row.units[unit] = (row.units[unit] ?? 0) + value;
    }
  }

  ensureFlushLoop();
}

/**
 * Flush all buffered increments to the DB. Runs on the interval and on
 * shutdown; also exported for tests. A tenant whose flush fails gets its
 * rows re-buffered so the next interval retries them.
 */
export async function flushUsageRollup(): Promise<void> {
  if (buffer.size === 0) return;

  try {
    await getDatabase();
  } catch (error) {
    // No database to write to: the rows stay buffered for the next interval. Thrown from the
    // interval this would be an unhandled rejection, after the buffer had already been emptied.
    log.error('usage_daily flush skipped — database unavailable', {
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }

  const batches = Array.from(buffer.entries());
  buffer.clear();
  bufferedRowCount = 0;

  for (const [tenantDbName, rows] of batches) {
    const increments = Array.from(rows.values());
    try {
      await runWithTenantScope(tenantDbName, (db) => db.incrementUsageDaily(increments));
    } catch (error) {
      log.error('usage_daily flush failed — re-buffering rows', {
        tenantDbName,
        rows: increments.length,
        error: error instanceof Error ? error.message : String(error),
      });
      // Re-buffer (merge) so the next flush retries; bounded by the cap.
      for (const row of increments) {
        if (bufferedRowCount >= MAX_BUFFERED_ROWS) break;
        let tenantRows = buffer.get(tenantDbName);
        if (!tenantRows) {
          tenantRows = new Map();
          buffer.set(tenantDbName, tenantRows);
        }
        const key = [
          row.projectId,
          row.userId,
          row.apiTokenId,
          row.source,
          row.service,
          row.refKey,          row.agentKey ?? '',          row.metadataKey ?? '',          row.day,
        ].join('\u0000');
        const existing = tenantRows.get(key) as BufferedRow | undefined;
        if (existing) {
          existing.requests = (existing.requests ?? 0) + (row.requests ?? 0);
          existing.errors = (existing.errors ?? 0) + (row.errors ?? 0);
          existing.inputTokens = (existing.inputTokens ?? 0) + (row.inputTokens ?? 0);
          existing.outputTokens = (existing.outputTokens ?? 0) + (row.outputTokens ?? 0);
          existing.cachedInputTokens =
            (existing.cachedInputTokens ?? 0) + (row.cachedInputTokens ?? 0);
          existing.cachedWriteTokens =
            (existing.cachedWriteTokens ?? 0) + (row.cachedWriteTokens ?? 0);
          existing.reasoningTokens =
            (existing.reasoningTokens ?? 0) + (row.reasoningTokens ?? 0);
          existing.totalTokens = (existing.totalTokens ?? 0) + (row.totalTokens ?? 0);
          existing.costUsd = (existing.costUsd ?? 0) + (row.costUsd ?? 0);
          existing.latencyMsSum = (existing.latencyMsSum ?? 0) + (row.latencyMsSum ?? 0);
          existing.latencyCount = (existing.latencyCount ?? 0) + (row.latencyCount ?? 0);
          for (const [unit, value] of Object.entries((row as BufferedRow).units ?? {})) {
            existing.units[unit] = (existing.units[unit] ?? 0) + value;
          }
        } else {
          tenantRows.set(key, row as BufferedRow);
          bufferedRowCount += 1;
        }
      }
    }
  }
}

/** Test/introspection helper. */
export function pendingUsageRollupRows(): number {
  return bufferedRowCount;
}
