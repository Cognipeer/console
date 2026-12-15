import { describe, it, expect } from 'vitest';
import {
  PII_GROUPS,
  PII_TEST_EXAMPLES,
  buildSegments,
  formatMs,
  groupsInUse,
  piiGroupOf,
} from '@/components/pii/piiTestHelpers';
import { PII_CATEGORIES } from '@/lib/services/pii/categories';
import { COGNIPEER_PII_CATEGORIES } from '@/lib/services/pii/cognipeerCategories';

describe('piiGroupOf', () => {
  it('maps the ids of the regex catalog and of the cognipeer catalog to a group', () => {
    expect(piiGroupOf('tc_kimlik')).toBe('id');
    expect(piiGroupOf('tr_iban')).toBe('money');
    expect(piiGroupOf('iban')).toBe('money');
    expect(piiGroupOf('creditCard')).toBe('money');
    expect(piiGroupOf('email')).toBe('contact');
    expect(piiGroupOf('tr_phone')).toBe('contact');
    expect(piiGroupOf('person')).toBe('name');
    expect(piiGroupOf('ipAddress')).toBe('tech');
  });

  it('puts unknown and custom categories into "other"', () => {
    expect(piiGroupOf('my_custom_employee_id')).toBe('other');
    expect(piiGroupOf('')).toBe('other');
    expect(piiGroupOf('constructor')).toBe('other');
  });

  it('classifies every category of both catalogs into a known group', () => {
    const ids = new Set<string>([...PII_CATEGORIES.map((c) => c.id), ...COGNIPEER_PII_CATEGORIES.map((c) => c.id)]);
    expect(ids.size).toBeGreaterThan(25);
    for (const id of ids) expect(PII_GROUPS).toContain(piiGroupOf(id));
  });

  it('leaves no category of either catalog in "other"', () => {
    const ids = new Set<string>([...PII_CATEGORIES.map((c) => c.id), ...COGNIPEER_PII_CATEGORIES.map((c) => c.id)]);
    expect([...ids].filter((id) => piiGroupOf(id) === 'other')).toEqual([]);
  });
});

describe('buildSegments', () => {
  const text = 'Mail a@example.com or call 0532 123 45 67 now';
  const mail = { start: 5, end: 18, category: 'email' };
  const phone = { start: 27, end: 41, category: 'tr_phone' };

  it('splits the text around the findings and loses no character', () => {
    const segs = buildSegments(text, [phone, mail]);
    expect(segs.map((s) => s.text).join('')).toBe(text);
    expect(segs.filter((s) => s.finding).map((s) => s.text)).toEqual(['a@example.com', '0532 123 45 67']);
  });

  it('returns the whole text as one plain segment without findings', () => {
    expect(buildSegments('abc', [])).toEqual([{ text: 'abc' }]);
    expect(buildSegments('', [])).toEqual([]);
  });

  it('keeps the longest of findings that start together and skips overlapped ones', () => {
    const short = { start: 5, end: 10, category: 'url' };
    const long = { start: 5, end: 18, category: 'email' };
    const inner = { start: 8, end: 12, category: 'username' };
    const segs = buildSegments(text, [short, inner, long]);
    expect(segs.filter((s) => s.finding).map((s) => s.finding?.category)).toEqual(['email']);
    expect(segs.map((s) => s.text).join('')).toBe(text);
  });

  it('ignores empty spans and clamps spans that run past the end', () => {
    const segs = buildSegments('abcdef', [
      { start: 2, end: 2 },
      { start: 4, end: 99 },
    ]);
    expect(segs).toEqual([{ text: 'abcd' }, { text: 'ef', finding: { start: 4, end: 99 } }]);
  });
});

describe('groupsInUse / formatMs', () => {
  it('lists each used group once, in order of appearance', () => {
    expect(groupsInUse([{ category: 'email' }, { category: 'tc_kimlik' }, { category: 'phone' }])).toEqual([
      'contact',
      'id',
    ]);
    expect(groupsInUse([])).toEqual([]);
  });

  it('formats latency', () => {
    expect(formatMs(3.456)).toBe('3.5 ms');
    expect(formatMs(12.6)).toBe('13 ms');
  });
});

describe('PII_TEST_EXAMPLES', () => {
  it('has unique keys and only test values', () => {
    const keys = PII_TEST_EXAMPLES.map((e) => e.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const e of PII_TEST_EXAMPLES) {
      expect(e.text.length).toBeGreaterThan(10);
      for (const m of e.text.match(/[\w.+-]+@[\w.-]+\.\w+/g) ?? []) expect(m.endsWith('@example.com')).toBe(true);
    }
  });
});
