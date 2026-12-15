/** Paging bounds shared by the provider mixins (same behaviour on every backend). */

/** A page size in `[1, max]`; `fallback` when the input is not a finite number. */
export function clampLimit(value: number | undefined, fallback: number, max = 200): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.floor(n), 1), max);
}

/** A non-negative whole offset; 0 when the input is not a finite non-negative number. */
export function clampSkip(value: unknown): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER);
}

/**
 * A LIMIT written into SQL text. A whole number of 0 or more is kept (floored, at most `max`), 0 included, so a
 * value the database accepted means what it meant; `fallback` replaces what Postgres and SQLite reject — NaN
 * (`LIMIT NaN` reads as a column), a negative number, ±Infinity, a value that is not a number.
 */
export function sqlLimit(value: unknown, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(Math.floor(n), max);
}

/**
 * The ` LIMIT … OFFSET …` tail of a query whose limit is optional (`limit` 0 = no limit, `skip` 0 = none), from
 * values already bounded by {@link sqlLimit} / {@link clampSkip}. SQLite only takes OFFSET after a LIMIT, so an
 * offset without a limit is written `LIMIT -1 OFFSET n` (-1 = no limit; the Postgres dialect reads it as LIMIT ALL).
 */
export function sqlLimitOffset(limit: number, skip: number): string {
  if (skip > 0) return ` LIMIT ${limit > 0 ? limit : -1} OFFSET ${skip}`;
  return limit > 0 ? ` LIMIT ${limit}` : '';
}
