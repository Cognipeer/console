// @vitest-environment jsdom
/**
 * The Request Logs tab of an MCP server (McpRequestLogsPanel) for calls that came in through a header: a call
 * made with the server's own secret has no person, so it reads "Connector"; the detail drawer says which header and
 * which kind of credential (from `_credential`, names and numbers only). (createElement, not JSX.)
 */
import React, { createElement as h, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Drawer, MantineProvider, Popover, createTheme } from '@mantine/core';
import { I18nProvider } from '@/lib/i18n';
import McpRequestLogsPanel from '@/components/mcp/McpRequestLogsPanel';

(globalThis as { React?: typeof React }).React = React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The panel keeps its filters in the address; outside Next the router is a stub.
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
    JSON.stringify({ logs, callers: { users: {}, tokens: { 'tok-1': { label: 'Claude token' } } }, total: logs.length, totalPages: 1 }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// Drawers and dropdowns open at once, so a test reads the page as it is, not mid-animation.
const theme = createTheme({
  components: {
    Drawer: Drawer.extend({ defaultProps: { transitionProps: { duration: 0 } } }),
    Popover: Popover.extend({ defaultProps: { transitionProps: { duration: 0 } } }),
  },
});

const view = (node: ReactNode) => render(h(MantineProvider, { theme }, h(I18nProvider, { locale: 'en', children: node })));

const row = (over: Record<string, unknown>) => ({
  _id: 'log-1',
  serverKey: 'crm-tools',
  toolName: 'lookup_account',
  status: 'success',
  latencyMs: 12,
  transport: 'jsonrpc',
  createdAt: '2026-12-07T10:00:00.000Z',
  ...over,
});

function panel() {
  view(h(McpRequestLogsPanel, { serverId: 'srv-1', toolNames: ['lookup_account'], embedded: true }));
}

/** The row of the list (the tool's name is also an option of the tool filter and a line of the detail). */
const listRow = async () => {
  await screen.findAllByText('lookup_account');
  const cell = screen.getAllByText('lookup_account').find((element) => element.closest('td'));
  expect(cell).toBeTruthy();
  return cell as HTMLElement;
};

describe('a call made with the server\'s own secret', () => {
  it('has no person: the caller reads "Connector", and the channel says it was a header secret', async () => {
    logs = [row({
      callerType: 'connector',
      requestPayload: { _credential: { channel: 'header', kind: 'server_secret', header: 'X-API-Key', generation: 2 } },
    })];
    panel();
    await listRow();
    // In the list's caller column (the caller filter has an option of the same name, so look in the table).
    expect(screen.getAllByText('Connector').some((element) => element.closest('td'))).toBe(true);
    expect(screen.getByText('Connector (header secret)')).toBeTruthy();
  });

  it('the detail says which header and which credential, and never more than names and a number', async () => {
    logs = [row({
      callerType: 'connector',
      requestPayload: { _credential: { channel: 'header', kind: 'server_secret', header: 'X-API-Key', generation: 2 } },
    })];
    panel();
    fireEvent.click(await listRow());
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('Credential')).toBeTruthy();
    expect(within(drawer).getByText('Connector secret in header X-API-Key, generation 2')).toBeTruthy();
  });
});

describe('a call made with an API token in the server\'s header', () => {
  it('is still the token\'s call, with the header named in the detail', async () => {
    logs = [row({
      callerType: 'api',
      callerTokenId: 'tok-1',
      requestPayload: { _credential: { channel: 'header', header: 'Api-Key' } },
    })];
    panel();
    // The caller is the token, as for a Bearer call.
    await screen.findByText('Claude token');
    expect(screen.getByText('MCP client')).toBeTruthy();
    fireEvent.click(await listRow());
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).getByText('API token in header Api-Key')).toBeTruthy();
  });

  it('a Bearer call has no credential row', async () => {
    logs = [row({ callerType: 'api', callerTokenId: 'tok-1', requestPayload: { arguments: {} } })];
    panel();
    fireEvent.click(await listRow());
    const drawer = await screen.findByRole('dialog');
    expect(within(drawer).queryByText('Credential')).toBeNull();
    await waitFor(() => expect(within(drawer).getByText('Channel')).toBeTruthy());
  });
});

describe('the caller filter', () => {
  it('offers Connector next to the other caller types', async () => {
    logs = [];
    panel();
    fireEvent.click(await screen.findByPlaceholderText('All callers'));
    expect(await screen.findByRole('option', { name: 'Connector', hidden: true })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Public', hidden: true })).toBeTruthy();
  });
});
