/**
 * Unit - text as PostgreSQL stores it (src/lib/utils/postgresText.ts): no NUL, no lone surrogate, in text and inside
 * JSON (values and keys, at any depth).
 */
import { describe, expect, it } from 'vitest';
import { postgresJsonValue, postgresText, stringifyPostgresJson } from '@/lib/utils/postgresText';

describe('postgresText', () => {
  it('drops every NUL and turns a lone surrogate into U+FFFD; other text is returned as it is', () => {
    expect(postgresText('\u0000a\u0000b\u0000')).toBe('ab');
    expect(postgresText('cut \uD83D')).toBe('cut �');
    expect(postgresText('\uDC00x')).toBe('�x');
    const plain = 'emoji 😀, ünïcödé, a literal \\u0000 escape';
    expect(postgresText(plain)).toBe(plain);
    expect(postgresText('')).toBe('');
  });
});

describe('stringifyPostgresJson', () => {
  it('cleans string values and keys at any depth, and leaves the rest as JSON.stringify writes it', () => {
    const value = {
      text: 'x\u0000y',
      list: ['a\u0000', 1, true, null, { 'k\u0000ey': 'v\uD800' }],
      deep: { deeper: [[['\u0000']]] },
      n: 1.5,
      skipped: undefined,
    };
    const text = stringifyPostgresJson(value);
    expect(text).not.toMatch(/\\u0000|\\ud[89a-f][0-9a-f]{2}/i);
    expect(JSON.parse(text)).toEqual({
      text: 'xy',
      list: ['a', 1, true, null, { key: 'v�' }],
      deep: { deeper: [[['']]] },
      n: 1.5,
    });
  });

  it('a clean value gives exactly what JSON.stringify gives; null and undefined give null', () => {
    const value = { a: [1, 'two', { three: 3 }], b: 'plain', c: new Date('2030-01-01T00:00:00.000Z') };
    expect(stringifyPostgresJson(value)).toBe(JSON.stringify(value));
    expect(stringifyPostgresJson(null)).toBe('null');
    expect(stringifyPostgresJson(undefined)).toBe('null');
    expect(stringifyPostgresJson('x\u0000')).toBe('"x"');
  });

  it('keeps an own `__proto__` key when another key is cleaned, and a key that becomes `__proto__`', () => {
    // As JSON.parse gives them: `__proto__` is an own property.
    const sibling = JSON.parse('{"__proto__":{"keep":true},"bad\\u0000key":1}');
    expect(stringifyPostgresJson(sibling)).toBe('{"__proto__":{"keep":true},"badkey":1}');
    expect(stringifyPostgresJson(JSON.parse('{"__proto__":{"keep":true},"a":1}'))).toBe('{"__proto__":{"keep":true},"a":1}');
    expect(stringifyPostgresJson(JSON.parse('{"__pro\\u0000to__":{"keep":true},"a":1}'))).toBe('{"__proto__":{"keep":true},"a":1}');
    // Nested, and the copy's prototype is not polluted.
    const nested = stringifyPostgresJson({ meta: JSON.parse('{"__proto__":{"polluted":true},"k\\u0000":2}') });
    expect(nested).toBe('{"meta":{"__proto__":{"polluted":true},"k":2}}');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('postgresJsonValue returns the same object when no key changes, and a copy when one does', () => {
    const clean = { a: 1 };
    expect(postgresJsonValue(clean)).toBe(clean);
    expect(postgresJsonValue({ 'a\u0000': 1, b: 2 })).toEqual({ a: 1, b: 2 });
    const list = ['x'];
    expect(postgresJsonValue(list)).toBe(list);
  });
});
