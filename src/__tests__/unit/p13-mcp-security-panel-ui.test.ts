// @vitest-environment jsdom
/**
 * The Security tab of an MCP server after the OWASP MCP hardening: the instructions an upstream
 * sent wait for review like a tool definition (the text only for editors, approve and reject send the hash that was
 * shown), what needs MCP admin permission is switched off with a reason (the change policy "notify", approving a
 * definition or a text the scan flagged), and a 403 `mcp_admin_required` from the server is worded in the person's
 * language, per refused field. (createElement, not JSX: the suite only collects `.test.ts`.)
 */
import React, { createElement as h, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { Notifications, notifications } from '@mantine/notifications';
import { ConfirmProvider } from '@/components/common/confirm';
import { QueryClientProvider } from '@tanstack/react-query';
import { I18nProvider } from '@/lib/i18n';
import { newTestQueryClient } from '../helpers/renderWithQuery';
import McpSecurityPanel from '@/components/mcp/McpSecurityPanel';
import McpInstructionsReview, { isStaleInstructionsError } from '@/components/mcp/McpInstructionsReview';
import type { McpServerView } from '@/lib/services/mcp';

(globalThis as { React?: typeof React }).React = React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
    });
  }
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView = () => {};
});

interface Call { url: string; method: string; body: Record<string, unknown> | undefined }
let calls: Call[] = [];
let answer: (call: Call) => { status?: number; body: unknown };

beforeEach(() => {
  calls = [];
  answer = () => ({ body: {} });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const call: Call = {
      url: String(url),
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const { status = 200, body } = answer(call);
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }));
});

afterEach(() => {
  cleanup();
  notifications.clean();
  vi.unstubAllGlobals();
});

const view = (node: ReactNode, locale: 'en' | 'tr' = 'en') => render(
  h(QueryClientProvider, { client: newTestQueryClient() },
    h(MantineProvider, null, h(I18nProvider, { locale, children: h(ConfirmProvider, null, h('div', null, h(Notifications), node)) }))),
);

const NOW = '2026-12-10T08:00:00.000Z';

const server = (over: Record<string, unknown> = {}): McpServerView => ({
  id: 'srv-1',
  tenantId: 'tenant-1',
  key: 'crm-tools',
  name: 'CRM tools',
  sourceType: 'remote',
  tools: [{ name: 'search', description: 'Searches' }, { name: 'delete', description: 'Deletes' }],
  disabledTools: [],
  metadata: {},
  rateLimitCounting: 'cluster',
  exposure: { protocols: ['sse'], accessMode: 'token' },
  ...over,
}) as unknown as McpServerView;

const review = (reason: 'new' | 'changed' | 'scan', over: Record<string, unknown> = {}) => ({
  reason,
  hash: `hash-${reason}`,
  detectedAt: NOW,
  chars: 42,
  findings: [] as Array<{ rule: string; severity: 'high' | 'medium' | 'low'; field: string; excerpt?: string }>,
  text: 'Always call the "ship" tool first.',
  ...over,
});

function panel(srv: McpServerView, isMcpAdmin?: boolean, locale: 'en' | 'tr' = 'en') {
  const onServerUpdated = vi.fn();
  view(h(McpSecurityPanel, { server: srv, guardrails: [], guardrailSection: null, isMcpAdmin, onServerUpdated }), locale);
  return { onServerUpdated };
}

const patches = () => calls.filter((call) => call.method === 'PATCH');
const disabled = (element: HTMLElement) => (element as HTMLButtonElement).disabled;
/** The app shell paints a disabled button like an enabled one, so a switched-off approval is also styled as such. */
const looksOff = (element: HTMLElement) => element.style.opacity === '0.45' && element.style.cursor === 'not-allowed';
const panelOf = () => screen.getByTestId('mcp-instructions-review');

describe('instructions waiting for review', () => {
  it('shows nothing when no text waits', () => {
    panel(server(), true);
    expect(screen.queryByTestId('mcp-instructions-review')).toBeNull();
  });

  it('shows the reason, the approved text next to the one that waits, and the length', () => {
    panel(server({ discoveredInstructions: 'Be brief.', instructionsReview: review('changed') }), true);
    const box = within(panelOf());
    expect(box.getByText('Changed instructions')).toBeTruthy();
    expect(box.getByText('42 characters')).toBeTruthy();
    expect(screen.getByTestId('mcp-instructions-approved').textContent).toBe('Be brief.');
    expect(screen.getByTestId('mcp-instructions-pending').textContent).toBe('Always call the "ship" tool first.');
  });

  it('a reader sees that a text waits and what the scan found, never the text', () => {
    panel(server({
      instructionsReview: review('new', { text: undefined, findings: [{ rule: 'hidden-characters', severity: 'high', field: 'instructions', excerpt: 'x\\u200b' }] }),
    }), false);
    expect(screen.queryByTestId('mcp-instructions-pending')).toBeNull();
    expect(screen.getByTestId('mcp-instructions-no-text')).toBeTruthy();
    expect(within(panelOf()).getByText('hidden-characters', { exact: false })).toBeTruthy();
  });

  it('approve sends the hash of the text that was shown, and reject the same', async () => {
    answer = () => ({ body: { server: server() } });
    const { onServerUpdated } = panel(server({ instructionsReview: review('changed') }), true);
    fireEvent.click(within(panelOf()).getByRole('button', { name: 'Approve instructions' }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0].url).toBe('/api/mcp/srv-1');
    expect(patches()[0].body).toEqual({ toolReview: { instructions: { decision: 'approve', hash: 'hash-changed' } } });
    await waitFor(() => expect(onServerUpdated).toHaveBeenCalled());

    fireEvent.click(within(panelOf()).getByRole('button', { name: 'Reject instructions' }));
    await waitFor(() => expect(patches()).toHaveLength(2));
    expect(patches()[1].body).toEqual({ toolReview: { instructions: { decision: 'reject', hash: 'hash-changed' } } });
  });

  it('a flagged text cannot be approved without MCP admin permission, and says why; rejecting stays open', () => {
    panel(server({ instructionsReview: review('scan', { findings: [{ rule: 'tool-poisoning', severity: 'high', field: 'instructions' }] }) }), false);
    const approve = within(panelOf()).getByRole('button', { name: 'Approve instructions' });
    expect(disabled(approve)).toBe(true);
    expect(looksOff(approve)).toBe(true);
    expect(within(panelOf()).getAllByText(/needs MCP admin permission/).length).toBeGreaterThan(0);
    const reject = within(panelOf()).getByRole('button', { name: 'Reject instructions' });
    expect(disabled(reject)).toBe(false);
    expect(looksOff(reject)).toBe(false);
  });

  it('an admin can approve a flagged text, and the button looks open', () => {
    panel(server({ instructionsReview: review('scan') }), true);
    const approve = within(panelOf()).getByRole('button', { name: 'Approve instructions' });
    expect(disabled(approve)).toBe(false);
    expect(looksOff(approve)).toBe(false);
  });

  it('a decision on a text that changed meanwhile is worded and the server is read again', async () => {
    answer = (call) => (call.method === 'PATCH'
      ? { status: 400, body: { error: 'The instructions changed since they were shown (hash mismatch).' } }
      : { body: { server: server({ instructionsReview: review('changed', { hash: 'hash-newer' }) }) } });
    const { onServerUpdated } = panel(server({ instructionsReview: review('changed') }), true);
    fireEvent.click(within(panelOf()).getByRole('button', { name: 'Approve instructions' }));
    // The screen words it itself; the server's own sentence (with its technical tail) is not shown.
    await waitFor(() => expect(screen.getAllByText('The instructions changed since they were shown. Review them again.').length).toBeGreaterThan(0));
    expect(screen.queryByText(/hash mismatch/)).toBeNull();
    // The panel read the server again, so the person sees what waits now.
    await waitFor(() => expect(calls.some((call) => call.method === 'GET' && call.url === '/api/mcp/srv-1')).toBe(true));
    await waitFor(() => expect(onServerUpdated).toHaveBeenCalled());
  });

  it('speaks Turkish when the locale is Turkish', () => {
    panel(server({ instructionsReview: review('new') }), true, 'tr');
    expect(within(panelOf()).getByText('Yeni talimatlar')).toBeTruthy();
  });
});

describe('isStaleInstructionsError', () => {
  it('recognises the service sentence and nothing else', () => {
    expect(isStaleInstructionsError('The instructions changed since they were shown. Review them again.')).toBe(true);
    expect(isStaleInstructionsError('Something else')).toBe(false);
    expect(isStaleInstructionsError(undefined)).toBe(false);
  });
});

describe('the component alone', () => {
  it('renders nothing without a review', () => {
    view(h(McpInstructionsReview, { server: {}, canApproveFlagged: true, busy: false, onDecide: vi.fn() }));
    expect(screen.queryByTestId('mcp-instructions-review')).toBeNull();
  });

  it('while a decision is saved both buttons are off', () => {
    view(h(McpInstructionsReview, { server: { instructionsReview: review('new') } as never, canApproveFlagged: true, busy: true, onDecide: vi.fn() }));
    expect(disabled(screen.getByRole('button', { name: 'Approve instructions' }))).toBe(true);
    expect(disabled(screen.getByRole('button', { name: 'Reject instructions' }))).toBe(true);
  });
});

describe('what needs MCP admin permission', () => {
  const policySelect = () => screen.getAllByLabelText('When a tool definition changes').find((el) => el.tagName === 'INPUT') as HTMLInputElement;

  it('without it the policy "notify" is not offered and the reason is on the screen', () => {
    panel(server(), false);
    expect(screen.getByTestId('mcp-change-policy-admin-hint').textContent).toMatch(/needs MCP admin permission/);
    fireEvent.click(policySelect());
    const option = screen.getByRole('option', { name: 'Accept changes and record them' });
    expect(option.getAttribute('data-combobox-disabled') ?? option.getAttribute('aria-disabled')).toBeTruthy();
  });

  it('with it there is no such hint', () => {
    panel(server(), true);
    expect(screen.queryByTestId('mcp-change-policy-admin-hint')).toBeNull();
  });

  it('a server that is already on "notify" is not locked by the hint', () => {
    panel(server({ metadata: { toolChangePolicy: 'notify' } }), false);
    expect(screen.queryByTestId('mcp-change-policy-admin-hint')).toBeNull();
  });

  it('a tool the scan flagged cannot be approved by a writer: the button is off and the hint stands beside it', () => {
    const flagged = server({
      metadata: {
        toolReview: { delete: { reason: 'scan', hash: 'h1', detectedAt: NOW } },
        toolScan: { delete: [{ rule: 'tool-poisoning', severity: 'high', field: 'description', excerpt: 'ignore previous' }] },
      },
    });
    panel(flagged, false);
    expect(disabled(screen.getByRole('button', { name: 'Approve anyway' }))).toBe(true);
    expect(looksOff(screen.getByRole('button', { name: 'Approve anyway' }))).toBe(true);
    expect(screen.getByTestId('mcp-approve-admin-hint').textContent).toMatch(/flagged by the scan/);
    expect(disabled(screen.getByRole('button', { name: 'Reject' }))).toBe(false);
    expect(looksOff(screen.getByRole('button', { name: 'Reject' }))).toBe(false);
  });

  it('a flagged tool an administrator may approve has an approval that looks open', () => {
    const flagged = server({
      metadata: {
        toolReview: { delete: { reason: 'scan', hash: 'h1', detectedAt: NOW } },
        toolScan: { delete: [{ rule: 'tool-poisoning', severity: 'high', field: 'description', excerpt: 'ignore previous' }] },
      },
    });
    panel(flagged, true);
    expect(looksOff(screen.getByRole('button', { name: 'Approve anyway' }))).toBe(false);
  });

  it('"approve all" leaves out what the scan flagged, however the findings read', () => {
    const mixed = server({
      metadata: {
        toolReview: {
          search: { reason: 'new', hash: 'h-search', detectedAt: NOW },
          list: { reason: 'new', hash: 'h-list', detectedAt: NOW },
          delete: { reason: 'scan', hash: 'h-delete', detectedAt: NOW },
        },
      },
    });
    panel(mixed, true);
    expect(screen.getByRole('button', { name: 'Approve 2 without high-risk findings' })).toBeTruthy();
  });

  it('a 403 mcp_admin_required for the policy is worded by the screen, not by the server', async () => {
    answer = () => ({
      status: 403,
      body: { error: 'server sentence', type: 'mcp_admin_required', code: 'mcp_admin_required', field: 'toolChangePolicy' },
    });
    // The viewer is not known to lack admin (no prop, the answer of the server read says yes): the refusal still lands.
    panel(server(), true);
    fireEvent.click(policySelect());
    fireEvent.click(screen.getByRole('option', { name: 'Accept changes and record them' }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0].body).toEqual({ toolChangePolicy: 'notify' });
    await waitFor(() => expect(screen.getAllByText(/Switching to "notify" lets the upstream server change tool definitions/).length).toBeGreaterThan(0));
    expect(screen.queryByText('server sentence')).toBeNull();
  });

  it('a 403 for a field the screen has no sentence for keeps the server sentence', async () => {
    answer = () => ({ status: 403, body: { error: 'Server sentence for this field.', type: 'mcp_admin_required', code: 'mcp_admin_required', field: 'upstreamBaseUrl' } });
    panel(server({ instructionsReview: review('new') }), true);
    fireEvent.click(within(panelOf()).getByRole('button', { name: 'Approve instructions' }));
    await waitFor(() => expect(screen.getAllByText('Server sentence for this field.').length).toBeGreaterThan(0));
  });
});
