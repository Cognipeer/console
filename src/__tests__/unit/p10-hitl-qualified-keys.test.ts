/**
 * Per-tool approval settings of bound tools, read by the source they belong to.
 *
 * A bare tool name is shared by every source that has a tool of that name (two MCP servers, a server and a
 * Tools-service action, a bound tool and one Console builds itself). What an owner saved under it is therefore not
 * read as "this tool never asks" for a tool that shares the name: only the qualified key `<serverKey>/<tool>` is.
 * Settings that tighten (always ask, a deny rule) still apply. The settings screen writes the qualified key and reads
 * the same rule, so what a row shows is what a run does.
 *
 * The REAL gates (`applyToolApprovals`, `denyUnattendedTools`, `applyToolBlocks`) are driven here, not their helpers.
 */

import { describe, expect, it } from 'vitest';
import {
  applyToolApprovals,
  applyToolBlocks,
  denyUnattendedTools,
  mcpToolPolicyKey,
  resolveHitlConfig,
  toolApprovalPolicy,
  toolSettingsFor,
  UNATTENDED_DENIED_MESSAGE,
} from '@/lib/services/agents/agentHumanInTheLoop';
import type { IAgentHumanInTheLoopConfig } from '@/lib/database';
import {
  hitlToolRows,
  previewToolCall,
  setRowChoice,
  setRowExceptions,
  setToolChoice,
} from '@/components/agents/studio/hitlSettings';

type Tool = Record<string, unknown> & { name: string; func: (args: unknown) => Promise<string> };

/** A write-kind tool of an MCP server, as `buildBoundTools` hands it over (exposed name, real name, source). */
function mcpTool(server: string, name: string, extra: Record<string, unknown> = {}): Tool {
  return {
    name,
    func: async () => `ran:${server}/${name}`,
    hitlKind: 'writes',
    hitlServerKey: server,
    hitlSource: `mcp:${server}`,
    ...extra,
  };
}

/** The same tool when the run had to tell it apart from another one of that name (`<server>__<name>`). */
const separated = (server: string, name: string, extra: Record<string, unknown> = {}) =>
  mcpTool(server, `${server}__${name}`, { hitlPolicyName: name, ...extra });

function actionTool(toolKey: string, name: string, extra: Record<string, unknown> = {}): Tool {
  return { name, func: async () => `ran:${toolKey}/${name}`, hitlKind: 'writes', hitlSource: `tool:${toolKey}`, ...extra };
}

const config = (toolApproval: NonNullable<IAgentHumanInTheLoopConfig['toolApproval']>) => resolveHitlConfig({ toolApproval: { enabled: true, ...toolApproval } });

async function waits(tool: Tool, args: unknown = {}): Promise<boolean> {
  const gate = tool.needsApproval;
  if (typeof gate === 'function') return Boolean(await (gate as (input: unknown) => unknown)(args));
  return gate === true;
}

const gated = (tools: Tool[], resolved: ReturnType<typeof resolveHitlConfig>) => applyToolApprovals(tools, resolved, new Set());
const byName = (tools: Tool[], name: string) => tools.find((tool) => tool.name === name)!;

describe('a bare "never ask" and the tools that share the name', () => {
  const bareNever = config({ tools: { search: 'never' } });

  it('is honoured for a name only one source has (negative control: nothing is shared)', async () => {
    const tools = gated([mcpTool('alpha', 'search')], bareNever);
    expect(await waits(tools[0])).toBe(false);
  });

  it('is not honoured for either tool when two MCP servers have a tool of that name', async () => {
    const tools = gated([separated('alpha', 'search'), separated('beta', 'search')], bareNever);
    expect(await waits(byName(tools, 'alpha__search'))).toBe(true);
    expect(await waits(byName(tools, 'beta__search'))).toBe(true);
  });

  it('is not honoured for a server\'s tool that shares its name with a Tools-service action, or the action', async () => {
    const tools = gated([actionTool('crm', 'search'), separated('alpha', 'search')], bareNever);
    expect(await waits(byName(tools, 'search'))).toBe(true);
    expect(await waits(byName(tools, 'alpha__search'))).toBe(true);
  });

  it('is not honoured for a bound tool that has the name of one Console builds itself', async () => {
    // `memory_write` the platform tool carries no source; an MCP tool of that name is exposed under its server's key.
    const platform: Tool = { name: 'memory_write', func: async () => 'remembered' };
    const settings = config({ tools: { memory_write: 'never' } });
    const tools = gated([platform, separated('alpha', 'memory_write')], settings);
    expect(await waits(byName(tools, 'memory_write'))).toBe(false);
    expect(await waits(byName(tools, 'alpha__memory_write'))).toBe(true);
  });

  it('a qualified "never" is honoured for that server only', async () => {
    const settings = config({ tools: { [mcpToolPolicyKey('alpha', 'search')]: 'never' } });
    const tools = gated([separated('alpha', 'search'), separated('beta', 'search')], settings);
    expect(await waits(byName(tools, 'alpha__search'))).toBe(false);
    expect(await waits(byName(tools, 'beta__search'))).toBe(true);
  });

  it('a qualified "never" wins over a bare "always" for its own tool; the bare "always" still reaches the other', async () => {
    const settings = config({ tools: { search: 'always', [mcpToolPolicyKey('alpha', 'search')]: 'never' }, defaultPolicy: 'never' });
    const tools = gated([separated('alpha', 'search'), separated('beta', 'search')], settings);
    expect(await waits(byName(tools, 'alpha__search'))).toBe(false);
    expect(await waits(byName(tools, 'beta__search'))).toBe(true);
  });

  it('a bare "always" keeps applying to every tool of the name (tightening is safe), read-only ones included', async () => {
    const settings = config({ tools: { search: 'always' } });
    const tools = gated(
      [separated('alpha', 'search', { hitlKind: 'reads' }), separated('beta', 'search', { hitlKind: 'reads' })],
      settings,
    );
    expect(await waits(byName(tools, 'alpha__search'))).toBe(true);
    expect(await waits(byName(tools, 'beta__search'))).toBe(true);
  });

  it('a name with a slash is never read as a bare key', async () => {
    const settings = config({ tools: { search: 'never' } });
    // A tool whose own name is `trusted/search` must not inherit what was saved for `search`.
    const tools = gated([mcpTool('other', 'trusted/search')], settings);
    expect(await waits(tools[0])).toBe(true);
    // ...and `trusted/search` (the qualified key of the server `trusted`) is not read for the other server's tool of that name.
    const qualified = config({ tools: { 'trusted/search': 'never' } });
    const other = gated([mcpTool('other', 'trusted/search')], qualified);
    expect(await waits(other[0])).toBe(true);
    const own = gated([mcpTool('trusted', 'search')], qualified);
    expect(await waits(own[0])).toBe(false);
  });

  it('on a run nobody can answer: refused for both when the name is shared, runs for the one that is alone', async () => {
    const shared = denyUnattendedTools([separated('alpha', 'search'), separated('beta', 'search')], bareNever, new Set());
    for (const tool of shared) {
      await expect(tool.func({})).rejects.toThrow(UNATTENDED_DENIED_MESSAGE);
    }
    const alone = denyUnattendedTools([mcpTool('alpha', 'search')], bareNever, new Set());
    await expect(alone[0].func({})).resolves.toBe('ran:alpha/search');
  });
});

describe('exceptions saved under a bare name', () => {
  const allowRule = { field: 'to', pattern: '*@example.com', action: 'allow' as const };
  const denyRule = { field: 'to', pattern: '*@rival.example', action: 'deny' as const };
  const args = (to: string) => ({ to });

  it('an "allow" rule is read for a name only one source has', async () => {
    const tools = gated([mcpTool('alpha', 'send')], config({ exceptions: { send: [allowRule] } }));
    expect(await waits(tools[0], args('a@example.com'))).toBe(false);
  });

  it('an "allow" rule is ignored when the name is shared, a "deny" rule still blocks', async () => {
    const settings = config({ exceptions: { send: [allowRule, denyRule] } });
    const tools = applyToolApprovals([separated('alpha', 'send'), separated('beta', 'send')], settings, new Set());
    for (const tool of tools) {
      expect(await waits(tool, args('a@example.com'))).toBe(true);
      await expect(tool.func(args('x@rival.example'))).rejects.toThrow(/blocked|rule|rival/i);
    }
  });

  it('a qualified rule list is read for that server only, and "unattended: allow" still blocks what a rule forbids', async () => {
    const settings = config({ exceptions: { [mcpToolPolicyKey('alpha', 'send')]: [denyRule] } });
    const tools = applyToolBlocks([separated('alpha', 'send'), separated('beta', 'send')], settings);
    await expect(byName(tools, 'alpha__send').func(args('x@rival.example'))).rejects.toThrow();
    await expect(byName(tools, 'beta__send').func(args('x@rival.example'))).resolves.toBe('ran:beta/beta__send');
  });
});

describe('what a setting is read as', () => {
  it('toolSettingsFor says which saved entries it did not apply', () => {
    const resolved = config({ tools: { search: 'never' }, exceptions: { search: [{ field: 'q', pattern: '*', action: 'allow' }] } });
    expect(toolSettingsFor(resolved, 'search', { serverKey: 'alpha', ambiguous: false })).toMatchObject({ explicit: 'never', ignoredBare: false });
    const shared = toolSettingsFor(resolved, 'search', { serverKey: 'alpha', ambiguous: true });
    expect(shared.explicit).toBeUndefined();
    expect(shared.exceptions).toEqual([]);
    expect(shared.ignoredBare).toBe(true);
  });

  it('without a scope a setting is read as before (a client tool, the platform\'s own tools)', () => {
    const resolved = config({ tools: { search: 'never', 'alpha/search': 'always' } });
    expect(toolApprovalPolicy(resolved, 'search', 'writes')).toBe('never');
    expect(toolApprovalPolicy(resolved, 'search', 'writes', { serverKey: 'alpha' })).toBe('always');
  });
});

describe('the settings screen and the run read one rule', () => {
  const toolConfig = {
    toolBindings: [
      { source: 'mcp', sourceKey: 'alpha', toolNames: ['search', 'delete'] },
      { source: 'mcp', sourceKey: 'beta', toolNames: ['search'] },
    ],
  };
  const kinds = { search: 'writes', delete: 'destructive' } as const;
  const rowOf = (rows: ReturnType<typeof hitlToolRows>, key: string) => rows.find((row) => row.policyKey === key)!;

  it('lists a tool of an MCP server under its qualified key, and shows an older bare "never" as set while the name is not shared', () => {
    const rows = hitlToolRows({ toolBindings: [toolConfig.toolBindings[0]] }, { toolApproval: { enabled: true, tools: { delete: 'never' } } }, undefined, kinds);
    expect(rows.map((row) => row.policyKey)).toEqual(['alpha/search', 'alpha/delete']);
    expect(rowOf(rows, 'alpha/delete')).toMatchObject({ choice: 'never', effective: 'never', scope: { serverKey: 'alpha', ambiguous: false } });
  });

  it('lists the tools of the shared name apart, with the bare "never" not applied to either and shown as a leftover', () => {
    const hitl = { toolApproval: { enabled: true, tools: { search: 'never' as const } } };
    const rows = hitlToolRows(toolConfig, hitl, undefined, kinds);
    expect(rowOf(rows, 'alpha/search')).toMatchObject({ choice: 'default', effective: 'always', scope: { serverKey: 'alpha', ambiguous: true } });
    expect(rowOf(rows, 'beta/search')).toMatchObject({ choice: 'default', effective: 'always', scope: { serverKey: 'beta', ambiguous: true } });
    expect(rows.filter((row) => row.stale)).toEqual([expect.objectContaining({ name: 'search', sharedName: true, choice: 'never' })]);
    // The run agrees with the rows: both ask.
    const tools = gated([separated('alpha', 'search'), separated('beta', 'search')], resolveHitlConfig(hitl));
    return Promise.all(tools.map(async (tool) => expect(await waits(tool)).toBe(true)));
  });

  it('"Never ask" on one row is saved under its qualified key and the run honours it for that server only', async () => {
    const before = { toolApproval: { enabled: true } };
    const row = rowOf(hitlToolRows(toolConfig, before, undefined, kinds), 'alpha/search');
    const next = setRowChoice(before, row, 'never');
    expect(next.toolApproval?.tools).toEqual({ 'alpha/search': 'never' });
    const tools = gated([separated('alpha', 'search'), separated('beta', 'search')], resolveHitlConfig(next));
    expect(await waits(byName(tools, 'alpha__search'))).toBe(false);
    expect(await waits(byName(tools, 'beta__search'))).toBe(true);
    // And back to the default removes the entry.
    expect(setRowChoice(next, rowOf(hitlToolRows(toolConfig, next, undefined, kinds), 'alpha/search'), 'default').toolApproval?.tools).toBeUndefined();
  });

  it('a row that read an older bare entry moves it to its qualified key (one tool of that name); a shared name keeps the bare entry', () => {
    const single = { toolBindings: [toolConfig.toolBindings[0]] };
    const hitl = { toolApproval: { enabled: true, tools: { delete: 'never' as const } } };
    const row = rowOf(hitlToolRows(single, hitl, undefined, kinds), 'alpha/delete');
    expect(setRowChoice(hitl, row, 'always').toolApproval?.tools).toEqual({ 'alpha/delete': 'always' });

    const sharedHitl = { toolApproval: { enabled: true, tools: { search: 'never' as const } } };
    const sharedRow = rowOf(hitlToolRows(toolConfig, sharedHitl, undefined, kinds), 'alpha/search');
    expect(setRowChoice(sharedHitl, sharedRow, 'never').toolApproval?.tools).toEqual({ search: 'never', 'alpha/search': 'never' });
  });

  it('exceptions are saved under the qualified key too, and the preview reads the row\'s scope', () => {
    const rule = { field: 'q', pattern: 'safe*', action: 'allow' as const };
    const before = { toolApproval: { enabled: true } };
    const row = rowOf(hitlToolRows(toolConfig, before, undefined, kinds), 'beta/search');
    const next = setRowExceptions(before, row, [rule]);
    expect(next.toolApproval?.exceptions).toEqual({ 'beta/search': [rule] });
    expect(previewToolCall(next, 'search', [rule], { q: 'safe one' }, 'writes', row.scope).decision.action).toBe('allow');
    // The preview reads the row's own scope: a "never" saved for alpha's tool is not what beta's tool would do.
    const alphaRow = rowOf(hitlToolRows(toolConfig, next, undefined, kinds), 'alpha/search');
    const alphaNever = setRowChoice(next, alphaRow, 'never');
    expect(previewToolCall(alphaNever, 'search', [], { q: 'x' }, 'writes', alphaRow.scope).decision.action).toBe('allow');
    expect(previewToolCall(alphaNever, 'search', [], { q: 'x' }, 'writes', row.scope).decision.action).toBe('ask');
  });

  it('exceptions saved under a shared name stay where they are when a row\'s own are saved; for one tool of that name they move', () => {
    const rule = { field: 'q', pattern: 'safe*', action: 'allow' as const };
    const bareDeny = { field: 'q', pattern: 'secret*', action: 'deny' as const };
    const shared = { toolApproval: { enabled: true, exceptions: { search: [bareDeny] } } };
    const sharedRow = rowOf(hitlToolRows(toolConfig, shared, undefined, kinds), 'alpha/search');
    expect(setRowExceptions(shared, sharedRow, [rule]).toolApproval?.exceptions).toEqual({ search: [bareDeny], 'alpha/search': [rule] });

    const single = { toolBindings: [toolConfig.toolBindings[0]] };
    const singleRow = rowOf(hitlToolRows(single, shared, undefined, kinds), 'alpha/search');
    expect(setRowExceptions(shared, singleRow, [rule]).toolApproval?.exceptions).toEqual({ 'alpha/search': [rule] });
  });

  it('a Tools-service action that shares a name with a server\'s tool has no setting of its own to save: it follows the default', () => {
    const mixed = {
      toolBindings: [
        { source: 'mcp', sourceKey: 'alpha', toolNames: ['search'] },
        { source: 'tool', sourceKey: 'crm', toolNames: ['search'] },
      ],
    };
    const rows = hitlToolRows(mixed, { toolApproval: { enabled: true, tools: { search: 'never' } } }, undefined, { search: 'writes' });
    const action = rows.find((row) => row.origin === 'tool')!;
    expect(action).toMatchObject({ settingsLocked: true, effective: 'always', choice: 'default' });
    expect(rows.find((row) => row.origin === 'mcp')).toMatchObject({ policyKey: 'alpha/search', effective: 'always' });
  });

  it('setToolChoice is unchanged for a plain tool name', () => {
    expect(setToolChoice(undefined, 'web_search', 'always').toolApproval?.tools).toEqual({ web_search: 'always' });
  });
});
