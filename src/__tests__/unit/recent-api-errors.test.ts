// @vitest-environment jsdom
/**
 * The list of recent failed API calls: what is recorded and what is not, its order, cap and one entry per failure,
 * how it is sanitized, its sessionStorage copy, whose list it is (binding, sign-out, an answer that arrives under
 * another binding), and the subscription the Help menu reads it through.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RECENT_API_ERRORS_LIMIT,
  bindRecentApiErrors,
  clearRecentApiErrors,
  errorCodeOf,
  getRecentApiErrors,
  noteApiResponse,
  recentApiErrorsBinding,
  recordApiFailure,
  sanitizeErrorCode,
  sanitizeRequestId,
  shouldRecordApiFailure,
  subscribeRecentApiErrors,
  unbindRecentApiErrors,
  type RecentApiError,
} from '@/lib/support/recentApiErrors';

const STORAGE_KEY = 'cgn:recent-api-errors';
// Owner tokens as the server makes them (recentErrorsOwnerOf): 64 hex digits. These two share their first eight, the
// length of the short hash an earlier version compared, which let two accounts collide.
const ALICE = `94a35bcc${'0'.repeat(56)}`;
const BOB = `94a35bcc${'1'.repeat(56)}`;

const entry = (over: Partial<RecentApiError> = {}): RecentApiError => ({
  requestId: 'req-1',
  status: 500,
  code: 'internal_error',
  method: 'GET',
  path: '/api/x',
  at: '2026-11-23T10:00:00.000Z',
  ...over,
});

const answer = (status: number, requestId?: string) =>
  new Response('{}', { status, headers: requestId ? { 'x-request-id': requestId } : {} });

/** Notes an answer to a request sent just now, under the binding in force. */
const note = (input: RequestInfo | URL, init: RequestInit | undefined, response: Response, payload: unknown) =>
  noteApiResponse(input, init, response, payload, recentApiErrorsBinding());

const stored = () => JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? 'null');

/** The module as the next page of the tab loads it: what it knows comes from the stored copy only. */
async function nextPage() {
  vi.resetModules();
  return import('@/lib/support/recentApiErrors');
}

beforeEach(() => {
  clearRecentApiErrors();
  bindRecentApiErrors(ALICE);
});
afterEach(() => {
  clearRecentApiErrors();
  vi.restoreAllMocks();
});

describe('sanitizing', () => {
  it('keeps a request id of safe characters only', () => {
    expect(sanitizeRequestId('3f2c9a1e-7b:4d.5_x')).toBe('3f2c9a1e-7b:4d.5_x');
    for (const bad of ['', 'a b', 'a<b>', 'x'.repeat(129), 42, null, undefined, '<script>']) {
      expect(sanitizeRequestId(bad)).toBeUndefined();
    }
    expect(sanitizeRequestId('x'.repeat(128))).toHaveLength(128);
  });

  it('keeps an error code of safe characters only', () => {
    expect(sanitizeErrorCode('module_not_licensed')).toBe('module_not_licensed');
    for (const bad of ['', 'has space', 'x'.repeat(65), 7, {}, undefined]) expect(sanitizeErrorCode(bad)).toBeUndefined();
  });

  it('reads the code from code, else error.code, sanitized', () => {
    expect(errorCodeOf({ code: 'a_b', error: { code: 'other' } })).toBe('a_b');
    expect(errorCodeOf({ error: { code: 'inner' } })).toBe('inner');
    expect(errorCodeOf({ code: 'bad code', error: 'text' })).toBeUndefined();
    for (const value of [null, undefined, 'x', 3, []]) expect(errorCodeOf(value)).toBeUndefined();
  });
});

describe('shouldRecordApiFailure', () => {
  const should = (status: number, method: string, code?: string, path = '/api/x') =>
    shouldRecordApiFailure({ status, method, path, code });

  it('records a failure of ours and a rate limit, whatever the method', () => {
    for (const method of ['GET', 'HEAD', 'POST', 'DELETE']) {
      expect(should(500, method)).toBe(true);
      expect(should(503, method, 'server_starting')).toBe(true);
      expect(should(429, method)).toBe(true);
    }
  });

  it('records a refused change', () => {
    expect(should(403, 'POST', 'forbidden')).toBe(true);
    expect(should(402, 'PUT', 'module_not_licensed')).toBe(true);
    expect(should(422, 'patch')).toBe(true);
    expect(should(404, 'DELETE', 'tenant_suspended')).toBe(true);
  });

  it('skips a refused read: the console asks those in the background', () => {
    expect(should(403, 'GET', 'forbidden')).toBe(false);
    expect(should(402, 'get', 'module_not_licensed')).toBe(false);
    expect(should(404, 'HEAD', 'tenant_suspended')).toBe(false);
  });

  it('skips successes, other paths, a 401, and a 404 without a code', () => {
    expect(should(399, 'POST')).toBe(false);
    expect(should(500, 'POST', undefined, '/dashboard')).toBe(false);
    expect(should(500, 'POST', undefined, '/apix')).toBe(false);
    expect(should(401, 'POST', 'unauthenticated')).toBe(false);
    expect(should(404, 'POST')).toBe(false);
  });
});

describe('noteApiResponse', () => {
  it('records a failed same-origin call with its request id, code, method and pathname', () => {
    note('/api/agents?limit=5#top', { method: 'post' }, answer(503, 'req-9'), { code: 'authorization_unavailable' });
    expect(getRecentApiErrors()).toEqual([
      expect.objectContaining({ requestId: 'req-9', status: 503, code: 'authorization_unavailable', method: 'POST', path: '/api/agents' }),
    ]);
    expect(Number.isNaN(Date.parse(getRecentApiErrors()[0].at))).toBe(false);
  });

  it('takes the method from a Request, else GET, and the url from a URL object', () => {
    note(new Request('http://localhost:3000/api/a', { method: 'DELETE' }), undefined, answer(500), undefined);
    note(new URL('/api/b', window.location.href), undefined, answer(500), undefined);
    const [b, a] = getRecentApiErrors();
    expect(a).toMatchObject({ method: 'DELETE', path: '/api/a' });
    expect(b).toMatchObject({ method: 'GET', path: '/api/b' });
  });

  it('judges a refusal by the method it was sent with', () => {
    note('/api/x', undefined, answer(403), { code: 'forbidden' });
    note(new Request('http://localhost:3000/api/y'), undefined, answer(403), { code: 'forbidden' });
    expect(getRecentApiErrors()).toEqual([]);
    note(new Request('http://localhost:3000/api/y', { method: 'POST' }), undefined, answer(403), { code: 'forbidden' });
    note('/api/x', { method: 'PUT' }, answer(403), { code: 'forbidden' });
    expect(getRecentApiErrors().map((e) => `${e.method} ${e.path}`)).toEqual(['PUT /api/x', 'POST /api/y']);
  });

  it('leaves the request id out when the answer has none or an unsafe one', () => {
    note('/api/x', undefined, answer(500), undefined);
    note('/api/y', undefined, answer(500, 'bad id'), undefined);
    expect(getRecentApiErrors().map((e) => e.requestId)).toEqual([undefined, undefined]);
  });

  it('ignores another origin, a non-API path, a 401, a code-less 404 and a success', () => {
    const post = { method: 'POST' };
    note('https://other.example/api/x', post, answer(500), undefined);
    note('/dashboard', post, answer(500), undefined);
    note('/api/x', post, answer(401), undefined);
    note('/api/x', post, answer(404), {});
    note('/api/x', post, answer(200), undefined);
    expect(getRecentApiErrors()).toEqual([]);
    note('/api/x', post, answer(404), { code: 'tenant_suspended' });
    expect(getRecentApiErrors()).toHaveLength(1);
  });

  it('never throws', () => {
    expect(() => note('http://[bad', undefined, answer(500), undefined)).not.toThrow();
    expect(() => note({} as never, undefined, {} as Response, undefined)).not.toThrow();
  });

  it('cuts a long path and never keeps a query string', () => {
    note(`/api/${'a'.repeat(400)}?token=secret`, undefined, answer(500), undefined);
    const [recorded] = getRecentApiErrors();
    expect(recorded.path).toHaveLength(200);
    expect(JSON.stringify(recorded)).not.toContain('secret');
  });
});

describe('the list', () => {
  it('keeps the newest first and at most 20', () => {
    for (let i = 0; i < RECENT_API_ERRORS_LIMIT + 5; i += 1) {
      recordApiFailure(entry({ requestId: `req-${i}`, path: `/api/x${i}` }));
    }
    const list = getRecentApiErrors();
    expect(list).toHaveLength(20);
    expect(list[0].requestId).toBe('req-24');
    expect(list[19].requestId).toBe('req-5');
  });

  it('keeps one entry per failure: the newest, at the top, with its reference', () => {
    recordApiFailure(entry({ requestId: 'poll-1', path: '/api/poll' }));
    recordApiFailure(entry({ requestId: 'save-1', method: 'POST', path: '/api/save', status: 403, code: 'forbidden' }));
    for (let i = 2; i <= 30; i += 1) recordApiFailure(entry({ requestId: `poll-${i}`, path: '/api/poll' }));
    expect(getRecentApiErrors().map((e) => e.requestId)).toEqual(['poll-30', 'save-1']);
  });

  it('tells apart failures of another method, status or code on the same path', () => {
    recordApiFailure(entry({ requestId: 'a' }));
    recordApiFailure(entry({ requestId: 'b', method: 'POST' }));
    recordApiFailure(entry({ requestId: 'c', status: 502 }));
    recordApiFailure(entry({ requestId: 'd', code: undefined }));
    expect(getRecentApiErrors().map((e) => e.requestId)).toEqual(['d', 'c', 'b', 'a']);
  });

  it('drops an entry that is not well formed', () => {
    recordApiFailure(entry({ status: 200 }));
    recordApiFailure(entry({ method: 'GET /' }));
    recordApiFailure(entry({ path: 'api/x' }));
    recordApiFailure(entry({ at: 'yesterday' }));
    recordApiFailure({ ...entry(), requestId: 'not safe' });
    expect(getRecentApiErrors().map((e) => e.requestId)).toEqual([undefined]);
  });

  it('gives the same array until the list changes', () => {
    const empty = getRecentApiErrors();
    expect(getRecentApiErrors()).toBe(empty);
    recordApiFailure(entry());
    const one = getRecentApiErrors();
    expect(one).not.toBe(empty);
    expect(getRecentApiErrors()).toBe(one);
  });

  it('tells subscribers about a change, and stops after unsubscribe', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeRecentApiErrors(listener);
    recordApiFailure(entry());
    expect(listener).toHaveBeenCalledTimes(1);
    clearRecentApiErrors();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    bindRecentApiErrors(ALICE);
    recordApiFailure(entry());
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('keeps notifying the others when one listener throws', () => {
    const second = vi.fn();
    const off1 = subscribeRecentApiErrors(() => {
      throw new Error('boom');
    });
    const off2 = subscribeRecentApiErrors(second);
    recordApiFailure(entry());
    expect(second).toHaveBeenCalledTimes(1);
    off1();
    off2();
  });
});

describe('whose list it is', () => {
  it('keeps and shows nothing while nobody is bound', () => {
    clearRecentApiErrors();
    recordApiFailure(entry());
    note('/api/x', { method: 'POST' }, answer(500), undefined);
    expect(getRecentApiErrors()).toEqual([]);
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('gives the same person their list back, also on the next page', async () => {
    recordApiFailure(entry());
    bindRecentApiErrors(ALICE);
    expect(getRecentApiErrors()).toHaveLength(1);
    const fresh = await nextPage();
    expect(fresh.getRecentApiErrors()).toEqual([]);
    fresh.bindRecentApiErrors(ALICE);
    expect(fresh.getRecentApiErrors()).toEqual([entry()]);
  });

  it('starts someone else with an empty list, and tells the subscribers', () => {
    recordApiFailure(entry());
    const listener = vi.fn();
    const off = subscribeRecentApiErrors(listener);
    bindRecentApiErrors(BOB);
    expect(getRecentApiErrors()).toEqual([]);
    expect(listener).toHaveBeenCalled();
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
    off();
  });

  it('starts someone else with an empty list on the next page too: the owner is stored with it', async () => {
    recordApiFailure(entry());
    const fresh = await nextPage();
    fresh.bindRecentApiErrors(BOB);
    expect(fresh.getRecentApiErrors()).toEqual([]);
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('hides the list and keeps nothing once the dashboard is left, until it binds again', () => {
    recordApiFailure(entry({ requestId: 'before' }));
    unbindRecentApiErrors();
    expect(getRecentApiErrors()).toEqual([]);
    recordApiFailure(entry({ requestId: 'while-away', path: '/api/away' }));
    bindRecentApiErrors(ALICE);
    expect(getRecentApiErrors().map((e) => e.requestId)).toEqual(['before']);
  });

  it('stores the owner token it was bound with, whole', () => {
    recordApiFailure(entry());
    expect(stored().owner).toBe(ALICE);
  });

  it('tells apart two people whose tokens share a prefix, in the tab and on the next page', async () => {
    recordApiFailure(entry({ requestId: 'alice-req' }));
    bindRecentApiErrors(BOB);
    expect(getRecentApiErrors()).toEqual([]);

    // Alice again, then she leaves the dashboard without signing out (her session expired) and Bob signs in after a reload.
    bindRecentApiErrors(ALICE);
    recordApiFailure(entry({ requestId: 'alice-req' }));
    unbindRecentApiErrors();
    expect(stored().owner).toBe(ALICE);
    const fresh = await nextPage();
    fresh.bindRecentApiErrors(BOB);
    expect(fresh.getRecentApiErrors()).toEqual([]);
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('empties the list and forgets the owner on sign-out', () => {
    recordApiFailure(entry());
    clearRecentApiErrors();
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
    bindRecentApiErrors(ALICE);
    expect(getRecentApiErrors()).toEqual([]);
  });

  it('binds nothing with a malformed token: not the email, not a short hash', () => {
    const malformed = ['', 'acme\nalice@acme.test', '94a35bcc', ALICE.toUpperCase(), `${ALICE}0`, 'g'.repeat(64)];
    recordApiFailure(entry());
    for (const token of malformed) bindRecentApiErrors(token);
    expect(getRecentApiErrors()).toHaveLength(1);

    clearRecentApiErrors();
    for (const token of malformed) bindRecentApiErrors(token);
    recordApiFailure(entry());
    expect(getRecentApiErrors()).toEqual([]);
  });
});

describe('an answer that arrives under another binding', () => {
  it('is dropped when its request started before a sign-out and someone else signed in since', () => {
    const startedIn = recentApiErrorsBinding();
    clearRecentApiErrors();
    bindRecentApiErrors(BOB);
    noteApiResponse('/api/projects/p1', { method: 'PATCH' }, answer(500, 'alice-req'), undefined, startedIn);
    expect(getRecentApiErrors()).toEqual([]);
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('is dropped when someone else is bound directly, without a sign-out in between', () => {
    const startedIn = recentApiErrorsBinding();
    bindRecentApiErrors(BOB);
    noteApiResponse('/api/projects/p1', { method: 'PATCH' }, answer(500, 'alice-req'), undefined, startedIn);
    expect(getRecentApiErrors()).toEqual([]);
  });

  it('is dropped when it arrives between a sign-out and the next binding', () => {
    const startedIn = recentApiErrorsBinding();
    clearRecentApiErrors();
    noteApiResponse('/api/projects/p1', { method: 'PATCH' }, answer(500, 'alice-req'), undefined, startedIn);
    bindRecentApiErrors(BOB);
    expect(getRecentApiErrors()).toEqual([]);
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('is dropped when its request started before the dashboard bound the list', () => {
    clearRecentApiErrors();
    const startedIn = recentApiErrorsBinding();
    bindRecentApiErrors(BOB);
    noteApiResponse('/api/x', { method: 'POST' }, answer(500, 'early'), undefined, startedIn);
    expect(getRecentApiErrors()).toEqual([]);
  });

  it('is dropped when the dashboard was left and opened again in between', () => {
    const startedIn = recentApiErrorsBinding();
    unbindRecentApiErrors();
    bindRecentApiErrors(ALICE);
    noteApiResponse('/api/x', { method: 'POST' }, answer(500, 'stale'), undefined, startedIn);
    recordApiFailure(entry({ requestId: 'direct' }), startedIn);
    expect(getRecentApiErrors()).toEqual([]);
  });

  it('is kept when its request started under the binding still in force', () => {
    const startedIn = recentApiErrorsBinding();
    bindRecentApiErrors(ALICE);
    noteApiResponse('/api/x', { method: 'POST' }, answer(500, 'mine'), undefined, startedIn);
    expect(getRecentApiErrors().map((e) => e.requestId)).toEqual(['mine']);
  });
});

describe('the sessionStorage copy', () => {
  it('writes every change, with its owner, and removes the copy when cleared', () => {
    recordApiFailure(entry());
    expect(stored()).toEqual({ owner: ALICE, entries: [entry()] });
    clearRecentApiErrors();
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('validates what it reads: bad entries are dropped, unsafe fields cleaned, repeats left out', async () => {
    recordApiFailure(entry());
    const { owner } = stored();
    window.sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        owner,
        entries: [
          entry({ requestId: 'ok-1' }),
          { ...entry(), requestId: '<bad>', code: 'bad code', path: '/api/y?secret=1', message: 'leak', method: 'post' },
          entry({ requestId: 'ok-2' }),
          { ...entry(), status: 200 },
          { ...entry(), at: 'nope' },
          'text',
          null,
        ],
      }),
    );
    const fresh = await nextPage();
    fresh.bindRecentApiErrors(ALICE);
    const list = fresh.getRecentApiErrors();
    expect(list).toHaveLength(2);
    expect(list[0].requestId).toBe('ok-1');
    expect(list[1]).toEqual({ status: 500, method: 'POST', path: '/api/y', at: '2026-11-23T10:00:00.000Z' });
  });

  it('removes, unread, a copy whose owner cannot be told: none, malformed, or the short hash of an earlier version', async () => {
    const values = [
      '{not json',
      '{"a":1}',
      '"x"',
      '[]',
      JSON.stringify([entry()]),
      JSON.stringify({ entries: [entry()] }),
      JSON.stringify({ owner: 'not-a-hash', entries: [entry()] }),
      JSON.stringify({ owner: '94a35bcc', entries: [entry()] }),
      JSON.stringify({ owner: ALICE, entries: 'x' }),
    ];
    for (const value of values) {
      window.sessionStorage.setItem(STORAGE_KEY, value);
      const fresh = await nextPage();
      fresh.bindRecentApiErrors(ALICE);
      expect(fresh.getRecentApiErrors()).toEqual([]);
      expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
    }
  });

  it('keeps working in memory when the storage refuses', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(() => recordApiFailure(entry())).not.toThrow();
    expect(getRecentApiErrors()).toHaveLength(1);
  });
});
