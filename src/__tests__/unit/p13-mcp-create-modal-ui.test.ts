// @vitest-environment jsdom
/**
 * The create screen of an MCP server after the OWASP MCP hardening: a public URL, the browser
 * provider and a package run as a process of this host need MCP admin permission, so a viewer without it is not
 * offered them (and told why); the custom public path hint names the real minimum (12 characters); a server that
 * runs in a persistent sandbox says that every caller shares one process; a 403 `mcp_admin_required` for the
 * browser provider is worded by the screen. (createElement, not JSX: the suite only collects `.test.ts`.)
 */
import React, { createElement as h, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MantineProvider, Modal, createTheme } from '@mantine/core';
import { Notifications, notifications } from '@mantine/notifications';
import { I18nProvider } from '@/lib/i18n';
import CreateMcpModal from '@/components/mcp/CreateMcpModal';

(globalThis as { React?: typeof React }).React = React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Call { url: string; method: string; body: Record<string, unknown> | undefined }
let calls: Call[] = [];
let sessionLevel: 'admin' | 'write';
let sandboxAvailable: boolean;
let createAnswer: { status: number; body: unknown };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
    });
  }
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView = () => {};
  calls = [];
  sessionLevel = 'write';
  sandboxAvailable = false;
  createAnswer = { status: 201, body: { server: { id: 'srv-1', key: 'k', name: 'N' } } };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    calls.push({ url: path, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    if (path === '/api/auth/session') {
      return json({ userId: 'u1', role: 'member', servicePermissions: {}, effectivePermissions: { mcp: sessionLevel } });
    }
    if (path === '/api/mcp/capabilities') {
      return json({
        stdioSubprocess: { enabled: true, npx: true, uvx: true },
        stdioSandbox: { available: sandboxAvailable, enterpriseBuild: true, seamAvailable: true, licenseEnterprise: sandboxAvailable },
        internalProviders: [
          { id: 'knowledge-base', label: 'Knowledge base', description: 'RAG modules', configFields: [] },
          { id: 'browser', label: 'Browser', description: 'A managed browser', configFields: [], tokenOnly: true },
        ],
      });
    }
    if (init?.method === 'POST' && path === '/api/mcp') return json(createAnswer.body, createAnswer.status);
    return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
  }));
});

afterEach(() => {
  cleanup();
  notifications.clean();
  vi.unstubAllGlobals();
});

const theme = createTheme({
  components: { Modal: Modal.extend({ defaultProps: { transitionProps: { duration: 0 } } }) },
});

const view = (node: ReactNode) => render(
  h(MantineProvider, { theme }, h(I18nProvider, { locale: 'en', children: h('div', null, h(Notifications), node) })),
);

function open() {
  const onCreated = vi.fn();
  view(h(CreateMcpModal, { opened: true, onClose: () => undefined, onCreated }));
  return { onCreated };
}

const chip = (name: string | RegExp) => screen.queryByRole('button', { name });
/** Waits until the answers of the session and of the capabilities are in (the screen reads both on opening). */
const loaded = () => waitFor(() => {
  expect(calls.some((call) => call.url === '/api/auth/session')).toBe(true);
  expect(calls.some((call) => call.url === '/api/mcp/capabilities')).toBe(true);
});

describe('the access mode', () => {
  it('without MCP admin permission offers an API token only, and says a public URL needs it', async () => {
    open();
    await loaded();
    await waitFor(() => expect(screen.getByText(/Serving a server at its public URL needs MCP admin permission/)).toBeTruthy());
    expect(chip('API token required')).toBeTruthy();
    expect(chip(/Public URL \(no auth\)/)).toBeNull();
  });

  it('with it offers the public URL and shows no such hint', async () => {
    sessionLevel = 'admin';
    open();
    await loaded();
    await waitFor(() => expect(chip(/Public URL \(no auth\)/)).toBeTruthy());
    expect(screen.queryByText(/Serving a server at its public URL needs MCP admin permission/)).toBeNull();
  });

  it('the custom public path hint says 12 characters, not 8', async () => {
    sessionLevel = 'admin';
    open();
    await loaded();
    fireEvent.click(await screen.findByRole('button', { name: /Public URL \(no auth\)/ }));
    const hint = await screen.findByText(/at least 12 characters/);
    expect(hint.textContent).toMatch(/unguessable/);
    expect(screen.queryByText(/at least 8 characters/)).toBeNull();
  });
});

describe('the internal browser provider', () => {
  const pickInternal = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Internal service' }));
  };

  it('is not offered without MCP admin permission, and the reason is on the screen', async () => {
    open();
    await loaded();
    await pickInternal();
    await waitFor(() => expect(chip('Knowledge base')).toBeTruthy());
    expect(chip('Browser')).toBeNull();
    expect(screen.getByText(/The browser provider needs MCP admin permission/)).toBeTruthy();
  });

  it('is offered with it', async () => {
    sessionLevel = 'admin';
    open();
    await loaded();
    await pickInternal();
    await waitFor(() => expect(chip('Browser')).toBeTruthy());
    expect(screen.queryByText(/The browser provider needs MCP admin permission/)).toBeNull();
  });
});

describe('a package server (npx / uvx)', () => {
  const pickPackage = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'npx / uvx package' }));
  };

  it('without MCP admin permission has no "stateless subprocess" choice and says so', async () => {
    open();
    await loaded();
    await pickPackage();
    await waitFor(() => expect(screen.getByTestId('stdio-admin-required')).toBeTruthy());
    expect(chip('Stateless subprocess')).toBeNull();
    expect(screen.getByTestId('stdio-admin-required').textContent).toMatch(/needs MCP admin permission/);
  });

  it('without it, where a persistent sandbox is available, the form starts there and says that one process serves every caller', async () => {
    sandboxAvailable = true;
    open();
    await loaded();
    await pickPackage();
    const note = await screen.findByTestId('sandbox-shared-note');
    expect(note.textContent).toMatch(/shared by every caller of the server/);
    expect(chip('Stateless subprocess')).toBeNull();
  });

  it('with it the subprocess choice is there, and picking the sandbox shows the shared-process note', async () => {
    sessionLevel = 'admin';
    sandboxAvailable = true;
    open();
    await loaded();
    await pickPackage();
    await waitFor(() => expect(chip('Stateless subprocess')).toBeTruthy());
    expect(screen.queryByTestId('sandbox-shared-note')).toBeNull();
    expect(screen.queryByTestId('stdio-admin-required')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Persistent sandbox' }));
    expect(await screen.findByTestId('sandbox-shared-note')).toBeTruthy();
  });
});

describe('a refusal on create', () => {
  it('a 403 mcp_admin_required for the browser provider is worded by the screen, not by the server', async () => {
    sessionLevel = 'admin';
    createAnswer = {
      status: 403,
      body: { error: 'server sentence', type: 'mcp_admin_required', code: 'mcp_admin_required', field: 'internalConfig' },
    };
    open();
    await loaded();
    fireEvent.change(screen.getByPlaceholderText('My API Service'), { target: { value: 'My API Service' } });
    fireEvent.change(screen.getByPlaceholderText(/"openapi": "3\.0\.0"/), { target: { value: '{"openapi":"3.0.0","paths":{}}' } });
    fireEvent.click(screen.getByRole('button', { name: /Create server/ }));
    await waitFor(() => expect(screen.getAllByText(/The browser provider needs MCP admin permission/).length).toBeGreaterThan(0));
    expect(screen.queryByText('server sentence')).toBeNull();
  });

  it('another refusal keeps the server sentence', async () => {
    sessionLevel = 'admin';
    createAnswer = { status: 403, body: { error: 'Plain server sentence' } };
    open();
    await loaded();
    fireEvent.change(screen.getByPlaceholderText('My API Service'), { target: { value: 'My API Service' } });
    fireEvent.change(screen.getByPlaceholderText(/"openapi": "3\.0\.0"/), { target: { value: '{"openapi":"3.0.0","paths":{}}' } });
    fireEvent.click(screen.getByRole('button', { name: /Create server/ }));
    await waitFor(() => expect(screen.getAllByText('Plain server sentence').length).toBeGreaterThan(0));
  });
});
