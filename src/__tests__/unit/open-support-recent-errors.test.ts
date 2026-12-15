// @vitest-environment jsdom
/** Support is opened with the recent failed calls of the tab attached to the diagnostics. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiRequest = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api/client', () => ({ apiRequest }));

import { openSupport } from '@/lib/support/openSupport';
import { bindRecentApiErrors, clearRecentApiErrors, recordApiFailure } from '@/lib/support/recentApiErrors';

const fakeWindow = () => ({ opener: {} as unknown, location: { replace: vi.fn() }, close: vi.fn() });
const sentBody = () => JSON.parse(apiRequest.mock.calls.at(-1)![1].body as string);

beforeEach(() => {
  clearRecentApiErrors();
  bindRecentApiErrors('c'.repeat(64));
  apiRequest.mockReset();
  apiRequest.mockResolvedValue({ url: 'https://support.example/handoff' });
  vi.spyOn(window, 'open').mockImplementation(() => fakeWindow() as unknown as Window);
});
afterEach(() => {
  clearRecentApiErrors();
  vi.restoreAllMocks();
});

describe('openSupport diagnostics', () => {
  it('leaves recentApiErrors out when nothing failed', async () => {
    await openSupport('en', { summary: 'Opened from the console' });
    expect(sentBody().diagnostics).not.toHaveProperty('recentApiErrors');
  });

  it('attaches the ten newest failed calls, with their request ids', async () => {
    for (let i = 0; i < 12; i += 1) {
      recordApiFailure({ requestId: `req-${i}`, status: 500, method: 'GET', path: `/api/x${i}`, at: '2026-11-23T10:00:00.000Z' });
    }
    expect(await openSupport('en', { summary: 'Opened from the console' })).toBe(true);
    const { recentApiErrors } = sentBody().diagnostics;
    expect(recentApiErrors).toHaveLength(10);
    expect(recentApiErrors[0]).toMatchObject({ requestId: 'req-11', status: 500, method: 'GET', path: '/api/x11' });
    expect(recentApiErrors[9].requestId).toBe('req-2');
  });
});
