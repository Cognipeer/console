import { describe, expect, it } from 'vitest';
import { mergeCategoriesForEngine } from '@/components/pii/mergeCategories';

describe('mergeCategoriesForEngine', () => {
  it('keeps shared categories, drops old-only ones and defaults new-only ones', () => {
    const current = { email: false, creditCard: true, tc_kimlik: true };
    const defaults = { email: true, creditCard: false, person: true, location: false };
    expect(mergeCategoriesForEngine(current, defaults)).toEqual({
      email: false,
      creditCard: true,
      person: true,
      location: false,
    });
  });

  it('returns the defaults when nothing is shared', () => {
    expect(mergeCategoriesForEngine({ a: true }, { b: false })).toEqual({ b: false });
  });

  it('does not mutate its inputs', () => {
    const current = { email: false };
    const defaults = { email: true };
    mergeCategoriesForEngine(current, defaults);
    expect(current).toEqual({ email: false });
    expect(defaults).toEqual({ email: true });
  });
});
