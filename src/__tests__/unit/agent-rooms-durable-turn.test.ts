/**
 * Session rooms with durable runs, at the turn: what a room turn's checkpoint says about its user message, and what a
 * turn recovered from that checkpoint stores and delivers. A node that stops mid-turn leaves only the checkpoint, so
 * the room's bookkeeping must be in it: which room messages the turn answers (`roomInputIds`, else they are given
 * back and answered twice) and who wrote them (else the room shows the owner as the writer).
 * SDK faked at the boundary; SYNC mock factories (this repo's vitest notes).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { IAgent, IAgentConversation } from '@/lib/database';

const hoisted = vi.hoisted(() => ({
  getModelByKey: vi.fn(),
  buildGatewayChatModel: vi.fn(),
  onInvoke: null as null | ((state: { messages: unknown[] }) => Promise<void>),
}));

vi.mock('@/lib/database', () => {
  const getDatabase = vi.fn();
  return {
    getDatabase,
    runWithTenantScope: vi.fn(async (_tenant: string, fn: (db: unknown) => unknown) => fn(await getDatabase())),
  };
});
vi.mock('@/lib/services/models/modelService', () => ({ getModelByKey: hoisted.getModelByKey }));
vi.mock('@/lib/services/agents/gatewayChatModel', () => ({
  buildGatewayChatModel: hoisted.buildGatewayChatModel,
  isDynamicModel: () => false,
}));
vi.mock('@/lib/services/guardrail/hooks/engine', () => ({
  runHook: vi.fn(),
  resolveGuardrail: vi.fn(),
  ensureDefaultToolGuardrail: vi.fn(async () => ({ key: 'tool-safety-default' })),
  DEFAULT_TOOL_GUARDRAIL_KEY: 'tool-safety-default',
  mergeVerdicts: vi.fn(),
  assertContractVersion: vi.fn(),
}));

vi.mock('@cognipeer/agent-sdk', () => {
  const hookNames = [
    'userPromptSubmit', 'preModelCall', 'postModelCall', 'preToolUse', 'postToolUse',
    'preFinalAnswer', 'postFinalAnswer', 'onRunStart', 'onRunEnd', 'onError', 'onStateChange',
    'preCompact', 'postCompact',
  ];
  const hooks: Record<string, unknown> = {};
  for (const name of hookNames) hooks[name] = { implemented: true };
  const createSmartAgent = () => ({
    resolveToolApproval: (state: Record<string, unknown>) => ({ ...state, ctx: {}, pendingApprovals: [] }),
    invoke: async (state: { messages: unknown[] }) => {
      await hoisted.onInvoke?.(state);
      const messages = [...state.messages, { role: 'assistant', content: 'done' }];
      return { content: 'done', messages, state: { ...state, messages }, metadata: {} };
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
    CONSOLE_HOOK_MAP: {},
    GuardrailPhase: { Request: 'request', Response: 'response' },
    createSmartAgent,
    createTool: (spec: unknown) => spec,
    customSink: (config: unknown) => config,
  };
});

import { getDatabase } from '@/lib/database';
import { createMockDb } from '../helpers/db.mock';
import { appendedMessages } from '../helpers/conversationMessages';
import { executeAgentChatLocal, executeAgentContinueLocal } from '@/lib/services/agents/agentService';
import { decodeStoredStateAsync } from '@/lib/services/agents/agentTurnState';
import type { CheckpointTurn, LoadedCheckpoint, RunCheckpointer } from '@/lib/services/agents/runCheckpoint';
import { registerAgentRoomsHost, type AgentRoomsHost } from '@/enterprise/agent-rooms';

const TENANT_DB = 'tenant_acme';
const TENANT_ID = 'tenant-acme';
const PROJECT_ID = 'proj-1';
const AGENT_KEY = 'release';
const CONVERSATION_ID = 'room-1';
const BOB = { kind: 'portal', display: 'Bob', userId: 'bob' };
const ASK = { role: 'assistant', content: '', tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'create_ticket', arguments: '{}' } }] };

type Cell = { cancelled: boolean; deadlineAt: number; leaseRenewedAt: number; checkpointer?: RunCheckpointer };
const newCell = (): Cell => ({ cancelled: false, deadlineAt: Date.now() + 60_000, leaseRenewedAt: performance.now() });

let db: ReturnType<typeof createMockDb>;

function room(): IAgentConversation {
  return {
    _id: CONVERSATION_ID, tenantId: TENANT_ID, projectId: PROJECT_ID, agentKey: AGENT_KEY, title: 'Room',
    createdBy: 'owner-1', ownerUserId: 'owner-1', scopeKind: 'workspace', scopeSubject: PROJECT_ID,
  } as unknown as IAgentConversation;
}

/** The turn record of the `index`-th checkpoint write, read back the way a recovering node reads it. */
async function checkpointTurnOf(index: number): Promise<CheckpointTurn> {
  const write = (db.writeAgentRunCheckpoint as ReturnType<typeof vi.fn>).mock.calls[index][0] as { head: string };
  return (JSON.parse(await decodeStoredStateAsync(write.head)) as { turn: CheckpointTurn }).turn;
}

/** The messages the turn stored (its own, not the history it read). */
function stored(): Array<{ role: string; content: unknown; metadata?: Record<string, unknown> }> {
  return appendedMessages(db) as unknown as Array<{ role: string; content: unknown; metadata?: Record<string, unknown> }>;
}

/** The SDK reports the step that asks for a tool with side effects, and the tool waits for that step to be stored. */
function stepThenTool(cell: Cell) {
  hoisted.onInvoke = async (state) => {
    cell.checkpointer!.onStateChange({ ...state, messages: [...state.messages, ASK] });
    await cell.checkpointer!.beforeTool('create_ticket');
    cell.checkpointer!.afterTool('create_ticket');
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.onInvoke = null;
  db = createMockDb();
  (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  db.findAgentByKey.mockResolvedValue({
    tenantId: TENANT_ID, projectId: PROJECT_ID, key: AGENT_KEY, name: 'Release',
    config: { modelKey: 'gpt-4o', systemPrompt: 'You ship releases.' }, createdBy: 'owner-1',
  } as IAgent);
  db.findAgentConversationById.mockResolvedValue(room());
  hoisted.getModelByKey.mockResolvedValue({
    key: 'gpt-4o', name: 'GPT-4o', category: 'llm', providerKey: 'openai', providerDriver: 'openai',
    modelId: 'gpt-4o', tenantId: TENANT_ID, projectId: PROJECT_ID, settings: {},
  });
  hoisted.buildGatewayChatModel.mockResolvedValue({});
  db.writeAgentRunCheckpoint = vi.fn().mockResolvedValue(true);
});

afterEach(() => {
  registerAgentRoomsHost(null);
});

describe('a room turn of a durable run: its checkpoint', () => {
  it('names the room messages the turn answers and their sender, as the end of the turn stores them', async () => {
    const cell = newCell();
    stepThenTool(cell);
    await executeAgentChatLocal({
      tenantDbName: TENANT_DB, tenantId: TENANT_ID, projectId: PROJECT_ID, agentKey: AGENT_KEY, conversationId: CONVERSATION_ID,
      userId: 'owner-1', userMessage: '[Bob · Portal · 10:00 UTC] ship it', roomInputs: [{ _id: 'in-1', from: BOB }],
      runId: 'run-1', durable: { generation: 1, turnKey: 'turn-1' }, cancellationCell: cell,
    } as never);

    expect(db.writeAgentRunCheckpoint).toHaveBeenCalled();
    const turn = await checkpointTurnOf(0);
    expect(turn.kind).toBe('chat');
    expect(turn.userMessage?.metadata).toEqual({ roomInputIds: ['in-1'], authorUserId: 'bob', from: BOB });
    // the same words as the stored user message: a turn recovered from the checkpoint stores what this one would have
    expect(turn.userMessage?.metadata).toEqual(stored()[0].metadata);
  });

  it('names the person who wrote their own message in the room', async () => {
    const cell = newCell();
    stepThenTool(cell);
    await executeAgentChatLocal({
      tenantDbName: TENANT_DB, tenantId: TENANT_ID, projectId: PROJECT_ID, agentKey: AGENT_KEY, conversationId: CONVERSATION_ID,
      userId: 'ann', userMessage: 'when is the release?',
      runId: 'run-2', durable: { generation: 1, turnKey: 'turn-2' }, cancellationCell: cell,
    } as never);

    expect((await checkpointTurnOf(0)).userMessage?.metadata).toEqual({ authorUserId: 'ann' });
    expect(stored()[0].metadata).toEqual({ authorUserId: 'ann' });
  });
});

describe('a room turn recovered from its checkpoint', () => {
  function recovery(): LoadedCheckpoint {
    const content = '[Bob · Portal · 10:05 UTC] ship it';
    return {
      carried: { messages: [{ role: 'user', content }] } as LoadedCheckpoint['carried'],
      turn: {
        kind: 'chat',
        userTurnIndex: 0,
        userMessage: { role: 'user', content, metadata: { roomInputIds: ['in-2'], authorUserId: 'bob', from: BOB }, timestamp: new Date() },
      },
      generation: 1,
    };
  }

  it('stores the message with its sender and room ids, and delivers the answer to that message\'s routes, not the turn before\'s', async () => {
    const deliverTurnSoon = vi.fn();
    registerAgentRoomsHost({
      isActive: async () => true,
      validateSessionConfig: () => [],
      validateSessionOverride: () => [],
      joinRoom: async () => null,
      queueBusyMessage: async () => null,
      dispatchSoon: vi.fn(),
      steeringTap: () => ({ invokeOptions: {}, taken: [], transcriptMessages: () => [], keep: () => undefined, release: async () => undefined }),
      deliverTurnSoon,
      takeInboxForRun: async () => null,
      deleteRoomRecords: async () => undefined,
      letsIn: async () => false,
    } as unknown as AgentRoomsHost);
    // The turn before answered another room message; this one was recovered after its node stopped.
    db.findAgentConversationById.mockResolvedValue({ ...room(), runtimeStatus: 'running' } as IAgentConversation);
    db.listAgentConversationMessages.mockResolvedValue([
      { id: 'm0', seq: 0, role: 'user', content: 'first', timestamp: new Date(), metadata: { roomInputIds: ['in-1'] } },
      { id: 'm1', seq: 1, role: 'assistant', content: 'answer one', timestamp: new Date() },
    ]);

    await executeAgentContinueLocal({
      tenantDbName: TENANT_DB, tenantId: TENANT_ID, projectId: PROJECT_ID, agentKey: AGENT_KEY, conversationId: CONVERSATION_ID,
      userId: 'owner-1', runId: 'run-3', durable: { generation: 2, turnKey: 'turn-3' }, cancellationCell: newCell(),
      continuation: { source: 'agent', recovery: recovery() },
    } as never);

    const messages = stored();
    // the turn's own messages: the history it read is not written again
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(messages[0].metadata).toEqual({ roomInputIds: ['in-2'], authorUserId: 'bob', from: BOB });
    expect(deliverTurnSoon).toHaveBeenCalledTimes(1);
    const delivery = deliverTurnSoon.mock.calls[0][1] as { items: Array<{ inputId?: string }>; runId: string | null };
    expect(delivery.items.map((item) => item.inputId)).toEqual(['in-2']);
    expect(delivery.runId).toBe('run-3');
  });
});
