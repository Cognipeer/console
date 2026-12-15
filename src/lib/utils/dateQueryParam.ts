/**
 * The `from` / `to` bounds of a list or report read (tracing sessions, threads and overviews; RAG, reranker, MCP and
 * tool logs; model, guardrail and inference metrics), read from a request.
 *
 * A bound is parsed once, at the route, and every database provider is handed the same value. The MongoDB provider
 * reads it as a Date; Postgres compares it with a `timestamptz` column, SQLite with the ISO text it stores. Before,
 * the raw query text reached the providers as it was: a value that is not a date became an Invalid Date, which
 * Postgres and SQLite failed on (`toISOString()` throws, or Postgres cannot read the text as a timestamp: a 500) and
 * MongoDB read as 1970-01-01 (a 200 with a meaningless result).
 *
 * Accepted: a Date, digits as epoch milliseconds (five or more; `1754006400000`), and any text `new Date(text)` reads —
 * the text the MongoDB provider always accepted, so a bound that worked there means the same instant now. The instant
 * must fall in the years 1–9999, the range every provider reads back. Anything else is refused, so the route answers
 * 400 instead of a provider failing on it.
 */

/** 0001-01-01T00:00:00.000Z: Postgres has no year 0, and `toISOString` writes earlier years in a form it rejects. */
const MIN_TIME = Date.parse('0001-01-01T00:00:00.000Z');
/** 9999-12-31T23:59:59.999Z: `toISOString` writes later years with a sign and six digits. */
const MAX_TIME = Date.parse('9999-12-31T23:59:59.999Z');
/** Epoch milliseconds. Four digits or fewer stay a year, as `new Date('2026')` reads them. */
const EPOCH_MS = /^-?\d{5,}$/;
/** A calendar day without a time (`2026-08-01`). */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** A date bound (`from`, `to`, …) that is not a date. */
export class InvalidDateQueryParamError extends Error {
  readonly field: string;

  constructor(field: string) {
    super(`\`${field}\` must be an ISO 8601 date (e.g. 2026-08-01T00:00:00.000Z) or epoch milliseconds`);
    this.name = 'InvalidDateQueryParamError';
    this.field = field;
  }
}

function inRange(date: Date): boolean {
  const time = date.getTime();
  return !Number.isNaN(time) && time >= MIN_TIME && time <= MAX_TIME;
}

/**
 * One bound as a Date. Absent, empty or blank: no bound (`undefined`).
 * @throws InvalidDateQueryParamError when the value is not a date the providers can read.
 */
export function parseDateQueryParam(value: unknown, field: string): Date | undefined {
  if (value === undefined || value === null) return undefined;
  let date: Date;
  if (value instanceof Date) {
    date = value;
  } else if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return undefined;
    date = EPOCH_MS.test(text) ? new Date(Number(text)) : new Date(text);
  } else {
    throw new InvalidDateQueryParamError(field);
  }
  if (!inRange(date)) throw new InvalidDateQueryParamError(field);
  return date;
}

/**
 * Both bounds of a request as canonical ISO text (absent bounds stay absent), or the message of the first one that is
 * not a date, for a 400.
 *
 * `toEndOfDay`: a `to` that is a calendar day alone (`2026-08-01`) means the end of that day in UTC
 * (`2026-08-01T23:59:59.999Z`), for the reads whose date pickers send the last day of the range that way.
 */
export function parseDateQueryRange(
  query: { from?: unknown; to?: unknown },
  options: { toEndOfDay?: boolean } = {},
): { from?: string; to?: string } | { error: string } {
  try {
    const from = parseDateQueryParam(query.from, 'from');
    const rawTo = options.toEndOfDay && typeof query.to === 'string' && DATE_ONLY.test(query.to.trim())
      ? `${query.to.trim()}T23:59:59.999Z`
      : query.to;
    const to = parseDateQueryParam(rawTo, 'to');
    return {
      ...(from ? { from: from.toISOString() } : {}),
      ...(to ? { to: to.toISOString() } : {}),
    };
  } catch (error) {
    if (error instanceof InvalidDateQueryParamError) return { error: error.message };
    throw error;
  }
}

/** A canonical ISO bound from {@link parseDateQueryRange} as the Date a service takes. */
export function dateOf(iso: string | undefined): Date | undefined {
  return iso === undefined ? undefined : new Date(iso);
}
