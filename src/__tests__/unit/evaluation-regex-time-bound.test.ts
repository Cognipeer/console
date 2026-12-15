/**
 * Unit tests - dataset-supplied patterns in the evaluation scorers run under a time budget.
 */
import { describe, expect, it } from 'vitest';
import { scoreAssertion } from '@/lib/services/evaluation/scorers/assertionScorer';
import { validateSchema } from '@/lib/services/evaluation/scorers/json';
import { testRegexBounded } from '@/lib/services/guardrail/families/regex';
import type { AssertionScorerConfig, DatasetItem } from '@/lib/services/evaluation/types';

const CONFIG: AssertionScorerConfig = { type: 'assertion' };
const SLOW_PATTERN = '^(a+)+$';
const SLOW_INPUT = `${'a'.repeat(40)}b`;

function item(expected: DatasetItem['expected']): DatasetItem {
  return { id: 'i1', input: [{ role: 'user', content: 'hi' }], expected };
}

describe('testRegexBounded', () => {
  it('answers yes and no, empty matches included', () => {
    expect(testRegexBounded(/ab+/, 'xabbx', 100)).toEqual({ matched: true, timedOut: false });
    expect(testRegexBounded(/^$/, '', 100)).toEqual({ matched: true, timedOut: false });
    expect(testRegexBounded(/z/, 'abc', 100)).toEqual({ matched: false, timedOut: false });
  });

  it('gives up on a pattern that does not finish in time', () => {
    const start = Date.now();
    const out = testRegexBounded(new RegExp(SLOW_PATTERN), SLOW_INPUT, 50);
    expect(out.timedOut).toBe(true);
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

describe('assertion scorer regex', () => {
  it('still passes and fails ordinary patterns', () => {
    expect(scoreAssertion(item({ regex: 'h+i' }), { text: 'say hhi' }, CONFIG).passed).toBe(true);
    expect(scoreAssertion(item({ regex: '^x' }), { text: 'say hhi' }, CONFIG).passed).toBe(false);
  });

  it('fails the check, with a reason, when the pattern does not finish in time', () => {
    const r = scoreAssertion(item({ regex: SLOW_PATTERN }), { text: SLOW_INPUT }, CONFIG);
    expect(r.passed).toBe(false);
    expect(JSON.stringify(r)).toMatch(/did not finish in time/);
  });
});

describe('json schema pattern', () => {
  it('validates ordinary patterns', () => {
    expect(validateSchema('abc', { type: 'string', pattern: '^a' })).toEqual([]);
    expect(validateSchema('abc', { type: 'string', pattern: '^b' })).toHaveLength(1);
  });

  it('reports an error when the pattern does not finish in time', () => {
    const errors = validateSchema(SLOW_INPUT, { type: 'string', pattern: SLOW_PATTERN });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/did not finish in time/);
  });
});
