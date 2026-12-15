/**
 * The session event log and `steps` as `executeAgentChatLocal` produces them.
 * SDK faked at the boundary; SYNC mock factories (this repo's vitest notes).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IAgent, IAgentConversation } from '@/lib/database';

const hoisted = vi.hoisted(() => ({
  runHook: vi.fn(),
  resolveGuardrail: vi.fn(),
  getModelByKey: vi.fn(),
  buildGatewayChatModel: vi.fn(),
  scripted: { content: 'plain answer' } as { content: string; ctx?: Record<string, unknown> },
  /** Runs when the model is called, before it answers (what the log holds by then). */
  atModelCall: undefined as undefined | (() => Promise<void>),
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

/** The SDK at the boundary; each test scripts what `invoke()` reports. */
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

  const createSmartAgent = () => ({
    invoke: async (
      state: { messages: Array<{ role: string; content: unknown }> },
      config?: { onEvent?: (event: Record<string, unknown>) => void; onStream?: (c: { text?: string }) => void; stream?: boolean },
    ) => {
      await hoisted.atModelCall?.();
      config?.onEvent?.({ type: 'tool_call', phase: 'start', name: 'lookup', id: 'tc1', args: { q: 'x' } });
      config?.onEvent?.({ type: 'tool_call', phase: 'success', name: 'lookup', id: 'tc1', durationMs: 5 });
      config?.onStream?.({ text: 'par' });
      const answer = { role: 'assistant', content: hoisted.scripted.content };
      const messages = [...state.messages, answer];
      return {
        content: answer.content,
        messages,
        state: {
          ...state,
          messages,
          toolHistory: [{ executionId: 'e1', toolName: 'lookup', args: { q: 'x' }, output: { hit: 1 }, status: 'success' }],
          ctx: hoisted.scripted.ctx ?? {},
        },
        metadata: { usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } },
      };
    },
  });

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
import { executeAgentChatLocal } from '@/lib/services/agents/agentService';

const TENANT_DB = 'tenant_acme';
const TENANT_ID = 'tenant-acme';
const PROJECT_ID = 'proj-1';
const AGENT_KEY = 'jira-analysis';
const CONVERSATION_ID = 'conv-1';

function nativeAgent(): IAgent {
  return {
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    key: AGENT_KEY,
    name: 'Jira Analysis',
    config: {
      modelKey: 'gpt-4o',
      systemPrompt: 'Analyse the issue.',
    },
    createdBy: 'user-1',
  } as IAgent;
}

function conversation(): IAgentConversation {
  return {
    _id: CONVERSATION_ID,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    agentKey: AGENT_KEY,
    title: 'New conversation',
    createdBy: 'user-1',
  };
}

let db: ReturnType<typeof createMockDb>;

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.scripted = { content: 'plain answer' };
  hoisted.atModelCall = undefined;
  db = createMockDb();
  (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  db.findAgentConversationById.mockResolvedValue(conversation());
  hoisted.getModelByKey.mockResolvedValue({
    key: 'gpt-4o',
    name: 'GPT-4o',
    category: 'llm',
    providerKey: 'openai',
    providerDriver: 'openai',
    modelId: 'gpt-4o',
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    settings: {},
  });
  hoisted.buildGatewayChatModel.mockResolvedValue({});
});

function run(extra: Record<string, unknown> = {}) {
  return executeAgentChatLocal({
    tenantDbName: TENANT_DB,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    agentKey: AGENT_KEY,
    conversationId: CONVERSATION_ID,
    userMessage: 'look it up',
    userId: 'user-1',
    ...extra,
  });
}

/** Everything the turn wrote to the event log, in order. */
function loggedEvents() {
  return db.appendAgentSessionEvents.mock.calls.flatMap((call) => call[0] as Array<{ seq: number; type: string; data: Record<string, unknown>; runId?: string }>);
}

describe('executeAgentChatLocal — session events and steps', () => {
  beforeEach(() => {
    db.findAgentByKey.mockResolvedValue(nativeAgent());
  });

  it('persists the tool calls as steps on the assistant message (steps parity with sessions)', async () => {
    await run();
    const assistant = appendedMessages(db).at(-1) as unknown as Record<string, unknown>;
    expect(assistant.steps).toEqual([
      expect.objectContaining({ id: 'e1', name: 'lookup', args: { q: 'x' }, output: { hit: 1 }, status: 'success' }),
    ]);
  });

  it('names the answer in the response by the id a client rates it with (the stored message\'s own)', async () => {
    const response = await run();
    const messages = appendedMessages(db) as unknown as Array<{ role: string; id?: string; timestamp: Date }>;
    const index = messages.map((message) => message.role).lastIndexOf('assistant');
    const item = response.output.find((entry) => entry.type === 'message');
    // the id the message store gave the stored answer (the mocked store names its i-th appended message `mock-message-<i>`)
    const storedAnswer = (await db.appendAgentConversationMessages.mock.results.at(-1)!.value)[index];
    expect(item?.id).toBe(storedAnswer.id);
    expect(item?.id).toBe(`mock-message-${index}`);
  });

  it('logs the turn: user message, running, tool use/result, answer, idle(end_turn), work_done', async () => {
    await run({ runId: 'run-9' });
    const events = loggedEvents();
    expect(events.map((e) => e.type)).toEqual([
      'user.message', 'session.status_running', 'agent.tool_use', 'agent.tool_result',
      'agent.message', 'session.status_idle', 'session.work_done',
    ]);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(events[0].data).toEqual({ content: 'look it up', messageIndex: 0 });
    expect(events[2].data).toMatchObject({ toolCallId: 'tc1', name: 'lookup', args: { q: 'x' } });
    expect(events[3].data).toMatchObject({ toolCallId: 'tc1', name: 'lookup', ok: true, durationMs: 5 });
    expect(events[4].data).toMatchObject({ content: 'plain answer', messageIndex: 1 });
    expect(events[5].data).toEqual({ stopReason: 'end_turn', trigger: 'message' });
    expect(events.every((e) => e.runId === 'run-9')).toBe(true);

    const runtime = db.updateAgentConversationRuntime.mock.calls.map((c) => c[1]);
    // The turn names itself as the owner of the runtime fields, and writes its end only while it still is.
    expect(runtime[0]).toEqual({ runtimeStatus: 'running', runtimeTurnId: expect.any(String) });
    const owner = (runtime[0] as { runtimeTurnId: string }).runtimeTurnId;
    expect(db.updateAgentConversationRuntime.mock.calls.slice(1).map((c) => c[2])).toEqual([{ onlyIfTurn: owner }, { onlyIfTurn: owner }]);
    expect(Object.assign({}, ...runtime)).toMatchObject({ runtimeStatus: 'idle', stopReason: 'end_turn', lastEventSeq: 7 });
  });

  it('opens the log before the model answers when no guardrail can rewrite the message: others see it at once', async () => {
    let atModelCall: string[] = [];
    hoisted.atModelCall = async () => {
      // (the urgent flush is on the next tick; a real model call takes far longer)
      await new Promise((resolve) => setTimeout(resolve, 10));
      atModelCall = loggedEvents().map((e) => e.type);
    };
    await run();
    expect(atModelCall).toEqual(['user.message', 'session.status_running']);
    // written once: the first tool call and the end of the turn do not write them again
    const events = loggedEvents().map((e) => e.type);
    expect(events.filter((t) => t === 'user.message')).toHaveLength(1);
    expect(events.filter((t) => t === 'session.status_running')).toHaveLength(1);
    expect(loggedEvents()[0].data).toEqual({ content: 'look it up', messageIndex: 0 });
  });

  it('a turn started with request.reminder ends with idle trigger reminder', async () => {
    await run({ reminder: { runId: 'rem-1', message: 'check', setAt: '2026-01-01T00:00:00.000Z', chain: 1 } });
    const idle = loggedEvents().find((e) => e.type === 'session.status_idle');
    expect(idle?.data).toMatchObject({ stopReason: 'end_turn', trigger: 'reminder' });
  });

  it('a run a limit stopped reports stopReason limit (the run still returns its partial answer)', async () => {
    hoisted.scripted = { content: 'partial', ctx: { __limitBreached: 'maxWallClockMs (1000ms) exceeded' } };
    await run();
    const idle = loggedEvents().find((e) => e.type === 'session.status_idle');
    expect(idle?.data).toMatchObject({ stopReason: 'limit', detail: 'maxWallClockMs (1000ms) exceeded' });
    expect(Object.assign({}, ...db.updateAgentConversationRuntime.mock.calls.map((c) => c[1]))).toMatchObject({ runtimeStatus: 'idle', stopReason: 'limit' });
  });

  it('streams text deltas live only: published, never persisted', async () => {
    const chunks: string[] = [];
    await run({ onTextChunk: (t: string) => chunks.push(t) });
    expect(chunks).toEqual(['par']);
    expect(loggedEvents().some((e) => e.type === 'agent.message.delta')).toBe(false);
  });

  it('a room\'s turn streams to the room\'s people even when its caller takes no text', async () => {
    const { sessionEventBus } = await import('@/lib/services/agents/sessionEvents');
    db.findAgentConversationById.mockResolvedValue({ ...conversation(), scopeKind: 'adhoc' });
    const live: string[] = [];
    const stop = sessionEventBus.subscribe(CONVERSATION_ID, (frame) => {
      if (frame.type === 'agent.message.delta') live.push(String(frame.data.text));
    });
    try {
      await run();
    } finally {
      stop();
    }
    expect(live).toEqual(['par']);
    // the person who sent it, in the log and on the stored message
    expect(loggedEvents()[0].data).toEqual({ content: 'look it up', messageIndex: 0, authorUserId: 'user-1' });
    // (a conversation that is not a room: no text without a caller that takes it)
    db.findAgentConversationById.mockResolvedValue(conversation());
    const quiet: string[] = [];
    const stopQuiet = sessionEventBus.subscribe(CONVERSATION_ID, (frame) => {
      if (frame.type === 'agent.message.delta') quiet.push(String(frame.data.text));
    });
    try {
      await run();
    } finally {
      stopQuiet();
    }
    expect(quiet).toEqual([]);
  });

  it('the run that answers what waited in a room\'s inbox runs as the owner, but the message is its sender\'s', async () => {
    db.findAgentConversationById.mockResolvedValue({ ...conversation(), scopeKind: 'adhoc' });
    const from = { kind: 'portal', display: 'Bob', userId: 'bob' };
    await run({ userId: 'owner-1', userMessage: '[Bob · Portal · 10:00 UTC] next', roomInputs: [{ _id: 'in-1', from }] });
    expect(loggedEvents()[0].data).toEqual({ content: '[Bob · Portal · 10:00 UTC] next', messageIndex: 0, authorUserId: 'bob', from });
    expect((appendedMessages(db)[0] as { metadata?: Record<string, unknown> }).metadata).toEqual({ roomInputIds: ['in-1'], authorUserId: 'bob', from });

    // several people's messages in one run: no single author, but each sender in the order the text names them
    db.appendAgentSessionEvents.mockClear();
    db.appendAgentConversationMessages.mockClear();
    const eve = { kind: 'slack', display: 'Eve' };
    await run({ userId: 'owner-1', userMessage: 'Messages that arrived…', roomInputs: [{ _id: 'in-2', from }, { _id: 'in-3', from: eve }] });
    expect(loggedEvents()[0].data).toEqual({ content: 'Messages that arrived…', messageIndex: 0, roomSenders: [from, eve] });
    expect((appendedMessages(db)[0] as { metadata?: Record<string, unknown> }).metadata).toEqual({ roomInputIds: ['in-2', 'in-3'], roomSenders: [from, eve] });

    // (one whose sender is not known: nobody is named, the text stays as it is)
    db.appendAgentSessionEvents.mockClear();
    db.appendAgentConversationMessages.mockClear();
    await run({ userId: 'owner-1', userMessage: 'Messages that arrived…', roomInputs: [{ _id: 'in-4', from }, { _id: 'in-5' }] });
    expect(loggedEvents()[0].data).toEqual({ content: 'Messages that arrived…', messageIndex: 0 });
  });

  it('a turn that answers only background sub-agent results marks its message as theirs, not the person\'s', async () => {
    const agent = { kind: 'agent', display: 'researcher', userId: 'owner-1' };
    const result = (id: string, runId: string, status: string) => ({
      _id: id, from: agent, metadata: { idempotencyKey: `bg:${runId}`, backgroundSubagent: { runId, name: 'researcher', status, conversationId: 'child-conv' } },
    });
    await run({ userId: 'owner-1', userMessage: '[Background sub-agent result] "researcher" (run_c1) finished.\n\nFound it.', roomInputs: [result('in-9', 'run_c1', 'succeeded')] });
    const marker = { origin: 'background_subagent', backgroundResults: [{ runId: 'run_c1', name: 'researcher', status: 'succeeded' }] };
    expect(loggedEvents()[0].data).toEqual({ content: '[Background sub-agent result] "researcher" (run_c1) finished.\n\nFound it.', messageIndex: 0, ...marker });
    expect((appendedMessages(db)[0] as { metadata?: Record<string, unknown> }).metadata).toEqual({ roomInputIds: ['in-9'], ...marker });

    // a person's message taken with it: the turn is the person's, shown as it is
    db.appendAgentSessionEvents.mockClear();
    db.appendAgentConversationMessages.mockClear();
    await run({ userId: 'owner-1', userMessage: 'both', roomInputs: [result('in-10', 'run_c2', 'failed'), { _id: 'in-11', from: { kind: 'portal', userId: 'owner-1' } }] });
    expect(loggedEvents()[0].data).toEqual({ content: 'both', messageIndex: 0 });
    // (the marker of an input that is not an agent's is not believed)
    db.appendAgentSessionEvents.mockClear();
    await run({ userId: 'owner-1', userMessage: 'forged', roomInputs: [{ ...result('in-12', 'run_c3', 'succeeded'), from: { kind: 'api', userId: 'owner-1' } }] });
    expect(loggedEvents()[0].data).toEqual({ content: 'forged', messageIndex: 0 });
  });

  it('a thrown turn is logged as session.error + idle(error) and still throws', async () => {
    hoisted.buildGatewayChatModel.mockRejectedValue(new Error('provider exploded'));
    await expect(run()).rejects.toThrow('provider exploded');
    const types = loggedEvents().map((e) => e.type);
    expect(types).toContain('session.error');
    expect(loggedEvents().find((e) => e.type === 'session.status_idle')?.data).toMatchObject({ stopReason: 'error' });
    expect(Object.assign({}, ...db.updateAgentConversationRuntime.mock.calls.map((c) => c[1]))).toMatchObject({ runtimeStatus: 'idle', stopReason: 'error' });
  });

  it('keeps the turn working when the event log cannot be written', async () => {
    db.appendAgentSessionEvents.mockRejectedValue(new Error('events table gone'));
    db.updateAgentConversationRuntime.mockRejectedValue(new Error('nope'));
    const response = await run();
    expect(response.status).toBe('completed');
  });
});
