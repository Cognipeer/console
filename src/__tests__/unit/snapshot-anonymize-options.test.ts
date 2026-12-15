/**
 * Unit tests — the anonymization options check used by snapshots and imports.
 */

import { describe, expect, it } from 'vitest';
import { assertAnonymizeOptions } from '@/lib/services/snapshots/snapshotService';

describe('assertAnonymizeOptions', () => {
  const base = { strategy: 'mask' as const, salt: 's' };

  it('accepts known pattern-based categories', () => {
    expect(() => assertAnonymizeOptions({ ...base, categories: ['email'] })).not.toThrow();
  });

  it('rejects unknown category ids', () => {
    expect(() => assertAnonymizeOptions({ ...base, categories: ['not_a_category'] })).toThrow(/must only list known categories/);
  });

  it('rejects dictionary/NER-only categories', () => {
    expect(() => assertAnonymizeOptions({ ...base, categories: ['person'] })).toThrow(/must not include "person"/);
  });

  it('treats a custom pattern as enabled unless switched off', () => {
    const opts = { ...base, categories: [], customPatterns: [{ id: 'p', name: 'p', pattern: 'abc' }] } as never;
    expect(() => assertAnonymizeOptions(opts)).not.toThrow();
    expect((opts as { customPatterns: Array<{ enabled: boolean }> }).customPatterns[0].enabled).toBe(true);
  });

  it('rejects options where no detector would run', () => {
    const opts = { ...base, categories: [], customPatterns: [{ id: 'p', name: 'p', pattern: 'abc', enabled: false }] } as never;
    expect(() => assertAnonymizeOptions(opts)).toThrow(/at least one category/);
  });
});
