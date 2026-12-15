/**
 * The Dynamic LLM page's decider figures. A rule-based route's log holds them as null on MongoDB; the page crashed on
 * `null.toFixed` ("This page could not be loaded") as soon as such a router had traffic.
 */
import { describe, expect, it } from 'vitest';
import { deciderLatencyShare, describeDeciderAnswer } from '@/components/models/detail/routingDecider';

describe('routing decider figures', () => {
  it('reads null figures (MongoDB, rule-based route) as none', () => {
    const fromMongo = { deciderLatencyMs: null, deciderProbability: null, deciderConfidence: null, deciderMargin: null };
    expect(describeDeciderAnswer(fromMongo)).toBe('');
    expect(deciderLatencyShare(fromMongo.deciderLatencyMs, 1200)).toBeNull();
  });

  it('reads omitted figures (SQLite) as none', () => {
    expect(describeDeciderAnswer({})).toBe('');
    expect(deciderLatencyShare(undefined, 1200)).toBeNull();
  });

  it('describes a model-based route', () => {
    expect(describeDeciderAnswer({ deciderProbability: 0.912, deciderConfidence: 0.8, deciderMargin: 0.25 }))
      .toBe('p 0.91 · confidence 0.80 · margin 0.25');
    expect(deciderLatencyShare(300, 1200)).toBe(25);
  });
});
