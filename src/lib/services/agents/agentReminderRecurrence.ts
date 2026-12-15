/**
 * Repeating reminders: the schedule arithmetic. Pure (no database), shared by
 * `reminder_set` (validation and the sentence the model repeats to the person)
 * and the series service (each next occurrence, agentReminderSeries.ts).
 *
 * A schedule is a 5-field cron evaluated in an IANA timezone with the trigger
 * helpers, so "every day at 09:00" stays 09:00 local across daylight-saving
 * changes. The limits:
 *  - at most one occurrence an hour (the minute field is one number) and never
 *    closer than the agent's minimum interval, checked over the whole schedule
 *    up to its end (a clock change included) and kept with the series, so every
 *    next occurrence keeps it too;
 *  - a mandatory end: `until` (at most `maxDurationDays` ahead) and/or `count`
 *    (at most `maxOccurrences`); neither = `defaultDurationDays`. Nothing fires
 *    after `until`, a time moved by quiet hours included;
 *  - at most `maxPerMonth` occurrences in any 30 days of the schedule;
 *  - quiet hours in the series' timezone: an occurrence inside them fires at
 *    the window's end, it is never dropped. A schedule whose moved times would
 *    fire closer than the minimum interval (23:00 and 06:00 both at 07:00) is
 *    refused, and the preview and every next occurrence come from the same
 *    function (`followingOccurrence`).
 */

import { parseClock, RECURRING_MIN_INTERVAL_FLOOR_MINUTES, type ResolvedRecurringConfig } from './agentRemindersConfig';
import { isValidTriggerTimezone, nextCronFire, validateTriggerCron } from './agentTriggerSchedule';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** Enough slots for the longest series of the most frequent schedule allowed (hourly for 90 days = 2160). */
const SAMPLE_LIMIT = 2400;

export const REPEAT_PRESETS = ['daily', 'weekdays', 'weekly'] as const;

/** What a series repeats on, as every occurrence carries it. */
export interface ReminderRecurrence {
  cron: string;
  timezone: string;
  /** Plain words, e.g. "every day at 09:00". */
  label: string;
  /** No occurrence after this instant. */
  until: Date;
  /** At most this many occurrences; absent = only `until` ends the series. */
  count?: number;
  /** Local `HH:MM` window no occurrence fires in. */
  quiet?: { start: string; end: string };
  /**
   * The agent's minimum interval when the series was set (minutes; at least the 60-minute floor). Kept with the
   * schedule so every next occurrence keeps it too.
   */
  minIntervalMinutes?: number;
}

export type TimezoneSource = 'given' | 'device' | 'default';

export interface RepeatArgs {
  repeat?: unknown;
  time?: unknown;
  days?: unknown;
  timezone?: unknown;
  until?: unknown;
  count?: unknown;
  /** The first occurrence is not before this (an ISO date-time), when it is in the future. */
  at?: unknown;
}

export interface RepeatContext {
  settings: Pick<ResolvedRecurringConfig, 'minIntervalMinutes' | 'maxDurationDays' | 'defaultDurationDays' | 'maxOccurrences' | 'maxPerMonth' | 'quietHours' | 'defaultTimezone'>;
  /** The person's own timezone, sent by their device (runtime context). */
  deviceTimezone?: string;
  /** The earliest first occurrence (now + the reminders' minimum delay). */
  earliest: Date;
  now: Date;
}

export type ResolvedRepeat =
  | {
    ok: true;
    recurrence: ReminderRecurrence;
    /** The first cron slot, and when it fires (later when it falls in quiet hours). */
    firstSlot: Date;
    firstFireAt: Date;
    /** The first three fire times. */
    upcoming: Date[];
    timezoneSource: TimezoneSource;
    /** No `until` and no `count` were given: the default duration applies. */
    endDefaulted: boolean;
  }
  | { ok: false; error: string };

const DAYS: Record<string, number> = {
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
};
const DAY_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

/** Whether the call asks for a repeating reminder at all (strict tool calling sends `repeat` empty or "none" otherwise). */
export function wantsRepeat(args: Pick<RepeatArgs, 'repeat'>): boolean {
  const value = text(args.repeat).toLowerCase();
  return value !== '' && value !== 'none' && value !== 'once' && value !== 'no' && value !== 'null';
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** The local date (`YYYY-MM-DD`) and time (`HH:MM`) of an instant in a timezone. */
export function localParts(at: Date, timezone: string): { date: string; time: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '00';
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${pad(hour)}:${pad(minute)}`, minutes: hour * 60 + minute };
}

/** `YYYY-MM-DD HH:MM` in the timezone. */
export function formatLocal(at: Date, timezone: string): string {
  const { date, time } = localParts(at, timezone);
  return `${date} ${time}`;
}

function inQuietWindow(minutes: number, quiet: { start: string; end: string }): boolean {
  const start = parseClock(quiet.start);
  const end = parseClock(quiet.end);
  if (!start || !end) return false;
  const s = start.hour * 60 + start.minute;
  const e = end.hour * 60 + end.minute;
  if (s === e) return false;
  return s < e ? minutes >= s && minutes < e : minutes >= s || minutes < e;
}

/** When an occurrence due at `slot` fires: `slot`, or the end of the quiet window it falls in. */
export function applyQuietHours(slot: Date, timezone: string, quiet: { start: string; end: string } | null | undefined): Date {
  if (!quiet) return slot;
  if (!inQuietWindow(localParts(slot, timezone).minutes, quiet)) return slot;
  const end = parseClock(quiet.end)!;
  // The first local end time after the slot is the end of the window the slot is in.
  return nextCronFire(`${end.minute} ${end.hour} * * *`, timezone, slot) ?? slot;
}

/** Slots one search looks at before giving up (a series that was stopped for long, an hourly cron). */
const SCAN_LIMIT = 5000;

/** The shortest time between two occurrences that fire, whatever the schedule (a slot moved by quiet hours included). */
export const OCCURRENCE_MIN_GAP_MS = RECURRING_MIN_INTERVAL_FLOOR_MINUTES * MINUTE_MS;

/** The series' own minimum time between two occurrences that fire: its stored minimum interval, never under the floor. */
export function occurrenceGapMs(recurrence: Pick<ReminderRecurrence, 'minIntervalMinutes'>): number {
  const minutes = Number(recurrence.minIntervalMinutes);
  return Math.max(OCCURRENCE_MIN_GAP_MS, Number.isFinite(minutes) ? minutes * MINUTE_MS : 0);
}

/**
 * The occurrence after the slot `cursor` (`index` = its 1-based number), or null when the series has ended.
 *
 * The search moves on from the previous occurrence's own SLOT, not from when it fired, so a slot is never lost because
 * quiet hours moved the one before it. A slot whose fire time is before `notBefore` is passed over: one that was
 * missed (the series was paused or the service was down), or one that would fire closer to the previous occurrence
 * than the series' minimum interval (callers pass its fire time + that gap). `resolveRepeat` refuses schedules where
 * that would happen, so it only applies to rare clock changes. An occurrence whose fire time (moved by quiet hours)
 * is after `until` is not one: the series has ended. `count` counts the occurrences a series schedules (fired or
 * skipped); a passed-over slot is not one.
 */
export function nextOccurrence(
  recurrence: ReminderRecurrence,
  cursor: Date,
  index: number,
  notBefore?: Date,
): { slot: Date; fireAt: Date } | null {
  if (recurrence.count !== undefined && index > recurrence.count) return null;
  let after = cursor;
  for (let scanned = 0; scanned < SCAN_LIMIT; scanned += 1) {
    const slot = nextCronFire(recurrence.cron, recurrence.timezone, after);
    if (!slot || slot.getTime() > recurrence.until.getTime()) return null;
    const fireAt = applyQuietHours(slot, recurrence.timezone, recurrence.quiet);
    // Every later slot fires later still (at or after this window's end): nothing is left before the end.
    if (fireAt.getTime() > recurrence.until.getTime()) return null;
    if (!notBefore || fireAt.getTime() >= notBefore.getTime()) return { slot, fireAt };
    after = slot;
  }
  return null;
}

/** The occurrence that follows one that fired (`slot`, at `firedAt`): the schedule's own next one, never sooner than the gap. */
export function followingOccurrence(
  recurrence: ReminderRecurrence,
  previous: { slot: Date; firedAt: Date },
  index: number,
  now: Date,
): { slot: Date; fireAt: Date } | null {
  const notBefore = new Date(Math.max(now.getTime(), previous.firedAt.getTime() + occurrenceGapMs(recurrence)));
  return nextOccurrence(recurrence, previous.slot, index, notBefore);
}

function parseDays(value: unknown): number[] | { error: string } {
  const raw = Array.isArray(value) ? value.map(String).join(',') : text(value);
  const names = raw.toLowerCase().split(/[\s,;]+/).filter(Boolean);
  if (names.length === 0) return { error: 'Give days for a weekly reminder, e.g. "mon,thu".' };
  const out = new Set<number>();
  for (const name of names) {
    const day = DAYS[name.replace(/\.$/, '')];
    if (day === undefined) return { error: `"${name}" is not a day: use mon, tue, wed, thu, fri, sat or sun.` };
    out.add(day);
  }
  return [...out].sort((a, b) => a - b);
}

function listWords(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** The cron and plain label of a `repeat` (+ `time` / `days`), or why it cannot be used. */
export function repeatToCron(args: Pick<RepeatArgs, 'repeat' | 'time' | 'days'>): { cron: string; label: string } | { error: string } {
  const repeat = text(args.repeat);
  const preset = repeat.toLowerCase();
  if ((REPEAT_PRESETS as readonly string[]).includes(preset)) {
    const clock = parseClock(args.time);
    if (!clock) return { error: `Give time as HH:MM (24 hours, the person's local time) for a ${preset} reminder, e.g. "09:00".` };
    const at = `${pad(clock.hour)}:${pad(clock.minute)}`;
    if (preset === 'daily') return { cron: `${clock.minute} ${clock.hour} * * *`, label: `every day at ${at}` };
    if (preset === 'weekdays') return { cron: `${clock.minute} ${clock.hour} * * 1-5`, label: `every weekday (Monday to Friday) at ${at}` };
    const days = parseDays(args.days);
    if (!Array.isArray(days)) return days;
    return { cron: `${clock.minute} ${clock.hour} * * ${days.join(',')}`, label: `every ${listWords(days.map((day) => DAY_LABELS[day]))} at ${at}` };
  }
  const fields = repeat.split(/\s+/);
  if (fields.length !== 5) {
    return { error: 'repeat must be daily, weekdays, weekly or a 5-field cron expression (minute hour day-of-month month day-of-week).' };
  }
  const invalid = validateTriggerCron(repeat);
  if (invalid) return { error: `repeat: ${invalid}.` };
  return { cron: fields.join(' '), label: `on the schedule "${fields.join(' ')}"` };
}

/** `until`: a date (the end of that local day) or a date-time with a timezone. */
function parseUntil(value: unknown, timezone: string): Date | null | { error: string } {
  const raw = text(value);
  if (!raw) return null;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (dateOnly) {
    const [year, month, day] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])];
    const noonUtc = Date.UTC(year, month - 1, day, 12);
    if (!Number.isFinite(noonUtc) || new Date(noonUtc).getUTCDate() !== day) return { error: 'until must be a real date, e.g. 2026-12-31.' };
    // The local midnight that starts the next day, minus a millisecond.
    let cursor = new Date(noonUtc - 2 * DAY_MS);
    for (let i = 0; i < 5; i += 1) {
      const midnight = nextCronFire('0 0 * * *', timezone, cursor);
      if (!midnight) break;
      if (localParts(new Date(midnight.getTime() - 1), timezone).date === raw) return new Date(midnight.getTime() - 1);
      cursor = midnight;
    }
    return { error: 'until must be a real date, e.g. 2026-12-31.' };
  }
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(raw) || !Number.isFinite(Date.parse(raw))) {
    return { error: 'until must be a date (YYYY-MM-DD) or an ISO 8601 date-time with a timezone.' };
  }
  return new Date(Date.parse(raw));
}

function parseCount(value: unknown, max: number): number | null | { error: string } {
  if (value === undefined || value === null || value === '') return null;
  const count = Number(value);
  if (!Number.isFinite(count)) return { error: 'count must be a whole number of occurrences.' };
  // Strict tool calling fills every field: 0 means "not given".
  if (count <= 0) return null;
  if (!Number.isInteger(count)) return { error: 'count must be a whole number of occurrences.' };
  if (count > max) return { error: `A repeating reminder can fire at most ${max} times (count).` };
  return count;
}

/** The slots of the cron from `from` (inclusive) to `to`, at most `limit`. */
function sampleSlots(cron: string, timezone: string, from: Date, to: Date, limit: number): Date[] {
  const out: Date[] = [];
  let cursor = new Date(from.getTime() - 1);
  while (out.length < limit) {
    const next = nextCronFire(cron, timezone, cursor);
    if (!next || next.getTime() > to.getTime()) break;
    out.push(next);
    cursor = next;
  }
  return out;
}

/**
 * Turns `reminder_set`'s repeat arguments into a series, or a sentence saying
 * what to change. Never throws.
 */
export function resolveRepeat(args: RepeatArgs, ctx: RepeatContext): ResolvedRepeat {
  const { settings } = ctx;
  const schedule = repeatToCron(args);
  if ('error' in schedule) return { ok: false, error: schedule.error };

  // At most one occurrence an hour: one minute value, so two slots are at least an hour apart on the clock.
  if (!/^([0-5]?\d)$/.test(schedule.cron.split(' ')[0])) {
    return { ok: false, error: 'A reminder can repeat at most once an hour: the minute field must be one number, e.g. "0 9 * * *".' };
  }

  const given = text(args.timezone);
  let timezone: string;
  let timezoneSource: TimezoneSource;
  if (given) {
    if (!isValidTriggerTimezone(given)) return { ok: false, error: 'timezone must be an IANA name such as Europe/Istanbul (or leave it empty for the person\'s own).' };
    timezone = given;
    timezoneSource = 'given';
  } else if (ctx.deviceTimezone && isValidTriggerTimezone(ctx.deviceTimezone)) {
    timezone = ctx.deviceTimezone;
    timezoneSource = 'device';
  } else {
    timezone = settings.defaultTimezone;
    timezoneSource = 'default';
  }

  const count = parseCount(args.count, settings.maxOccurrences);
  if (count !== null && typeof count === 'object') return { ok: false, error: count.error };
  const untilArg = parseUntil(args.until, timezone);
  if (untilArg && !(untilArg instanceof Date)) return { ok: false, error: untilArg.error };

  const latestEnd = new Date(ctx.now.getTime() + settings.maxDurationDays * DAY_MS);
  if (untilArg && untilArg.getTime() > latestEnd.getTime()) {
    return {
      ok: false,
      error: `A repeating reminder can run at most ${settings.maxDurationDays} days: until ${localParts(latestEnd, timezone).date} at the latest.`,
    };
  }
  const endDefaulted = !untilArg && count === null;
  const until = untilArg
    ?? (count !== null ? latestEnd : new Date(ctx.now.getTime() + settings.defaultDurationDays * DAY_MS));

  // The first occurrence: the first slot after the earliest allowed time (and after `at`, when it is ahead).
  const atMs = typeof args.at === 'string' && args.at.trim() ? Date.parse(args.at) : Number.NaN;
  const start = Number.isFinite(atMs) && atMs > ctx.earliest.getTime() ? new Date(atMs) : ctx.earliest;
  const firstSlot = nextCronFire(schedule.cron, timezone, new Date(start.getTime() - 1));
  const quiet = settings.quietHours ?? undefined;
  // The end counts when it FIRES: a 23:00 moved by quiet hours to 07:00 the next day is after an end that evening.
  const firstFireAt = firstSlot ? applyQuietHours(firstSlot, timezone, quiet) : null;
  if (!firstSlot || !firstFireAt || firstFireAt.getTime() > until.getTime()) {
    return {
      ok: false,
      error: quiet && firstSlot && firstSlot.getTime() <= until.getTime()
        ? `This schedule has no occurrence before it ends (${formatLocal(until, timezone)} ${timezone}): the first one, at ${localParts(firstSlot, timezone).time}, would wait for quiet hours (${quiet.start}–${quiet.end}) to end.`
        : `This schedule has no occurrence before it ends (${formatLocal(until, timezone)} ${timezone}).`,
    };
  }

  // The rate over 31 days of the schedule (whatever the end), so it does not depend on the date. The interval over the
  // whole schedule up to its end (at least those 31 days): a clock change later on can bring two occurrences closer.
  const sampleEnd = new Date(Math.max(firstSlot.getTime() + 31 * DAY_MS, Math.min(until.getTime(), firstSlot.getTime() + settings.maxDurationDays * DAY_MS)));
  const sample = sampleSlots(schedule.cron, timezone, firstSlot, sampleEnd, SAMPLE_LIMIT);
  const minIntervalMs = Math.max(settings.minIntervalMinutes * MINUTE_MS, OCCURRENCE_MIN_GAP_MS);
  for (let i = 1; i < sample.length; i += 1) {
    const gap = sample[i].getTime() - sample[i - 1].getTime();
    if (gap < minIntervalMs) {
      return {
        ok: false,
        error: `Two occurrences of this schedule are ${Math.round(gap / MINUTE_MS)} minutes apart (on ${localParts(sample[i], timezone).date}${gap % DAY_MS !== 0 && gap > DAY_MS / 2 ? ', when the clocks change' : ''}); this agent's repeating reminders must be at least ${settings.minIntervalMinutes} minutes apart.`,
      };
    }
  }
  const perMonth = sample.filter((slot) => slot.getTime() < firstSlot.getTime() + 30 * DAY_MS).length;
  if (perMonth > settings.maxPerMonth) {
    return { ok: false, error: `This schedule fires about ${perMonth} times in 30 days; this agent allows at most ${settings.maxPerMonth}.` };
  }
  // The same rule for when they fire: quiet hours must not bring two occurrences together (23:00 and 06:00 both at 07:00).
  if (quiet) {
    for (let i = 1; i < sample.length; i += 1) {
      const before = applyQuietHours(sample[i - 1], timezone, quiet);
      const after = applyQuietHours(sample[i], timezone, quiet);
      if (after.getTime() - before.getTime() < minIntervalMs) {
        return {
          ok: false,
          error: `With quiet hours ${quiet.start}–${quiet.end} (${timezone}), the occurrences at ${localParts(sample[i - 1], timezone).time} and ${localParts(sample[i], timezone).time} would both fire around ${localParts(after, timezone).time}. Choose times outside quiet hours, or fewer times a day.`,
        };
      }
    }
  }

  const recurrence: ReminderRecurrence = {
    cron: schedule.cron,
    timezone,
    label: schedule.label,
    until,
    ...(count !== null ? { count } : {}),
    ...(quiet ? { quiet } : {}),
    minIntervalMinutes: Math.max(settings.minIntervalMinutes, RECURRING_MIN_INTERVAL_FLOOR_MINUTES),
  };
  // The preview follows the series exactly as it will run (the function each next occurrence is made with).
  const upcoming: Date[] = [firstFireAt];
  let previous = { slot: firstSlot, firedAt: firstFireAt };
  for (let index = 2; upcoming.length < 3; index += 1) {
    const next = followingOccurrence(recurrence, previous, index, previous.firedAt);
    if (!next) break;
    upcoming.push(next.fireAt);
    previous = { slot: next.slot, firedAt: next.fireAt };
  }
  return { ok: true, recurrence, firstSlot, firstFireAt, upcoming, timezoneSource, endDefaulted };
}

/** The schedule in plain words, the sentence the model repeats to the person. */
export function describeRecurrence(
  recurrence: ReminderRecurrence,
  extra: { firstFireAt?: Date; endDefaulted?: boolean } = {},
): string {
  const tz = recurrence.timezone;
  const zone = tz === 'UTC' || tz === 'Etc/UTC' ? 'UTC' : `${tz} time`;
  const parts = [`${recurrence.label.charAt(0).toUpperCase()}${recurrence.label.slice(1)} (${zone})`];
  if (extra.firstFireAt) parts.push(`first on ${formatLocal(extra.firstFireAt, tz)}`);
  const ends = `until ${localParts(recurrence.until, tz).date}`;
  parts.push(recurrence.count !== undefined ? `${ends} or ${recurrence.count} times, whichever comes first` : ends);
  let sentence = `${parts.join(', ')}.`;
  if (extra.endDefaulted) sentence += ' No end was given, so it stops on that date.';
  if (recurrence.quiet) sentence += ` A time between ${recurrence.quiet.start} and ${recurrence.quiet.end} moves to ${recurrence.quiet.end}.`;
  return sentence;
}

/** How a series is stored on each occurrence (`reminder_repeat`, a string like all run metadata). */
export function encodeRecurrence(recurrence: ReminderRecurrence): string {
  return JSON.stringify({
    c: recurrence.cron,
    z: recurrence.timezone,
    l: recurrence.label,
    u: recurrence.until.toISOString(),
    ...(recurrence.count !== undefined ? { n: recurrence.count } : {}),
    ...(recurrence.quiet ? { q: `${recurrence.quiet.start}-${recurrence.quiet.end}` } : {}),
    ...(recurrence.minIntervalMinutes !== undefined ? { m: recurrence.minIntervalMinutes } : {}),
  });
}

/** The stored series, or null when it is missing or not one this code wrote. */
export function decodeRecurrence(value: unknown): ReminderRecurrence | null {
  if (typeof value !== 'string' || !value) return null;
  let raw: { c?: unknown; z?: unknown; l?: unknown; u?: unknown; n?: unknown; q?: unknown; m?: unknown };
  try {
    raw = JSON.parse(value);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.c !== 'string' || validateTriggerCron(raw.c)) return null;
  if (!isValidTriggerTimezone(raw.z)) return null;
  const until = typeof raw.u === 'string' ? Date.parse(raw.u) : Number.NaN;
  if (!Number.isFinite(until)) return null;
  const count = typeof raw.n === 'number' && Number.isInteger(raw.n) && raw.n > 0 ? raw.n : undefined;
  const quietMatch = typeof raw.q === 'string' ? /^(\d{2}:\d{2})-(\d{2}:\d{2})$/.exec(raw.q) : null;
  const quiet = quietMatch && parseClock(quietMatch[1]) && parseClock(quietMatch[2]) ? { start: quietMatch[1], end: quietMatch[2] } : undefined;
  return {
    cron: raw.c,
    timezone: raw.z,
    label: typeof raw.l === 'string' && raw.l ? raw.l.slice(0, 200) : `on the schedule "${raw.c}"`,
    until: new Date(until),
    ...(count !== undefined ? { count } : {}),
    ...(quiet ? { quiet } : {}),
    ...(typeof raw.m === 'number' && Number.isFinite(raw.m) && raw.m > 0 ? { minIntervalMinutes: Math.floor(raw.m) } : {}),
  };
}
