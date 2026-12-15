/**
 * Citations on a real run (chat and playground): an agent with `config.citations` labels the sources its tools hand
 * the model, stores the answer without its `[n]` markers plus the cited sources, and numbers on across turns; an
 * agent without it runs and stores exactly as before.
 *
 * SDK faked at the boundary (same pattern as agent-reasoning-run).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IAgent, IAgentConversation, IAgentConversationMessage } from '@/lib/database';


const hoisted = vi.hoisted(() => ({
  runHook: vi.fn(),
  resolveGuardrail: vi.fn(),
  getModelByKey: vi.fn(),
  buildGatewayChatModel: vi.fn(),
  queryRag: vi.fn(),
  getRagDocument: vi.fn(),
  resolveModule: vi.fn(),
  resolveRagAccess: vi.fn(),
  captured: [] as unknown[],
  toolResults: [] as string[],
  script: { answer: 'done', search: true } as { answer: string; search: boolean },
}));

vi.mock('@/lib/database', () => {
  const getDatabase = vi.fn();
  return {
    getDatabase,
    runWithTenantScope: vi.fn(async (_tenant: string, fn: (db: unknown) => unknown) => fn(await getDatabase())),
  };
});

vi.mock('@/lib/services/models/modelService', () => ({
  getModelByKey: hoisted.getModelByKey,
}));

vi.mock('@/lib/services/agents/gatewayChatModel', () => ({
  buildGatewayChatModel: hoisted.buildGatewayChatModel,
  isDynamicModel: () => false,
}));

vi.mock('@/lib/services/guardrail/hooks/engine', () => ({
  runHook: hoisted.runHook,
  resolveGuardrail: hoisted.resolveGuardrail,
  ensureDefaultToolGuardrail: vi.fn(async () => ({ key: 'tool-safety-default' })),
  DEFAULT_TOOL_GUARDRAIL_KEY: 'tool-safety-default',
  mergeVerdicts: vi.fn(),
  assertContractVersion: vi.fn(),
}));

vi.mock('@/lib/services/rag/ragService', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  queryRag: hoisted.queryRag,
  getRagDocument: hoisted.getRagDocument,
}));
vi.mock('@/lib/services/agents/bindingResolution', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  resolveAgentKnowledgeModule: hoisted.resolveModule,
}));
vi.mock('@/lib/services/rag/access', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  resolveRagAccess: hoisted.resolveRagAccess,
}));

/** The SDK at the boundary: keeps what `createSmartAgent` was built with, and answers once. */
vi.mock('@cognipeer/agent-sdk', () => {
  const hookNames = [
    'userPromptSubmit', 'preModelCall', 'postModelCall', 'preToolUse', 'postToolUse',
    'preFinalAnswer', 'postFinalAnswer', 'onRunStart', 'onRunEnd', 'onError', 'onStateChange',
    'preCompact', 'postCompact',
  ];
  const hooks: Record<string, unknown> = {};
  for (const name of hookNames) hooks[name] = { implemented: true };
  const CONSOLE_HOOK_MAP = {
    'prompt.pre': 'userPromptSubmit',
    'input.pre': 'preModelCall',
    'output.pre': 'postModelCall',
    'output.stream.delta': null,
    'tool.pre': 'preToolUse',
    'tool.post': 'postToolUse',
  };

  const createSmartAgent = (options: unknown) => {
    hoisted.captured.push(options);
    return {
      invoke: async (state: { messages: Array<{ role: string; content: unknown }> }) => {
        // What the model does: reads what a tool returns (inside the turn), then answers with markers.
        const tools = ((options as { tools?: Array<{ name: string; func: (a: Record<string, unknown>) => Promise<unknown> }> }).tools) ?? [];
        const knowledge = tools.find((tool) => tool.name === 'knowledge_search');
        if (knowledge && hoisted.script.search) hoisted.toolResults.push(String(await knowledge.func({ query: 'leave' })));
        const answer = { role: 'assistant', content: hoisted.script.answer };
        const messages = [...state.messages, answer];
        return { content: answer.content, messages, state: { ...state, messages }, metadata: {} };
      },
    };
  };

  return {
    version: '0.10.1',
    pluginCapabilities: () => ({
      hookContractVersion: 1,
      hooks,
      slots: {},
      features: { streamGate: { implemented: false }, traceSinkContribution: { implemented: false } },
    }),
    CONSOLE_HOOK_MAP,
    GuardrailPhase: { Request: 'request', Response: 'response' },
    createSmartAgent,
    createTool: (spec: unknown) => spec,
    customSink: (config: unknown) => config,
  };
});

import { getDatabase } from '@/lib/database';
import { createMockDb } from '../helpers/db.mock';
import { appendedMessages } from '../helpers/conversationMessages';
import { executeAgentChatLocal, executePlaygroundChatLocal } from '@/lib/services/agents/agentService';
import { toAgentChatResponse } from '@/lib/services/agents/agentChatRun';
import { CITATION_INSTRUCTION } from '@/lib/services/agents/citations';

const TENANT_DB = 'tenant_acme';
const TENANT_ID = 'tenant-acme';
const PROJECT_ID = 'proj-1';
const AGENT_KEY = 'librarian';
const CONVERSATION_ID = 'conv-1';

const MODULE = { key: 'kb-hr', projectId: PROJECT_ID, status: 'active' };

function agentWith(config: Record<string, unknown>): IAgent {
  return {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    key: AGENT_KEY,
    name: 'Librarian',
    config: { modelKey: 'main', systemPrompt: 'Look things up.', knowledgeEngineKey: 'kb-hr', ...config },
    createdBy: 'user-1',
  } as IAgent;
}

function conversation(): IAgentConversation {
  return { _id: CONVERSATION_ID, tenantId: TENANT_ID, projectId: PROJECT_ID, agentKey: AGENT_KEY, title: 'New conversation', createdBy: 'user-1' };
}

let db: ReturnType<typeof createMockDb>;

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.captured.length = 0;
  hoisted.toolResults.length = 0;
  hoisted.script = { answer: 'Leave is 14 days [1].', search: true };
  db = createMockDb();
  (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  db.findAgentConversationById.mockResolvedValue(conversation());
  hoisted.getModelByKey.mockImplementation(async (_db: string, key: string) => ({
    key, name: key, category: 'llm', providerKey: 'openai', providerDriver: 'openai', modelId: key,
    tenantId: TENANT_ID, projectId: PROJECT_ID, settings: {},
  }));
  hoisted.buildGatewayChatModel.mockResolvedValue({});
  hoisted.queryRag.mockReset().mockResolvedValue({
    matches: [{ documentId: 'doc-1', fileName: 'handbook.pdf', content: 'Employees get 14 days of leave.', score: 0.9 }],
  });
  hoisted.getRagDocument.mockReset();
  hoisted.resolveModule.mockReset().mockImplementation(async (_db: string, key: string) => (key === 'kb-hr' ? MODULE : null));
  hoisted.resolveRagAccess.mockReset().mockResolvedValue(undefined);
});

const base = {
  tenantDbName: TENANT_DB,
  tenantId: TENANT_ID,
  projectId: PROJECT_ID,
  agentKey: AGENT_KEY,
  conversationId: CONVERSATION_ID,
  userMessage: 'how much leave?',
  userId: 'user-1',
};

function persistedAssistantTurn() {
  return appendedMessages(db).at(-1) as unknown as Record<string, unknown>;
}

const outputText = (response: { output: Array<{ type: string; content?: Array<Record<string, unknown>> }> }) =>
  response.output.find((item) => item.type === 'message')!.content![0];

const MARK_AT = 'Leave is 14 days'.length;

describe('an agent that cites (config.citations: true)', () => {
  it('chat: the tool result is labelled, the stored answer is clean and carries its sources, the API answer annotations', async () => {
    db.findAgentByKey.mockResolvedValue(agentWith({ citations: true }));
    const response = await executeAgentChatLocal({ ...base });

    expect(hoisted.toolResults[0]).toMatch(/^\[source 1\] \[documentId: doc-1, file: handbook\.pdf\]/);
    const stored = persistedAssistantTurn();
    expect(stored.content).toBe('Leave is 14 days.');
    expect(stored.citations).toEqual([
      {
        n: 1, kind: 'file', title: 'handbook.pdf', origin: 'tool', tool: 'knowledge_search',
        knowledge: { moduleKey: 'kb-hr', projectId: PROJECT_ID, documentId: 'doc-1', fileName: 'handbook.pdf' },
      },
    ]);
    expect(stored.citationMarks).toEqual([{ offset: MARK_AT, n: 1 }]);
    expect(stored.citationSeq).toBe(1);

    const text = outputText(response as never);
    expect(text.text).toBe('Leave is 14 days.');
    expect(text.annotations).toEqual([{ type: 'file_citation', file_id: 'doc-1', filename: 'handbook.pdf', index: MARK_AT }]);
  });

  it('the system prompt says how to cite', async () => {
    db.findAgentByKey.mockResolvedValue(agentWith({ citations: true }));
    await executeAgentChatLocal({ ...base });
    expect(JSON.stringify(hoisted.captured[0])).toContain(CITATION_INSTRUCTION.slice(0, 30));
  });

  it('numbers go on from the conversation, and a number nobody issued is dropped', async () => {
    db.findAgentByKey.mockResolvedValue(agentWith({ citations: true }));
    db.listAgentConversationMessages.mockResolvedValue([
      { id: 'm0', seq: 0, role: 'user', content: 'q', timestamp: new Date() },
      { id: 'm1', seq: 1, role: 'assistant', content: 'a', citationSeq: 4, timestamp: new Date() },
    ]);
    hoisted.script.answer = 'Leave is 14 days [5], not 30 [2].';
    await executeAgentChatLocal({ ...base });
    expect(hoisted.toolResults[0]).toMatch(/^\[source 5\] /);
    const stored = persistedAssistantTurn();
    expect(stored.content).toBe('Leave is 14 days, not 30.');
    expect((stored.citations as Array<{ n: number }>).map((c) => c.n)).toEqual([5]);
    expect(stored.citationSeq).toBe(5);
  });

  it('a turn that cited nothing keeps the numbering (citationSeq) but stores no sources', async () => {
    db.findAgentByKey.mockResolvedValue(agentWith({ citations: true }));
    hoisted.script.answer = 'No idea.';
    await executeAgentChatLocal({ ...base });
    const stored = persistedAssistantTurn();
    expect(stored.content).toBe('No idea.');
    expect(stored).not.toHaveProperty('citations');
    expect(stored).not.toHaveProperty('citationMarks');
    expect(stored.citationSeq).toBe(1);
  });

  it('playground (the portal path): the result carries the clean text, citations, marks and seq', async () => {
    db.findAgentByKey.mockResolvedValue(agentWith({ citations: true }));
    const result = await executePlaygroundChatLocal({ ...base } as never);
    expect(result.content).toBe('Leave is 14 days.');
    expect(result.citations).toHaveLength(1);
    expect(result.citationMarks).toEqual([{ offset: MARK_AT, n: 1 }]);
    expect(result.citationSeq).toBe(1);
    const stored = persistedAssistantTurn();
    expect(stored).toMatchObject({ content: 'Leave is 14 days.', citationSeq: 1 });
    expect(stored.citations).toHaveLength(1);
  });
});

describe('an agent that does not cite', () => {
  it.each([
    ['absent', {}],
    ['false', { citations: false }],
  ])('citations %s: nothing is labelled, the answer is stored as the model wrote it', async (_name, config) => {
    db.findAgentByKey.mockResolvedValue(agentWith(config));
    const response = await executeAgentChatLocal({ ...base });
    expect(hoisted.toolResults[0]).toMatch(/^\[documentId: doc-1/);
    const stored = persistedAssistantTurn();
    expect(stored.content).toBe('Leave is 14 days [1].');
    for (const key of ['citations', 'citationMarks', 'citationSeq']) expect(stored).not.toHaveProperty(key);
    expect(outputText(response as never)).not.toHaveProperty('annotations');
    expect(JSON.stringify(hoisted.captured[0])).not.toContain(CITATION_INSTRUCTION.slice(0, 30));
  });

  it('playground: no citation fields on the result', async () => {
    db.findAgentByKey.mockResolvedValue(agentWith({}));
    const result = await executePlaygroundChatLocal({ ...base } as never);
    expect(result.content).toBe('Leave is 14 days [1].');
    for (const key of ['citations', 'citationMarks', 'citationSeq']) expect(result).not.toHaveProperty(key);
  });
});

describe('toAgentChatResponse', () => {
  const messages = [
    { role: 'user', content: 'q', timestamp: new Date() },
    {
      role: 'assistant', content: 'See the page.', timestamp: new Date(),
      citations: [{ n: 2, kind: 'url', title: 'Docs', url: 'https://example.com/docs', origin: 'tool' }],
      citationMarks: [{ offset: 12, n: 2 }],
    },
  ] as IAgentConversationMessage[];

  it('adds url_citation annotations', () => {
    const response = toAgentChatResponse({ conversationId: 'c1', priorMessageCount: 0, agentName: 'A', version: null, content: 'See the page.', messages });
    expect(outputText(response as never).annotations).toEqual([
      { type: 'url_citation', url: 'https://example.com/docs', title: 'Docs', start_index: 12, end_index: 12 },
    ]);
  });
});
