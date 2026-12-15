// @vitest-environment jsdom
/**
 * The server page (McpDetailView) after the OWASP MCP hardening: the Security badges ("No guardrail",
 * "Guardrail missing", the count of items awaiting review, which includes a waiting instructions text), and what the
 * page hands down once from the read of the server (`canTrustServerHints`, the viewer's admin level): the Tools tab
 * does not let a viewer without it mark a tool read-only, and the Security tab says why "notify" is not on offer.
 * (createElement, not JSX.)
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
  sourceType: 'remote',
  tools: [{ name: 'search', description: 'Searches', annotations: { readOnlyHint: true } }],
  disabledTools: [],
  hintsTrusted: false,
  metadata: {},
  rateLimitCounting: 'cluster',
  upstreamAuth: { type: 'none' },
  endpointSlug: 'crm-tools-slug',
  exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token' },
};

let serverBody: Record<string, unknown> = {};
let guardrailList: Array<Record<string, unknown>> = [];

beforeEach(() => {
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
    });
  }
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView = () => {};
  guardrailList = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (String(url).startsWith('/api/mcp/srv-1?')) return json(200, serverBody);
    if (String(url).startsWith('/api/guardrails')) return json(200, { guardrails: guardrailList });
    if (String(url).startsWith('/api/mcp/audit')) return json(200, { logs: [] });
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

const shown = () => within(screen.getByRole('tabpanel'));
const tab = (name: RegExp) => fireEvent.click(screen.getByRole('tab', { name }));

describe('the Security badges of the Overview', () => {
  it('"No guardrail" for a server with no guardrail binding', async () => {
    serverBody = { server: { ...SERVER, guardrail: { mode: 'off' } }, canTrustServerHints: true };
    await open();
    expect((await shown().findByTestId('mcp-guardrail-none')).textContent).toBe('No guardrail');
  });

  it('"Guardrail missing" for a binding whose guardrail is not in the list', async () => {
    guardrailList = [{ key: 'pii', name: 'PII' }];
    serverBody = { server: { ...SERVER, guardrail: { mode: 'enforce', guardrailKey: 'gone' } }, canTrustServerHints: true };
    await open();
    expect(await shown().findByText('Guardrail missing')).toBeTruthy();
    expect(shown().queryByTestId('mcp-guardrail-none')).toBeNull();
  });

  it('no "missing" for a guardrail that is listed', async () => {
    guardrailList = [{ key: 'pii', name: 'PII' }];
    serverBody = { server: { ...SERVER, guardrail: { mode: 'enforce', guardrailKey: 'pii' } }, canTrustServerHints: true };
    await open();
    await shown().findByText('guardrail: PII');
    expect(shown().queryByText('Guardrail missing')).toBeNull();
  });

  it('counts a waiting instructions text with the tools that wait', async () => {
    serverBody = {
      server: {
        ...SERVER,
        guardrail: { mode: 'off' },
        metadata: { toolReview: { search: { reason: 'new', hash: 'h1', detectedAt: '2026-12-10T08:00:00.000Z' } } },
        instructionsReview: { reason: 'changed', hash: 'hi', detectedAt: '2026-12-10T08:00:00.000Z', chars: 10, findings: [] },
      },
      canTrustServerHints: true,
    };
    await open();
    expect(await shown().findByText('2 awaiting review')).toBeTruthy();
  });
});

describe('what the page hands down from the viewer\'s admin level', () => {
  it('a viewer without it cannot mark a tool read-only from the Tools tab', async () => {
    serverBody = { server: SERVER, canTrustServerHints: false };
    await open();
    tab(/^Tools/);
    const button = await screen.findByTestId('mark-read-only');
    expect((button as HTMLButtonElement).disabled).toBe(true);
    // It also looks switched off (the app shell paints a disabled button like an enabled one).
    expect((button as HTMLButtonElement).style.opacity).toBe('0.45');
    expect((button as HTMLButtonElement).style.cursor).toBe('not-allowed');
  });

  it('a viewer with it can', async () => {
    serverBody = { server: SERVER, canTrustServerHints: true };
    await open();
    tab(/^Tools/);
    const button = await screen.findByTestId('mark-read-only');
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    expect((button as HTMLButtonElement).style.opacity).toBe('');
  });

  it('the Security tab says why "notify" is not on offer to a viewer without it', async () => {
    serverBody = { server: SERVER, canTrustServerHints: false };
    await open();
    tab(/^Security/);
    expect((await screen.findByTestId('mcp-change-policy-admin-hint')).textContent).toMatch(/needs MCP admin permission/);
  });

  it('and shows no such hint to one who holds it', async () => {
    serverBody = { server: SERVER, canTrustServerHints: true };
    await open();
    tab(/^Security/);
    await screen.findByText('Tool definition changes');
    expect(screen.queryByTestId('mcp-change-policy-admin-hint')).toBeNull();
  });
});
