/**
 * "All tools" (`toolNames: ['*']`): a binding that takes every tool its source has when a run starts. The pure rules
 * (`@/lib/shared/agentToolBindings`), the editor's model (`components/agents/toolBindingModel`) and the code export
 * all read it the same way: as every tool, never as a tool named "*".
 */
import { describe, expect, it } from 'vitest';
import { ALL_SOURCE_TOOLS, bindsAllTools, boundToolNamesOf } from '@/lib/shared/agentToolBindings';
import {
  bindingFor,
  boundToolSummary,
  expandAllToolBindings,
  kindCounts,
  readToolNames,
  selectedToolNames,
  selectionForAddMode,
  selectionOf,
  usedToolNames,
  withBinding,
  withoutSource,
} from '@/components/agents/toolBindingModel';
import type { ToolSourceGroup } from '@/components/agents/toolSources';
import { generateAgentProject } from '@/lib/services/agents/agentCodegen';
import type { IAgent, IAgentConfig, IAgentToolBinding } from '@/lib/database';

const github: ToolSourceGroup = {
  source: 'mcp',
  sourceKey: 'github',
  name: 'GitHub',
  typeLabel: 'MCP server',
  tools: [
    { name: 'list_issues', description: '', kind: 'reads' },
    { name: 'create_issue', description: '', kind: 'writes' },
    { name: 'delete_branch', description: '', kind: 'destructive' },
  ],
};
const flow: ToolSourceGroup = {
  source: 'flow',
  sourceKey: 'refund',
  name: 'Refund approval',
  typeLabel: 'Flow',
  tools: [{ name: 'approve_refund', description: '' }],
};

describe('the "*" rules', () => {
  it('a binding takes all of its source only with "*" among its names', () => {
    expect(bindsAllTools({ toolNames: [ALL_SOURCE_TOOLS] })).toBe(true);
    expect(bindsAllTools({ toolNames: ['a', '*'] })).toBe(true);
    expect(bindsAllTools({ toolNames: ['a'] })).toBe(false);
    expect(bindsAllTools({ toolNames: [] })).toBe(false);
    expect(bindsAllTools(undefined)).toBe(false);
  });

  it('"*" names the source\'s tools; other names are kept as listed', () => {
    expect(boundToolNamesOf({ toolNames: ['*'] }, ['a', 'b'])).toEqual(['a', 'b']);
    expect(boundToolNamesOf({ toolNames: ['b', 'gone'] }, ['a', 'b'])).toEqual(['b', 'gone']);
  });
});

describe('the editor model', () => {
  it('counts "All tools" by the source\'s current tools, a pick by the ones it still has', () => {
    expect(usedToolNames({ toolNames: ['*'] }, github)).toEqual(['list_issues', 'create_issue', 'delete_branch']);
    expect(usedToolNames({ toolNames: ['create_issue', 'gone'] }, github)).toEqual(['create_issue']);
    expect(usedToolNames({ toolNames: ['*'] }, undefined)).toEqual([]);
    expect(usedToolNames(undefined, github)).toEqual([]);
  });

  it('reads a binding back as "All tools" or the tools picked', () => {
    expect(selectionOf({ toolNames: ['*'] }, github)).toEqual({ mode: 'all' });
    expect(selectionOf({ toolNames: ['list_issues'] }, github)).toEqual({ mode: 'pick', names: ['list_issues'] });
  });

  it('"Read-only" is the source\'s reading tools when it is added', () => {
    expect(readToolNames(github)).toEqual(['list_issues']);
    expect(selectionForAddMode(github, 'reads', [])).toEqual({ mode: 'pick', names: ['list_issues'] });
    expect(selectionForAddMode(github, 'all', ['x'])).toEqual({ mode: 'all' });
    expect(selectionForAddMode(github, 'pick', ['create_issue'])).toEqual({ mode: 'pick', names: ['create_issue'] });
    expect(selectedToolNames(github, { mode: 'all' })).toHaveLength(3);
    expect(kindCounts(github.tools)).toEqual({ reads: 1, writes: 1, destructive: 1, nohints: 0 });
  });

  it('binds "All tools" of an MCP server or tool as "*", of a flow by its names', () => {
    expect(bindingFor(github, { mode: 'all' })).toEqual({ source: 'mcp', sourceKey: 'github', toolNames: ['*'] });
    expect(bindingFor({ ...github, source: 'tool' }, { mode: 'all' })!.toolNames).toEqual(['*']);
    expect(bindingFor(flow, { mode: 'all' })!.toolNames).toEqual(['approve_refund']);
    // A server that lists no tools yet is still bound whole: its tools come when it lists them.
    expect(bindingFor({ ...github, tools: [] }, { mode: 'all' })!.toolNames).toEqual(['*']);
  });

  it('binds a pick in the source\'s order, keeps the config, and binds nothing for an empty pick', () => {
    const previous: IAgentToolBinding = { source: 'mcp', sourceKey: 'github', toolNames: ['*'], config: { x: 1 } };
    expect(bindingFor(github, { mode: 'pick', names: ['delete_branch', 'list_issues', 'gone'] }, previous)).toEqual({
      source: 'mcp', sourceKey: 'github', toolNames: ['list_issues', 'delete_branch'], config: { x: 1 },
    });
    expect(bindingFor(github, { mode: 'pick', names: [] })).toBeNull();
  });

  it('replaces a source\'s binding in place, adds a new one at the end, removes one', () => {
    const a: IAgentToolBinding = { source: 'mcp', sourceKey: 'a', toolNames: ['x'] };
    const b: IAgentToolBinding = { source: 'tool', sourceKey: 'b', toolNames: ['y'] };
    const a2 = { ...a, toolNames: ['*'] };
    expect(withBinding([a, b], a2)).toEqual([a2, b]);
    const c: IAgentToolBinding = { source: 'mcp', sourceKey: 'c', toolNames: ['*'] };
    expect(withBinding([a, b], c)).toEqual([a, b, c]);
    expect(withoutSource([a, b], { source: 'tool', sourceKey: 'b' })).toEqual([a]);
  });

  it('expands "*" with what the runtime binds: the actions, the server\'s tools without the switched-off ones', () => {
    const bindings: IAgentToolBinding[] = [
      { source: 'mcp', sourceKey: 'github', toolNames: ['*'] },
      { source: 'tool', sourceKey: 'crm', toolNames: ['*'] },
      { source: 'mcp', sourceKey: 'gone', toolNames: ['*'] },
      { source: 'tool', sourceKey: 'orders', toolNames: ['get_order'] },
    ];
    const expanded = expandAllToolBindings(
      bindings,
      [{ key: 'crm', actions: [{ key: 'find' }, { key: 'update' }] }],
      [{ key: 'github', tools: [{ name: 'list_issues' }, { name: 'delete_branch' }], disabledTools: ['delete_branch'] }],
    );
    expect(expanded.map((binding) => binding.toolNames)).toEqual([['list_issues'], ['find', 'update'], [], ['get_order']]);
    expect(expanded[3]).toBe(bindings[3]);
  });

  it('a count without the sources: the tools named, and the sources bound whole', () => {
    expect(boundToolSummary([
      { toolNames: ['*'] },
      { toolNames: ['a', 'b'] },
      { toolNames: ['*'] },
    ])).toEqual({ named: 2, allSources: 2 });
    expect(boundToolSummary(undefined)).toEqual({ named: 0, allSources: 0 });
  });
});

describe('the code export', () => {
  const tools = (toolBindings: IAgentToolBinding[]) => {
    const project = generateAgentProject(
      { key: 'bot', name: 'Bot' } as IAgent,
      { modelKey: 'm', systemPrompt: 'x', toolBindings } as IAgentConfig,
      { target: 'cli' },
    );
    return project.files.find((file) => file.path === 'src/tools.ts')!.contents;
  };

  it('keeps every tool of a source bound with "*", instead of an allow list that matches none', () => {
    const contents = tools([
      { source: 'tool', sourceKey: 'crm', toolNames: ['*'] },
      { source: 'mcp', sourceKey: 'github', toolNames: ['*'] },
    ]);
    expect(contents).not.toContain('"*"');
    expect(contents.match(/const allowed = null;/g)).toHaveLength(2);
  });

  it('still writes the allow list of a binding that names its tools', () => {
    expect(tools([{ source: 'mcp', sourceKey: 'github', toolNames: ['list_issues'] }])).toContain('"list_issues"');
  });
});
