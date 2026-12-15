// @vitest-environment jsdom
/**
 * Header authentication on the create screen (CreateMcpModal): an off-by-default switch in the exposure section, the
 * header name (offered once, checked by the shared rules), and what the create request carries. (createElement, not
 * JSX: the suite only collects `.test.ts`.)
 */
import React, { createElement as h, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MantineProvider, Modal, createTheme } from '@mantine/core';
import { I18nProvider } from '@/lib/i18n';
import CreateMcpModal from '@/components/mcp/CreateMcpModal';

(globalThis as { React?: typeof React }).React = React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Call { url: string; method: string; body: Record<string, unknown> | undefined }
let calls: Call[] = [];

beforeEach(() => {
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
    });
  }
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView = () => {};
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    // The viewer holds admin-level MCP permission (a public URL is offered to such a viewer only).
    if (String(url) === '/api/auth/session') {
      return new Response(JSON.stringify({ userId: 'u1', role: 'admin', servicePermissions: {}, effectivePermissions: { mcp: 'admin' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    // The create call succeeds; the lists the screen reads on opening are simply not there.
    if (init?.method === 'POST') {
      return new Response(JSON.stringify({ server: { id: 'srv-1', key: 'my-api-service', name: 'My API Service' } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const theme = createTheme({
  components: { Modal: Modal.extend({ defaultProps: { transitionProps: { duration: 0 } } }) },
});

const view = (node: ReactNode) => render(h(MantineProvider, { theme }, h(I18nProvider, { locale: 'en', children: node })));

function open(props: { ownerAgentId?: string } = {}) {
  const onCreated = vi.fn();
  view(h(CreateMcpModal, { opened: true, onClose: () => undefined, onCreated, ...props }));
  return { onCreated };
}

const switchLabel = 'Accept a credential in a custom header';
const headerSwitch = () => screen.getByRole('switch', { name: switchLabel }) as HTMLInputElement;
const nameField = () => screen.getByLabelText('Header name') as HTMLInputElement;
const createButton = () => screen.getByRole('button', { name: /Create server/ }) as HTMLButtonElement;

/** The two things a new server needs besides the defaults: a name and a specification. */
function fillRequired() {
  fireEvent.change(screen.getByPlaceholderText('My API Service'), { target: { value: 'My API Service' } });
  fireEvent.change(screen.getByPlaceholderText(/"openapi": "3\.0\.0"/), { target: { value: '{"openapi":"3.0.0","paths":{}}' } });
}

const created = () => calls.find((call) => call.method === 'POST' && call.url === '/api/mcp');

describe('the exposure section of the create screen', () => {
  it('offers header authentication, off by default, with the hint that says what it is for', () => {
    open();
    expect(headerSwitch().checked).toBe(false);
    expect(screen.getByText(/Optional, off by default\. Lets clients that can send only one custom header/)).toBeTruthy();
    // No name field until it is switched on.
    expect(screen.queryByLabelText('Header name')).toBeNull();
  });

  it('a server made without it sends no setting at all', async () => {
    const { onCreated } = open();
    fillRequired();
    fireEvent.click(createButton());
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect((created()?.body as { exposure: unknown }).exposure).toEqual({ protocols: ['streamable-http', 'sse'], accessMode: 'token' });
  });

  it('switching it on offers X-API-Key, shows the hint about the connector secret, and sends the trimmed name', async () => {
    const { onCreated } = open();
    fillRequired();
    fireEvent.click(headerSwitch());
    expect(nameField().value).toBe('X-API-Key');
    expect(screen.getByText(/After saving, create a connector secret on the Security tab/)).toBeTruthy();
    fireEvent.change(nameField(), { target: { value: ' Api-Key ' } });
    fireEvent.click(createButton());
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect((created()?.body as { exposure: unknown }).exposure).toEqual({
      protocols: ['streamable-http', 'sse'],
      accessMode: 'token',
      headerAuth: { enabled: true, headerName: 'Api-Key' },
    });
  });

  it('an edited name is kept when the switch goes off and on again', () => {
    open();
    fireEvent.click(headerSwitch());
    fireEvent.change(nameField(), { target: { value: 'My-Key' } });
    fireEvent.click(headerSwitch());
    expect(screen.queryByLabelText('Header name')).toBeNull();
    fireEvent.click(headerSwitch());
    expect(nameField().value).toBe('My-Key');
  });

  it('a name the server would refuse is refused here, and the screen cannot be submitted with it', () => {
    open();
    fillRequired();
    fireEvent.click(headerSwitch());
    for (const [typed, message] of [
      ['X_Key', 'Use letters, digits and hyphens only (no underscore), up to 64 characters'],
      ['', 'Enter a header name'],
      ['Cookie', '"Cookie" is used by HTTP or by the platform. Choose another name'],
      ['Authorization', 'Authorization already works with "Bearer <token>". Choose a custom name'],
    ] as const) {
      fireEvent.change(nameField(), { target: { value: typed } });
      expect(screen.getByText(message)).toBeTruthy();
      expect(createButton().disabled).toBe(true);
    }
    fireEvent.change(nameField(), { target: { value: 'Api-Key' } });
    expect(createButton().disabled).toBe(false);
  });

  it('a public URL needs no header: the switch goes away, and a name typed before is not sent', async () => {
    const { onCreated } = open();
    fillRequired();
    fireEvent.click(headerSwitch());
    // The choice appears once the session says the viewer may serve a public URL.
    fireEvent.click(await screen.findByRole('button', { name: /Public URL \(no auth\)/ }));
    expect(screen.queryByRole('switch', { name: switchLabel })).toBeNull();
    fireEvent.click(createButton());
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect((created()?.body as { exposure: unknown }).exposure).toEqual({ protocols: ['streamable-http', 'sse'], accessMode: 'public' });
  });

  it('an agent\'s own server has no endpoint of its own: no exposure section, so no switch', () => {
    open({ ownerAgentId: 'agent-1' });
    expect(screen.queryByRole('switch', { name: switchLabel })).toBeNull();
    expect(screen.queryByText('Endpoint exposure')).toBeNull();
  });
});
