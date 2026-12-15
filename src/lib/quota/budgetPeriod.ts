/**
 * Calendar periods for spend budgets: the local day or month of an IANA time
 * zone, with the UTC instants where it starts and ends. Pure: no I/O.
 *
 * A calendar period is 23, 24 or 25 hours long around daylight-saving changes
 * and 28 to 31 days long for a month, so the boundaries are computed from the
 * zone's rules rather than from a fixed number of seconds.
 */

export type BudgetPeriodWindow = 'perDay' | 'perMonth';

export interface CalendarPeriod {
  /** `YYYY-MM-DD` (perDay) or `YYYY-MM` (perMonth) in the zone. */
  periodId: string;
  /** UTC instant of the first local midnight of the period (inclusive). */
  start: Date;
  /** UTC instant of the first local midnight after the period (exclusive). */
  end: Date;
}

export const DEFAULT_BUDGET_TIME_ZONE = 'UTC';

const HOUR_MS = 3_600_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
        hourCycle: 'h23',
      });
    } catch {
      // A stored zone that this runtime does not know must not stop the guard
      // from counting: UTC is the documented default.
      return formatterFor(DEFAULT_BUDGET_TIME_ZONE);
    }
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

interface LocalFields {
  year: number;
  month: number;
  day: number;
  /** The local wall clock read as if it were UTC, in ms. */
  wallMs: number;
}

function localFields(at: number, timeZone: string): LocalFields {
  const parts = formatterFor(timeZone).formatToParts(new Date(at));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const wallMs = Date.UTC(year, month - 1, day, get('hour') % 24, get('minute'), get('second'));
  return { year, month, day, wallMs };
}

const offsetAt = (at: number, timeZone: string): number =>
  localFields(at, timeZone).wallMs - Math.floor(at / 1000) * 1000;

/**
 * The first instant at which the local date is `year-month-day` or later.
 * Normally that is local 00:00; where a clock change skips midnight it is the
 * instant the clock jumps over it, and where it repeats midnight the first one.
 */
function startOfLocalDay(year: number, month: number, day: number, timeZone: string): number {
  const wall = Date.UTC(year, month - 1, day);
  // A zone changes its offset at most once within a day and its offset is never
  // more than 14 h from UTC, so the offsets 36 h either side of the wall time
  // bracket the one in force at midnight.
  const candidates = [wall - offsetAt(wall - 36 * HOUR_MS, timeZone), wall - offsetAt(wall + 36 * HOUR_MS, timeZone)];
  const exact = candidates.filter((candidate) => localFields(candidate, timeZone).wallMs === wall);
  if (exact.length > 0) return Math.min(...exact);
  const after = candidates.filter((candidate) => localFields(candidate, timeZone).wallMs > wall);
  return after.length > 0 ? Math.min(...after) : candidates[0];
}

const pad = (value: number, width = 2): string => String(value).padStart(width, '0');

/** The period of `window` that contains `now` in `timeZone`. */
export function calendarPeriod(
  now: Date,
  window: BudgetPeriodWindow,
  timeZone: string = DEFAULT_BUDGET_TIME_ZONE,
): CalendarPeriod {
  const local = localFields(now.getTime(), timeZone);
  if (window === 'perDay') {
    const next = new Date(Date.UTC(local.year, local.month - 1, local.day + 1));
    return {
      periodId: `${pad(local.year, 4)}-${pad(local.month)}-${pad(local.day)}`,
      start: new Date(startOfLocalDay(local.year, local.month, local.day, timeZone)),
      end: new Date(startOfLocalDay(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), timeZone)),
    };
  }
  const next = new Date(Date.UTC(local.year, local.month, 1));
  return {
    periodId: `${pad(local.year, 4)}-${pad(local.month)}`,
    start: new Date(startOfLocalDay(local.year, local.month, 1, timeZone)),
    end: new Date(startOfLocalDay(next.getUTCFullYear(), next.getUTCMonth() + 1, 1, timeZone)),
  };
}
