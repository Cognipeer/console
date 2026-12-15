import { describe, expect, it } from 'vitest';
import { decideLimit } from '@/lib/limits/decide';

describe('decideLimit', () => {
  const base = { kind: 'concurrency' as const, dimension: 'agent' };

  it.each([
    ['off', 5, 5, 'allowed', true],
    ['on', 5, 5, 'refused', false],
    ['on', 5, 4, 'allowed', true],
  ] as const)('mode %s limit %i used %i -> %s', (mode, limit, used, outcome, allowed) => {
    const d = decideLimit({ ...base, mode, limit, used });
    expect(d.outcome).toBe(outcome);
    expect(d.allowed).toBe(allowed);
  });

  it('no limit never refuses', () => {
    expect(decideLimit({ ...base, mode: 'on', used: 1_000_000 }).outcome).toBe('allowed');
  });

  it('limit 0 allows nothing', () => {
    expect(decideLimit({ ...base, mode: 'on', limit: 0, used: 0 }).outcome).toBe('refused');
  });

  it('uses amount', () => {
    expect(decideLimit({ ...base, mode: 'on', limit: 10, used: 6, amount: 4 }).allowed).toBe(true);
    expect(decideLimit({ ...base, mode: 'on', limit: 10, used: 6, amount: 5 }).allowed).toBe(false);
  });

  describe('soft dimensions', () => {
    const soft = { kind: 'seats' as const, dimension: 'portal', mode: 'on' as const, soft: true };

    it('allows passing the limit as an overage, reported but not refused', () => {
      const d = decideLimit({ ...soft, limit: 5, used: 5 });
      expect(d).toMatchObject({ allowed: true, outcome: 'overage', limit: 5, used: 5 });
      expect(d.retryAfterMs).toBeUndefined();
    });

    it('stays allowed inside the limit', () => {
      expect(decideLimit({ ...soft, limit: 5, used: 4 }).outcome).toBe('allowed');
    });

    it('never refuses with no ceiling, however far over', () => {
      expect(decideLimit({ ...soft, limit: 5, used: 1_000 })).toMatchObject({ allowed: true, outcome: 'overage' });
      expect(decideLimit({ ...soft, limit: 0, used: 0 })).toMatchObject({ allowed: true, outcome: 'overage' });
    });

    it('refuses once the ceiling would be passed', () => {
      expect(decideLimit({ ...soft, limit: 5, ceiling: 8, used: 7 })).toMatchObject({ allowed: true, outcome: 'overage' });
      expect(decideLimit({ ...soft, limit: 5, ceiling: 8, used: 8 })).toMatchObject({ allowed: false, outcome: 'refused' });
    });

    it('reads a ceiling below the limit as the limit', () => {
      expect(decideLimit({ ...soft, limit: 5, ceiling: 2, used: 4 }).outcome).toBe('allowed');
      expect(decideLimit({ ...soft, limit: 5, ceiling: 2, used: 5 }).outcome).toBe('refused');
    });

    it('does nothing in off mode, and a hard dimension ignores a ceiling', () => {
      expect(decideLimit({ ...soft, mode: 'off', limit: 5, ceiling: 6, used: 50 }).outcome).toBe('allowed');
      expect(decideLimit({ ...base, mode: 'on', limit: 5, ceiling: 50, used: 5 }).outcome).toBe('refused');
    });
  });

  it('carries retry hints only when over', () => {
    const resetAt = new Date(0);
    const over = decideLimit({ ...base, mode: 'on', limit: 1, used: 1, retryAfterMs: 7, resetAt });
    expect(over.retryAfterMs).toBe(7);
    expect(over.resetAt).toBe(resetAt);
    const ok = decideLimit({ ...base, mode: 'on', limit: 2, used: 1, retryAfterMs: 7, resetAt });
    expect(ok.retryAfterMs).toBeUndefined();
  });
});
