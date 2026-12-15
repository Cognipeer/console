/**
 * Mongo side of conversation search: the message store is searched with an escaped regex, never the raw input
 * (the search itself is covered with each provider's conversation list).
 */
import { describe, expect, it } from 'vitest';

import { escapeRegex } from '@/lib/database/provider/conversationSearch';

describe('escapeRegex', () => {
  it('escapes every regex metacharacter', () => {
    const raw = '.*+?^${}()|[]\\';
    const re = new RegExp(escapeRegex(raw));
    expect(re.test(`x${raw}y`)).toBe(true);
    expect(re.test('x')).toBe(false);
  });

  it('takes a percent sign and brackets literally', () => {
    const re = new RegExp(escapeRegex('50% (approx.)'), 'i');
    expect(re.test('cost is 50% (APPROX.)')).toBe(true);
    expect(re.test('cost is 500 approxX')).toBe(false);
  });
});
