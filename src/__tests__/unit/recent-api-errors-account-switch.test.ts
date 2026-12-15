// @vitest-environment jsdom
/**
 * One person's failed requests never reach the next person signed in on the tab, whatever order the answers arrive
 * in. The real fetch wrapper (LicenseErrorHandler) with answers held back while Alice signs out and Bob signs in,
 * checked in the list, in its stored copy and in what Support is sent.
 */
import { createElement, Fragment } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const apiRequest = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api/client', () => ({ apiRequest }));

import { Notifications } from '@mantine/notifications';
import LicenseErrorHandler from '@/components/providers/LicenseErrorHandler';
import { openSupport } from '@/lib/support/openSupport';
import {
  bindRecentApiErrors,
  clearRecentApiErrors,
  getRecentApiErrors,
  unbindRecentApiErrors,
} from '@/lib/support/recentApiErrors';
import { installDomStubs, mount, type Mounted } from '../helpers/iamCenterUi';

const STORAGE_KEY = 'cgn:recent-api-errors';
// Owner tokens as the server makes them (recentErrorsOwnerOf). These two share their first eight hex digits: the
// length of the short hash an earlier version compared, which let two accounts collide.
const ALICE = `94a35bcc${'0'.repeat(56)}`;
const BOB = `94a35bcc${'1'.repeat(56)}`;

let mounted: Mounted | undefined;
const realFetch = window.fetch;

/** A fetch whose answers the test hands out when it wants: `respond` settles the oldest call still waiting. */
function heldBackFetch() {
  const waiting: Array<(response: Response) => void> = [];
  const fake = vi.fn(() => new Promise<Response>((resolve) => waiting.push(resolve)));
  const respond = (status: number, requestId: string) => {
    const resolve = waiting.shift();
    if (!resolve) throw new Error('no request is waiting');
    resolve(
      new Response(JSON.stringify({ error: 'Boom', code: 'internal_error' }), {
        status,
        headers: { 'Content-Type': 'application/json', 'x-request-id': requestId },
      }),
    );
  };
  return { fake, respond };
}

/** Mounts the wrapper over `fake`, as the root layout does over the browser's fetch. */
async function installWrapper(fake: ReturnType<typeof heldBackFetch>['fake']) {
  window.fetch = fake as unknown as typeof fetch;
  mounted = await mount(createElement(Fragment, null, createElement(Notifications, null), createElement(LicenseErrorHandler)));
}

const stored = () => window.sessionStorage.getItem(STORAGE_KEY) ?? '';

/** The `diagnostics` of the Support request opened now. */
async function supportDiagnostics(): Promise<Record<string, unknown>> {
  expect(await openSupport('en', { summary: 'Help' })).toBe(true);
  return JSON.parse(apiRequest.mock.calls.at(-1)![1].body as string).diagnostics;
}

beforeAll(() => installDomStubs());
beforeEach(() => {
  clearRecentApiErrors();
  apiRequest.mockReset();
  apiRequest.mockResolvedValue({ url: 'https://support.example/handoff' });
  vi.spyOn(window, 'open').mockImplementation(
    () => ({ opener: {}, location: { replace: vi.fn() }, close: vi.fn() }) as unknown as Window,
  );
});
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  window.fetch = realFetch;
  clearRecentApiErrors();
  vi.restoreAllMocks();
});

vi.setConfig({ testTimeout: 20_000 });

describe('the answer to a request of the previous person', () => {
  it('is not kept when it arrives after the sign-out and the next sign-in', async () => {
    const { fake, respond } = heldBackFetch();
    await installWrapper(fake);
    bindRecentApiErrors(ALICE);
    const alicesChange = window.fetch('/api/projects/p1', { method: 'PATCH' });

    clearRecentApiErrors(); // Alice signs out
    bindRecentApiErrors(BOB); // Bob signs in on the same tab
    respond(500, 'alice-req');
    expect((await alicesChange).status).toBe(500);

    expect(getRecentApiErrors()).toEqual([]);
    expect(stored()).not.toContain('alice-req');
    expect(await supportDiagnostics()).not.toHaveProperty('recentApiErrors');

    // Bob's own failure is kept, and only his.
    const bobsChange = window.fetch('/api/projects/p2', { method: 'PATCH' });
    respond(500, 'bob-req');
    await bobsChange;
    expect(getRecentApiErrors().map((e) => e.requestId)).toEqual(['bob-req']);
    expect(stored()).toContain('bob-req');
    expect(stored()).not.toContain('alice-req');
    const diagnostics = await supportDiagnostics();
    expect((diagnostics.recentApiErrors as Array<{ requestId?: string }>).map((e) => e.requestId)).toEqual(['bob-req']);
  });

  it('is not kept when it arrives between the sign-out and the next sign-in', async () => {
    const { fake, respond } = heldBackFetch();
    await installWrapper(fake);
    bindRecentApiErrors(ALICE);
    const alicesChange = window.fetch('/api/projects/p1', { method: 'PATCH' });

    clearRecentApiErrors(); // Alice signs out
    respond(500, 'alice-req');
    expect((await alicesChange).status).toBe(500);
    expect(stored()).not.toContain('alice-req');

    bindRecentApiErrors(BOB); // Bob signs in on the same tab
    expect(getRecentApiErrors()).toEqual([]);
    expect(stored()).not.toContain('alice-req');
    expect(await supportDiagnostics()).not.toHaveProperty('recentApiErrors');
  });

  it('is not kept when it was sent before the dashboard bound the list, nor after the dashboard was left', async () => {
    const { fake, respond } = heldBackFetch();
    await installWrapper(fake);

    // Sent before any binding (the sign-in page), answered once Bob is bound.
    const early = window.fetch('/api/auth/login', { method: 'POST' });
    bindRecentApiErrors(BOB);
    respond(500, 'early-req');
    await early;
    expect(getRecentApiErrors()).toEqual([]);

    // Sent while Bob is on the dashboard, answered after he left it and came back.
    const left = window.fetch('/api/projects/p2', { method: 'PATCH' });
    unbindRecentApiErrors();
    bindRecentApiErrors(BOB);
    respond(500, 'left-req');
    await left;
    expect(getRecentApiErrors()).toEqual([]);
    expect(stored()).toBe('');
  });
});

describe('a list the previous person left behind without signing out (an expired session)', () => {
  async function aliceFailsThenLeaves() {
    const { fake, respond } = heldBackFetch();
    await installWrapper(fake);
    bindRecentApiErrors(ALICE);
    const change = window.fetch('/api/projects/p1', { method: 'PATCH' });
    respond(500, 'alice-req');
    await change;
    expect(getRecentApiErrors()).toHaveLength(1);
    unbindRecentApiErrors(); // the dashboard is left; nobody signed out
    expect(stored()).toContain('alice-req');
  }

  it('is not given to the next person in the same tab', async () => {
    await aliceFailsThenLeaves();
    bindRecentApiErrors(BOB);
    expect(getRecentApiErrors()).toEqual([]);
    expect(stored()).not.toContain('alice-req');
    expect(await supportDiagnostics()).not.toHaveProperty('recentApiErrors');
  });

  it('is not given to the next person after a reload either', async () => {
    await aliceFailsThenLeaves();
    vi.resetModules();
    const store = await import('@/lib/support/recentApiErrors');
    const support = await import('@/lib/support/openSupport');
    store.bindRecentApiErrors(BOB);
    expect(store.getRecentApiErrors()).toEqual([]);
    expect(stored()).not.toContain('alice-req');
    expect(await support.openSupport('en', { summary: 'Help' })).toBe(true);
    expect(JSON.parse(apiRequest.mock.calls.at(-1)![1].body as string).diagnostics).not.toHaveProperty('recentApiErrors');
    store.clearRecentApiErrors();
  });
});

describe('the answer to a request of the person still signed in', () => {
  it('is kept in the list, its stored copy and the Support request', async () => {
    const { fake, respond } = heldBackFetch();
    await installWrapper(fake);
    bindRecentApiErrors(ALICE);
    const change = window.fetch('/api/projects/p1', { method: 'PATCH' });
    respond(500, 'alice-req');
    await change;

    expect(getRecentApiErrors()).toEqual([
      expect.objectContaining({ requestId: 'alice-req', status: 500, method: 'PATCH', path: '/api/projects/p1' }),
    ]);
    expect(stored()).toContain('alice-req');
    const diagnostics = await supportDiagnostics();
    expect((diagnostics.recentApiErrors as Array<{ requestId?: string }>).map((e) => e.requestId)).toEqual(['alice-req']);
  });
});
