import { describe, expect, it } from 'vitest';
import { calendarPeriod } from '@/lib/quota/budgetPeriod';

const iso = (date: Date) => date.toISOString();
const hours = (period: { start: Date; end: Date }) => (period.end.getTime() - period.start.getTime()) / 3_600_000;

describe('calendarPeriod', () => {
  it('defaults to UTC', () => {
    const period = calendarPeriod(new Date('2027-05-10T13:45:00Z'), 'perDay');
    expect(period.periodId).toBe('2027-05-10');
    expect(iso(period.start)).toBe('2027-05-10T00:00:00.000Z');
    expect(iso(period.end)).toBe('2027-05-11T00:00:00.000Z');
  });

  it('names a month YYYY-MM and ends it at the next local midnight', () => {
    const period = calendarPeriod(new Date('2027-05-10T13:45:00Z'), 'perMonth', 'UTC');
    expect(period.periodId).toBe('2027-05');
    expect(iso(period.start)).toBe('2027-05-01T00:00:00.000Z');
    expect(iso(period.end)).toBe('2027-06-01T00:00:00.000Z');
  });

  describe('daylight saving (America/New_York)', () => {
    it('the spring-forward day is 23 hours', () => {
      const period = calendarPeriod(new Date('2027-03-14T18:00:00Z'), 'perDay', 'America/New_York');
      expect(period.periodId).toBe('2027-03-14');
      expect(iso(period.start)).toBe('2027-03-14T05:00:00.000Z');
      expect(iso(period.end)).toBe('2027-03-15T04:00:00.000Z');
      expect(hours(period)).toBe(23);
    });

    it('the fall-back day is 25 hours', () => {
      const period = calendarPeriod(new Date('2027-11-07T18:00:00Z'), 'perDay', 'America/New_York');
      expect(period.periodId).toBe('2027-11-07');
      expect(iso(period.start)).toBe('2027-11-07T04:00:00.000Z');
      expect(iso(period.end)).toBe('2027-11-08T05:00:00.000Z');
      expect(hours(period)).toBe(25);
    });

    it('a month that contains a change spans the shifted offsets', () => {
      const period = calendarPeriod(new Date('2027-03-20T12:00:00Z'), 'perMonth', 'America/New_York');
      expect(iso(period.start)).toBe('2027-03-01T05:00:00.000Z');
      expect(iso(period.end)).toBe('2027-04-01T04:00:00.000Z');
    });
  });

  it('Europe/Istanbul is UTC+3 with no daylight saving', () => {
    const period = calendarPeriod(new Date('2027-07-01T21:30:00Z'), 'perDay', 'Europe/Istanbul');
    expect(period.periodId).toBe('2027-07-02');
    expect(iso(period.start)).toBe('2027-07-01T21:00:00.000Z');
    expect(iso(period.end)).toBe('2027-07-02T21:00:00.000Z');
  });

  it('Asia/Kolkata is UTC+05:30', () => {
    const period = calendarPeriod(new Date('2027-01-15T20:00:00Z'), 'perDay', 'Asia/Kolkata');
    expect(period.periodId).toBe('2027-01-16');
    expect(iso(period.start)).toBe('2027-01-15T18:30:00.000Z');
    expect(iso(period.end)).toBe('2027-01-16T18:30:00.000Z');
  });

  it('Pacific/Kiritimati is UTC+14: its day is already the next UTC day', () => {
    const period = calendarPeriod(new Date('2027-01-01T12:00:00Z'), 'perDay', 'Pacific/Kiritimati');
    expect(period.periodId).toBe('2027-01-02');
    expect(iso(period.start)).toBe('2027-01-01T10:00:00.000Z');
    expect(iso(period.end)).toBe('2027-01-02T10:00:00.000Z');
  });

  describe('month ends', () => {
    it('Jan 31 belongs to January, and January ends after 31 days', () => {
      const period = calendarPeriod(new Date('2027-01-31T23:59:59Z'), 'perMonth', 'UTC');
      expect(period.periodId).toBe('2027-01');
      expect(hours(period)).toBe(31 * 24);
    });

    it('April has 30 days', () => {
      const period = calendarPeriod(new Date('2027-04-30T12:00:00Z'), 'perMonth', 'UTC');
      expect(period.periodId).toBe('2027-04');
      expect(iso(period.end)).toBe('2027-05-01T00:00:00.000Z');
    });

    it('February 2028 (leap year) has 29 days', () => {
      const period = calendarPeriod(new Date('2028-02-10T00:00:00Z'), 'perMonth', 'UTC');
      expect(hours(period)).toBe(29 * 24);
      expect(iso(period.end)).toBe('2028-03-01T00:00:00.000Z');
    });

    it('February 2027 has 28 days', () => {
      const period = calendarPeriod(new Date('2027-02-10T00:00:00Z'), 'perMonth', 'UTC');
      expect(hours(period)).toBe(28 * 24);
    });

    it('December rolls into the next year', () => {
      const period = calendarPeriod(new Date('2027-12-31T12:00:00Z'), 'perMonth', 'UTC');
      expect(iso(period.end)).toBe('2028-01-01T00:00:00.000Z');
    });
  });

  describe('the boundary at local midnight', () => {
    it('the start instant is in its own period, the instant before is in the previous one', () => {
      const first = calendarPeriod(new Date('2027-07-10T12:00:00Z'), 'perDay', 'Europe/Istanbul');
      const atStart = calendarPeriod(first.start, 'perDay', 'Europe/Istanbul');
      const beforeStart = calendarPeriod(new Date(first.start.getTime() - 1), 'perDay', 'Europe/Istanbul');
      const atEnd = calendarPeriod(first.end, 'perDay', 'Europe/Istanbul');
      expect(atStart.periodId).toBe(first.periodId);
      expect(beforeStart.periodId).not.toBe(first.periodId);
      expect(atEnd.periodId).not.toBe(first.periodId);
      expect(atEnd.start.getTime()).toBe(first.end.getTime());
    });
  });

  it('counts an unknown zone as UTC instead of throwing', () => {
    const period = calendarPeriod(new Date('2027-05-10T13:45:00Z'), 'perDay', 'Not/AZone');
    expect(period.periodId).toBe('2027-05-10');
  });
});
