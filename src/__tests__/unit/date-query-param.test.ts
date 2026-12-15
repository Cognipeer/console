/**
 * The `from` / `to` bounds of a list or report read are parsed once, at the route: every provider gets the same
 * canonical ISO text, and a bound that is not a date is a 400 instead of a provider failing on it (Postgres: invalid
 * timestamp; Postgres and SQLite: `.toISOString` of an Invalid Date) or MongoDB reading it as 1970-01-01.
 */
import { describe, expect, it } from 'vitest';

import {
  InvalidDateQueryParamError,
  dateOf,
  parseDateQueryParam,
  parseDateQueryRange,
} from '@/lib/utils/dateQueryParam';

describe('parseDateQueryParam', () => {
  it('reads ISO text as the instant MongoDB read it (new Date(text))', () => {
    for (const text of ['2026-08-01T00:00:00.000Z', '2026-08-01T03:00:00+03:00', '2026-08-01', '2026-08-01T00:00:00Z']) {
      expect(parseDateQueryParam(text, 'from')?.toISOString()).toBe(new Date(text).toISOString());
    }
    expect(parseDateQueryParam('2026-08-01T03:00:00+03:00', 'from')?.toISOString()).toBe('2026-08-01T00:00:00.000Z');
  });

  it('reads digits as epoch milliseconds', () => {
    expect(parseDateQueryParam('1754006400000', 'from')?.toISOString()).toBe('2025-08-01T00:00:00.000Z');
    expect(parseDateQueryParam(' 1754006400000 ', 'to')?.toISOString()).toBe('2025-08-01T00:00:00.000Z');
  });

  it('keeps a Date', () => {
    const date = new Date('2026-08-01T00:00:00.000Z');
    expect(parseDateQueryParam(date, 'from')).toBe(date);
  });

  it('treats absent, empty and blank as no bound', () => {
    for (const value of [undefined, null, '', '   ']) {
      expect(parseDateQueryParam(value, 'from')).toBeUndefined();
    }
  });

  it.each([
    'notadate',
    'undefined',
    '2026-13-45',
    '1e400',
    // Outside the years 1–9999: Postgres cannot read them back.
    '99999999999999999',
    '-99999999999999',
    '0000-01-01T00:00:00.000Z',
  ])('refuses %j', (value) => {
    expect(() => parseDateQueryParam(value, 'to')).toThrow(InvalidDateQueryParamError);
  });

  it('refuses an invalid Date and a value of another type', () => {
    expect(() => parseDateQueryParam(new Date('x'), 'from')).toThrow(InvalidDateQueryParamError);
    expect(() => parseDateQueryParam(['2026-08-01'], 'from')).toThrow(InvalidDateQueryParamError);
    expect(() => parseDateQueryParam(1754006400000, 'from')).toThrow(InvalidDateQueryParamError);
  });
});

describe('parseDateQueryRange', () => {
  it('returns canonical ISO text and leaves absent bounds out', () => {
    expect(parseDateQueryRange({ from: '2026-08-01', to: '1754006400000' })).toEqual({
      from: '2026-08-01T00:00:00.000Z',
      to: '2025-08-01T00:00:00.000Z',
    });
    expect(parseDateQueryRange({})).toEqual({});
    expect(parseDateQueryRange({ from: '', to: null })).toEqual({});
  });

  it('names the bound that is not a date', () => {
    expect(parseDateQueryRange({ from: 'notadate' })).toEqual({ error: expect.stringContaining('`from`') });
    expect(parseDateQueryRange({ from: '2026-08-01', to: 'notadate' })).toEqual({ error: expect.stringContaining('`to`') });
  });

  it('reads a calendar-day `to` as the end of that day when asked to', () => {
    expect(parseDateQueryRange({ from: '2026-08-01', to: '2026-08-02' }, { toEndOfDay: true })).toEqual({
      from: '2026-08-01T00:00:00.000Z',
      to: '2026-08-02T23:59:59.999Z',
    });
    expect(parseDateQueryRange({ to: '2026-08-02T10:00:00.000Z' }, { toEndOfDay: true })).toEqual({
      to: '2026-08-02T10:00:00.000Z',
    });
    expect(parseDateQueryRange({ to: '2026-08-02' })).toEqual({ to: '2026-08-02T00:00:00.000Z' });
    expect(parseDateQueryRange({ to: '2026-99-99' }, { toEndOfDay: true })).toEqual({
      error: expect.stringContaining('`to`'),
    });
  });
});

describe('dateOf', () => {
  it('turns a parsed bound back into a Date and leaves an absent one absent', () => {
    expect(dateOf('2026-08-01T00:00:00.000Z')?.toISOString()).toBe('2026-08-01T00:00:00.000Z');
    expect(dateOf(undefined)).toBeUndefined();
  });
});
