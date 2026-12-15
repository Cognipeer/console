/**
 * The lethal trifecta check: which tools fall in "private data", "untrusted content" and "sends data
 * out", when the three together make `complete`, and which exits run without a person.
 */

import { describe, expect, it } from 'vitest';
import {
  classifyLethalTrifecta,
  trifectaClassesOf,
  type TrifectaToolFacts,
  type TrifectaToolInput,
} from '@/lib/services/agents/agentLethalTrifecta';
import { trifectaToolFacts } from '@/lib/services/agents/agentLethalTrifectaFacts';
import { lethalTrifectaWarning } from '@/lib/services/agents/agentTrifectaWarning';
import type { IAgentConfig } from '@/lib/database/provider/types.domain';
import { hitlToolRows } from '@/components/agents/studio/hitlSettings';

const row = (over: Partial<TrifectaToolInput> & { name: string }): TrifectaToolInput => ({
  origin: 'tool',
  kind: 'reads',
  effective: 'never',
  ...over,
});
const names = (tools: Array<{ name: string }>) => tools.map((tool) => tool.name);
const run = (tools: TrifectaToolInput[], facts: Record<string, TrifectaToolFacts> = {}, options = {}) =>
  classifyLethalTrifecta(tools, { facts, ...options });

describe('private data', () => {
  it('counts knowledge, memory, conversation history and file reads', () => {
    const result = run([
      row({ name: 'knowledge_search', origin: 'knowledge' }),
      row({ name: 'memory_search', origin: 'memory' }),
      row({ name: 'conversation_search', origin: 'memory' }),
      row({ name: 'read', origin: 'sandbox' }),
      row({ name: 'sandbox_list_files', origin: 'sandbox' }),
      row({ name: 'sandbox_write_file', origin: 'sandbox', kind: 'writes' }),
    ]);
    expect(names(result.privateData)).toEqual(['knowledge_search', 'memory_search', 'conversation_search', 'read', 'sandbox_list_files']);
    expect(result.privateData.find((tool) => tool.name === 'conversation_search')?.reason).toBe('reads earlier conversations');
    expect(result.externalComms).toEqual([]);
  });

  it('counts a connector read, but not a connector write', () => {
    const facts = { list_mail: { connector: true, authenticated: true }, send_mail: { connector: true, authenticated: true } };
    const result = run([row({ name: 'list_mail' }), row({ name: 'send_mail', kind: 'writes' })], facts);
    expect(names(result.privateData)).toEqual(['list_mail']);
    expect(result.privateData[0].reason).toBe('reads connector data');
  });

  it('counts a tool that signs in as someone unless it is write-only', () => {
    const facts = { crm_get: { authenticated: true }, crm_create: { authenticated: true }, crm_any: { authenticated: true }, open_get: { authenticated: false } };
    const result = run([
      row({ name: 'crm_get', origin: 'mcp' }),
      row({ name: 'crm_create', origin: 'mcp', kind: 'writes' }),
      row({ name: 'crm_any', origin: 'mcp', kind: 'nohints' }),
      row({ name: 'open_get', origin: 'mcp' }),
    ], facts);
    expect(names(result.privateData)).toEqual(['crm_get', 'crm_any']);
  });

  it('counts the internal Knowledge Base and agent-observability servers', () => {
    const facts = { search: { internalProvider: 'knowledge-base', sourceType: 'internal' }, list_sessions: { internalProvider: 'agent-observability', sourceType: 'internal' } };
    const result = run([row({ name: 'search', origin: 'mcp' }), row({ name: 'list_sessions', origin: 'mcp' })], facts);
    expect(names(result.privateData)).toEqual(['search', 'list_sessions']);
  });
});

describe('untrusted content', () => {
  it('counts web search, browser tools and fetch tools', () => {
    const result = run([
      row({ name: 'web_search', origin: 'system', sourceKey: 'web_search' }),
      row({ name: 'browser_snapshot', origin: 'system', sourceKey: 'browser_use' }),
      row({ name: 'web_fetch', origin: 'system', sourceKey: 'crawler' }),
      row({ name: 'fetch_page', origin: 'mcp' }),
    ]);
    expect(names(result.untrustedContent)).toEqual(['web_search', 'browser_snapshot', 'web_fetch', 'fetch_page']);
  });

  it('counts the internal Browser server', () => {
    const result = run([row({ name: 'open', origin: 'mcp' })], { open: { internalProvider: 'browser', sourceType: 'internal' } });
    expect(names(result.untrustedContent)).toEqual(['open']);
  });

  it('counts a connector read and a client tool', () => {
    const result = run(
      [row({ name: 'list_tickets' }), row({ name: 'page_tool', origin: 'client', kind: 'writes' })],
      { list_tickets: { connector: true } },
    );
    expect(names(result.untrustedContent)).toEqual(['list_tickets', 'page_tool']);
  });

  it('counts tools of remote and stdio MCP servers, and of a Tools-service MCP source, unless marked closed-world', () => {
    const result = run([
      row({ name: 'a', origin: 'mcp' }),
      row({ name: 'b', origin: 'mcp' }),
      row({ name: 'c', origin: 'mcp' }),
      row({ name: 'd', origin: 'mcp' }),
      row({ name: 'e', origin: 'tool' }),
      row({ name: 'f', origin: 'tool' }),
    ], {
      a: { sourceType: 'remote' },
      b: { sourceType: 'stdio' },
      c: { sourceType: 'remote', openWorldHint: false },
      d: { sourceType: 'openapi' },
      e: { sourceType: 'mcp' },
      f: { sourceType: 'openapi' },
    });
    expect(names(result.untrustedContent)).toEqual(['a', 'b', 'e']);
  });
});

describe('sends data out', () => {
  it('counts writes, destructive and no-hints tools of bound sources and systems', () => {
    const result = run([
      row({ name: 'post_message', origin: 'system', sourceKey: 'channel', kind: 'writes' }),
      row({ name: 'delete_row', origin: 'tool', kind: 'destructive' }),
      row({ name: 'mystery', origin: 'mcp', kind: 'nohints' }),
      row({ name: 'get_row', origin: 'tool', kind: 'reads' }),
    ]);
    expect(names(result.externalComms)).toEqual(['post_message', 'delete_row', 'mystery']);
    expect(result.externalComms.find((tool) => tool.name === 'mystery')?.reason).toContain('may send data out');
  });

  it('exempts a tool marked openWorldHint false', () => {
    const result = run(
      [row({ name: 'save_note', origin: 'mcp', kind: 'writes' }), row({ name: 'other', origin: 'mcp', kind: 'nohints' })],
      { save_note: { openWorldHint: false }, other: { openWorldHint: false } },
    );
    expect(result.externalComms).toEqual([]);
  });

  it('counts browser tools, fetch tools and sandbox code execution, not file writes or memory writes', () => {
    const result = run([
      row({ name: 'browser_snapshot', origin: 'system', sourceKey: 'browser_use' }),
      row({ name: 'web_fetch', origin: 'system', sourceKey: 'crawler' }),
      row({ name: 'sandbox_exec', origin: 'sandbox', kind: 'writes' }),
      row({ name: 'sandbox_run_code', origin: 'sandbox', kind: 'writes' }),
      row({ name: 'sandbox_write_file', origin: 'sandbox', kind: 'writes' }),
      row({ name: 'memory_write', origin: 'memory', kind: 'writes' }),
    ]);
    expect(names(result.externalComms)).toEqual(['browser_snapshot', 'web_fetch', 'sandbox_exec', 'sandbox_run_code']);
  });

  it('does not count sandbox execution when the template blocks the network', () => {
    const result = run([row({ name: 'sandbox_exec', origin: 'sandbox', kind: 'writes' })], {}, { sandboxNetworkBlocked: true });
    expect(result.externalComms).toEqual([]);
  });

  it('does not count client tools or leftover entries', () => {
    const result = run([
      row({ name: 'page_tool', origin: 'client', kind: 'writes' }),
      row({ name: 'old_tool', origin: 'unknown', kind: 'writes', stale: true }),
    ]);
    expect(result.externalComms).toEqual([]);
  });
});

describe('the trifecta', () => {
  const read = row({ name: 'knowledge_search', origin: 'knowledge' });
  const outside = row({ name: 'web_search', origin: 'system', sourceKey: 'web_search' });
  const exit = (effective: 'always' | 'never') => row({ name: 'post_message', origin: 'system', sourceKey: 'channel', kind: 'writes', effective });

  it('is complete only with all three classes', () => {
    expect(run([read, outside]).complete).toBe(false);
    expect(run([read, exit('always')]).complete).toBe(false);
    expect(run([outside, exit('always')]).complete).toBe(false);
    expect(run([read, outside, exit('always')]).complete).toBe(true);
  });

  it('lists the exits that run without a person', () => {
    expect(names(run([read, outside, exit('never')]).unguardedExits)).toEqual(['post_message']);
    expect(run([read, outside, exit('always')]).unguardedExits).toEqual([]);
  });

  it('treats every exit as unguarded when approval is switched off', () => {
    expect(names(run([read, outside, exit('always')], {}, { approvalOff: true }).unguardedExits)).toEqual(['post_message']);
  });

  it('puts one tool in several classes', () => {
    const result = run([row({ name: 'browser_click', origin: 'system', sourceKey: 'browser_use', kind: 'writes' })]);
    expect(trifectaClassesOf(result, 'browser_click')).toEqual(['untrustedContent', 'externalComms']);
  });
});

describe('from the agent config', () => {
  it('finds the trifecta of a mail agent that searches the web', () => {
    const bindings = [
      { source: 'tool', sourceKey: 'mail', toolNames: ['list_mail', 'send_mail'] },
      { source: 'system', sourceKey: 'web_search', toolNames: ['web_search'] },
    ];
    const tools = [{
      key: 'mail',
      type: 'connector',
      actions: [
        { key: 'list_mail', name: 'list_mail', executionType: 'connector', annotations: { readOnlyHint: true } },
        { key: 'send_mail', name: 'send_mail', executionType: 'connector', annotations: { readOnlyHint: false, openWorldHint: true } },
      ],
    }];
    const rows = hitlToolRows({ toolBindings: bindings }, undefined, undefined, { list_mail: 'reads', send_mail: 'writes' });
    const result = classifyLethalTrifecta(rows, { facts: trifectaToolFacts(bindings, tools as never, []) });
    expect(result.complete).toBe(true);
    expect(names(result.privateData)).toEqual(['list_mail']);
    expect(names(result.untrustedContent)).toEqual(['list_mail', 'web_search']);
    expect(names(result.externalComms)).toEqual(['send_mail']);
    // Writes ask by default: the exit is guarded.
    expect(result.unguardedExits).toEqual([]);
  });

  it('reads the markings, auth and source type of an MCP server', () => {
    const facts = trifectaToolFacts(
      [{ source: 'mcp', sourceKey: 'crm', toolNames: ['lookup', 'notify'] }],
      [],
      [{
        key: 'crm',
        sourceType: 'remote',
        upstreamAuth: { type: 'oauth2' },
        tools: [{ name: 'lookup' }, { name: 'notify', annotations: { openWorldHint: true } }],
        toolAnnotations: { lookup: { openWorldHint: false } },
      }],
    );
    expect(facts.lookup).toEqual({ sourceType: 'remote', authenticated: true, openWorldHint: false });
    expect(facts.notify).toEqual({ sourceType: 'remote', authenticated: true, openWorldHint: true });
  });
});

describe('the save-time warning', () => {
  const records = {
    tools: [],
    mcp: [{
      key: 'crm',
      sourceType: 'remote',
      // An admin trusts this server's own hints (as `/api/mcp` serves it).
      hintsTrusted: true,
      upstreamAuth: { type: 'oauth2' },
      tools: [{ name: 'lookup', annotations: { readOnlyHint: true } }, { name: 'notify', annotations: { readOnlyHint: false } }],
    }],
  };
  const config = {
    toolBindings: [{ source: 'mcp', sourceKey: 'crm', toolNames: ['lookup', 'notify'] }],
  } as unknown as IAgentConfig;

  it('warns, with the code, when the agent has the three', () => {
    const warning = lethalTrifectaWarning(config, records as never);
    expect(warning?.code).toBe('lethal_trifecta');
    expect(warning?.field).toBe('toolBindings');
    expect(warning?.message).toContain('private data (lookup)');
    expect(warning?.message).toContain('send data out (notify)');
    expect(warning?.message).not.toContain('runs without approval');
  });

  it('says when an exit runs without approval', () => {
    const open = { ...config, humanInTheLoop: { toolApproval: { enabled: true, tools: { notify: 'never' } } } } as unknown as IAgentConfig;
    expect(lethalTrifectaWarning(open, records as never)?.message).toContain('notify runs without approval.');
  });

  it('does not warn without an exit', () => {
    const readOnly = { toolBindings: [{ source: 'mcp', sourceKey: 'crm', toolNames: ['lookup'] }] } as unknown as IAgentConfig;
    expect(lethalTrifectaWarning(readOnly, records as never)).toBeNull();
  });

  it('does not take an untrusted server at its word that a tool only reads', () => {
    const readOnly = { toolBindings: [{ source: 'mcp', sourceKey: 'crm', toolNames: ['lookup'] }] } as unknown as IAgentConfig;
    const untrusted = { ...records, mcp: [{ ...records.mcp[0], hintsTrusted: false }] };
    expect(lethalTrifectaWarning(readOnly, untrusted as never)?.message).toContain('send data out (lookup)');
  });
});
