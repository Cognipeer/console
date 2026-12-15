/**
 * Unit tests — evaluation assertion scorer.
 * Covers equals, contains/notContains, regex, json-schema, json-path, and the
 * no-assertion no-op case.
 */

import { describe, it, expect } from 'vitest';
import { scoreAssertion } from '@/lib/services/evaluation/scorers/assertionScorer';
import type { AssertionScorerConfig, DatasetItem, TargetOutput } from '@/lib/services/evaluation/types';

const CONFIG: AssertionScorerConfig = { type: 'assertion' };

function item(expected: DatasetItem['expected']): DatasetItem {
  return { id: 'i1', input: [{ role: 'user', content: 'hi' }], expected };
}
function out(text: string): TargetOutput {
  return { text };
}

describe('assertionScorer', () => {
  it('skips an item with nothing to check instead of passing for free', () => {
    const r = scoreAssertion(item(undefined), out('anything'), CONFIG);
    expect(r.skipped).toBe(true);
    expect(r.passed).toBe(false);
    expect(r.score).toBe(0);
    expect(r.detail?.reason).toMatch(/no assertion checks/);
  });

  it('skips when the only entries are empty strings (they match every text)', () => {
    const r = scoreAssertion(item({ mustContain: [''], mustNotContain: [''] }), out('abc'), CONFIG);
    expect(r.skipped).toBe(true);
  });

  it('does not throw on non-string equals / mustContain entries', () => {
    const odd = { equals: 42, mustContain: [7, null, true, { a: 1 }], mustNotContain: [3] } as unknown as DatasetItem['expected'];
    const r = scoreAssertion(item(odd), out('42 and 7 and true'), CONFIG);
    expect(r.error).toBeUndefined();
    // equals "42" fails against the full text; contains 7 / true pass; notContains 3 passes.
    expect(r.detail?.total).toBe(4);
    expect(r.detail?.passedCount).toBe(3);
  });

  it('reports a schema keyword it cannot honour as a scorer error', () => {
    const schema = { type: 'object', patternProperties: { '^a': { type: 'string' } } } as unknown as NonNullable<DatasetItem['expected']>['jsonSchema'];
    const r = scoreAssertion(item({ jsonSchema: schema }), out('{"a":"x"}'), CONFIG);
    expect(r.error).toMatch(/patternProperties/);
    expect(r.passed).toBe(false);
  });

  it('json-path: inherited names do not exist, and bracket keys address dotted keys', () => {
    const r = scoreAssertion(
      item({ jsonPath: [{ path: 'toString', exists: false }, { path: '["a.b"]', equals: 1 }] }),
      out('{"a.b":1}'),
      CONFIG,
    );
    expect(r.passed).toBe(true);
  });

  it('passes exact equals (trimmed) and fails otherwise', () => {
    expect(scoreAssertion(item({ equals: 'yes' }), out('  yes \n'), CONFIG).passed).toBe(true);
    expect(scoreAssertion(item({ equals: 'yes' }), out('no'), CONFIG).passed).toBe(false);
  });

  it('handles mustContain / mustNotContain', () => {
    const r = scoreAssertion(item({ mustContain: ['foo', 'bar'], mustNotContain: ['baz'] }), out('foo and bar'), CONFIG);
    expect(r.passed).toBe(true);
    const r2 = scoreAssertion(item({ mustContain: ['foo'], mustNotContain: ['bar'] }), out('foo bar'), CONFIG);
    expect(r2.passed).toBe(false);
  });

  it('computes a partial score from the fraction of checks passed', () => {
    const r = scoreAssertion(item({ mustContain: ['a', 'b', 'c', 'd'] }), out('a b'), CONFIG);
    expect(r.score).toBeCloseTo(0.5, 5);
    expect(r.passed).toBe(false);
  });

  it('evaluates regex and reports invalid patterns as failed', () => {
    expect(scoreAssertion(item({ regex: '^\\d{3}$' }), out('123'), CONFIG).passed).toBe(true);
    expect(scoreAssertion(item({ regex: '(' }), out('123'), CONFIG).passed).toBe(false);
  });

  it('validates a minimal JSON schema against parsed output', () => {
    const schema = { type: 'object' as const, required: ['name', 'age'], properties: { name: { type: 'string' as const }, age: { type: 'integer' as const } } };
    expect(scoreAssertion(item({ jsonSchema: schema }), out('{"name":"x","age":3}'), CONFIG).passed).toBe(true);
    expect(scoreAssertion(item({ jsonSchema: schema }), out('{"name":"x","age":"old"}'), CONFIG).passed).toBe(false);
    expect(scoreAssertion(item({ jsonSchema: schema }), out('not json'), CONFIG).passed).toBe(false);
  });

  it('extracts JSON from fenced / chatty output for schema checks', () => {
    const schema = { type: 'object' as const, required: ['ok'] };
    const text = 'Sure! Here you go:\n```json\n{"ok": true}\n```';
    expect(scoreAssertion(item({ jsonSchema: schema }), out(text), CONFIG).passed).toBe(true);
  });

  it('evaluates json-path existence and equality', () => {
    const text = '{"data":{"items":[{"name":"alpha"}]}}';
    const r = scoreAssertion(
      item({ jsonPath: [{ path: 'data.items[0].name', equals: 'alpha' }, { path: 'data.missing', exists: false }] }),
      out(text),
      CONFIG,
    );
    expect(r.passed).toBe(true);
    const r2 = scoreAssertion(item({ jsonPath: [{ path: 'data.items[0].name', equals: 'beta' }] }), out(text), CONFIG);
    expect(r2.passed).toBe(false);
  });

  it('reports a regex pattern longer than 500 characters as a check failure', () => {
    const r = scoreAssertion(item({ regex: 'a'.repeat(501) }), out('a'.repeat(501)), CONFIG);
    expect(r.passed).toBe(false);
    expect(JSON.stringify(r.detail)).toContain('500');
  });

  it('reports a regex pattern that does not compile as a check failure', () => {
    const r = scoreAssertion(item({ regex: '(' }), out('x'), CONFIG);
    expect(r.passed).toBe(false);
  });

  it('runs the regex against the first 10000 characters of the output only', () => {
    const text = 'a'.repeat(10000) + 'needle';
    expect(scoreAssertion(item({ regex: 'needle' }), out(text), CONFIG).passed).toBe(false);
    expect(scoreAssertion(item({ regex: '^a+$' }), out(text), CONFIG).passed).toBe(true);
  });

  it('respects the configured weight', () => {
    const r = scoreAssertion(item({ equals: 'x' }), out('x'), { type: 'assertion', weight: 3 });
    expect(r.weight).toBe(3);
  });
});
