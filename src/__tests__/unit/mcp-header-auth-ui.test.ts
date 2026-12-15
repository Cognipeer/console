// @vitest-environment jsdom
/**
 * Header authentication on the MCP server screens: the card on the Security tab (switch, header name, the credential a
 * client sends, the copy-paste lines), the connector secret dialog (typed or generated, shown once, nothing left in the
 * page afterwards, a weak typed value sent only once the admin ticks "Use this value anyway"), the "Connect from Claude" card of the Usage tab and the create screen's switch.
 * (createElement, not JSX: the suite only collects `.test.ts`.)
 */
import React, { createElement as h, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MantineProvider, Modal, createTheme } from '@mantine/core';
import { ConfirmProvider } from '@/components/common/confirm';
import { I18nProvider } from '@/lib/i18n';
import McpSecurityPanel, { McpHeaderConnectCard, headerConnectInfo } from '@/components/mcp/McpSecurityPanel';
import { readHeaderSecretStatus, graceSecondsOf, type McpHeaderSecretStatus } from '@/components/mcp/McpHeaderSecretModal';
import { isValidHeaderSecretGrace } from '@/lib/services/mcp/headerSecretPolicy';
import type { McpServerView } from '@/lib/services/mcp';

(globalThis as { React?: typeof React }).React = React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ── Browser pieces jsdom does not have ──
beforeEach(() => {
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
    });
  }
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView = () => {};
});

// ── The network: every call is recorded, an answer is queued per test ──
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
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

// Dialogs open and close at once, so a test reads the page as it is, not mid-animation.
const theme = createTheme({
  components: { Modal: Modal.extend({ defaultProps: { transitionProps: { duration: 0 } } }) },
});

const view = (node: ReactNode) => render(
  h(MantineProvider, { theme }, h(I18nProvider, { locale: 'en', children: h(ConfirmProvider, null, node) })),
);

const SECRET_VALUE = 'cpmcp_DoNotLeakThisGeneratedValue0123456789abc';

const server = (over: Record<string, unknown> = {}, exposure: Record<string, unknown> = {}): McpServerView => ({
  id: 'srv-1',
  tenantId: 'tenant-1',
  key: 'crm-tools',
  name: 'CRM tools',
  sourceType: 'internal',
  tools: [],
  disabledTools: [],
  metadata: {},
  rateLimitCounting: 'cluster',
  exposure: { protocols: ['sse'], accessMode: 'token', ...exposure },
  ...over,
}) as unknown as McpServerView;

const ON = { headerAuth: { enabled: true, headerName: 'X-API-Key' } };
const GENERATED: McpHeaderSecretStatus = { set: true, source: 'generated', hint: 'a1b2', generation: 1, setAt: '2026-12-07T10:00:00.000Z', setBy: 'user-1' };

function panel(props: { server: McpServerView; headerSecret?: McpHeaderSecretStatus }) {
  const onServerUpdated = vi.fn();
  const onHeaderSecretChange = vi.fn();
  view(h(McpSecurityPanel, {
    server: props.server,
    guardrails: [],
    guardrailSection: null,
    headerSecret: props.headerSecret,
    onServerUpdated,
    onHeaderSecretChange,
  }));
  return { onServerUpdated, onHeaderSecretChange };
}

const patches = () => calls.filter((call) => call.method === 'PATCH');
const nameInput = () => screen.getByLabelText('Header name') as HTMLInputElement;
const saveButton = () => within(screen.getByText('Header authentication', { selector: 'p' }).closest('.mantine-Paper-root') as HTMLElement)
  .getByRole('button', { name: 'Save' }) as HTMLButtonElement;
const type = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });
const checked = (element: HTMLElement) => (element as HTMLInputElement).checked;
const disabled = (element: HTMLElement) => (element as HTMLInputElement | HTMLButtonElement).disabled;
const valueOf = (element: HTMLElement) => (element as HTMLInputElement).value;
const textOf = (element: HTMLElement) => element.textContent ?? '';
const present = (element: unknown) => expect(element).toBeTruthy();

// ── The lines a client copies ──

describe('the copy-paste lines', () => {
  const target = { id: 'srv-1', key: 'crm-tools', tenantId: 'tenant-1' };

  it('an API token goes to the client API address of the server', () => {
    const info = headerConnectInfo({ origin: 'https://console.example.test', credential: 'apiToken', headerName: 'X-API-Key', server: target, placeholder: '<your API token>' });
    expect(info.url).toBe('https://console.example.test/api/client/v1/mcp/crm-tools/sse');
    expect(info.claudeCode).toBe('claude mcp add --transport http crm-tools https://console.example.test/api/client/v1/mcp/crm-tools/sse --header "X-API-Key: <your API token>"');
    expect(info.curl).toBe('curl -N -H "X-API-Key: <your API token>" https://console.example.test/api/client/v1/mcp/crm-tools/sse');
  });

  it('a connector secret has an address of its own that names the workspace and the server by id', () => {
    const info = headerConnectInfo({ origin: 'https://console.example.test', credential: 'secret', headerName: 'Api-Key', server: target, placeholder: '<your connector secret>' });
    expect(info.url).toBe('https://console.example.test/api/public/mcp/connect/tenant-1/srv-1/sse');
    expect(info.claudeCode).toContain('--header "Api-Key: <your connector secret>"');
    expect(info.claudeCode).toContain(info.url);
  });
});

describe('the secret status of an API answer', () => {
  it('reads facts, and anything odd as "not set"', () => {
    expect(readHeaderSecretStatus(undefined)).toEqual({ set: false });
    expect(readHeaderSecretStatus(null)).toEqual({ set: false });
    expect(readHeaderSecretStatus({ set: 'yes' })).toEqual({ set: false });
    expect(readHeaderSecretStatus({ set: false, hint: 'zzzz' })).toEqual({ set: false });
    expect(readHeaderSecretStatus({ set: true, source: 'generated', hint: 'a1b2', generation: 2, setAt: 'T', setBy: 'u', previousValidUntil: 'P', digest: 'x', salt: 'y' }))
      .toEqual({ set: true, source: 'generated', hint: 'a1b2', generation: 2, setAt: 'T', setBy: 'u', previousValidUntil: 'P' });
    expect(readHeaderSecretStatus({ set: true, source: 'custom', length: 18 })).toEqual({ set: true, source: 'custom', length: 18 });
    expect(readHeaderSecretStatus({ set: true, source: 'other', length: Number.NaN })).toEqual({ set: true });
  });

  it('every overlap the dialog offers is one the server accepts', () => {
    for (const choice of ['none', '1h', '24h'] as const) expect(isValidHeaderSecretGrace(graceSecondsOf(choice))).toBe(true);
    expect(graceSecondsOf('none')).toBe(0);
    expect(graceSecondsOf('24h')).toBe(86400);
  });
});

// ── The Security tab ──

describe('the Security tab card: off by default', () => {
  it('starts off, with the name field locked and nothing to save', () => {
    panel({ server: server() });
    expect(checked(screen.getByRole('switch', { name: 'Accept a credential in a custom header' }))).toBe(false);
    expect(disabled(nameInput())).toBe(true);
    expect(disabled(saveButton())).toBe(true);
    // Nothing about a credential or a client until the setting is saved on.
    expect(screen.queryByText('Credential')).toBeNull();
    expect(screen.queryByText('Paste into the client')).toBeNull();
  });

  it('switching on offers X-API-Key, and Save re-sends the current protocols and access mode with the setting', async () => {
    const { onServerUpdated } = panel({ server: server() });
    answer = () => ({ body: { server: server({}, ON) } });
    fireEvent.click(screen.getByRole('switch', { name: 'Accept a credential in a custom header' }));
    expect(valueOf(nameInput())).toBe('X-API-Key');
    expect(disabled(nameInput())).toBe(false);
    fireEvent.click(saveButton());
    await waitFor(() => expect(onServerUpdated).toHaveBeenCalledTimes(1));
    expect(patches()).toHaveLength(1);
    expect(patches()[0].url).toBe('/api/mcp/srv-1');
    // `sse` only: the server's own protocols, not the default pair.
    expect(patches()[0].body).toEqual({
      exposure: { protocols: ['sse'], accessMode: 'token', headerAuth: { enabled: true, headerName: 'X-API-Key' } },
    });
  });

  it('a name the server would refuse is refused here, with the shared rules', () => {
    panel({ server: server() });
    fireEvent.click(screen.getByRole('switch', { name: 'Accept a credential in a custom header' }));
    for (const [typed, message] of [
      ['X_Key', 'Use letters, digits and hyphens only (no underscore), up to 64 characters'],
      ['', 'Enter a header name'],
      ['Cookie', '"Cookie" is used by HTTP or by the platform. Choose another name'],
      ['authorization', 'Authorization already works with "Bearer <token>". Choose a custom name'],
    ] as const) {
      type(nameInput(), typed);
      present(screen.getByText(message));
      expect(disabled(saveButton())).toBe(true);
    }
    type(nameInput(), 'Api-Key');
    expect(disabled(saveButton())).toBe(false);
  });

  it('a failed save keeps the message and the draft', async () => {
    panel({ server: server() });
    answer = () => ({ status: 400, body: { error: 'a header name is required' } });
    fireEvent.click(screen.getByRole('switch', { name: 'Accept a credential in a custom header' }));
    fireEvent.click(saveButton());
    expect(textOf(await screen.findByRole('alert'))).toContain('a header name is required');
    expect(valueOf(nameInput())).toBe('X-API-Key');
  });

  it('a public URL needs no header: a note instead of the controls', () => {
    panel({ server: server({}, { accessMode: 'public' }) });
    present(screen.getByText('Not used by public URLs: they need no authentication.'));
    expect(screen.queryByRole('switch', { name: 'Accept a credential in a custom header' })).toBeNull();
  });

  it('an agent\'s own server has no endpoint: no card', () => {
    panel({ server: server({ owner: { kind: 'agent', agentId: 'agent-1' } }) });
    expect(screen.queryByText('Header authentication')).toBeNull();
  });
});

describe('the Security tab card: on', () => {
  it('switching it off keeps the name and still re-sends the protocols and the access mode', async () => {
    panel({ server: server({}, ON) });
    answer = () => ({ body: { server: server({}, { headerAuth: { enabled: false, headerName: 'X-API-Key' } }) } });
    const toggle = screen.getByRole('switch', { name: 'Accept a credential in a custom header' });
    expect(checked(toggle)).toBe(true);
    fireEvent.click(toggle);
    fireEvent.click(saveButton());
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0].body).toEqual({
      exposure: { protocols: ['sse'], accessMode: 'token', headerAuth: { enabled: false, headerName: 'X-API-Key' } },
    });
  });

  it('API token: a dedicated token limited to this server, its page, the shared-credential warning and the client API address', () => {
    panel({ server: server({}, ON) });
    expect(checked(screen.getByRole('radio', { name: 'API token' }))).toBe(true);
    present(screen.getByText(/Only an API token that is limited to this MCP server and to the MCP service is accepted in this header/));
    present(screen.getByText(/restrict its service permissions to MCP/));
    expect(screen.getByRole('link', { name: 'Open API Tokens' }).getAttribute('href')).toBe('/dashboard/tokens');
    present(screen.getByText(/Everyone who uses the connector shares this token/));
    present(screen.getByText(`${window.location.origin}/api/client/v1/mcp/crm-tools/sse`));
    present(screen.getByText(/--header "X-API-Key: <your API token>"/));
    // Copy buttons have a name of their own.
    present(screen.getByRole('button', { name: 'Copy Header name' }));
    present(screen.getByRole('button', { name: 'Copy Claude Code' }));
  });

  it('own secret, none set yet: the connector address, and the two ways to make one', () => {
    panel({ server: server({}, ON) });
    fireEvent.click(screen.getByRole('radio', { name: 'Connector secret' }));
    present(screen.getByText('No secret set'));
    present(screen.getByRole('button', { name: 'Generate a secret' }));
    present(screen.getByRole('button', { name: 'Type my own' }));
    present(screen.getByText(`${window.location.origin}/api/public/mcp/connect/tenant-1/srv-1/sse`));
    present(screen.getByText(/--header "X-API-Key: <your connector secret>"/));
    present(screen.getByText(/the server's access list and your IAM policies do not apply/));
  });

  it('own secret, set: how it was made, and replace or revoke', () => {
    panel({ server: server({}, ON), headerSecret: GENERATED });
    expect(checked(screen.getByRole('radio', { name: 'Connector secret' }))).toBe(true);
    present(screen.getByText('Generated, ends in a1b2'));
    present(screen.getByRole('button', { name: 'Replace secret' }));
    present(screen.getByRole('button', { name: 'Revoke' }));
    expect(screen.queryByRole('button', { name: 'Generate a secret' })).toBeNull();
  });

  it('the hint keeps its case: the badge does not upper-case it', () => {
    panel({ server: server({}, ON), headerSecret: { ...GENERATED, hint: '_wAY' } });
    const hint = screen.getByText('Generated, ends in _wAY');
    expect((hint.closest('.mantine-Badge-root') as HTMLElement).style.textTransform).toBe('none');
  });

  it('the card says when the secret was set and never shows a raw account id (the audit log keeps who)', () => {
    panel({ server: server({}, ON), headerSecret: { ...GENERATED, setBy: '0f8fad5b-d9cb-469f-a165-70867728950e' } });
    const line = screen.getByText(/^Set .*\d/);
    expect(textOf(line)).toBe(`Set ${new Date(GENERATED.setAt as string).toLocaleString()}`);
    expect(document.body.textContent).not.toContain('0f8fad5b');
  });

  it('a typed secret shows its length, never characters', () => {
    panel({ server: server({}, ON), headerSecret: { set: true, source: 'custom', length: 18, generation: 1 } });
    present(screen.getByText('Your own secret, 18 characters'));
  });

  it('an unsaved change is said to be unsaved while the lines show the saved setting', () => {
    panel({ server: server({}, ON) });
    type(nameInput(), 'Other-Key');
    present(screen.getByText('You have unsaved changes: the details below show the saved setting.'));
    present(screen.getByText(/--header "X-API-Key: <your API token>"/));
  });
});

describe('the connector secret dialog', () => {
  const open = (name: 'Generate a secret' | 'Type my own' | 'Replace secret') => fireEvent.click(screen.getByRole('button', { name }));
  const dialog = () => screen.getByRole('dialog');

  it('a generated secret is shown once, can be copied, and is gone from the page when the dialog closes', async () => {
    const { onHeaderSecretChange } = panel({ server: server({}, ON) });
    answer = () => ({ status: 201, body: { headerSecret: { set: true, source: 'generated', hint: 'abc', generation: 1 }, value: SECRET_VALUE } });
    fireEvent.click(screen.getByRole('radio', { name: 'Connector secret' }));
    open('Generate a secret');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Generate' }));

    const shown = await screen.findByLabelText('Your new secret');
    expect(valueOf(shown)).toBe(SECRET_VALUE);
    // A password manager or the browser must not offer to save or fill it.
    expect(shown.getAttribute('autocomplete')).toBe('off');
    present(screen.getByRole('button', { name: 'Copy secret' }));
    present(screen.getByText('Copy your secret now'));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: '/api/mcp/srv-1/header-secret', method: 'POST', body: { mode: 'generate' } });
    // The status goes up; the value does not.
    expect(onHeaderSecretChange).toHaveBeenCalledWith({ set: true, source: 'generated', hint: 'abc', generation: 1 });
    expect(JSON.stringify(onHeaderSecretChange.mock.calls)).not.toContain(SECRET_VALUE);

    fireEvent.click(screen.getByRole('button', { name: 'I have stored it' }));
    expect(document.body.innerHTML).not.toContain(SECRET_VALUE);
    expect(screen.queryByLabelText('Your new secret')).toBeNull();
    for (const store of [window.localStorage, window.sessionStorage]) expect(JSON.stringify({ ...store })).not.toContain(SECRET_VALUE);
    expect(window.location.href).not.toContain(SECRET_VALUE);
  });

  it('the shown value wraps instead of being clipped on a narrow screen, selects whole on focus, and the copy button stays', async () => {
    panel({ server: server({}, ON) });
    answer = () => ({ status: 201, body: { headerSecret: { set: true, source: 'generated', hint: 'abc', generation: 1 }, value: SECRET_VALUE } });
    fireEvent.click(screen.getByRole('radio', { name: 'Connector secret' }));
    open('Generate a secret');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Generate' }));
    const shown = await screen.findByLabelText('Your new secret') as HTMLTextAreaElement;
    // a multi-line field, not a one-line input: a long value is never cut off at the edge
    expect(shown.tagName).toBe('TEXTAREA');
    expect(shown.readOnly).toBe(true);
    expect(shown.value).toBe(SECRET_VALUE);
    expect(shown.style.wordBreak).toBe('break-all');
    expect(shown.style.overflowWrap).toBe('anywhere');
    fireEvent.focus(shown);
    expect([shown.selectionStart, shown.selectionEnd]).toEqual([0, SECRET_VALUE.length]);
    present(within(dialog()).getByRole('button', { name: 'Copy secret' }));
  });

  it('closing the one-time view without confirming asks once', async () => {
    panel({ server: server({}, ON) });
    answer = () => ({ status: 201, body: { headerSecret: { set: true, source: 'generated', hint: 'abc', generation: 1 }, value: SECRET_VALUE } });
    fireEvent.click(screen.getByRole('radio', { name: 'Connector secret' }));
    open('Generate a secret');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Generate' }));
    await screen.findByLabelText('Your new secret');

    // The window's own close button.
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Close' }));
    present(await screen.findByText(/The secret is not stored yet/));
    expect(valueOf(screen.getByLabelText('Your new secret'))).toBe(SECRET_VALUE);
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
    expect(screen.queryByText(/The secret is not stored yet/)).toBeNull();

    fireEvent.click(within(dialog()).getByRole('button', { name: 'Close' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Close anyway' }));
    expect(document.body.innerHTML).not.toContain(SECRET_VALUE);
  });

  it('a typed secret: too short is an error, a weak shape needs a confirmation, and what was typed is not kept', async () => {
    const { onHeaderSecretChange } = panel({ server: server({}, ON) });
    fireEvent.click(screen.getByRole('radio', { name: 'Connector secret' }));
    open('Type my own');
    const submit = () => within(dialog()).getByRole('button', { name: 'Save secret' }) as HTMLButtonElement;
    expect(disabled(submit())).toBe(true);

    const field = within(dialog()).getByLabelText('Secret');
    expect(field.getAttribute('autocomplete')).toBe('off');
    type(field, 'short');
    present(within(dialog()).getByText('Use at least 12 characters'));
    expect(disabled(submit())).toBe(true);
    type(field, 'café-café-café');
    present(within(dialog()).getByText('Use plain keyboard characters only (no accents, no line breaks)'));
    expect(disabled(submit())).toBe(true);
    type(field, ' leading-space-secret');
    present(within(dialog()).getByText('Remove the spaces at the start or end'));

    // A weak shape: warned about live, savable only once the admin confirms it.
    type(field, 'aaaaaaaaaaaa');
    present(within(dialog()).getByText('Very few different characters, easy to guess'));
    present(within(dialog()).getByText('You can still use it, but you have to confirm it first.'));
    const confirm = () => within(dialog()).getByRole('checkbox', { name: 'Use this value anyway' });
    expect(checked(confirm())).toBe(false);
    expect(disabled(submit())).toBe(true);
    fireEvent.click(confirm());
    expect(checked(confirm())).toBe(true);
    expect(disabled(submit())).toBe(false);

    answer = () => ({ body: { headerSecret: { set: true, source: 'custom', length: 12, generation: 1 }, warnings: ['low_variety', 'common'] } });
    fireEvent.click(submit());
    await waitFor(() => expect(onHeaderSecretChange).toHaveBeenCalledWith({ set: true, source: 'custom', length: 12, generation: 1 }));
    expect(calls[0].body).toEqual({ mode: 'custom', value: 'aaaaaaaaaaaa', acceptWeak: true });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.body.innerHTML).not.toContain('aaaaaaaaaaaa');
    expect(JSON.stringify({ ...window.localStorage, ...window.sessionStorage })).not.toContain('aaaaaaaaaaaa');
  });

  it('an API token typed as the secret is refused as it is typed, whole or inside a longer value, with no way to confirm it', () => {
    panel({ server: server({}, ON) });
    fireEvent.click(screen.getByRole('radio', { name: 'Connector secret' }));
    open('Type my own');
    const field = within(dialog()).getByLabelText('Secret');
    const submit = () => within(dialog()).getByRole('button', { name: 'Save secret' }) as HTMLButtonElement;
    const token = `cpeer_${'0123456789abcdef'.repeat(4)}`;
    for (const value of [token, `Bearer ${token}`]) {
      type(field, value);
      present(within(dialog()).getByText(/This looks like an API token\. A token cannot be a connector secret/));
      expect(disabled(submit())).toBe(true);
      // not a weak shape: nothing to tick
      expect(within(dialog()).queryByRole('checkbox', { name: 'Use this value anyway' })).toBeNull();
    }
    expect(calls).toEqual([]);
    // and the message goes away with the token
    type(field, 'Typed-strong-secret-7!');
    expect(within(dialog()).queryByText(/This looks like an API token/)).toBeNull();
    expect(disabled(submit())).toBe(false);
  });

  it('a secret that contains the server\'s name is warned about, and needs the confirmation too', () => {
    panel({ server: server({}, ON) });
    fireEvent.click(screen.getByRole('radio', { name: 'Connector secret' }));
    open('Type my own');
    type(within(dialog()).getByLabelText('Secret'), 'x7Kq-crm-tools-9fQ2');
    present(within(dialog()).getByText('Contains the server\'s name or key'));
    expect(disabled(within(dialog()).getByRole('button', { name: 'Save secret' }))).toBe(true);
    present(within(dialog()).getByRole('checkbox', { name: 'Use this value anyway' }));
  });

  it('a strong typed secret has no checkbox and is sent without `acceptWeak`', async () => {
    const { onHeaderSecretChange } = panel({ server: server({}, ON) });
    fireEvent.click(screen.getByRole('radio', { name: 'Connector secret' }));
    open('Type my own');
    type(within(dialog()).getByLabelText('Secret'), 'Typed-strong-secret-7!');
    expect(within(dialog()).queryByRole('checkbox', { name: 'Use this value anyway' })).toBeNull();
    const submit = within(dialog()).getByRole('button', { name: 'Save secret' }) as HTMLButtonElement;
    expect(disabled(submit)).toBe(false);
    answer = () => ({ status: 201, body: { headerSecret: { set: true, source: 'custom', length: 22, generation: 1 } } });
    fireEvent.click(submit);
    await waitFor(() => expect(onHeaderSecretChange).toHaveBeenCalled());
    expect(calls[0].body).toEqual({ mode: 'custom', value: 'Typed-strong-secret-7!' });
  });

  it('a confirmation belongs to the value it was given for: editing the value takes the tick away', () => {
    panel({ server: server({}, ON) });
    fireEvent.click(screen.getByRole('radio', { name: 'Connector secret' }));
    open('Type my own');
    const field = within(dialog()).getByLabelText('Secret');
    const submit = () => within(dialog()).getByRole('button', { name: 'Save secret' }) as HTMLButtonElement;
    type(field, 'aaaaaaaaaaaa');
    fireEvent.click(within(dialog()).getByRole('checkbox', { name: 'Use this value anyway' }));
    expect(disabled(submit())).toBe(false);
    type(field, 'bbbbbbbbbbbb');
    expect(checked(within(dialog()).getByRole('checkbox', { name: 'Use this value anyway' }))).toBe(false);
    expect(disabled(submit())).toBe(true);
    // a strong value in between needs nothing, and a weak one after it asks again
    type(field, 'Typed-strong-secret-7!');
    expect(disabled(submit())).toBe(false);
    type(field, 'cccccccccccc');
    expect(checked(within(dialog()).getByRole('checkbox', { name: 'Use this value anyway' }))).toBe(false);
    expect(disabled(submit())).toBe(true);
  });

  it('a generated secret never needs the confirmation, whatever was typed and ticked before', async () => {
    panel({ server: server({}, ON) });
    answer = () => ({ status: 201, body: { headerSecret: { set: true, source: 'generated', hint: 'abc', generation: 1 }, value: SECRET_VALUE } });
    fireEvent.click(screen.getByRole('radio', { name: 'Connector secret' }));
    open('Type my own');
    type(within(dialog()).getByLabelText('Secret'), 'aaaaaaaaaaaa');
    fireEvent.click(within(dialog()).getByRole('checkbox', { name: 'Use this value anyway' }));
    fireEvent.click(within(dialog()).getByRole('radio', { name: 'Generate a secret' }));
    expect(within(dialog()).queryByRole('checkbox', { name: 'Use this value anyway' })).toBeNull();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Generate' }));
    await screen.findByLabelText('Your new secret');
    expect(calls[0].body).toEqual({ mode: 'generate' });
  });

  it('switching to Generate and back takes the tick away: the weak value must be confirmed again', () => {
    panel({ server: server({}, ON) });
    fireEvent.click(screen.getByRole('radio', { name: 'Connector secret' }));
    open('Type my own');
    type(within(dialog()).getByLabelText('Secret'), 'aaaaaaaaaaaa');
    fireEvent.click(within(dialog()).getByRole('checkbox', { name: 'Use this value anyway' }));
    fireEvent.click(within(dialog()).getByRole('radio', { name: 'Generate a secret' }));
    fireEvent.click(within(dialog()).getByRole('radio', { name: 'Type my own' }));
    // the typed value is still in the field; the confirmation is not
    expect(valueOf(within(dialog()).getByLabelText('Secret'))).toBe('aaaaaaaaaaaa');
    expect(checked(within(dialog()).getByRole('checkbox', { name: 'Use this value anyway' }))).toBe(false);
    expect(disabled(within(dialog()).getByRole('button', { name: 'Save secret' }))).toBe(true);
  });

  it('a dialog opened again starts without the tick', () => {
    panel({ server: server({}, ON) });
    fireEvent.click(screen.getByRole('radio', { name: 'Connector secret' }));
    open('Type my own');
    type(within(dialog()).getByLabelText('Secret'), 'aaaaaaaaaaaa');
    fireEvent.click(within(dialog()).getByRole('checkbox', { name: 'Use this value anyway' }));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    open('Type my own');
    expect(valueOf(within(dialog()).getByLabelText('Secret'))).toBe('');
    expect(within(dialog()).queryByRole('checkbox', { name: 'Use this value anyway' })).toBeNull();
    type(within(dialog()).getByLabelText('Secret'), 'aaaaaaaaaaaa');
    expect(checked(within(dialog()).getByRole('checkbox', { name: 'Use this value anyway' }))).toBe(false);
  });

  it('when the server judges a value weak that this screen did not, it says why and asks for the confirmation', async () => {
    const { onHeaderSecretChange } = panel({ server: server({}, ON) });
    fireEvent.click(screen.getByRole('radio', { name: 'Connector secret' }));
    open('Type my own');
    const value = 'Typed-strong-secret-7!';
    type(within(dialog()).getByLabelText('Secret'), value);
    const submit = () => within(dialog()).getByRole('button', { name: 'Save secret' }) as HTMLButtonElement;
    expect(within(dialog()).queryByRole('checkbox', { name: 'Use this value anyway' })).toBeNull();

    answer = () => ({ status: 400, body: { error: 'weak', code: 'weak_header_secret', warnings: ['context'] } });
    fireEvent.click(submit());
    present(await within(dialog()).findByText(/The server found this value weak and did not save it/));
    present(within(dialog()).getByText('Contains the server\'s name or key'));
    expect(onHeaderSecretChange).not.toHaveBeenCalled();
    expect(calls[0].body).toEqual({ mode: 'custom', value });
    expect(checked(within(dialog()).getByRole('checkbox', { name: 'Use this value anyway' }))).toBe(false);
    expect(disabled(submit())).toBe(true);

    fireEvent.click(within(dialog()).getByRole('checkbox', { name: 'Use this value anyway' }));
    expect(disabled(submit())).toBe(false);
    answer = () => ({ status: 201, body: { headerSecret: { set: true, source: 'custom', length: 22, generation: 1 }, warnings: ['context'] } });
    fireEvent.click(submit());
    await waitFor(() => expect(onHeaderSecretChange).toHaveBeenCalled());
    expect(calls[1].body).toEqual({ mode: 'custom', value, acceptWeak: true });
  });

  it('a weak answer with no codes the screen knows still shows the confirmation', async () => {
    panel({ server: server({}, ON) });
    fireEvent.click(screen.getByRole('radio', { name: 'Connector secret' }));
    open('Type my own');
    type(within(dialog()).getByLabelText('Secret'), 'Typed-strong-secret-7!');
    answer = () => ({ status: 400, body: { error: 'weak', code: 'weak_header_secret', warnings: ['something_new'] } });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save secret' }));
    await within(dialog()).findByText(/The server found this value weak/);
    expect(disabled(within(dialog()).getByRole('button', { name: 'Save secret' }))).toBe(true);
    present(within(dialog()).getByRole('checkbox', { name: 'Use this value anyway' }));
  });

  it('the weak value is in no storage and not in the page after the dialog closes', async () => {
    panel({ server: server({}, ON) });
    fireEvent.click(screen.getByRole('radio', { name: 'Connector secret' }));
    open('Type my own');
    type(within(dialog()).getByLabelText('Secret'), 'password12345');
    fireEvent.click(within(dialog()).getByRole('checkbox', { name: 'Use this value anyway' }));
    answer = () => ({ status: 201, body: { headerSecret: { set: true, source: 'custom', length: 13, generation: 1 }, warnings: ['common'] } });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Save secret' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.body.innerHTML).not.toContain('password12345');
    expect(JSON.stringify({ ...window.localStorage, ...window.sessionStorage })).not.toContain('password12345');
  });

  it('replacing offers the overlap and sends it only when one is chosen', async () => {
    panel({ server: server({}, ON), headerSecret: GENERATED });
    answer = () => ({ body: { headerSecret: { set: true, source: 'generated', hint: 'zz99', generation: 2 }, value: SECRET_VALUE } });
    open('Replace secret');
    present(within(dialog()).getByText('Keep the old secret working for'));
    present(within(dialog()).getByText(/The client must be updated with the new secret/));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Generate' }));
    await screen.findByLabelText('Your new secret');
    expect(calls[0].body).toEqual({ mode: 'generate' });
  });

  it.each([
    [403, undefined, 'Creating or replacing a connector secret needs admin permission on MCP servers.'],
    [409, 'header_auth_required', 'Turn on header authentication and save it first.'],
    [409, 'header_secret_unsupported', 'This server accepts an API token only, not a connector secret.'],
    [409, 'header_secret_changed', 'Someone else changed the secret meanwhile. Reload the page and try again.'],
    [400, 'header_secret_is_api_token', 'This value is or contains an API token, and a token cannot be a connector secret. Type another value or generate one.'],
    [500, undefined, 'The secret could not be saved'],
  ])('a refusal (%s %s) is said in the dialog, which stays open', async (status, code, message) => {
    const { onHeaderSecretChange } = panel({ server: server({}, ON) });
    answer = () => ({ status, body: { error: 'x', ...(code ? { code } : {}) } });
    fireEvent.click(screen.getByRole('radio', { name: 'Connector secret' }));
    open('Generate a secret');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Generate' }));
    expect(textOf(await within(dialog()).findByRole('alert'))).toContain(message);
    expect(onHeaderSecretChange).not.toHaveBeenCalled();
    present(screen.getByRole('dialog'));
  });

  it('revoking asks first, then clears the status', async () => {
    const { onHeaderSecretChange } = panel({ server: server({}, ON), headerSecret: GENERATED });
    answer = () => ({ body: { success: true, revoked: true } });
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    present(await screen.findByText('Revoke the secret? Clients using it stop working at once.'));
    expect(calls).toHaveLength(0);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Revoke secret' }));
    });
    await waitFor(() => expect(onHeaderSecretChange).toHaveBeenCalledWith({ set: false }));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: '/api/mcp/srv-1/header-secret', method: 'DELETE' });
  });
});

// ── The Usage tab ──

describe('the "Connect from Claude" card', () => {
  const card = (s: McpServerView, headerSecret: McpHeaderSecretStatus = { set: false }) => {
    const onOpenSecurity = vi.fn();
    view(h(McpHeaderConnectCard, { server: s, headerSecret, onOpenSecurity }));
    return { onOpenSecurity };
  };

  it('is not there while header authentication is off, on a public server, or on an agent\'s own server', () => {
    card(server());
    card(server({}, { accessMode: 'public', ...ON }));
    card(server({ owner: { kind: 'agent', agentId: 'agent-1' } }, ON));
    card(server({}, { headerAuth: { enabled: false, headerName: 'X-API-Key' } }));
    expect(screen.queryByText('Connect from Claude')).toBeNull();
  });

  it('shows the header name, the API token address and a placeholder instead of a value', () => {
    card(server({}, ON));
    present(screen.getByText('Connect from Claude'));
    present(screen.getByText('Header: X-API-Key'));
    // the header name is case-sensitive: the badge shows it as it is written
    expect((screen.getByText('Header: X-API-Key').closest('.mantine-Badge-root') as HTMLElement).style.textTransform).toBe('none');
    present(screen.getByText(`${window.location.origin}/api/client/v1/mcp/crm-tools/sse`));
    present(screen.getByText('<your API token>'));
    present(screen.getByText('Claude accepts only custom header names that Anthropic has approved; X-API-Key is accepted for every connector.'));
    expect(document.body.innerHTML).not.toMatch(/cpeer_|cpmcp_/);
  });

  it('the secret choice shows the connector address; with none set it points at the Security tab', () => {
    const { onOpenSecurity } = card(server({}, ON));
    fireEvent.click(screen.getByRole('radio', { name: 'Connector secret' }));
    present(screen.getByText(`${window.location.origin}/api/public/mcp/connect/tenant-1/srv-1/sse`));
    present(screen.getByText('<your connector secret>'));
    present(screen.getByText(/Set a connector secret on the Security tab/));
    fireEvent.click(screen.getByRole('button', { name: 'Open the Security tab' }));
    expect(onOpenSecurity).toHaveBeenCalledTimes(1);
  });

  it('opens on the secret when one is set, without the note', () => {
    card(server({}, ON), GENERATED);
    expect(checked(screen.getByRole('radio', { name: 'Connector secret' }))).toBe(true);
    expect(screen.queryByText(/Set a connector secret on the Security tab/)).toBeNull();
  });
});
