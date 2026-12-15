// @vitest-environment jsdom
/**
 * The dashboard's error page: its text in the console's language, the reference a person can pass on (the request id
 * of a failed API call, else Next's digest), and the report to Support with that request id.
 * (createElement, not JSX: the suite only collects `.test.ts`.)
 */
import { createElement as h } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { click, installDomStubs, mount, q, settle, type Mounted } from '../helpers/iamCenterUi';

const support = vi.hoisted(() => ({
  available: true,
  isSupportAvailable: vi.fn(),
  openSupport: vi.fn(),
}));
vi.mock('@/lib/support/openSupport', () => ({
  isSupportAvailable: support.isSupportAvailable,
  openSupport: support.openSupport,
}));

const notify = vi.hoisted(() => ({ show: vi.fn() }));
vi.mock('@mantine/notifications', () => ({ notifications: { show: notify.show } }));

import DashboardError from '@/app/dashboard/error';
import { ApiError } from '@/lib/api/client';

let mounted: Mounted | undefined;
beforeAll(() => installDomStubs());
beforeEach(() => {
  support.isSupportAvailable.mockReset().mockResolvedValue(true);
  support.openSupport.mockReset().mockResolvedValue(true);
  notify.show.mockReset();
});
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
});

vi.setConfig({ testTimeout: 20_000 });

const plainError = (digest?: string) => Object.assign(new Error('boom'), { digest });

async function page(error: Error & { digest?: string }, locale = 'en') {
  mounted = await mount(h(DashboardError, { error, reset: () => undefined }), locale);
  await settle(0);
}

describe('Dashboard error page text', () => {
  it('speaks English with Support available', async () => {
    await page(plainError());
    const text = mounted?.host.textContent ?? '';
    expect(text).toContain('This page could not be loaded');
    expect(text).toContain('report it to Support');
    expect(text).toContain('Try again');
    expect(text).toContain('Report to Support');
  });

  it('speaks Turkish for a Turkish console', async () => {
    await page(plainError(), 'tr');
    const text = mounted?.host.textContent ?? '';
    expect(text).toContain('Bu sayfa yüklenemedi');
    expect(text).toContain('Tekrar dene');
    expect(text).toContain('Destek\'e bildir');
  });

  it('sends the person to an administrator when Support is not set up', async () => {
    support.isSupportAvailable.mockResolvedValue(false);
    await page(plainError('dig-1'));
    const text = mounted?.host.textContent ?? '';
    expect(text).toContain('send the reference below to your administrator');
    expect(text).not.toContain('Report to Support');
    expect(text).toContain('Try again');
  });
});

describe('Dashboard error page reference', () => {
  it('shows the request id of a failed API call, selectable and copyable', async () => {
    await page(new ApiError('Forbidden', 403, undefined, { requestId: 'req-42' }));
    const reference = q('[data-testid="dashboard-error-reference"]');
    expect(reference?.textContent).toContain('Reference: req-42');
    expect(reference?.querySelector('button[aria-label="Copy reference"]')).not.toBeNull();
  });

  it('falls back to the digest of a server-side render error', async () => {
    await page(plainError('digest-9'));
    expect(q('[data-testid="dashboard-error-reference"]')?.textContent).toContain('Reference: digest-9');
  });

  it('prefers the request id over the digest', async () => {
    const error = Object.assign(new ApiError('Boom', 500, undefined, { requestId: 'req-7' }), { digest: 'digest-9' });
    await page(error);
    expect(q('[data-testid="dashboard-error-reference"]')?.textContent).toContain('req-7');
    expect(q('[data-testid="dashboard-error-reference"]')?.textContent).not.toContain('digest-9');
  });

  it('has no reference line without either', async () => {
    await page(plainError());
    expect(q('[data-testid="dashboard-error-reference"]')).toBeNull();
  });

  it('labels the reference in Turkish', async () => {
    await page(plainError('digest-9'), 'tr');
    expect(q('[data-testid="dashboard-error-reference"]')?.textContent).toContain('Referans: digest-9');
  });
});

describe('Report to Support', () => {
  const report = () => [...document.body.querySelectorAll('button')].find((b) => /Report to Support|Destek'e bildir/.test(b.textContent ?? ''));

  it('passes the request id, the error and the console language', async () => {
    await page(new ApiError('Forbidden', 403, undefined, { requestId: 'req-42' }));
    await click(report());
    expect(support.openSupport).toHaveBeenCalledTimes(1);
    const [locale, diagnostic] = support.openSupport.mock.calls[0];
    expect(locale).toBe('en');
    expect(diagnostic).toMatchObject({
      summary: 'Forbidden',
      category: 'dashboard_error',
      requestId: 'req-42',
      error: { name: 'ApiError', message: 'Forbidden' },
    });
    expect(notify.show).not.toHaveBeenCalled();
  });

  // The i18n provider copies the locale to the document on mount, so the document is changed after it to tell the two
  // apart: the page once read the document's language.
  it('uses the console language, not the document language (Turkish console)', async () => {
    await page(plainError('d'), 'tr');
    document.documentElement.lang = 'en';
    await click(report());
    expect(support.openSupport.mock.calls[0][0]).toBe('tr');
    expect(support.openSupport.mock.calls[0][1].requestId).toBeUndefined();
  });

  it('uses the console language, not the document language (English console)', async () => {
    await page(plainError('d'), 'en');
    document.documentElement.lang = 'tr';
    await click(report());
    expect(support.openSupport.mock.calls[0][0]).toBe('en');
  });

  it('tells the person when Support could not be opened', async () => {
    support.openSupport.mockResolvedValue(false);
    await page(plainError());
    await click(report());
    expect(notify.show).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Support could not be opened. Try again, or send the reference to your administrator.',
        color: 'red',
      }),
    );
  });

  it('stays quiet when the handoff throws', async () => {
    support.openSupport.mockRejectedValue(new Error('no'));
    await page(plainError());
    await click(report());
    expect(notify.show).not.toHaveBeenCalled();
  });
});
