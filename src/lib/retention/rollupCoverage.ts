/**
 * Rollup coverage: how far each history rollup has been built, so retention
 * never deletes raw rows that the rollup does not hold yet.
 *
 * A target whose rows feed a rollup that is built AFTER the fact (by a
 * compactor over closed days) names it in `rolledUpInto` (targets.ts). Its
 * row deletes stop at the rollup's coverage: rows older than the instant the
 * rollup's reader returns may go, younger rows wait. With no reader for the
 * rollup, a reader that returns null, or a reader that fails, nothing is
 * deleted: the rows are kept until the rollup holds them. Only deletes wait;
 * redaction (content) phases of the same rows are not held.
 *
 * Rollups written together with the raw row (usage_daily, by the usage
 * writers) need no entry: they always cover what has been written.
 *
 * Coverage is read from the tenant database at planning time, never from the
 * cache: a cache that was flushed or rolled back must not let a delete through.
 */

import { createLogger } from '@/lib/core/logger';
import type { DatabaseProvider } from '@/lib/database';

const log = createLogger('retention');

/**
 * Returns the instant before which the rollup holds every raw row (a UTC
 * midnight for a daily rollup), or null when it holds none yet. `now` is the
 * planning time.
 */
export type RollupCoverageReader = (db: DatabaseProvider, now: Date) => Promise<Date | null>;

/** Rollup id → rows older than this instant are held by the rollup; null = none are. */
export type RollupCoverage = Readonly<Record<string, Date | null>>;

const readers = new Map<string, RollupCoverageReader>();

/** Registers how to read a rollup's coverage (the module that builds the rollup). The first registration wins. */
export function registerRollupCoverage(rollupId: string, reader: RollupCoverageReader): void {
  if (!readers.has(rollupId)) readers.set(rollupId, reader);
}

/** Reads the coverage of the given rollups from the tenant database. Unknown or failing rollups cover nothing. */
export async function resolveRollupCoverage(
  db: DatabaseProvider,
  rollupIds: Iterable<string>,
  now: Date = new Date(),
): Promise<RollupCoverage> {
  const out: Record<string, Date | null> = {};
  for (const id of new Set(rollupIds)) {
    const reader = readers.get(id);
    if (!reader) {
      out[id] = null;
      continue;
    }
    try {
      const covered = await reader(db, now);
      out[id] = covered instanceof Date && Number.isFinite(covered.getTime()) ? covered : null;
    } catch (err) {
      log.warn('rollup coverage could not be read; deletes of its raw rows are held', {
        rollupId: id,
        error: err instanceof Error ? err.message : String(err),
      });
      out[id] = null;
    }
  }
  return out;
}

/** Test helper: forgets every registered reader. */
export function resetRollupCoverageForTests(): void {
  readers.clear();
}
