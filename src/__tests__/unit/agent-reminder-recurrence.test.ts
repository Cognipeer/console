/**
 * Repeating reminders: the schedule arithmetic (agentReminderRecurrence.ts) —
 * presets and cron, timezones and DST, quiet hours, the mandatory end and the
 * rate limits, and what is stored on each occurrence.
 */

import { describe, expect, it } from 'vitest';
import {
  applyQuietHours,
  decodeRecurrence,
  describeRecurrence,
  encodeRecurrence,
  followingOccurrence,
  formatLocal,
  nextOccurrence,
  repeatToCron,
  resolveRepeat,
  wantsRepeat,
  type RepeatArgs,
} from '@/lib/services/agents/agentReminderRecurrence';
import { resolveRecurringConfig, resolveRemindersConfig } from '@/lib/services/agents/agentRemindersConfig';

const settings = resolveRecurringConfig({ enabled: true }, true);
const NOW = new Date('2026-11-18T06:00:00Z'); // 09:00 in Istanbul (UTC+3)

const resolve = (args: RepeatArgs, extra: { deviceTimezone?: string; now?: Date; settings?: typeof settings } = {}) => {
  const now = extra.now ?? NOW;
  return resolveRepeat(args, {
    settings: extra.settings ?? settings,
    ...(extra.deviceTimezone ? { deviceTimezone: extra.deviceTimezone } : {}),
    earliest: new Date(now.getTime() + 60_000),
    now,
  });
};

const ok = (result: ReturnType<typeof resolveRepeat>) => {
  if (!result.ok) throw new Error(`expected ok, got: ${result.error}`);
  return result;
};

describe('repeat → cron', () => {
  it('turns the presets into a cron and a plain label', () => {
    expect(repeatToCron({ repeat: 'daily', time: '09:00' })).toEqual({ cron: '0 9 * * *', label: 'every day at 09:00' });
    expect(repeatToCron({ repeat: 'weekdays', time: '08:30' })).toEqual({ cron: '30 8 * * 1-5', label: 'every weekday (Monday to Friday) at 08:30' });
    expect(repeatToCron({ repeat: 'Weekly', time: '10:05', days: 'thu, mon' })).toEqual({ cron: '5 10 * * 1,4', label: 'every Monday and Thursday at 10:05' });
    expect(repeatToCron({ repeat: '0 9 1 * *' })).toEqual({ cron: '0 9 1 * *', label: 'on the schedule "0 9 1 * *"' });
  });

  it('says what is missing or wrong', () => {
    expect(repeatToCron({ repeat: 'daily' })).toEqual({ error: expect.stringContaining('HH:MM') });
    expect(repeatToCron({ repeat: 'daily', time: '9am' })).toEqual({ error: expect.stringContaining('HH:MM') });
    expect(repeatToCron({ repeat: 'weekly', time: '09:00' })).toEqual({ error: expect.stringContaining('days') });
    expect(repeatToCron({ repeat: 'weekly', time: '09:00', days: 'mon,funday' })).toEqual({ error: expect.stringContaining('funday') });
    expect(repeatToCron({ repeat: 'hourly' })).toEqual({ error: expect.stringContaining('5-field cron') });
    expect(repeatToCron({ repeat: '0 99 * * *' })).toEqual({ error: expect.stringContaining('repeat:') });
  });

  it('only a real repeat asks for a series (strict tool calling fills the field)', () => {
    expect(wantsRepeat({ repeat: 'daily' })).toBe(true);
    for (const empty of [undefined, null, '', ' ', 'none', 'once', 'null']) expect(wantsRepeat({ repeat: empty })).toBe(false);
  });
});

describe('resolveRepeat', () => {
  it('runs on the device timezone: 09:00 Istanbul is 06:00 UTC, the first one tomorrow when today\'s has passed', () => {
    const result = ok(resolve({ repeat: 'daily', time: '09:00' }, { deviceTimezone: 'Europe/Istanbul' }));
    expect(result.timezoneSource).toBe('device');
    expect(result.recurrence).toMatchObject({ cron: '0 9 * * *', timezone: 'Europe/Istanbul' });
    expect(result.firstSlot.toISOString()).toBe('2026-11-19T06:00:00.000Z');
    expect(result.firstFireAt.toISOString()).toBe('2026-11-19T06:00:00.000Z');
    expect(result.upcoming.map((d) => d.toISOString())).toEqual([
      '2026-11-19T06:00:00.000Z', '2026-11-20T06:00:00.000Z', '2026-11-21T06:00:00.000Z',
    ]);
  });

  it('a timezone the model names wins over the device; with neither, the agent default is used and said', () => {
    expect(ok(resolve({ repeat: 'daily', time: '09:00', timezone: 'America/New_York' }, { deviceTimezone: 'Europe/Istanbul' })))
      .toMatchObject({ timezoneSource: 'given', recurrence: { timezone: 'America/New_York' } });
    const fallback = ok(resolve({ repeat: 'daily', time: '09:00' }));
    expect(fallback).toMatchObject({ timezoneSource: 'default', recurrence: { timezone: 'UTC' } });
    expect(fallback.firstSlot.toISOString()).toBe('2026-11-18T09:00:00.000Z');
    expect(resolve({ repeat: 'daily', time: '09:00', timezone: 'Mars/Olympus' })).toEqual({ ok: false, error: expect.stringContaining('IANA') });
  });

  it('keeps 09:00 local across a daylight-saving change', () => {
    // New York leaves DST on 2026-11-01: 09:00 EDT = 13:00 UTC, 09:00 EST = 14:00 UTC.
    const result = ok(resolve(
      { repeat: 'daily', time: '09:00', timezone: 'America/New_York' },
      { now: new Date('2026-10-30T12:00:00Z') },
    ));
    expect(result.upcoming.map((d) => d.toISOString())).toEqual([
      '2026-10-30T13:00:00.000Z', '2026-10-31T13:00:00.000Z', '2026-11-01T14:00:00.000Z',
    ]);
    expect(result.upcoming.map((d) => formatLocal(d, 'America/New_York').slice(11))).toEqual(['09:00', '09:00', '09:00']);
  });

  it('a local time that spring-forward skips fires at the first valid time after it', () => {
    // Europe/Berlin skips 02:00–03:00 on 2027-03-28.
    const recurrence = ok(resolve(
      { repeat: 'daily', time: '02:30', timezone: 'Europe/Berlin' },
      { now: new Date('2027-03-27T10:00:00Z'), settings: { ...settings, quietHours: null } },
    )).recurrence;
    const next = nextOccurrence(recurrence, new Date('2027-03-27T02:00:00Z'), 2);
    expect(next).not.toBeNull();
    expect(formatLocal(next!.slot, 'Europe/Berlin').slice(0, 10)).toBe('2027-03-28');
  });

  it('repeats at most once an hour, and never closer than the agent\'s minimum interval', () => {
    expect(resolve({ repeat: '*/30 * * * *' })).toEqual({ ok: false, error: expect.stringContaining('at most once an hour') });
    expect(resolve({ repeat: '0,30 9 * * *' })).toEqual({ ok: false, error: expect.stringContaining('at most once an hour') });
    expect(ok(resolve({ repeat: '0 9-17 * * 1-5' }, { settings: { ...settings, maxPerMonth: 744 } })).recurrence.cron).toBe('0 9-17 * * 1-5');
    const twoHours = resolveRecurringConfig({ enabled: true, minIntervalMinutes: 120, maxPerMonth: 744 }, true);
    expect(resolve({ repeat: '0 9,10 * * *' }, { settings: twoHours })).toEqual({ ok: false, error: expect.stringContaining('60 minutes apart') });
  });

  // PR review (round 2): the minimum interval was checked over 31 days only and not kept by the next occurrences.
  it('a raised minimum interval holds over the whole schedule, and each next occurrence keeps it', () => {
    const daily = resolveRecurringConfig({ enabled: true, minIntervalMinutes: 1440, quietHours: { enabled: false } }, true);
    // 09:00 New York, 20 January to 1 April 2027: on 14 March the clocks go forward, 13 → 14 March is 1380 minutes.
    const refused = resolve(
      { repeat: 'daily', time: '09:00', timezone: 'America/New_York', until: '2027-04-01' },
      { now: new Date('2027-01-20T12:00:00Z'), settings: daily },
    );
    expect(refused).toEqual({ ok: false, error: expect.stringMatching(/1380 minutes apart \(on 2027-03-14, when the clocks change\).*at least 1440 minutes/) });
    // The same schedule ending before the change is valid, and stores its minimum.
    const before = ok(resolve(
      { repeat: 'daily', time: '09:00', timezone: 'America/New_York', until: '2027-03-01' },
      { now: new Date('2027-01-20T12:00:00Z'), settings: daily },
    ));
    expect(before.recurrence.minIntervalMinutes).toBe(1440);
    expect(decodeRecurrence(encodeRecurrence(before.recurrence))?.minIntervalMinutes).toBe(1440);
    // A stored series that crosses the change anyway: the next occurrence keeps 1440 minutes (14 March is passed over).
    const stored = { cron: '0 9 * * *', timezone: 'America/New_York', label: 'every day at 09:00', until: new Date('2027-04-01T00:00:00Z'), minIntervalMinutes: 1440 };
    const fired = new Date('2027-03-13T14:00:00Z');
    const next = followingOccurrence(stored, { slot: fired, firedAt: fired }, 2, fired)!;
    expect(next.slot.toISOString()).toBe('2027-03-15T13:00:00.000Z');
    expect(next.fireAt.getTime() - fired.getTime()).toBeGreaterThanOrEqual(1440 * 60_000);
  });

  it('refuses a schedule that fires more often than the monthly cap', () => {
    const hourly = resolve({ repeat: '0 * * * *' });
    expect(hourly).toEqual({ ok: false, error: expect.stringMatching(/fires about \d+ times in 30 days; this agent allows at most 62/) });
    expect(ok(resolve({ repeat: '0 9,18 * * *' })).recurrence.cron).toBe('0 9,18 * * *');
  });

  it('always ends: the default duration, until (a local day) or count', () => {
    const defaulted = ok(resolve({ repeat: 'daily', time: '09:00' }, { deviceTimezone: 'Europe/Istanbul' }));
    expect(defaulted.endDefaulted).toBe(true);
    expect(defaulted.recurrence.until.toISOString()).toBe(new Date(NOW.getTime() + 30 * 86_400_000).toISOString());
    expect(defaulted.recurrence.count).toBeUndefined();

    const until = ok(resolve({ repeat: 'daily', time: '09:00', until: '2026-12-01' }, { deviceTimezone: 'Europe/Istanbul' }));
    // The end of 2026-12-01 in Istanbul: 20:59:59.999 UTC.
    expect(until.recurrence.until.toISOString()).toBe('2026-12-01T20:59:59.999Z');
    expect(until.endDefaulted).toBe(false);

    const counted = ok(resolve({ repeat: 'daily', time: '09:00', count: 10 }));
    expect(counted.recurrence.count).toBe(10);
    expect(counted.recurrence.until.toISOString()).toBe(new Date(NOW.getTime() + 90 * 86_400_000).toISOString());
    // Strict tool calling sends 0 for "not given".
    expect(ok(resolve({ repeat: 'daily', time: '09:00', count: 0 })).endDefaulted).toBe(true);
  });

  it('refuses an end that is too far, already past, or not a date', () => {
    expect(resolve({ repeat: 'daily', time: '09:00', until: '2027-06-01' })).toEqual({ ok: false, error: expect.stringContaining('at most 90 days') });
    expect(resolve({ repeat: 'daily', time: '09:00', count: 91 })).toEqual({ ok: false, error: expect.stringContaining('at most 90 times') });
    expect(resolve({ repeat: 'daily', time: '09:00', until: '2026-11-17' })).toEqual({ ok: false, error: expect.stringContaining('no occurrence before it ends') });
    expect(resolve({ repeat: 'daily', time: '09:00', until: '2026-02-30' })).toEqual({ ok: false, error: expect.stringContaining('real date') });
    expect(resolve({ repeat: 'daily', time: '09:00', until: '2026-12-01T09:00' })).toEqual({ ok: false, error: expect.stringContaining('with a timezone') });
  });

  it('starts no earlier than `at` when it is ahead', () => {
    const result = ok(resolve({ repeat: 'daily', time: '09:00', at: '2026-11-25T00:00:00Z' }));
    expect(result.firstSlot.toISOString()).toBe('2026-11-25T09:00:00.000Z');
  });
});

describe('quiet hours', () => {
  const quiet = { start: '22:00', end: '07:00' };

  it('moves an occurrence inside the window to its end, never drops it', () => {
    // 23:30 Istanbul → 07:00 the next morning.
    expect(applyQuietHours(new Date('2026-11-18T20:30:00Z'), 'Europe/Istanbul', quiet).toISOString()).toBe('2026-11-19T04:00:00.000Z');
    // 03:00 Istanbul → 07:00 the same morning.
    expect(applyQuietHours(new Date('2026-11-19T00:00:00Z'), 'Europe/Istanbul', quiet).toISOString()).toBe('2026-11-19T04:00:00.000Z');
    // 07:00 and 21:59 are outside.
    expect(applyQuietHours(new Date('2026-11-19T04:00:00Z'), 'Europe/Istanbul', quiet).toISOString()).toBe('2026-11-19T04:00:00.000Z');
    expect(applyQuietHours(new Date('2026-11-18T18:59:00Z'), 'Europe/Istanbul', quiet).toISOString()).toBe('2026-11-18T18:59:00.000Z');
    // Off.
    expect(applyQuietHours(new Date('2026-11-18T20:30:00Z'), 'Europe/Istanbul', null).toISOString()).toBe('2026-11-18T20:30:00.000Z');
  });

  it('a window within one day works too', () => {
    const lunch = { start: '12:00', end: '13:30' };
    expect(applyQuietHours(new Date('2026-11-18T12:15:00Z'), 'UTC', lunch).toISOString()).toBe('2026-11-18T13:30:00.000Z');
    expect(applyQuietHours(new Date('2026-11-18T11:59:00Z'), 'UTC', lunch).toISOString()).toBe('2026-11-18T11:59:00.000Z');
  });

  it('a daily 23:00 fires at 07:00 and the confirmation says so', () => {
    const result = ok(resolve({ repeat: 'daily', time: '23:00' }, { deviceTimezone: 'Europe/Istanbul' }));
    expect(formatLocal(result.firstSlot, 'Europe/Istanbul')).toBe('2026-11-18 23:00');
    expect(formatLocal(result.firstFireAt, 'Europe/Istanbul')).toBe('2026-11-19 07:00');
    expect(describeRecurrence(result.recurrence, { firstFireAt: result.firstFireAt })).toContain('A time between 22:00 and 07:00 moves to 07:00.');
  });

  it('the agent can move or turn the window off', () => {
    expect(resolveRecurringConfig({ enabled: true, quietHours: { enabled: false } }, true).quietHours).toBeNull();
    expect(resolveRecurringConfig({ enabled: true, quietHours: { start: '23:00', end: '06:30' } }, true).quietHours).toEqual({ start: '23:00', end: '06:30' });
    expect(resolveRecurringConfig({ enabled: true, quietHours: { start: 'late', end: '25:00' } }, true).quietHours).toEqual(quiet);
  });
});

describe('the next occurrence', () => {
  const recurrence = {
    cron: '0 9 * * 1-5', timezone: 'Europe/Istanbul', label: 'every weekday (Monday to Friday) at 09:00',
    until: new Date('2026-11-24T21:00:00Z'), count: 4,
  };

  it('follows the cron after the given time and stops at until or count', () => {
    // Friday 2026-11-20 09:00 → Monday 2026-11-23 09:00.
    expect(nextOccurrence(recurrence, new Date('2026-11-20T06:00:00Z'), 2)?.slot.toISOString()).toBe('2026-11-23T06:00:00.000Z');
    expect(nextOccurrence(recurrence, new Date('2026-11-24T06:00:00Z'), 3)).toBeNull(); // after until
    expect(nextOccurrence(recurrence, new Date('2026-11-18T06:00:00Z'), 5)).toBeNull(); // past count
  });

  // PR review: the cursor was the quiet-moved fire time, so a slot between the two was lost.
  it('refuses a schedule whose quiet-moved times would fire together (06:00 and 23:00 both at 07:00)', () => {
    const noon = new Date('2026-11-18T12:00:00Z');
    const refused = resolve({ repeat: '0 6,23 * * *', count: 2 }, { deviceTimezone: 'UTC', now: noon });
    expect(refused).toEqual({ ok: false, error: expect.stringMatching(/quiet hours 22:00–07:00 \(UTC\).*23:00 and 06:00 would both fire around 07:00/) });
    // The same times without quiet hours are a valid schedule.
    const open = resolveRecurringConfig({ enabled: true, quietHours: { enabled: false } }, true);
    expect(ok(resolve({ repeat: '0 6,23 * * *', count: 2 }, { deviceTimezone: 'UTC', now: noon, settings: open })).upcoming.map((d) => d.toISOString()))
      .toEqual(['2026-11-18T23:00:00.000Z', '2026-11-19T06:00:00.000Z']);
  });

  it('moves on from the previous SLOT: a quiet-moved occurrence never makes the next slot be skipped', () => {
    const quietRec = {
      cron: '0 9,23 * * *', timezone: 'UTC', label: 'every day at 09:00 and 23:00',
      until: new Date('2026-12-31T00:00:00Z'), quiet: { start: '22:00', end: '07:00' },
    };
    // 23:00 fires at 07:00; the 09:00 slot after it still comes, then 23:00 → 07:00 again.
    const first = { slot: new Date('2026-11-18T23:00:00Z'), firedAt: new Date('2026-11-19T07:00:00Z') };
    const second = followingOccurrence(quietRec, first, 2, first.firedAt)!;
    expect([second.slot.toISOString(), second.fireAt.toISOString()]).toEqual(['2026-11-19T09:00:00.000Z', '2026-11-19T09:00:00.000Z']);
    const third = followingOccurrence(quietRec, { slot: second.slot, firedAt: second.fireAt }, 3, second.fireAt)!;
    expect([third.slot.toISOString(), third.fireAt.toISOString()]).toEqual(['2026-11-19T23:00:00.000Z', '2026-11-20T07:00:00.000Z']);
  });

  it('the preview is the sequence the series runs, and count counts the occurrences that fire', () => {
    const result = ok(resolve({ repeat: '0 9,23 * * *', count: 3 }, { deviceTimezone: 'UTC', now: new Date('2026-11-18T12:00:00Z') }));
    const ran: string[] = [result.firstFireAt.toISOString()];
    let previous = { slot: result.firstSlot, firedAt: result.firstFireAt };
    for (let index = 2; ; index += 1) {
      const next = followingOccurrence(result.recurrence, previous, index, previous.firedAt);
      if (!next) break;
      ran.push(next.fireAt.toISOString());
      previous = { slot: next.slot, firedAt: next.fireAt };
    }
    expect(ran).toEqual(['2026-11-19T07:00:00.000Z', '2026-11-19T09:00:00.000Z', '2026-11-20T07:00:00.000Z']);
    expect(result.upcoming.map((d) => d.toISOString())).toEqual(ran);

    // A stored series that predates a quiet window (no validation then): two slots that would fire together fire once,
    // and the one passed over is not counted, so count 2 still fires twice.
    const stored = { cron: '0 6,23 * * *', timezone: 'UTC', label: 'x', until: new Date('2026-12-31T00:00:00Z'), count: 2, quiet: { start: '22:00', end: '07:00' } };
    const firedAt = new Date('2026-11-19T07:00:00Z');
    const after = followingOccurrence(stored, { slot: new Date('2026-11-18T23:00:00Z'), firedAt }, 2, firedAt)!;
    expect(after.fireAt.getTime() - firedAt.getTime()).toBeGreaterThanOrEqual(60 * 60_000);
    expect(after.slot.toISOString()).toBe('2026-11-19T23:00:00.000Z');
    expect(followingOccurrence(stored, { slot: after.slot, firedAt: after.fireAt }, 3, after.fireAt)).toBeNull();
  });

  // PR review (round 2): only the slot was checked against the end; quiet hours moved the fire time past it.
  it('quiet hours never move an occurrence past the end: the first one is refused, a later one ends the series', () => {
    const refused = resolve({ repeat: 'daily', time: '23:00', until: '2026-11-18T23:59:59Z' }, { deviceTimezone: 'UTC', now: NOW });
    expect(refused).toEqual({ ok: false, error: expect.stringContaining('would wait for quiet hours (22:00–07:00) to end') });
    // A later occurrence: the 23:00 slot on the last day would fire at 07:00 after the end, so there is none.
    const lastDay = { cron: '0 23 * * *', timezone: 'UTC', label: 'every day at 23:00', until: new Date('2026-11-20T23:59:59Z'), quiet: { start: '22:00', end: '07:00' } };
    const second = nextOccurrence(lastDay, new Date('2026-11-18T23:00:00Z'), 2)!;
    expect(second.fireAt.toISOString()).toBe('2026-11-20T07:00:00.000Z');
    expect(nextOccurrence(lastDay, second.slot, 3)).toBeNull();
    expect(followingOccurrence(lastDay, { slot: second.slot, firedAt: second.fireAt }, 3, second.fireAt)).toBeNull();
  });

  it('after a pause or an outage it resumes at the next slot from now, without spending count on the missed ones', () => {
    const daily = { cron: '0 9 * * *', timezone: 'UTC', label: 'every day at 09:00', until: new Date('2026-12-31T00:00:00Z'), count: 3 };
    const next = nextOccurrence(daily, new Date('2026-11-18T09:00:00Z'), 2, new Date('2026-11-25T12:00:00Z'))!;
    expect(next.slot.toISOString()).toBe('2026-11-26T09:00:00.000Z');
  });
});

describe('the stored schedule', () => {
  it('round-trips, and anything else reads as none', () => {
    const recurrence = { cron: '30 8 * * 1-5', timezone: 'Europe/Istanbul', label: 'every weekday at 08:30', until: new Date('2026-12-18T06:00:00Z'), count: 20, quiet: { start: '22:00', end: '07:00' } };
    expect(decodeRecurrence(encodeRecurrence(recurrence))).toEqual(recurrence);
    expect(decodeRecurrence('not json')).toBeNull();
    expect(decodeRecurrence(JSON.stringify({ c: 'bad', z: 'UTC', u: '2026-12-18T06:00:00Z' }))).toBeNull();
    expect(decodeRecurrence(JSON.stringify({ c: '0 9 * * *', z: 'Nowhere/City', u: '2026-12-18T06:00:00Z' }))).toBeNull();
    expect(decodeRecurrence(undefined)).toBeNull();
  });

  it('describes itself in plain words with the timezone and the end', () => {
    const recurrence = { cron: '0 9 * * *', timezone: 'Europe/Istanbul', label: 'every day at 09:00', until: new Date('2026-12-18T06:00:00Z') };
    expect(describeRecurrence(recurrence, { firstFireAt: new Date('2026-11-19T06:00:00Z'), endDefaulted: true }))
      .toBe('Every day at 09:00 (Europe/Istanbul time), first on 2026-11-19 09:00, until 2026-12-18. No end was given, so it stops on that date.');
    expect(describeRecurrence({ ...recurrence, timezone: 'UTC', count: 5 }))
      .toBe('Every day at 09:00 (UTC), until 2026-12-18 or 5 times, whichever comes first.');
  });
});

describe('the agent settings', () => {
  it('are off by default and only available with reminders on', () => {
    expect(resolveRemindersConfig({ enabled: true }).recurring.available).toBe(false);
    expect(resolveRemindersConfig({ enabled: true, recurring: { enabled: true } }).recurring.available).toBe(true);
    expect(resolveRemindersConfig({ enabled: false, recurring: { enabled: true } }).recurring.available).toBe(false);
  });

  it('default to the safe values and are capped by the platform', () => {
    expect(resolveRecurringConfig({ enabled: true }, true)).toMatchObject({
      maxActiveSeriesPerUser: 5, minIntervalMinutes: 60, maxDurationDays: 90, defaultDurationDays: 30,
      maxOccurrences: 90, maxPerMonth: 62, quietHours: { start: '22:00', end: '07:00' }, defaultTimezone: 'UTC',
    });
    const platform = { enabled: true, maxActiveSeriesPerUser: 3, maxDurationDays: 14, maxOccurrences: 10, maxPerMonth: 31 };
    expect(resolveRecurringConfig({
      enabled: true, maxActiveSeriesPerUser: 50, minIntervalMinutes: 5, maxDurationDays: 365, defaultDurationDays: 60, maxOccurrences: 500, maxPerMonth: 700,
    }, true, platform)).toMatchObject({
      maxActiveSeriesPerUser: 3, minIntervalMinutes: 60, maxDurationDays: 14, defaultDurationDays: 14, maxOccurrences: 10, maxPerMonth: 31,
    });
    expect(resolveRecurringConfig({ enabled: true }, true, { ...platform, enabled: false }).available).toBe(false);
  });
});
