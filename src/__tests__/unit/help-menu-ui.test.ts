// @vitest-environment jsdom
/**
 * The Help menu of the left menu: Documentation, Diagnostics and Contact Support in one place, and under them the
 * recent failed requests of this tab with their references and, where the docs have a page, "What to do".
 * (createElement, not JSX: the suite only collects `.test.ts`.)
 */
import { createElement as h, type ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { click, installDomStubs, mount, q, qa, type Mounted } from '../helpers/iamCenterUi';

vi.mock('next/link', () => ({
  default: (props: { href: string; children?: ReactNode; [key: string]: unknown }) => {
    const { href, children, ...rest } = props;
    delete rest.prefetch;
    return h('a', { href, ...rest }, children);
  },
}));

import HelpMenu, { type HelpMenuProps } from '@/components/layout/launcher/HelpMenu';
import {
  bindRecentApiErrors,
  clearRecentApiErrors,
  recordApiFailure,
  type RecentApiError,
} from '@/lib/support/recentApiErrors';

const trigger = h('button', { type: 'button', 'data-testid': 'trigger' }, 'Help');

function menu(props: Partial<HelpMenuProps> = {}) {
  return h(HelpMenu, { onDocsClick: () => undefined, ...props, children: trigger });
}

async function open() {
  await click(q('[data-testid="trigger"]'));
}

function failure(extra: Partial<RecentApiError> = {}): RecentApiError {
  return {
    requestId: 'req-abc-123',
    status: 403,
    code: 'module_not_licensed',
    method: 'GET',
    path: '/api/sandbox/runs',
    at: new Date().toISOString(),
    ...extra,
  };
}

let mounted: Mounted | undefined;
// The dashboard binds the list to the person signed in; the menu shows only a bound list.
const signedIn = () => bindRecentApiErrors('c'.repeat(64));
beforeAll(() => installDomStubs());
beforeEach(() => signedIn());
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  clearRecentApiErrors();
});

vi.setConfig({ testTimeout: 20_000 });

describe('Help menu items', () => {
  it('stays closed until the trigger is clicked', async () => {
    mounted = await mount(menu());
    expect(q('[data-testid="help-docs"]')).toBeNull();
    await open();
    expect(q('[data-testid="help-docs"]')).not.toBeNull();
  });

  it('opens the docs panel from Documentation', async () => {
    const onDocsClick = vi.fn();
    mounted = await mount(menu({ onDocsClick }));
    await open();
    const item = q('[data-testid="help-docs"]');
    expect(item?.textContent).toContain('Documentation');
    expect(item?.textContent).toContain('The guide for this page');

    await click(item);
    expect(onDocsClick).toHaveBeenCalledTimes(1);
  });

  it('lists Diagnostics only with a page to go to, as a link', async () => {
    mounted = await mount(menu());
    await open();
    expect(q('[data-testid="help-diagnostics"]')).toBeNull();
    await mounted.unmount();

    const onNavigate = vi.fn();
    mounted = await mount(menu({ diagnosticsHref: '/dashboard/diagnostics', onNavigate }));
    await open();
    const link = q<HTMLAnchorElement>('[data-testid="help-diagnostics"]');
    expect(link?.getAttribute('href')).toBe('/dashboard/diagnostics');
    expect(link?.textContent).toContain('Diagnostics');

    link?.addEventListener('click', (event) => event.preventDefault());
    await click(link);
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it('lists Support only when Support is set up', async () => {
    mounted = await mount(menu());
    await open();
    expect(q('[data-testid="help-support"]')).toBeNull();
    await mounted.unmount();

    const onSupportClick = vi.fn();
    mounted = await mount(menu({ onSupportClick }));
    await open();
    const item = q('[data-testid="help-support"]');
    expect(item?.textContent).toContain('Contact Support');
    await click(item);
    expect(onSupportClick).toHaveBeenCalledTimes(1);
  });

  it('says in the Support hint that recent errors are attached once there are some', async () => {
    mounted = await mount(menu({ onSupportClick: () => undefined }));
    await open();
    expect(q('[data-testid="help-support"]')?.textContent).toContain('Open a request with Cognipeer Support');
    expect(q('[data-testid="help-support"]')?.textContent).not.toContain('Your recent errors are attached');

    await act(async () => recordApiFailure(failure()));
    expect(q('[data-testid="help-support"]')?.textContent).toContain('Your recent errors are attached');
  });
});

describe('Recent errors', () => {
  it('has no section while nothing failed', async () => {
    mounted = await mount(menu());
    await open();
    expect(qa('[data-testid="help-recent-error"]')).toHaveLength(0);
    expect(q('[data-testid="help-menu"]')?.textContent).not.toContain('Recent errors');
  });

  it('shows the kind, status, call, time and the full reference of a failure', async () => {
    recordApiFailure(failure());
    mounted = await mount(menu());
    await open();

    const rows = qa('[data-testid="help-recent-error"]');
    expect(rows).toHaveLength(1);
    expect(q('[data-testid="help-menu"]')?.textContent).toContain('Recent errors');
    const text = rows[0].textContent ?? '';
    expect(text).toContain('Not in your licence · 403');
    expect(text).toContain('GET /api/sandbox/runs');
    expect(text).toMatch(/\d{2}:\d{2}/);
    expect(q('[data-testid="help-recent-error-reference"]', rows[0])?.textContent).toBe('Reference: req-abc-123');
    // The reference is plain text, not a menu item.
    expect(rows[0].getAttribute('role')).not.toBe('menuitem');
    expect(rows[0].querySelector('[role="menuitem"]')).toBeNull();
  });

  it('copies through a button with an accessible name', async () => {
    recordApiFailure(failure());
    mounted = await mount(menu());
    await open();
    const row = q('[data-testid="help-recent-error"]')!;
    expect(row.querySelector('button[aria-label="Copy reference"]')).not.toBeNull();
  });

  it('lists the five newest, newest first', async () => {
    for (let i = 1; i <= 7; i += 1) {
      recordApiFailure(failure({ requestId: `req-${i}`, status: 500, code: 'internal_error', path: `/api/runs/${i}` }));
    }
    mounted = await mount(menu());
    await open();
    const refs = qa('[data-testid="help-recent-error-reference"]').map((node) => node.textContent);
    expect(refs).toEqual([
      'Reference: req-7',
      'Reference: req-6',
      'Reference: req-5',
      'Reference: req-4',
      'Reference: req-3',
    ]);
  });

  it('leaves out the reference line of a failure that has no request id', async () => {
    recordApiFailure(failure({ requestId: undefined, status: 429, code: undefined }));
    mounted = await mount(menu());
    await open();
    const row = q('[data-testid="help-recent-error"]')!;
    expect(row.textContent).toContain('Too many requests · 429');
    expect(q('[data-testid="help-recent-error-reference"]', row)).toBeNull();
  });

  it('opens the docs page of the kind through "What to do", and closes the menu', async () => {
    recordApiFailure(failure());
    const onOpenDocs = vi.fn();
    mounted = await mount(menu({ onOpenDocs }));
    await open();

    const button = q('[data-testid="help-recent-error-docs"]');
    expect(button?.textContent).toBe('What to do');
    await click(button);
    expect(onOpenDocs).toHaveBeenCalledWith('licensing');
    expect(q('[data-testid="help-docs"]')).toBeNull();
  });

  it('maps a server error to the Diagnostics page of the docs', async () => {
    recordApiFailure(failure({ status: 502, code: undefined }));
    const onOpenDocs = vi.fn();
    mounted = await mount(menu({ onOpenDocs }));
    await open();
    await click(q('[data-testid="help-recent-error-docs"]'));
    expect(onOpenDocs).toHaveBeenCalledWith('operate-diagnostics');
  });

  it('has no "What to do" without a way to open the docs, nor for a plain refused request', async () => {
    recordApiFailure(failure());
    mounted = await mount(menu());
    await open();
    expect(q('[data-testid="help-recent-error-docs"]')).toBeNull();
    await mounted.unmount();

    clearRecentApiErrors();
    signedIn();
    recordApiFailure(failure({ status: 422, code: undefined }));
    mounted = await mount(menu({ onOpenDocs: () => undefined }));
    await open();
    expect(q('[data-testid="help-recent-error"]')?.textContent).toContain('Request refused · 422');
    expect(q('[data-testid="help-recent-error-docs"]')).toBeNull();
  });
});

describe('Turkish', () => {
  it('words the menu and the failures in Turkish', async () => {
    recordApiFailure(failure());
    mounted = await mount(
      menu({ onSupportClick: () => undefined, diagnosticsHref: '/dashboard/diagnostics', onOpenDocs: () => undefined }),
      'tr',
    );
    await open();
    expect(q('[data-testid="help-docs"]')?.textContent).toContain('Dokümantasyon');
    expect(q('[data-testid="help-diagnostics"]')?.textContent).toContain('Tanılama');
    expect(q('[data-testid="help-support"]')?.textContent).toContain('Destek\'e yaz');
    expect(q('[data-testid="help-support"]')?.textContent).toContain('Son hatalarınız otomatik eklenir');
    expect(q('[data-testid="help-menu"]')?.textContent).toContain('Son hatalar');
    const row = q('[data-testid="help-recent-error"]')!;
    expect(row.textContent).toContain('Lisansınızda yok · 403');
    expect(q('[data-testid="help-recent-error-reference"]', row)?.textContent).toBe('Referans: req-abc-123');
    expect(q('[data-testid="help-recent-error-docs"]', row)?.textContent).toBe('Ne yapmalı?');
    expect(row.querySelector('button[aria-label="Referansı kopyala"]')).not.toBeNull();
  });
});
