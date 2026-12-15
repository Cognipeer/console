// @vitest-environment jsdom
/**
 * The Request Logs tab for a call made with another person's own connection: the server withholds
 * its content (`restricted` and `personal` on the row, the payloads read `{ omitted: true, reason: 'personal' }`),
 * and the detail drawer says whose content it is in the person's language instead of the general "withheld" line.
 * (createElement, not JSX.)
 */
import React, { createElement as h, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Drawer, MantineProvider, Popover, createTheme } from '@mantine/core';
import { I18nProvider } from '@/lib/i18n';
import McpRequestLogsPanel from '@/components/mcp/McpRequestLogsPanel';

(globalThis as { React?: typeof React }).React = React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: () => undefined, push: () => undefined }),
  usePathname: () => '/dashboard/mcp/srv-1',
  useSearchParams: () => new URLSearchParams('tab=logs'),
}));

let logs: Record<string, unknown>[] = [];

beforeEach(() => {
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
    });
  }
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal('fetch', vi.fn(async () => new Response(
    JSON.stringify({ logs, callers: { users: {}, tokens: {} }, total: logs.length, totalPages: 1 }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const theme = createTheme({
  components: {
    Drawer: Drawer.extend({ defaultProps: { transitionProps: { duration: 0 } } }),
    Popover: Popover.extend({ defaultProps: { transitionProps: { duration: 0 } } }),
  },
});

const view = (node: ReactNode, locale: 'en' | 'tr' = 'en') => render(h(MantineProvider, { theme }, h(I18nProvider, { locale, children: node })));

const row = (over: Record<string, unknown>) => ({
  _id: 'log-1',
  serverKey: 'crm-tools',
  toolName: 'lookup_account',
  status: 'success',
  latencyMs: 12,
  transport: 'jsonrpc',
  createdAt: '2026-12-10T10:00:00.000Z',
  ...over,
});

async function openRow(locale: 'en' | 'tr' = 'en') {
  view(h(McpRequestLogsPanel, { serverId: 'srv-1', toolNames: ['lookup_account'], embedded: true }), locale);
  await screen.findAllByText('lookup_account');
  const cell = screen.getAllByText('lookup_account').find((element) => element.closest('td')) as HTMLElement;
  fireEvent.click(cell);
}

describe('the detail of a call made with another person\'s connection', () => {
  it('says whose content it is, not the general withheld line', async () => {
    logs = [row({
      restricted: true,
      personal: true,
      requestPayload: { omitted: true, reason: 'personal' },
      responsePayload: { omitted: true, reason: 'personal' },
    })];
    await openRow();
    const notice = await screen.findByTestId('log-withheld-notice');
    expect(notice.textContent).toBe("This call was made with another person's connection. Only that person and MCP admins can see its content.");
    expect(screen.queryByText('The content of this call is withheld from you.')).toBeNull();
  });

  it('speaks Turkish when the locale is Turkish', async () => {
    logs = [row({ restricted: true, personal: true })];
    await openRow('tr');
    const notice = await screen.findByTestId('log-withheld-notice');
    expect(notice.textContent).toMatch(/başka bir kişinin bağlantısıyla/);
  });

  it('a call withheld for another reason keeps the general line', async () => {
    logs = [row({ restricted: true })];
    await openRow();
    const notice = await screen.findByTestId('log-withheld-notice');
    expect(notice.textContent).toBe('The content of this call is withheld from you.');
  });

  it('a call whose content is shown has no such notice', async () => {
    logs = [row({ requestPayload: { arguments: { id: '7' } } })];
    await openRow();
    await screen.findByText('Arguments');
    expect(screen.queryByTestId('log-withheld-notice')).toBeNull();
  });
});
