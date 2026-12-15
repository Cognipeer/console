// @vitest-environment jsdom
/**
 * /login passes straight on with a session the browser already has, unless the sign-in is for another
 * workspace. Seen in production on 2026-11-19: a person with a 7-day session of their personal workspace on
 * the free plan tried single sign-on for their company workspace; it was refused, the way back to /login lost
 * the workspace and `prompt=login`, and the login page sent them on to the dashboard of the personal workspace.
 */
import React, { createElement as h, type ReactNode } from 'react';
import { act } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { MantineProvider } from '@mantine/core';
import { I18nProvider } from '@/lib/i18n';

const nav = vi.hoisted(() => ({
  router: { push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn(), refresh: vi.fn() },
  params: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => nav.router,
  usePathname: () => '/login',
  useSearchParams: () => nav.params,
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode }) => h('a', { href, ...rest }, children),
}));
vi.mock('@/components/layout/AuthShell', () => ({
  default: ({ children }: { children?: ReactNode }) => h('div', { 'data-testid': 'auth-shell' }, children),
}));
vi.mock('@/components/common/LoadingState', () => ({
  default: () => h('div', { 'data-testid': 'checking-session' }),
}));
vi.mock('@mantine/notifications', () => ({ notifications: { show: vi.fn() } }));

import LoginPage from '@/app/login/page';

(globalThis as { React?: typeof React }).React = React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  window.matchMedia = window.matchMedia || ((query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => undefined, removeListener: () => undefined,
    addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false,
  }) as unknown as MediaQueryList);
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
});

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let sessionCalls = 0;

/** A browser whose session (if any) is one of `sessionWorkspace`. */
function browserWithSession(sessionWorkspace: string | null) {
  sessionCalls = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('/api/auth/session')) {
      sessionCalls += 1;
      if (!sessionWorkspace) return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
      return new Response(JSON.stringify({ authenticated: true, mustChangePassword: false, tenantSlug: sessionWorkspace }), { status: 200 });
    }
    if (url.startsWith('/api/auth/sso/discover')) {
      return new Response(JSON.stringify({ available: true, mode: 'email' }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }));
}

async function openLogin(query: string) {
  nav.params = new URLSearchParams(query);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(h(MantineProvider, null, h(I18nProvider, { locale: 'en', children: h(LoginPage) })));
  });
  for (let i = 0; i < 3; i += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
}

const passwordForm = () => document.querySelector('input[placeholder="your@email.com"]');
const pageText = () => document.body.textContent ?? '';

beforeEach(() => {
  nav.router.push.mockReset();
  nav.router.replace.mockReset();
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('/login with a session of another workspace', () => {
  it('a 7-day session of the personal free workspace and a refused single sign-on for the company workspace: the form for the company workspace, never the free one', async () => {
    browserWithSession('personal-ws');

    await openLogin('ssoError=account-link-refused&returnTo=%2Fdashboard&workspace=cognipeer');

    expect(sessionCalls).toBe(1);
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(nav.router.replace.mock.calls.flat()).not.toContain('/dashboard');
    expect(passwordForm()).not.toBeNull();
    expect(pageText()).toContain('You are signed in to another workspace. Sign in to the workspace "cognipeer" to continue.');
  });

  it('keeps the hint and "show the form" (prompt=login) when it clears the error from the address', async () => {
    browserWithSession('personal-ws');

    await openLogin('ssoError=account-link-refused&returnTo=%2Fp%2Fx&workspace=cognipeer&prompt=login');

    expect(nav.router.replace).toHaveBeenCalledWith('/login?returnTo=%2Fp%2Fx&workspace=cognipeer&prompt=login');
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(passwordForm()).not.toBeNull();
  });

  it('a hint in other letter case is the same workspace: passes on to it', async () => {
    browserWithSession('cognipeer');

    await openLogin('returnTo=%2Fdashboard&workspace=Cognipeer');

    expect(nav.router.push).toHaveBeenCalledWith('/dashboard');
  });
});

describe('/login with a session of the workspace the sign-in is for, or for no workspace in particular (unchanged)', () => {
  it('passes on with a session of the hinted workspace', async () => {
    browserWithSession('cognipeer');

    await openLogin('ssoError=account-link-refused&returnTo=%2Fdashboard&workspace=cognipeer');

    expect(nav.router.push).toHaveBeenCalledWith('/dashboard');
  });

  it('passes on with any session when no workspace is named', async () => {
    browserWithSession('personal-ws');

    await openLogin('returnTo=%2Fdashboard');

    expect(nav.router.push).toHaveBeenCalledWith('/dashboard');
  });

  it('shows the form without asking for the session when prompt=login', async () => {
    browserWithSession('personal-ws');

    await openLogin('returnTo=%2Fp%2Fx&prompt=login');

    expect(sessionCalls).toBe(0);
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(passwordForm()).not.toBeNull();
  });

  it('shows the form without a session', async () => {
    browserWithSession(null);

    await openLogin('returnTo=%2Fdashboard&workspace=cognipeer');

    expect(nav.router.push).not.toHaveBeenCalled();
    expect(passwordForm()).not.toBeNull();
    expect(pageText()).not.toContain('You are signed in to another workspace');
  });
});
