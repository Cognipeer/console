/**
 * `?limit=` and `?skip=` / `?offset=` of a list request as numbers every database provider accepts.
 *
 * A value that is not a whole number in range is replaced: a limit by the route's default (or left to the service's
 * default), a skip by 0 — the way the console already treats a `?limit=` it cannot read. Before, such a value reached
 * the database as NaN or a negative number; Postgres answered `column "NaN" does not exist` /
 * `OFFSET must not be negative` (500). Text is read with `parseInt`, as the routes did: `25` and `25abc` are 25.
 *
 * Routes whose contract answers 400 for a bad `?limit=` (agent runs, agent sessions, trigger deliveries, memory) keep
 * their own check.
 */

const MAX = Number.MAX_SAFE_INTEGER;

function readInt(raw: unknown): number {
  if (typeof raw === 'number') return Math.floor(raw);
  if (typeof raw === 'string') return Number.parseInt(raw.trim(), 10);
  return Number.NaN;
}

/** A page size in `[1, max]`; `fallback` when absent or not a whole number of at least 1. */
export function queryLimit(raw: unknown, fallback: number, max = MAX): number {
  const n = readInt(raw);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : fallback;
}

/** A page size in `[1, max]` when one is given and readable; otherwise `undefined` (the service's default). */
export function optionalQueryLimit(raw: unknown, max = MAX): number | undefined {
  const n = readInt(raw);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : undefined;
}

/** An offset of 0 or more; 0 when absent or not a whole number of at least 0. */
export function querySkip(raw: unknown): number {
  const n = readInt(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, MAX) : 0;
}
