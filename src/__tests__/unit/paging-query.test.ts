/**
 * `?limit=` / `?skip=` of a list request (routes) and the LIMIT / OFFSET written into SQL text (Postgres and SQLite
 * mixins): a value the database would reject (NaN, negative, ±Infinity) never reaches it.
 */
import { describe, expect, it } from 'vitest';

import { clampSkip, sqlLimit, sqlLimitOffset } from '@/lib/database/provider/paging';
import { optionalQueryLimit, queryLimit, querySkip } from '@/server/api/utils/pagingQuery';

describe('queryLimit', () => {
  it('reads a whole number of at least 1, capped at max', () => {
    expect(queryLimit('25', 50)).toBe(25);
    expect(queryLimit('25abc', 50)).toBe(25);
    expect(queryLimit(' 7 ', 50)).toBe(7);
    expect(queryLimit('500', 50, 200)).toBe(200);
    expect(queryLimit(12, 50)).toBe(12);
  });

  it.each([undefined, null, '', 'abc', '0', '-5', 'NaN', 'Infinity', '-Infinity', ['5']])('falls back for %j', (raw) => {
    expect(queryLimit(raw, 50, 200)).toBe(50);
  });
});

describe('optionalQueryLimit', () => {
  it('keeps a usable limit and leaves the rest to the service default', () => {
    expect(optionalQueryLimit('10')).toBe(10);
    expect(optionalQueryLimit('9999', 100)).toBe(100);
    for (const raw of [undefined, '', 'abc', '0', '-1']) expect(optionalQueryLimit(raw)).toBeUndefined();
  });
});

describe('querySkip', () => {
  it('reads a whole number of 0 or more; 0 otherwise', () => {
    expect(querySkip('40')).toBe(40);
    expect(querySkip('0')).toBe(0);
    for (const raw of [undefined, '', 'abc', '-1', '-Infinity', {}]) expect(querySkip(raw)).toBe(0);
  });
});

describe('sqlLimit', () => {
  it('keeps every value the database accepted, 0 included', () => {
    expect(sqlLimit(0, 50)).toBe(0);
    expect(sqlLimit(25, 50)).toBe(25);
    expect(sqlLimit(25.9, 50)).toBe(25);
    expect(sqlLimit(900, 50, 500)).toBe(500);
  });

  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined, null, 'abc'])(
    'replaces %j by the fallback',
    (value) => {
      expect(sqlLimit(value, 50)).toBe(50);
    },
  );
});

describe('clampSkip', () => {
  it('is 0 for what OFFSET rejects and keeps the rest', () => {
    expect(clampSkip(30)).toBe(30);
    expect(clampSkip('30')).toBe(30);
    for (const value of [Number.NaN, -1, Number.POSITIVE_INFINITY, undefined, null, 'abc']) expect(clampSkip(value)).toBe(0);
  });
});

describe('sqlLimitOffset', () => {
  it('never writes an OFFSET without a LIMIT (SQLite rejects it); -1 is "no limit"', () => {
    expect(sqlLimitOffset(0, 0)).toBe('');
    expect(sqlLimitOffset(25, 0)).toBe(' LIMIT 25');
    expect(sqlLimitOffset(25, 10)).toBe(' LIMIT 25 OFFSET 10');
    expect(sqlLimitOffset(0, 10)).toBe(' LIMIT -1 OFFSET 10');
  });
});
