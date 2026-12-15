/**
 * What a caller below MCP write may know of a server's connector secret (`headerSecretStatusForReader`): that one is set,
 * how it was made, which generation and when, and whether the previous one still works. Not how long a typed value is,
 * and not who set it. The store's own status (`getHeaderSecretStatus`) is unchanged: the connector admission and the
 * administrator who sets the secret read the whole of it.
 */
import { describe, expect, it } from 'vitest';
import { headerSecretStatusForReader, type HeaderSecretStatus } from '@/lib/services/mcp/headerSecret';

const FULL: HeaderSecretStatus = {
  set: true,
  source: 'custom',
  length: 24,
  generation: 3,
  setAt: '2026-12-01T10:00:00.000Z',
  setBy: 'user-42',
  previousValidUntil: '2026-12-01T11:00:00.000Z',
};

describe('headerSecretStatusForReader', () => {
  it('drops the length and who set it, and keeps the rest', () => {
    const view = headerSecretStatusForReader(FULL);
    expect(view).toEqual({
      set: true,
      source: 'custom',
      generation: 3,
      setAt: '2026-12-01T10:00:00.000Z',
      previousValidUntil: '2026-12-01T11:00:00.000Z',
    });
    expect(view).not.toHaveProperty('length');
    expect(view).not.toHaveProperty('setBy');
  });

  it('does not show the hint of a generated value (the last characters of a secret are for the person who manages it)', () => {
    const view = headerSecretStatusForReader({ set: true, source: 'generated', hint: 'a1B2', length: 49, generation: 1, setAt: '2026-12-01T10:00:00.000Z', setBy: 'user-42' });
    expect(view).toEqual({ set: true, source: 'generated', generation: 1, setAt: '2026-12-01T10:00:00.000Z' });
    expect(view).not.toHaveProperty('hint');
  });

  it('says only that there is none when there is none', () => {
    expect(headerSecretStatusForReader({ set: false })).toEqual({ set: false });
    expect(headerSecretStatusForReader({ set: false, length: 5, setBy: 'x' } as HeaderSecretStatus)).toEqual({ set: false });
  });

  it('leaves a field out of the answer unless it is listed: a field added to the status later stays hidden', () => {
    const view = headerSecretStatusForReader({ ...FULL, digest: 'abc', salt: 'def', somethingNew: 1 } as unknown as HeaderSecretStatus);
    expect(Object.keys(view).sort()).toEqual(['generation', 'previousValidUntil', 'set', 'setAt', 'source']);
  });

  it('does not change the status it was given', () => {
    const before = JSON.stringify(FULL);
    headerSecretStatusForReader(FULL);
    expect(JSON.stringify(FULL)).toBe(before);
  });
});
