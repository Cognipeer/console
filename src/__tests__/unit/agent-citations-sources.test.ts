/**
 * Citations around the run: the `config.citations` setting (shape check, default for new agents), the sources a
 * tool registers (MCP `resource_link`, web search results; the knowledge tools are covered with the run in
 * agent-citations-run), and the `agent.message` event.
 */
import { describe, expect, it, vi } from 'vitest';

const mockDb = {
  listConfigGroups: async () => [],
  listConfigItems: async () => [],
  findConfigItemById: async () => null,
  findConfigGroupById: async () => null,
};
const runWithTenantScope = vi.hoisted(() => vi.fn());
runWithTenantScope.mockImplementation(async (_name: string, fn: (d: typeof mockDb) => unknown) => fn(mockDb));
vi.mock('@/lib/database', () => ({ runWithTenantScope }));
vi.mock('@/lib/services/agents', () => ({
  normalizeA2aMetadataUpdate: vi.fn(),
  prepareConnectionForStorage: vi.fn(),
  publishAgent: vi.fn(),
}));
vi.mock('@/lib/services/agents/agentService', () => ({ AgentGuardrailBlockedError: class extends Error {} }));
vi.mock('@/server/api/plugins/guardrail-bindings', () => ({
  carriedGuardrailFields: () => ({}),
  resolveConfigGuardrailBindings: async () => ({}),
}));
const validateAgentConfig = vi.hoisted(() => vi.fn(async () => ({ errors: [], warnings: [] })));
vi.mock('@/lib/services/agents/agentConfigValidation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/agents/agentConfigValidation')>()),
  validateAgentConfig,
}));
vi.mock('@/lib/services/webSearch/webSearchService', () => ({ runWebSearch: vi.fn() }));

import { prepareNewAgentConfig, type AgentConfigWriteScope } from '@/server/api/plugins/agent-config-write';
import { validateAgentConfigShape } from '@/lib/services/agents/agentConfigValidation';
import { labelMcpResourceLinks } from '@/lib/services/agents/mcpResourceCitations';
import { labelWebSources } from '@/lib/services/webSearch/agentTools';
import { CitationRegistry, runWithCitations } from '@/lib/services/agents/citations';
import { startSessionTurnEvents } from '@/lib/services/agents/sessionTurnEvents';
import { createSessionEventBus } from '@/lib/services/agents/sessionEvents';
import type { IAgentConfig } from '@/lib/database';
import type { WebSearchResult } from '@/lib/services/webSearch/types';

const scope: AgentConfigWriteScope = {
  tenantDbName: 'tdb',
  tenantId: 't',
  projectId: 'p1',
  canNameBucket: async () => ({ allowed: true }),
  canReferenceConfig: async () => true,
};

describe('config.citations', () => {
  it('a new model-backed agent cites unless the request says otherwise', async () => {
    const created = await prepareNewAgentConfig({ modelKey: 'gpt' }, scope);
    expect('config' in created && created.config.citations).toBe(true);
    const off = await prepareNewAgentConfig({ modelKey: 'gpt', citations: false }, scope);
    expect('config' in off && off.config.citations).toBe(false);
    const on = await prepareNewAgentConfig({ modelKey: 'gpt', citations: true }, scope);
    expect('config' in on && on.config.citations).toBe(true);
  });

  it('a connected or flow agent is not given it', async () => {
    const flow = await prepareNewAgentConfig({ kind: 'flow', flow: { entryFlowId: 'f1' } }, scope);
    expect('config' in flow && flow.config).not.toHaveProperty('citations');
  });

  const shape = (citations: unknown) => validateAgentConfigShape({ modelKey: 'gpt', citations } as unknown as IAgentConfig);
  const errors = (citations: unknown) => shape(citations).errors;

  it('accepts true, false and a mode object, refuses anything else', () => {
    expect(errors(true)).toEqual([]);
    expect(errors(false)).toEqual([]);
    expect(errors(undefined)).toEqual([]);
    expect(errors({ mode: 'cited' })).toEqual([]);
    expect(errors({ mode: 'retrieved', include: ['knowledge', 'web_search'], maxPerSource: 8, markCited: true })).toEqual([]);
    for (const bad of ['true', 1, null, []]) {
      expect(errors(bad)).toEqual([{ field: 'citations', message: 'must be true, false or { mode: "cited" | "retrieved" }' }]);
    }
    expect(errors({})).toEqual([{ field: 'citations.mode', message: 'must be one of: cited, retrieved' }]);
    expect(errors({ mode: 'all' })).toEqual([{ field: 'citations.mode', message: 'must be one of: cited, retrieved' }]);
  });

  it('checks the retrieved settings: known sources, 1-20 per source, a boolean marker switch', () => {
    expect(errors({ mode: 'retrieved', include: 'knowledge' })).toEqual([
      { field: 'citations.include', message: 'must be a list of: knowledge, web_search, web_fetch, mcp' },
    ]);
    expect(errors({ mode: 'retrieved', include: ['knowledge', 'files'] })[0]).toMatchObject({ field: 'citations.include' });
    expect(errors({ mode: 'retrieved', maxPerSource: 0 })[0]).toMatchObject({ field: 'citations.maxPerSource' });
    expect(errors({ mode: 'retrieved', maxPerSource: 21 })[0]).toMatchObject({ field: 'citations.maxPerSource' });
    expect(errors({ mode: 'retrieved', maxPerSource: 2.5 })[0]).toMatchObject({ field: 'citations.maxPerSource' });
    expect(errors({ mode: 'retrieved', markCited: 'yes' })).toEqual([{ field: 'citations.markCited', message: 'must be true or false' }]);
    expect(shape({ mode: 'retrieved', include: [] }).warnings).toEqual([
      { field: 'citations.include', message: 'No source is listed: pick at least one' },
    ]);
  });
});

describe('MCP resource_link', () => {
  const result = {
    content: [
      { type: 'text', text: 'Found two things. See https://guessed.example/page' },
      { type: 'resource_link', uri: 'https://example.com/policy', name: 'policy', title: 'Leave policy' },
      { type: 'resource_link', uri: 'file:///docs/handbook.pdf', name: 'handbook' },
    ],
  };

  it('is registered and labelled inside a cited turn; free text never is', () => {
    const registry = new CitationRegistry(2);
    const labelled = runWithCitations(registry, () => labelMcpResourceLinks(result, 'search_docs')) as typeof result;
    expect(labelled.content[0]).toEqual(result.content[0]);
    expect(labelled.content[1]).toMatchObject({ type: 'resource_link', text: '[source 3] Leave policy' });
    expect(labelled.content[2]).toMatchObject({ text: '[source 4] handbook' });
    expect(registry.get(3)).toMatchObject({ kind: 'url', title: 'Leave policy', url: 'https://example.com/policy', tool: 'search_docs' });
    expect(registry.get(4)).toMatchObject({ kind: 'file', title: 'handbook', tool: 'search_docs' });
    expect(registry.size).toBe(2);
  });

  it('outside a cited turn the result is the same value', () => {
    expect(labelMcpResourceLinks(result, 'search_docs')).toBe(result);
    expect(runWithCitations(null, () => labelMcpResourceLinks(result, 'search_docs'))).toBe(result);
  });
});

describe('web search', () => {
  const search = {
    providerKey: 'p', driver: 'd', query: 'q', cached: false, latencyMs: 1,
    results: [
      { title: 'A', url: 'https://a.example/x', snippet: 's', position: 1 },
      { title: 'B', url: 'https://b.example/y', snippet: 's', position: 2 },
    ],
  } as WebSearchResult;

  it('each result page is a source and carries its label', () => {
    const registry = new CitationRegistry();
    const labelled = runWithCitations(registry, () => labelWebSources(search));
    expect(labelled.results.map((r) => r.title)).toEqual(['[source 1] A', '[source 2] B']);
    expect(registry.get(2)).toMatchObject({ kind: 'url', title: 'B', url: 'https://b.example/y', tool: 'web_search' });
  });

  it('outside a cited turn the result is unchanged', () => {
    expect(labelWebSources(search).results).toEqual(search.results);
  });
});

describe('agent.message', () => {
  const ids = { tenantId: 't1', projectId: 'p1', agentKey: 'a1', conversationId: 'c1' };
  const fakeDb = () => {
    const rows: Array<{ type: string; data: Record<string, unknown>; seq: number }> = [];
    return {
      rows,
      appendAgentSessionEvents: vi.fn(async (events: Array<{ type: string; data: Record<string, unknown>; seq: number }>) => { rows.push(...events); }),
      getAgentSessionMaxSeq: vi.fn(async () => 0),
      listAgentSessionEvents: vi.fn(async () => []),
      updateAgentConversationRuntime: vi.fn(async () => undefined),
    };
  };
  const source = { n: 1, kind: 'url' as const, title: 'Docs', url: 'https://example.com/docs', origin: 'tool' as const };

  it('carries the cited sources and where they are cited', async () => {
    const db = fakeDb();
    const turn = startSessionTurnEvents({ db: db as never, ...ids, bus: createSessionEventBus(() => null), trigger: 'message', userMessage: 'hi' });
    await turn.finish({ stopReason: 'end_turn', content: 'See the docs.', citations: [source], citationMarks: [{ offset: 12, n: 1 }], messageIndex: 1, usage: { totalTokens: 1 } });
    const message = db.rows.find((r) => r.type === 'agent.message')!;
    expect(message.data).toMatchObject({ content: 'See the docs.', citations: [source], citationMarks: [{ offset: 12, n: 1 }] });
  });

  it('has neither key when the answer cites nothing', async () => {
    const db = fakeDb();
    const turn = startSessionTurnEvents({ db: db as never, ...ids, bus: createSessionEventBus(() => null), trigger: 'message', userMessage: 'hi' });
    await turn.finish({ stopReason: 'end_turn', content: 'Plain.', citations: [], citationMarks: [], usage: { totalTokens: 1 } });
    const data = db.rows.find((r) => r.type === 'agent.message')!.data;
    expect(data).not.toHaveProperty('citations');
    expect(data).not.toHaveProperty('citationMarks');
  });
});
