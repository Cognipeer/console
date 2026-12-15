// @vitest-environment jsdom
/**
 * The server page (McpDetailView) with header authentication: the Overview badges (header name, own secret), the Usage
 * tab's "Connect from Claude" card with the credential the server really has, and the labels and colours of the four
 * connector-secret actions on the Audit tab. The secret's status comes with the server (`headerSecret` in the answer
 * of `GET /api/mcp/:id`). (createElement, not JSX.)
 */
import React, { createElement as h, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConfirmProvider } from '@/components/common/confirm';
import { I18nProvider } from '@/lib/i18n';
import McpDetailView from '@/components/mcp/McpDetailView';

(globalThis as { React?: typeof React }).React = React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: () => undefined, push: () => undefined }),
  usePathname: () => '/dashboard/mcp/srv-1',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => h('a', { href, ...rest }, children),
}));

const SERVER = {
  id: 'srv-1',
  tenantId: 'tenant-1',
  key: 'crm-tools',
  name: 'CRM tools',
  status: 'active',
  sourceType: 'internal',
  tools: [],
  disabledTools: [],
  metadata: {},
  rateLimitCounting: 'cluster',
  upstreamAuth: { type: 'none' },
  endpointSlug: 'crm-tools-slug',
  exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token', headerAuth: { enabled: true, headerName: 'X-API-Key' } },
};

let serverBody: Record<string, unknown> = {};
let auditLogs: Record<string, unknown>[] = [];

beforeEach(() => {
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
    });
  }
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (String(url).startsWith('/api/mcp/srv-1?')) return json(200, serverBody);
    if (String(url).startsWith('/api/mcp/audit')) return json(200, { logs: auditLogs });
    if (String(url).includes('/logs?')) return json(200, { logs: [], total: 0, totalPages: 1 });
    return json(404, {});
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const view = (node: ReactNode) => render(
  h(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
    h(MantineProvider, null, h(I18nProvider, { locale: 'en', children: h(ConfirmProvider, null, node) }))),
);

const open = async () => {
  view(h(McpDetailView, { serverId: 'srv-1' }));
  await screen.findByText('CRM tools');
};

/** The tab that is showing (the others stay in the page, hidden). */
const shown = () => within(screen.getByRole('tabpanel'));

describe('the Overview', () => {
  it('names the header, and says the server has a secret of its own when it does', async () => {
    serverBody = { server: SERVER, headerSecret: { set: true, source: 'generated', hint: 'a1b2', generation: 1 } };
    await open();
    expect(await shown().findByText('Header: X-API-Key')).toBeTruthy();
    expect(shown().getByText('Connector secret')).toBeTruthy();
  });

  it('shows the header name as it is written: the badge does not upper-case it', async () => {
    serverBody = { server: { ...SERVER, exposure: { ...SERVER.exposure, headerAuth: { enabled: true, headerName: 'X-Test-Key' } } } };
    await open();
    const badge = (await shown().findByText('Header: X-Test-Key')).closest('.mantine-Badge-root') as HTMLElement;
    expect(badge.style.textTransform).toBe('none');
  });

  it('shows no secret badge until one is set', async () => {
    serverBody = { server: SERVER, headerSecret: { set: false } };
    await open();
    expect(await shown().findByText('Header: X-API-Key')).toBeTruthy();
    expect(shown().queryByText('Connector secret')).toBeNull();
  });

  it('shows nothing about a header while the setting is off (also for a server saved before it existed)', async () => {
    serverBody = { server: { ...SERVER, exposure: { protocols: ['sse'], accessMode: 'token' } } };
    await open();
    await shown().findByText('API token');
    expect(shown().queryByText(/^Header: /)).toBeNull();
  });
});

describe('the Usage tab', () => {
  const usage = () => fireEvent.click(screen.getByRole('tab', { name: /Usage/ }));

  it('has the "Connect from Claude" card for a server with header authentication, on the credential it has', async () => {
    serverBody = { server: SERVER, headerSecret: { set: true, source: 'custom', length: 20, generation: 1 } };
    await open();
    usage();
    expect(await shown().findByText('Connect from Claude')).toBeTruthy();
    const secret = shown().getByRole('radio', { name: 'Connector secret' }) as HTMLInputElement;
    expect(secret.checked).toBe(true);
    expect(shown().getByText(`${window.location.origin}/api/public/mcp/connect/tenant-1/srv-1/sse`)).toBeTruthy();
  });

  it('points at the Security tab when the secret is not made yet', async () => {
    serverBody = { server: SERVER, headerSecret: { set: false } };
    await open();
    usage();
    await shown().findByText('Connect from Claude');
    fireEvent.click(shown().getByRole('radio', { name: 'Connector secret' }));
    fireEvent.click(shown().getByRole('button', { name: 'Open the Security tab' }));
    // The Security tab's card is on screen now.
    expect(await screen.findByRole('switch', { name: 'Accept a credential in a custom header' })).toBeTruthy();
  });

  it('has no such card while the setting is off', async () => {
    serverBody = { server: { ...SERVER, exposure: { protocols: ['sse'], accessMode: 'token' } } };
    await open();
    usage();
    await shown().findByText('Recommended');
    expect(shown().queryByText('Connect from Claude')).toBeNull();
  });
});

describe('the Audit tab', () => {
  it('reads the connector-secret actions as sentences, and the others as before', async () => {
    serverBody = { server: SERVER };
    auditLogs = [
      { _id: 'a1', action: 'header_secret_set', performedBy: 'user-1', createdAt: '2026-12-07T10:00:00.000Z' },
      { _id: 'a2', action: 'header_secret_rotate', performedBy: 'user-1', createdAt: '2026-12-07T10:01:00.000Z' },
      { _id: 'a3', action: 'header_secret_revoke', performedBy: 'user-1', createdAt: '2026-12-07T10:02:00.000Z' },
      { _id: 'a4', action: 'header_secret_denied', performedBy: 'connector', createdAt: '2026-12-07T10:03:00.000Z' },
      { _id: 'a5', action: 'exposure_change', performedBy: 'user-1', createdAt: '2026-12-07T10:04:00.000Z' },
    ];
    await open();
    fireEvent.click(screen.getByRole('tab', { name: /Audit/ }));
    await waitFor(() => expect(screen.getByText('Connector secret set')).toBeTruthy());
    expect(screen.getByText('Connector secret replaced')).toBeTruthy();
    expect(screen.getByText('Connector secret revoked')).toBeTruthy();
    expect(screen.getByText('Connector secret refused')).toBeTruthy();
    expect(screen.getByText('exposure change')).toBeTruthy();
  });
});
