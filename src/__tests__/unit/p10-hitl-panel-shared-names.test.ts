/**
 * The per-tool table of Approvals & questions when two sources have a tool of one name: each tool is a row of its own
 * (never two rows with one React key), the tools of MCP servers can be set per server, and a Tools-service action
 * that shares the name has no setting of its own to save and says why. Server renderer, real Mantine.
 * (createElement, not JSX: the suite only collects `.test.ts`.)
 */

import React, { createElement as h, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MantineProvider } from '@mantine/core';
import AgentHumanInTheLoopPanel from '@/components/agents/studio/AgentHumanInTheLoopPanel';

(globalThis as { React?: typeof React }).React = React;

const render = (node: ReactNode) => renderToStaticMarkup(h(MantineProvider, null, node));
const noop = () => undefined;
const occurrences = (html: string, needle: string) => html.split(needle).length - 1;

const shared = {
  toolBindings: [
    { source: 'mcp', sourceKey: 'alpha', toolNames: ['search', 'lookup'] },
    { source: 'mcp', sourceKey: 'beta', toolNames: ['search'] },
  ],
};
const withAction = {
  toolBindings: [
    { source: 'mcp', sourceKey: 'alpha', toolNames: ['search'] },
    { source: 'tool', sourceKey: 'crm', toolNames: ['search'] },
  ],
};
const kinds = { search: 'writes', lookup: 'reads' } as const;

afterEach(() => vi.restoreAllMocks());

describe('the table with a name two sources share', () => {
  it('lists each tool once, under its own source, without a duplicate-key warning', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const html = render(h(AgentHumanInTheLoopPanel, {
      value: { toolApproval: { enabled: true, tools: { 'alpha/search': 'never' } } },
      onChange: noop,
      toolConfig: shared,
      toolKinds: kinds,
    }));
    expect(occurrences(html, 'aria-label="search"')).toBe(2);
    expect(html).toContain('alpha');
    expect(html).toContain('beta');
    expect(errors.mock.calls.flat().join(' ')).not.toMatch(/same key|unique "key"/i);
  });

  it('shows an older bare "never ask" of the shared name as a leftover that no tool reads, and says so', () => {
    const html = render(h(AgentHumanInTheLoopPanel, {
      value: { toolApproval: { enabled: true, tools: { search: 'never' } } },
      onChange: noop,
      toolConfig: shared,
      toolKinds: kinds,
    }));
    // the two servers' tools ask (the bare setting reaches neither); the leftover row is read-only
    expect(occurrences(html, 'aria-label="search"')).toBe(2);
    expect(html).toMatch(/Shared name|agents\.hitl\.sharedNameBadge/);
    // the name IS a tool of this agent: it is not reported as one the agent no longer has
    expect(html).not.toContain('No longer a tool of this agent');
  });

  it('a Tools-service action that shares the name with a server\'s tool has no control of its own', () => {
    const html = render(h(AgentHumanInTheLoopPanel, {
      value: { toolApproval: { enabled: true } },
      onChange: noop,
      toolConfig: withAction,
      toolKinds: kinds,
    }));
    // only the server's tool can be set; the action follows the default
    expect(occurrences(html, 'aria-label="search"')).toBe(1);
    expect(html).toMatch(/Shared name|agents\.hitl\.sharedNameBadge/);
  });

  it('negative control: a name only one source has keeps its control and no shared-name mark', () => {
    const html = render(h(AgentHumanInTheLoopPanel, {
      value: { toolApproval: { enabled: true } },
      onChange: noop,
      toolConfig: { toolBindings: [{ source: 'mcp', sourceKey: 'alpha', toolNames: ['search'] }] },
      toolKinds: kinds,
    }));
    expect(occurrences(html, 'aria-label="search"')).toBe(1);
    expect(html).not.toMatch(/Shared name|agents\.hitl\.sharedNameBadge/);
  });
});
