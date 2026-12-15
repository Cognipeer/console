import { describe, expect, it } from 'vitest';
import { detokenize } from '@/lib/services/pii/detector';

describe('detokenize', () => {
  it('restores each token once and leaves unknown tokens', () => {
    const vault = {
      '[PHONE_1]': { value: '555-0100', category: 'phone' },
      '[PHONE_12]': { value: '555-0112', category: 'phone' },
    } as any;
    expect(detokenize('a [PHONE_12] b [PHONE_1] c [EMAIL_1]', vault)).toBe('a 555-0112 b 555-0100 c [EMAIL_1]');
  });

  it('never re-scans a restored value', () => {
    const vault = {
      '[A_1]': { value: '[A_2][A_2]', category: 'x' },
      '[A_2]': { value: '[A_3][A_3]', category: 'x' },
      '[A_3]': { value: 'end', category: 'x' },
    } as any;
    expect(detokenize('[A_1]', vault)).toBe('[A_2][A_2]');
  });

  it('does not expand a chain of doubling tokens', () => {
    const vault: Record<string, { value: string; category: string }> = {};
    for (let i = 1; i <= 30; i += 1) {
      vault[`[T_${i}]`] = { value: `[T_${i + 1}][T_${i + 1}]`, category: 'x' };
    }
    const out = detokenize('[T_1]', vault as any);
    expect(out.length).toBeLessThan(1000);
  });

  it('treats tokens as literals and ignores inherited object keys', () => {
    const vault = { '[A.1]': { value: 'x', category: 'c' } } as any;
    expect(detokenize('[A.1] [AX1] constructor', vault)).toBe('x [AX1] constructor');
  });
});
