// @vitest-environment jsdom
/**
 * The agent's Cowork section in Build (studio/AgentCoworkPanel.tsx) and the status it reads (studio/useCoworkStatus.ts):
 * the switch (turning it on checks Read + Write, not Commands), the explicit tool-group checkboxes and their warnings,
 * the locked states (package, platform), the agent's state in each portal it is in (with the "publish to start" and
 * "not in any portal" notes), internet for commands (off, Restricted, a list, All) and what Build saves (every group
 * stored explicitly, internet only with commands). (createElement, not JSX: the suite only collects `.test.ts`.)
 */

import React, { createElement as h } from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { MantineProvider } from '@mantine/core';
import { I18nProvider } from '@/lib/i18n';
import AgentCoworkPanel, {
  AgentCoworkBadge,
  agentCoworkGroups,
  coworkConfigForSave,
  coworkEnabledValue,
  coworkLocked,
} from '@/components/agents/studio/AgentCoworkPanel';
import { coworkStatusFromBody, resetCoworkStatusCache, useCoworkStatus, type CoworkStatusView } from '@/components/agents/studio/useCoworkStatus';

(globalThis as { React?: typeof React }).React = React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Next's Link needs the app router outside Next; a plain anchor is what the test reads.
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => h('a', { href, ...rest }, children),
}));

/** Cowork available; the agent's published version asks for read + write and it is on in the HR portal. */
const READY: CoworkStatusView = {
  state: 'ready',
  available: true,
  declared: ['read', 'write'],
  portals: [{ id: 'p-hr', key: 'hr', name: 'HR desk', state: 'on', groups: ['read', 'write'], awaiting: [] }],
};
/** Cowork available, the agent is in no portal. */
const NO_PORTAL: CoworkStatusView = { state: 'ready', available: true, declared: ['read'], portals: [] };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
    });
  }
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  resetCoworkStatusCache();
  vi.unstubAllGlobals();
});

function render(node: React.ReactNode) {
  act(() => {
    root.render(h(MantineProvider, null, h(I18nProvider, { locale: 'en', children: node })));
  });
}

const input = (testId: string) => container.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`);
const byTestId = (testId: string) => container.querySelector(`[data-testid="${testId}"]`);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('the status answer', () => {
  it('reads available, the groups the published version declares and the agent\'s state in each portal', () => {
    expect(coworkStatusFromBody({ available: true, portals: [] })).toEqual({ state: 'ready', available: true, portals: [] });
    expect(coworkStatusFromBody({
      available: true,
      declared: ['write', 'read', 'bogus'],
      portals: [
        { id: 'p1', key: 'hr', name: 'HR', state: 'on', groups: ['read'], awaiting: ['write'] },
        // An unknown state reads as off; a row without an id or a name is dropped.
        { id: 'p2', key: 'sales', name: 'Sales', state: 'weird' },
        { name: 'No id' },
      ],
    })).toEqual({
      state: 'ready',
      available: true,
      // Known groups only, in their fixed order.
      declared: ['read', 'write'],
      portals: [
        { id: 'p1', key: 'hr', name: 'HR', state: 'on', groups: ['read'], awaiting: ['write'] },
        { id: 'p2', key: 'sales', name: 'Sales', state: 'portal_off', groups: [], awaiting: [] },
      ],
    });
  });

  it('reads the workspace\'s internet lists when the answer has them', () => {
    expect(coworkStatusFromBody({ available: true, portals: [], networkLists: [{ id: 'nl_1', name: 'Company', hostCount: 3 }, { id: 7 }, { id: 'nl_2', name: 'Bare' }] }))
      .toEqual({ state: 'ready', available: true, portals: [], networkLists: [{ id: 'nl_1', name: 'Company', hostCount: 3 }, { id: 'nl_2', name: 'Bare', hostCount: 0 }] });
  });

  it('maps detail "platform" to reason platform, anything else to package', () => {
    expect(coworkStatusFromBody({ available: false, reason: 'package_off', detail: 'platform' })).toEqual({ state: 'ready', available: false, reason: 'platform', portals: [] });
    expect(coworkStatusFromBody({ available: false, reason: 'package_off', detail: 'license' })).toEqual({ state: 'ready', available: false, reason: 'package', portals: [] });
    expect(coworkStatusFromBody({ available: false })).toEqual({ state: 'ready', available: false, reason: 'package', portals: [] });
  });

  it('says why Cowork is locked', () => {
    expect(coworkLocked({ state: 'loading' })).toBeNull();
    expect(coworkLocked({ state: 'unknown' })).toBeNull();
    expect(coworkLocked(READY)).toBeNull();
    expect(coworkLocked({ state: 'ready', available: false, reason: 'package', portals: [] })).toBe('package');
    expect(coworkLocked({ state: 'ready', available: false, reason: 'platform', portals: [] })).toBe('platform');
  });

  it('a missing route (community edition) leaves the section out; a refusal is the package; an error is unknown', async () => {
    const seen: CoworkStatusView[] = [];
    const Probe = () => {
      seen.push(useCoworkStatus());
      return null;
    };
    const answer = async (status: number) => {
      // The server's next answer first: a reset has the section already on screen ask again at once.
      vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status })));
      resetCoworkStatusCache();
      seen.length = 0;
      render(h(Probe, { key: status }));
      await act(async () => { await tick(); });
      return seen[seen.length - 1];
    };
    expect(await answer(404)).toEqual({ state: 'missing' });
    expect(await answer(402)).toEqual({ state: 'ready', available: false, reason: 'package', portals: [] });
    expect(await answer(500)).toEqual({ state: 'unknown' });
  });
});

describe('useCoworkStatus', () => {
  const Probe = ({ agentId, out }: { agentId?: string; out: CoworkStatusView[] }) => {
    out.push(useCoworkStatus(agentId));
    return null;
  };

  it('asks for the agent, caches the answer per agent, and a reset clears every agent', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ available: true, declared: ['read'], portals: [] }), { status: 200 });
    }));
    const seen: CoworkStatusView[] = [];

    render(h(Probe, { agentId: 'agent-1', out: seen }));
    await act(async () => { await tick(); });
    expect(urls).toEqual(['/api/cowork/status?agentId=agent-1']);
    expect(seen[seen.length - 1]).toEqual({ state: 'ready', available: true, declared: ['read'], portals: [] });

    // Another agent is another question; the first agent's answer is kept (no second request).
    render(h(Probe, { agentId: 'agent-2', out: seen }));
    await act(async () => { await tick(); });
    render(h(Probe, { agentId: 'agent-1', out: seen }));
    await act(async () => { await tick(); });
    expect(urls).toEqual(['/api/cowork/status?agentId=agent-1', '/api/cowork/status?agentId=agent-2']);

    // A reset forgets all of them: the mounted section (agent-1) asks again.
    await act(async () => { resetCoworkStatusCache(); await tick(); });
    expect(urls).toEqual(['/api/cowork/status?agentId=agent-1', '/api/cowork/status?agentId=agent-2', '/api/cowork/status?agentId=agent-1']);
    // And agent-2's cache was cleared too: mounting it asks again.
    render(h(Probe, { agentId: 'agent-2', out: seen }));
    await act(async () => { await tick(); });
    expect(urls[urls.length - 1]).toBe('/api/cowork/status?agentId=agent-2');
  });

  it('without an agent asks the plain status', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ available: true, portals: [] }), { status: 200 });
    }));
    render(h(Probe, { out: [] }));
    await act(async () => { await tick(); });
    expect(urls).toEqual(['/api/cowork/status']);
  });
});

describe('what Build saves', () => {
  it('nothing for an agent with Cowork off, and every group stored explicitly for one with it on', () => {
    expect(coworkConfigForSave(undefined)).toBeUndefined();
    expect(coworkConfigForSave({ enabled: false, tools: { shell: true } })).toBeUndefined();
    // A missing group is stored as false: nothing is implied.
    expect(coworkConfigForSave({ enabled: true })).toEqual({ enabled: true, tools: { read: false, write: false, shell: false } });
    expect(coworkConfigForSave({ enabled: true, tools: { read: true, write: true, shell: false } })).toEqual({ enabled: true, tools: { read: true, write: true, shell: false } });
    expect(coworkConfigForSave({ enabled: true, tools: { shell: true, write: false } })).toEqual({ enabled: true, tools: { read: false, write: false, shell: true } });
  });

  it('reads the groups as checked: a missing group is false', () => {
    expect(agentCoworkGroups(undefined)).toEqual({ read: false, write: false, shell: false });
    expect(agentCoworkGroups({ enabled: true })).toEqual({ read: false, write: false, shell: false });
    expect(agentCoworkGroups({ enabled: true, tools: { shell: true } })).toEqual({ read: false, write: false, shell: true });
  });

  it('turning Cowork on checks Read + Write, not Commands, unless groups were chosen before', () => {
    expect(coworkEnabledValue(undefined)).toEqual({ enabled: true, tools: { read: true, write: true, shell: false } });
    expect(coworkEnabledValue({ enabled: false, tools: { read: true, write: false, shell: true } }))
      .toEqual({ enabled: true, tools: { read: true, write: false, shell: true } });
    // The internet choice made before stays.
    expect(coworkEnabledValue({ enabled: false, tools: { shell: true }, network: { enabled: true, scope: 'all' } }))
      .toEqual({ enabled: true, tools: { shell: true }, network: { enabled: true, scope: 'all' } });
  });

  it('internet for commands only with the commands group and only when on; a list only with the list scope', () => {
    const shell = { read: true, write: false, shell: true };
    expect(coworkConfigForSave({ enabled: true, tools: shell, network: { enabled: true } }))
      .toEqual({ enabled: true, tools: shell, network: { enabled: true, scope: 'restricted' } });
    expect(coworkConfigForSave({ enabled: true, tools: shell, network: { enabled: true, scope: 'list', listId: 'nl_1' } }))
      .toEqual({ enabled: true, tools: shell, network: { enabled: true, scope: 'list', listId: 'nl_1' } });
    // A list chosen before another scope is not saved with it.
    expect(coworkConfigForSave({ enabled: true, tools: shell, network: { enabled: true, scope: 'all', listId: 'nl_1' } }))
      .toEqual({ enabled: true, tools: shell, network: { enabled: true, scope: 'all' } });
    // A list scope without a list is saved as it is: the save says to choose one.
    expect(coworkConfigForSave({ enabled: true, tools: shell, network: { enabled: true, scope: 'list' } }))
      .toEqual({ enabled: true, tools: shell, network: { enabled: true, scope: 'list' } });
    expect(coworkConfigForSave({ enabled: true, tools: shell, network: { enabled: false, scope: 'all' } })).toEqual({ enabled: true, tools: shell });
    expect(coworkConfigForSave({ enabled: true, tools: { ...shell, shell: false }, network: { enabled: true, scope: 'all' } }))
      .toEqual({ enabled: true, tools: { ...shell, shell: false } });
  });
});

describe('the Cowork section', () => {
  it('switches Cowork on with Read and Write checked', () => {
    const onChange = vi.fn();
    render(h(AgentCoworkPanel, { value: undefined, onChange, status: READY }));
    expect(byTestId('cowork-groups')).toBeNull();
    act(() => input('cowork-switch')!.click());
    expect(onChange).toHaveBeenLastCalledWith({ enabled: true, tools: { read: true, write: true, shell: false } });
  });

  it('shows explicit group checkboxes, and each click changes only that group', () => {
    const onChange = vi.fn();
    render(h(AgentCoworkPanel, { value: { enabled: true, tools: { read: true, write: true, shell: false } }, onChange, status: READY }));
    expect(input('cowork-group-read')?.checked).toBe(true);
    expect(input('cowork-group-write')?.checked).toBe(true);
    expect(input('cowork-group-shell')?.checked).toBe(false);
    expect(container.textContent).toContain('follow the Cowork settings of the portal the conversation is in');
    expect(input('cowork-group-shell')?.disabled).toBe(false);

    act(() => input('cowork-group-shell')!.click());
    expect(onChange).toHaveBeenLastCalledWith({ enabled: true, tools: { read: true, write: true, shell: true } });
    act(() => input('cowork-group-write')!.click());
    expect(onChange).toHaveBeenLastCalledWith({ enabled: true, tools: { read: true, write: false, shell: false } });
  });

  it('a group missing from the saved config shows unchecked (nothing is implied)', () => {
    render(h(AgentCoworkPanel, { value: { enabled: true }, onChange: vi.fn(), status: READY }));
    expect(input('cowork-group-read')?.checked).toBe(false);
    expect(input('cowork-group-write')?.checked).toBe(false);
  });

  it('warns about writing and about commands only while they are checked', () => {
    render(h(AgentCoworkPanel, { value: { enabled: true, tools: { read: true, write: false, shell: false } }, onChange: vi.fn(), status: READY }));
    expect(byTestId('cowork-write-warning')).toBeNull();
    expect(byTestId('cowork-shell-warning')).toBeNull();
    render(h(AgentCoworkPanel, { value: { enabled: true, tools: { read: true, write: true, shell: false } }, onChange: vi.fn(), status: READY }));
    expect(byTestId('cowork-write-warning')?.textContent).toContain('Writing changes files');
    expect(byTestId('cowork-shell-warning')).toBeNull();
    render(h(AgentCoworkPanel, { value: { enabled: true, tools: { read: true, write: true, shell: true } }, onChange: vi.fn(), status: READY }));
    expect(byTestId('cowork-shell-warning')?.textContent).toContain('approves each one');
  });

  it('lists the agent in each portal with its state', () => {
    const status: CoworkStatusView = {
      state: 'ready',
      available: true,
      declared: ['read', 'write'],
      portals: [
        { id: 'p-hr', key: 'hr', name: 'HR desk', state: 'on', groups: ['read'], awaiting: ['write'] },
        { id: 'p-sales', key: 'sales', name: 'Sales', state: 'portal_off', groups: [], awaiting: [] },
        { id: 'p-ops', key: 'ops', name: 'Ops', state: 'row_off', groups: [], awaiting: [] },
        { id: 'p-legal', key: 'legal', name: 'Legal', state: 'no_groups', groups: [], awaiting: [] },
      ],
    };
    render(h(AgentCoworkPanel, { value: { enabled: true, tools: { read: true, write: true, shell: false } }, onChange: vi.fn(), status }));
    expect(byTestId('cowork-portal-p-hr')?.textContent).toContain('On: Read files');
    expect(byTestId('cowork-portal-p-hr')?.textContent).toContain('Awaiting approval: Write files');
    expect(byTestId('cowork-portal-p-sales')?.textContent).toContain('Off in this portal');
    expect(byTestId('cowork-portal-p-ops')?.textContent).toContain('Turned off for this agent');
    expect(byTestId('cowork-portal-p-legal')?.textContent).toContain('No tool group allowed');
    // Each portal opens its Cowork tab; the overview is linked too.
    expect(container.querySelector('a[href="/dashboard/portals/p-hr?tab=cowork"]')).not.toBeNull();
    expect(container.querySelector('a[href="/dashboard/cowork"]')).not.toBeNull();
    expect(byTestId('cowork-not-published')).toBeNull();
    expect(byTestId('cowork-no-portal')).toBeNull();
  });

  it('says "publish to start" when the published version declares nothing, and when the agent is in no portal', () => {
    render(h(AgentCoworkPanel, { value: { enabled: true, tools: { read: true, write: true, shell: false } }, onChange: vi.fn(), status: { state: 'ready', available: true, declared: [], portals: [] } }));
    expect(byTestId('cowork-not-published')?.textContent).toContain('publish to start');
    expect(byTestId('cowork-no-portal')).toBeNull();

    render(h(AgentCoworkPanel, { value: { enabled: true, tools: { read: true, write: true, shell: false } }, onChange: vi.fn(), status: NO_PORTAL }));
    expect(byTestId('cowork-no-portal')?.textContent).toContain('in no portal yet');
    // A readable neutral notice: gray `light` draws its title in the theme's border shade.
    expect(byTestId('cowork-no-portal')?.getAttribute('data-variant')).toBe('default');
    expect(byTestId('cowork-not-published')).toBeNull();
  });

  it('shows no portals while Cowork is off for the agent', () => {
    render(h(AgentCoworkPanel, { value: undefined, onChange: vi.fn(), status: NO_PORTAL }));
    expect(byTestId('cowork-portals-section')).toBeNull();
    expect(input('cowork-switch')?.disabled).toBe(false);
  });

  it('lists the external connections when they are given', () => {
    render(h(AgentCoworkPanel, {
      value: { enabled: true, tools: { read: true, write: true, shell: false } },
      onChange: vi.fn(),
      status: READY,
      connections: { webSearch: true, mcpServers: 2, otherTools: 0, subagents: 0, callback: false, clientTools: 0, sandbox: false, models: [] },
    }));
    expect(byTestId('cowork-connections')?.textContent).toContain('Web search');
    expect(byTestId('cowork-connections')?.textContent).toContain('MCP servers: 2');
  });

  it('collapses the portals and the connections into one summary line with the details on demand', () => {
    render(h(AgentCoworkPanel, {
      value: { enabled: true, tools: { read: true, write: true, shell: false } },
      onChange: vi.fn(),
      status: {
        state: 'ready',
        available: true,
        declared: ['read'],
        portals: [
          { id: 'p-hr', key: 'hr', name: 'HR desk', state: 'on', groups: ['read'], awaiting: [] },
          { id: 'p-ops', key: 'ops', name: 'Ops', state: 'on', groups: ['read'], awaiting: [] },
        ],
      },
      connections: { webSearch: true, mcpServers: 2, otherTools: 0, subagents: 0, callback: false, clientTools: 0, sandbox: false, models: [] },
    }));
    expect(byTestId('cowork-summary-line')?.textContent).toBe('Used in 2 portal(s) · 3 external connection(s)');
    expect(byTestId('cowork-summary-warning')).toBeNull();
    const toggle = byTestId('cowork-details-toggle')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('Show details');
    // The sections are the details: the same content, shown only once the toggle is opened.
    expect(byTestId('cowork-portals-section')?.closest('[style*="display: none"]')).not.toBeNull();
    act(() => (toggle as HTMLElement).click());
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent).toContain('Hide details');
    // (Mantine's Collapse finishes opening on a CSS transition, which jsdom never fires: the toggle's state is what is read.)
    expect(byTestId('cowork-portal-p-hr')?.textContent).toContain('On: Read files');
    expect(byTestId('cowork-connections')?.textContent).toContain('MCP servers: 2');
  });

  it('says so on the summary line when there is no portal, nothing published, or no connection', () => {
    render(h(AgentCoworkPanel, { value: { enabled: true, tools: { read: true, write: true, shell: false } }, onChange: vi.fn(), status: NO_PORTAL }));
    expect(byTestId('cowork-summary-line')?.textContent).toBe('Not in any portal yet');
    render(h(AgentCoworkPanel, {
      value: { enabled: true, tools: { read: true, write: true, shell: false } },
      onChange: vi.fn(),
      status: { state: 'ready', available: true, declared: [], portals: [] },
      connections: { webSearch: false, mcpServers: 0, otherTools: 0, subagents: 0, callback: false, clientTools: 0, sandbox: false, models: [] },
    }));
    expect(byTestId('cowork-summary-line')?.textContent).toBe('The published version does not use Cowork yet · No external connections');
  });

  it('keeps a warning on the summary line as a badge, never only in the collapsed details', () => {
    render(h(AgentCoworkPanel, {
      value: { enabled: true, tools: { read: true, write: true, shell: false } },
      onChange: vi.fn(),
      status: {
        state: 'ready',
        available: true,
        declared: ['read', 'write'],
        portals: [
          { id: 'p-hr', key: 'hr', name: 'HR desk', state: 'on', groups: ['read'], awaiting: ['write'] },
          { id: 'p-legal', key: 'legal', name: 'Legal', state: 'no_groups', groups: [], awaiting: [] },
        ],
      },
    }));
    const badges = [...container.querySelectorAll('[data-testid="cowork-summary-warning"]')].map((node) => node.textContent);
    expect(badges).toEqual(['Awaiting approval: 1 portal(s)', 'No tool group allowed: 1 portal(s)']);
    // The details are still closed.
    expect(byTestId('cowork-details-toggle')?.getAttribute('aria-expanded')).toBe('false');
  });

  it('shows no summary while Cowork is off for the agent', () => {
    render(h(AgentCoworkPanel, { value: undefined, onChange: vi.fn(), status: READY }));
    expect(byTestId('cowork-summary')).toBeNull();
  });

  it('offers internet only with commands, off until switched on, then Restricted', () => {
    const onChange = vi.fn();
    render(h(AgentCoworkPanel, { value: { enabled: true, tools: { read: true, write: false, shell: false } }, onChange, status: READY }));
    expect(byTestId('cowork-network')).toBeNull();
    render(h(AgentCoworkPanel, { value: { enabled: true, tools: { read: true, write: false, shell: true } }, onChange, status: READY }));
    expect(input('cowork-network-switch')?.checked).toBe(false);
    expect(byTestId('cowork-network-scope')).toBeNull();
    act(() => input('cowork-network-switch')!.click());
    expect(onChange).toHaveBeenLastCalledWith({ enabled: true, tools: { read: true, write: false, shell: true }, network: { enabled: true } });
  });

  it('chooses the sites: Restricted names the package index, All warns, and a group click keeps the choice', () => {
    const onChange = vi.fn();
    const value = { enabled: true, tools: { read: true, write: false, shell: true }, network: { enabled: true } };
    render(h(AgentCoworkPanel, { value, onChange, status: READY }));
    expect(input('cowork-network-restricted')?.checked).toBe(true);
    expect(byTestId('cowork-network')?.textContent).toContain('pypi.org, files.pythonhosted.org');
    expect(byTestId('cowork-network')?.textContent).toContain('Choose it only for agents trusted with that');
    expect(container.querySelector('a[href="/dashboard/cowork#internet-lists"]')).not.toBeNull();
    act(() => input('cowork-network-all')!.click());
    expect(onChange).toHaveBeenLastCalledWith({ enabled: true, tools: { read: true, write: false, shell: true }, network: { enabled: true, scope: 'all' } });
    act(() => input('cowork-group-write')!.click());
    expect(onChange).toHaveBeenLastCalledWith({ enabled: true, tools: { read: true, write: true, shell: true }, network: { enabled: true } });
    act(() => input('cowork-network-switch')!.click());
    expect(onChange).toHaveBeenLastCalledWith({ enabled: true, tools: { read: true, write: false, shell: true }, network: { enabled: false } });
  });

  it('with a list: says when there is none to choose, and when the chosen one is gone', () => {
    // The list picker's dropdown measures itself (jsdom has no ResizeObserver).
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const value = (listId?: string) => ({ enabled: true, tools: { read: true, write: false, shell: true }, network: { enabled: true, scope: 'list' as const, ...(listId ? { listId } : {}) } });
    render(h(AgentCoworkPanel, { value: value(), onChange: vi.fn(), status: { ...READY, networkLists: [] } }));
    expect(byTestId('cowork-network-no-lists')?.textContent).toContain('No internet lists yet');
    render(h(AgentCoworkPanel, { value: value('nl_gone'), onChange: vi.fn(), status: { ...READY, networkLists: [{ id: 'nl_1', name: 'Company', hostCount: 2 }] } }));
    expect(byTestId('cowork-network-list-missing')?.textContent).toContain('no longer exists');
    render(h(AgentCoworkPanel, { value: value('nl_1'), onChange: vi.fn(), status: { ...READY, networkLists: [{ id: 'nl_1', name: 'Company', hostCount: 2 }] } }));
    expect(byTestId('cowork-network-list-missing')).toBeNull();
    expect(input('cowork-network-list-select')?.value).toBe('Company (2 site(s))');
  });

  it('switching off keeps the group choices while editing (nothing is saved for it)', () => {
    const onChange = vi.fn();
    render(h(AgentCoworkPanel, { value: { enabled: true, tools: { read: true, write: false, shell: true } }, onChange, status: READY }));
    act(() => input('cowork-switch')!.click());
    expect(onChange).toHaveBeenLastCalledWith({ enabled: false, tools: { read: true, write: false, shell: true } });
    render(h(AgentCoworkPanel, { value: { enabled: true }, onChange, status: READY }));
    act(() => input('cowork-switch')!.click());
    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });

  it('is locked when the package leaves Cowork out (with the upgrade notice) or the platform switched it off', () => {
    render(h(AgentCoworkPanel, { value: { enabled: true, tools: { read: true, write: true, shell: false } }, onChange: vi.fn(), status: { state: 'ready', available: false, reason: 'package', portals: [] } }));
    expect(input('cowork-switch')?.disabled).toBe(true);
    expect(input('cowork-switch')?.checked).toBe(true);
    expect(input('cowork-group-shell')?.disabled).toBe(true);
    expect(byTestId('cowork-locked')).toBeNull();
    // A locked section lists no portals.
    expect(byTestId('cowork-portals-section')).toBeNull();

    render(h(AgentCoworkPanel, { value: undefined, onChange: vi.fn(), status: { state: 'ready', available: false, reason: 'platform', portals: [] } }));
    expect(byTestId('cowork-locked')?.textContent).toContain('switched off on this installation');
    expect(input('cowork-switch')?.disabled).toBe(true);
  });

  it('stays usable when the status could not be read, and a read-only viewer cannot switch it', () => {
    render(h(AgentCoworkPanel, { value: undefined, onChange: vi.fn(), status: { state: 'unknown' } }));
    expect(input('cowork-switch')?.disabled).toBe(false);
    render(h(AgentCoworkPanel, { value: { enabled: true, tools: { read: true, write: true, shell: false } }, onChange: vi.fn(), status: READY, readOnly: true }));
    expect(input('cowork-switch')?.disabled).toBe(true);
    expect(input('cowork-group-read')?.disabled).toBe(true);
  });

  it('badges the section: On, or not available', () => {
    const badge = () => byTestId('cowork-badge')?.textContent ?? null;
    render(h(AgentCoworkBadge, { value: { enabled: true }, status: READY }));
    expect(badge()).toBe('On');
    render(h(AgentCoworkBadge, { value: { enabled: true }, status: { state: 'ready', available: false, reason: 'package', portals: [] } }));
    expect(badge()).toBe('Not available');
    expect(byTestId('cowork-badge')?.getAttribute('data-variant')).toBe('default');
    render(h(AgentCoworkBadge, { value: undefined, status: READY }));
    expect(badge()).toBeNull();
  });
});
