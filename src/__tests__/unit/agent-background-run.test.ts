/**
 * Background sub-agents on a real run (buildLocalAgentRun), as a real-model run found them:
 *  - K5, the result of a delegation comes back on the config the delegating turn ran. The dispatch is sealed with that
 *    turn's version: a portal turn runs the agent's published version through the playground path, which hands the run
 *    no `version` of its own (the version is read as its reminders read it); a playground turn on the draft seals none
 *    (the follow-up runs the draft too); an API turn seals the version it resolved.
 *  - the status tool (`check_background_tasks`) is a listing: an agent that asks before tools does not ask about it.
 *    A call that asked would hold the session in `requires_action`, and the results could not arrive.
 *
 * SDK faked at the boundary (same pattern as agent-embed-context-run); the dispatch itself is captured, not run.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IAgent, IAgentConfig, IAgentConversation } from '@/lib/database';

const hoisted = vi.hoisted(() => ({
  runHook: vi.fn(),
  resolveGuardrail: vi.fn(),
  getModelByKey: vi.fn(),
  buildGatewayChatModel: vi.fn(),
  dispatchDeps: [] as Array<{ agentVersion?: number | null }>,
  agentOptions: [] as Array<{ tools?: Array<{ name?: string; needsApproval?: unknown }> }>,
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

/** A session inbox is there to report into (the enterprise build with rooms). */
vi.mock('@/enterprise/agent-rooms', async (importActual) => ({
  ...(await importActual<typeof import('@/enterprise/agent-rooms')>()),
  systemSessionInputAvailable: vi.fn(async () => true),
}));

/** The dispatch a turn builds is kept, and hands nothing to the background; the turn-end hook does nothing. */
vi.mock('@/lib/services/agents/agentBackgroundSubagents', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/services/agents/agentBackgroundSubagents')>()),
  buildBackgroundSubagentDispatch: (deps: { agentVersion?: number | null }) => {
    hoisted.dispatchDeps.push(deps);
    return () => undefined;
  },
  backgroundGroupsAfterTurn: () => undefined,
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

  const createSmartAgent = (options: { tools?: Array<{ name?: string; needsApproval?: unknown }> }) => {
    hoisted.agentOptions.push(options);
    return {
      invoke: async (state: { messages: Array<{ role: string; content: unknown }> }) => {
        const answer = { role: 'assistant', content: 'done' };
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
import { executeAgentChatLocal, executePlaygroundChatLocal } from '@/lib/services/agents/agentService';
import { BACKGROUND_TASKS_TOOL, backgroundTurnVersion } from '@/lib/services/agents/agentBackgroundSubagents';

const TENANT_DB = 'tenant_acme';
const TENANT_ID = 'tenant-acme';
const PROJECT_ID = 'proj-1';
const AGENT_ID = 'agent-1';
const AGENT_KEY = 'lead';
const CONVERSATION_ID = 'conv-1';
const PUBLISHED = 2;

const CONFIG: IAgentConfig = {
  modelKey: 'main',
  systemPrompt: 'You are the lead.',
  backgroundSubagents: { enabled: true },
  subagents: [{ kind: 'inline', name: 'researcher', title: 'Researcher', header: 'Finds sources', systemPrompt: 'Research.' }],
};

function leadAgent(): IAgent {
  return {
    _id: AGENT_ID,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    key: AGENT_KEY,
    name: 'Lead',
    config: CONFIG,
    publishedVersion: PUBLISHED,
    createdBy: 'user-1',
  } as IAgent;
}

function conversation(): IAgentConversation {
  return { _id: CONVERSATION_ID, tenantId: TENANT_ID, projectId: PROJECT_ID, agentKey: AGENT_KEY, title: 'New conversation', createdBy: 'user-1' };
}

let db: ReturnType<typeof createMockDb>;

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.dispatchDeps.length = 0;
  hoisted.agentOptions.length = 0;
  db = createMockDb();
  (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  db.findAgentConversationById.mockResolvedValue(conversation());
  db.findAgentByKey.mockResolvedValue(leadAgent());
  db.findAgentVersion.mockImplementation(async (_agentId: string, version: number) =>
    (version === PUBLISHED ? { version: PUBLISHED, snapshot: { config: CONFIG } } as never : null));
  hoisted.getModelByKey.mockImplementation(async (_db: string, key: string) => ({
    key, name: key, category: 'llm', providerKey: 'openai', providerDriver: 'openai', modelId: key,
    tenantId: TENANT_ID, projectId: PROJECT_ID, settings: {},
  }));
  hoisted.buildGatewayChatModel.mockResolvedValue({});
});

const base = {
  tenantDbName: TENANT_DB,
  tenantId: TENANT_ID,
  projectId: PROJECT_ID,
  agentKey: AGENT_KEY,
  conversationId: CONVERSATION_ID,
  userMessage: 'Research two topics in the background.',
  userId: 'user-1',
};

const sealedVersion = () => {
  expect(hoisted.dispatchDeps).toHaveLength(1);
  return hoisted.dispatchDeps[0].agentVersion;
};

describe('the version a background delegation is sealed with', () => {
  it('a portal turn on the published version: its results come back on that version, not the draft', async () => {
    await executePlaygroundChatLocal({ ...base, version: PUBLISHED, runtimeContext: { userId: 'user-1', source: 'portal' } } as never);
    expect(sealedVersion()).toBe(PUBLISHED);
  });

  it('a playground turn on the draft: none (the follow-up runs the draft)', async () => {
    await executePlaygroundChatLocal({ ...base, runtimeContext: { userId: 'user-1', source: 'playground' } } as never);
    expect(sealedVersion()).toBeNull();
  });

  it('an API turn: the version it resolved', async () => {
    await executeAgentChatLocal({ ...base, usePublished: true, runtimeContext: { userId: 'user-1', source: 'api' } } as never);
    expect(sealedVersion()).toBe(PUBLISHED);
  });
});

describe('the status tool on an agent that asks before tools', () => {
  const statusTool = () => {
    const tools = hoisted.agentOptions.at(-1)?.tools ?? [];
    const tool = tools.find((t) => t.name === BACKGROUND_TASKS_TOOL);
    expect(tool).toBeDefined();
    return tool!;
  };
  const portalTurn = () => executePlaygroundChatLocal({ ...base, runtimeContext: { userId: 'user-1', source: 'portal' } } as never);

  it('by default (every tool without its own setting asks): it is not asked about', async () => {
    db.findAgentByKey.mockResolvedValue({ ...leadAgent(), config: { ...CONFIG, humanInTheLoop: { toolApproval: { enabled: true, defaultPolicy: 'always' } } } } as IAgent);
    await portalTurn();
    expect(statusTool().needsApproval).toBeUndefined();
  });

  it('its own setting still decides, as for any read-only tool', async () => {
    db.findAgentByKey.mockResolvedValue({
      ...leadAgent(),
      config: { ...CONFIG, humanInTheLoop: { toolApproval: { enabled: true, tools: { [BACKGROUND_TASKS_TOOL]: 'always' } } } },
    } as IAgent);
    await portalTurn();
    expect(typeof statusTool().needsApproval).toBe('function');
  });
});

describe('backgroundTurnVersion', () => {
  it('the turn\'s own version first, then the version its reminders run on, else none', () => {
    expect(backgroundTurnVersion({ version: 3, reminders: { version: 2, usePublished: true } })).toBe(3);
    expect(backgroundTurnVersion({ version: null, reminders: { version: 2, usePublished: true } })).toBe(2);
    expect(backgroundTurnVersion({ reminders: { usePublished: false } })).toBeNull();
    expect(backgroundTurnVersion({ reminders: { version: 2, usePublished: false } })).toBeNull();
    expect(backgroundTurnVersion({})).toBeNull();
  });
});
