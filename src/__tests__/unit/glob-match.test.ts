import { describe, expect, it } from 'vitest';
import { globMatch } from '@/lib/utils/globMatch';
import { matchesAny } from '@/lib/services/crawler/engine/normalize';

describe('globMatch', () => {
  it('matches like an anchored glob where * is any run of characters', () => {
    expect(globMatch('*', '')).toBe(true);
    expect(globMatch('*', 'anything')).toBe(true);
    expect(globMatch('gpt-*', 'gpt-4o')).toBe(true);
    expect(globMatch('gpt-*', 'xgpt-4o')).toBe(false);
    expect(globMatch('*.example.com', 'a.b.example.com')).toBe(true);
    expect(globMatch('*.example.com', 'example.com')).toBe(false);
    expect(globMatch('a*b*c', 'axxbyyc')).toBe(true);
    expect(globMatch('a*b*c', 'axxbyy')).toBe(false);
    expect(globMatch('a**b', 'ab')).toBe(true);
    expect(globMatch('exact', 'exact')).toBe(true);
    expect(globMatch('exact', 'exactly')).toBe(false);
  });

  it('treats regex metacharacters literally', () => {
    expect(globMatch('a.b*', 'a.bc')).toBe(true);
    expect(globMatch('a.b*', 'axbc')).toBe(false);
    expect(globMatch('(a|b)*', 'a')).toBe(false);
  });

  it('stays fast for a pattern with many wildcards against a non-matching value', () => {
    const pattern = `${'a*'.repeat(40)}b`;
    const value = 'a'.repeat(2000);
    const start = Date.now();
    expect(globMatch(pattern, value)).toBe(false);
    expect(Date.now() - start).toBeLessThan(500);
  });
});

describe('crawler host patterns', () => {
  it('keeps case-insensitive wildcard matching', () => {
    expect(matchesAny('Docs.Example.com', ['*.example.com'])).toBe(true);
    expect(matchesAny('example.org', ['*.example.com'])).toBe(false);
    expect(matchesAny('example.com', ['example.com'])).toBe(true);
  });

  it('answers quickly for a many-wildcard pattern', () => {
    const start = Date.now();
    expect(matchesAny('a'.repeat(2000), [`${'a*'.repeat(40)}b`])).toBe(false);
    expect(Date.now() - start).toBeLessThan(500);
  });
});
