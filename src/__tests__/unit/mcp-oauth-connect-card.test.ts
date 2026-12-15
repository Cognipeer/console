/**
 * "Connect your account" in the console: the transcript card of an `mcp_oauth` request (what it says, what each
 * button sends, how a settled one reads) and the sign-in popup's hand-back (mcpOAuthPopup.ts): the popup drops its
 * opener before it leaves for the authorization server, and says how it ended on a same-origin channel only.
 * (createElement, not JSX: the suite only collects `.test.ts`.)
 */
import React, { createElement as h, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MantineProvider } from '@mantine/core';
import PendingActionList from '@/components/agents/session/PendingActionCards';
import {
  mcpOAuthRequestOfView,
  resolutionFromBody,
  resolvedKind,
  type PendingActionView,
} from '@/components/agents/session/pendingActions';
import {
  MCP_OAUTH_CHANNEL,
  leaveForAuthorization,
  readPopupOutcome,
  reportPopupOutcome,
  signInPopupHref,
} from '@/components/mcp/mcpOAuthPopup';

(globalThis as { React?: typeof React }).React = React;

const render = (node: ReactNode) => renderToStaticMarkup(h(MantineProvider, null, node));
const noop = () => undefined;

const signIn = (patch: Partial<PendingActionView> = {}): PendingActionView => ({
  id: 'm1',
  kind: 'mcp_oauth',
  toolName: 'soql_query',
  args: { serverId: 'srv-1', serverKey: 'crm', serverName: 'CRM', reason: 'not_connected' },
  status: 'pending',
  ...patch,
});

describe('the "Connect your account" card', () => {
  it('names the server and the tool, and offers connect, "I have connected" and give up', () => {
    const html = render(h(PendingActionList, { actions: [signIn()], busy: false, onResolve: noop }));
    expect(html).toContain('Connect your account');
    expect(html).toContain('CRM');
    expect(html).toContain('soql_query works with your own CRM account, which is not connected yet.');
    expect(html).toContain('Connect account');
    expect(html).toContain('I have connected, continue');
    expect(html).toContain('Give up');
    // Not an approval: no Approve / Deny, no arguments editor.
    expect(html).not.toContain('Approve');
    expect(html).not.toContain('Edit arguments');
  });

  it('says "sign in again" for a connection that ended', () => {
    const html = render(h(PendingActionList, {
      actions: [signIn({ args: { serverId: 'srv-1', serverKey: 'crm', serverName: 'CRM', reason: 'needs_reauth' } })],
      busy: false,
      onResolve: noop,
    }));
    expect(html).toContain('Your CRM connection has ended. Sign in again to go on.');
  });

  it('locks every button for a viewer the server says may not answer', () => {
    const html = render(h(PendingActionList, { actions: [signIn()], busy: false, onResolve: noop, blocked: 'approvers_admin' }));
    expect(html).toContain('data-locked="true"');
    expect((html.match(/disabled=""/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });

  it('reads a settled sign-in as connected, given up, or not in time', () => {
    const settled = (resolution: PendingActionView['resolution']) =>
      render(h(PendingActionList, { actions: [signIn({ status: 'resolved', resolution })], busy: false, onResolve: noop }));
    expect(settled({ connected: true })).toContain('Account connected');
    expect(settled({ connected: false, cancelled: true })).toContain('Not connected: the tool did not run');
    expect(settled({ connected: false, timedOut: true })).toContain('Not connected in time: the tool did not run');
  });
});

describe('what the card sends and shows at once', () => {
  it('reads the request off the action, and nothing off another kind or a malformed one', () => {
    expect(mcpOAuthRequestOfView(signIn())).toEqual({ serverId: 'srv-1', serverName: 'CRM', reason: 'not_connected' });
    expect(mcpOAuthRequestOfView({ kind: 'client_tool', args: signIn().args })).toBeNull();
    expect(mcpOAuthRequestOfView({ kind: 'mcp_oauth', args: { serverName: 'CRM' } })).toBeNull();
    expect(mcpOAuthRequestOfView({ kind: 'mcp_oauth', args: { serverId: 'srv-1', serverKey: 'crm' } })?.serverName).toBe('crm');
  });

  it('records "connected" and "given up" as the server does, not as a question or a page result', () => {
    expect(resolutionFromBody({ connected: true })).toEqual({ connected: true });
    expect(resolutionFromBody({ cancelled: true })).toEqual({ connected: false, cancelled: true });
    // A skipped question is still a question.
    expect(resolutionFromBody({ answers: {}, cancelled: true })).toEqual({ answers: {}, cancelled: true });
    expect(resolvedKind(signIn({ status: 'resolved', resolution: { connected: true } }))).toBe('signed_in');
    expect(resolvedKind(signIn({ status: 'resolved', resolution: { connected: false, cancelled: true } }))).toBe('sign_in_skipped');
    expect(resolvedKind(signIn({ status: 'expired' }))).toBe('expired');
  });
});

// ── the popup ──

class FakeChannel {
  static sent: Array<{ name: string; data: unknown }> = [];
  constructor(readonly name: string) {}
  postMessage(data: unknown) { FakeChannel.sent.push({ name: this.name, data }); }
  close() { /* nothing */ }
}

describe('the sign-in popup', () => {
  const store = new Map<string, string>();
  const location = { assign: vi.fn() };
  let win: { opener: unknown; sessionStorage: Storage; location: typeof location };

  beforeEach(() => {
    store.clear();
    FakeChannel.sent = [];
    location.assign.mockReset();
    win = {
      opener: { postMessage: vi.fn() },
      location,
      sessionStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, value); },
        removeItem: (key: string) => { store.delete(key); },
      } as unknown as Storage,
    };
    vi.stubGlobal('window', win);
    vi.stubGlobal('BroadcastChannel', FakeChannel);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('opens our own page first, never the authorization server', () => {
    expect(signInPopupHref('srv 1')).toBe('/dashboard/account/connections?connect=srv%201&popup=1');
  });

  it('drops the opener before it leaves for the authorization server', () => {
    leaveForAuthorization('srv-1', 'https://auth.example.test/authorize?x=1');
    expect(win.opener).toBeNull();
    expect(location.assign).toHaveBeenCalledWith('https://auth.example.test/authorize?x=1');
  });

  it('back from the callback, says how it ended on the channel, once', () => {
    leaveForAuthorization('srv-1', 'https://auth.example.test/authorize');
    expect(reportPopupOutcome(new URLSearchParams('server=srv-1&oauth=connected'))).toBe(true);
    expect(FakeChannel.sent).toEqual([{ name: MCP_OAUTH_CHANNEL, data: { serverId: 'srv-1', ok: true } }]);
    // The mark is gone: a reload of the page is an ordinary visit.
    expect(reportPopupOutcome(new URLSearchParams('server=srv-1&oauth=connected'))).toBe(false);
  });

  it('passes on the error code of a sign-in that did not work', () => {
    leaveForAuthorization('srv-1', 'https://auth.example.test/authorize');
    reportPopupOutcome(new URLSearchParams('server=srv-1&oauth=error&code=oauth_denied'));
    expect(FakeChannel.sent[0].data).toEqual({ serverId: 'srv-1', ok: false, code: 'oauth_denied' });
  });

  it('says nothing on an ordinary visit of the page (a link, an e-mail, the account menu)', () => {
    expect(reportPopupOutcome(new URLSearchParams('server=srv-1&oauth=connected'))).toBe(false);
    expect(FakeChannel.sent).toEqual([]);
  });

  it('reads only well-formed outcomes off the channel', () => {
    expect(readPopupOutcome({ serverId: 'srv-1', ok: true })).toEqual({ serverId: 'srv-1', ok: true });
    expect(readPopupOutcome({ serverId: 'srv-1', ok: false, code: 'oauth_denied' })).toEqual({ serverId: 'srv-1', ok: false, code: 'oauth_denied' });
    expect(readPopupOutcome({ serverId: '', ok: true })).toBeNull();
    expect(readPopupOutcome({ serverId: 'srv-1', ok: 'yes' })).toBeNull();
    expect(readPopupOutcome('connected')).toBeNull();
    expect(readPopupOutcome(null)).toBeNull();
  });
});
