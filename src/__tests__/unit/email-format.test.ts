import { describe, expect, it } from 'vitest';
import { isValidEmailFormat, MAX_EMAIL_LENGTH } from '@/lib/utils/emailFormat';

describe('isValidEmailFormat', () => {
  it('accepts ordinary addresses', () => {
    expect(isValidEmailFormat('a@b.co')).toBe(true);
    expect(isValidEmailFormat('first.last+tag@sub.example.com')).toBe(true);
  });

  it('rejects malformed addresses and non-strings', () => {
    for (const v of ['', 'a', 'a@b', 'a@@b.co', 'a b@c.de', 'a@b..c', 'a@.b.c', 'a@b.c.', undefined, 5, null]) {
      expect(isValidEmailFormat(v)).toBe(false);
    }
  });

  it('refuses over-long input without scanning it', () => {
    expect(isValidEmailFormat(`${'a'.repeat(MAX_EMAIL_LENGTH)}@b.co`)).toBe(false);
  });

  it('answers quickly for long dotted inputs inside the bound', () => {
    const start = Date.now();
    isValidEmailFormat(`a@${'b.'.repeat(150)}`);
    isValidEmailFormat(`a@${'b.'.repeat(150)} `);
    expect(Date.now() - start).toBeLessThan(100);
  });
});
