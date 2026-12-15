// @vitest-environment jsdom
/**
 * The owner token of the tab's recent failed requests: the server's SHA-256 digest of the workspace and the account.
 * Two accounts never share one (the short client-side hash of an earlier version let two collide), and it says nothing
 * about who the person is.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { recentErrorsOwnerOf } from '@/lib/support/recentErrorsOwner';
import {
  bindRecentApiErrors,
  clearRecentApiErrors,
  getRecentApiErrors,
  recordApiFailure,
} from '@/lib/support/recentApiErrors';

afterEach(() => clearRecentApiErrors());

describe('recentErrorsOwnerOf', () => {
  it('is 64 hex digits, the same for the same account', () => {
    const token = recentErrorsOwnerOf('t1', 'u1');
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(recentErrorsOwnerOf('t1', 'u1')).toBe(token);
  });

  it('differs for another account, another workspace, and ids split differently', () => {
    const tokens = new Set([
      recentErrorsOwnerOf('t1', 'u1'),
      recentErrorsOwnerOf('t1', 'u2'),
      recentErrorsOwnerOf('t2', 'u1'),
      recentErrorsOwnerOf('a\nb', 'c'),
      recentErrorsOwnerOf('a', 'b\nc'),
    ]);
    expect(tokens.size).toBe(5);
  });

  it('does not carry the ids it is made of', () => {
    const token = recentErrorsOwnerOf('6560f0c2a1b2c3d4e5f60718', '6560f0c2a1b2c3d4e5f60719');
    expect(token).not.toContain('6560f0c2');
  });

  it('is what the store binds to: one account\'s list is not another\'s', () => {
    bindRecentApiErrors(recentErrorsOwnerOf('t1', 'u1'));
    recordApiFailure({ requestId: 'u1-req', status: 500, method: 'POST', path: '/api/x', at: '2026-11-24T10:00:00.000Z' });
    expect(getRecentApiErrors()).toHaveLength(1);
    bindRecentApiErrors(recentErrorsOwnerOf('t1', 'u2'));
    expect(getRecentApiErrors()).toEqual([]);
  });
});
