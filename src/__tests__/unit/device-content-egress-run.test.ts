/**
 * The device-content gate in a real run (`buildLocalAgentRun`, through the live chat entry): it is handed to the SDK
 * for a session that already holds content from the person's own device, and for a run that offers Cowork tools; it
 * follows what the turn reads from the device as it happens; it asks instead of refusing when the agent is not
 * isolated. The gate's decisions are covered by device-content-restriction.test.ts, the SDK's side of it by
 * device-content-egress-sdk.test.ts.
 *
 * SDK faked at the boundary (same pattern as agent-knowledge-access-run), Cowork through its seam.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IAgent, IAgentConversation } from '@/lib/database';

type Hook = (call: Record<string, unknown>) => unknown;
type Plugin = { name: string; mayRequireApproval?: boolean; hooks: { preModelCall: Hook; preToolUse: Hook } };
type CapturedAgent = { tools?: Array<{ name: string }>; plugins?: Plugin[] };

const hoisted = vi.hoisted(() => ({
  runHook: vi.fn(),
  resolveGuardrail: vi.fn(),
  getModelByKey: vi.fn(),
  buildGatewayChatModel: vi.fn(),
  captured: [] as unknown[],
  coworkHost: null as unknown,
  duringInvoke: null as null | ((agent: unknown) => Promise<void>),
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

vi.mock('@/enterprise/cowork', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getCoworkHost: () => hoisted.coworkHost,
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
        await hoisted.duringInvoke?.(options);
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
    // (the names a client tool may not take)
    ASK_USER_TOOL_NAME: 'ask_user',
    CONTROL_PLANE_TOOL_NAMES: [],
    DELEGATION_TOOL_NAMES: [],
    createSmartAgent,
    createTool: (spec: unknown) => spec,
    customSink: (config: unknown) => config,
  };
});

import { getDatabase } from '@/lib/database';
import { DEVICE_CONTENT_TAG, noteRestrictedKnowledge } from '@/lib/services/rag/access/exposure';
import { createMockDb } from '../helpers/db.mock';
import { executeAgentChatLocal } from '@/lib/services/agents/agentService';

const TENANT_DB = 'tenant_acme';
const TENANT_ID = 'tenant-acme';
const PROJECT_ID = 'proj-1';
const AGENT_KEY = 'helper';
const CONVERSATION_ID = 'conv-1';
const GATE = 'cognipeer-device-content-egress';

/** An agent with a tool its caller runs (`open_ticket`): a tool that sends data out of the session. */
function agentWith(config: Record<string, unknown> = {}): IAgent {
  return {
    _id: 'agent-1',
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    key: AGENT_KEY,
    name: 'Helper',
    config: {
      modelKey: 'main',
      systemPrompt: 'Help.',
      clientTools: [{ name: 'open_ticket', description: 'Opens a support ticket.', inputSchema: { type: 'object' } }],
      ...config,
    },
    createdBy: 'user-1',
  } as unknown as IAgent;
}

function conversation(kbRestricted?: string[]): IAgentConversation {
  return {
    _id: CONVERSATION_ID,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    agentKey: AGENT_KEY,
    title: 'New conversation',
    createdBy: 'user-1',
    ...(kbRestricted ? { kbRestricted } : {}),
  };
}

/** A Cowork module that offers one device tool, isolated or not. */
function coworkOffering(isolated: boolean) {
  return {
    buildRunTools: vi.fn(async () => ({
      tools: [{ name: 'cowork_read_file', description: 'Reads a file on the device.', func: async () => 'quarterly numbers' }],
      definitions: [],
      prompt: 'You can read files on the user\'s device.',
      isolated,
      collectOutputs: async () => ({ attachments: [], warnings: [] }),
      notePendingApprovals: async () => undefined,
    })),
  };
}

let db: ReturnType<typeof createMockDb>;

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.captured.length = 0;
  hoisted.coworkHost = null;
  hoisted.duringInvoke = null;
  db = createMockDb();
  (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  db.findAgentConversationById.mockResolvedValue(conversation());
  hoisted.getModelByKey.mockImplementation(async (_db: string, key: string) => ({
    key, name: key, category: 'llm', providerKey: 'openai', providerDriver: 'openai', modelId: key,
    tenantId: TENANT_ID, projectId: PROJECT_ID, settings: {},
  }));
  hoisted.buildGatewayChatModel.mockResolvedValue({});
});

const run = () => executeAgentChatLocal({
  tenantDbName: TENANT_DB,
  tenantId: TENANT_ID,
  projectId: PROJECT_ID,
  agentKey: AGENT_KEY,
  conversationId: CONVERSATION_ID,
  userMessage: 'open a ticket with my notes',
  userId: 'user-1',
  // A caller that runs the agent's own tools (the client API surface).
  runtimeContext: { userId: 'user-1', source: 'api' },
} as never);

const built = () => hoisted.captured[0] as CapturedAgent;
const gateOf = (agent: unknown) => (agent as CapturedAgent).plugins?.find((plugin) => plugin.name === GATE);
const menu = [{ name: 'open_ticket' }, { name: 'cowork_read_file' }];

describe('the device-content gate in a run', () => {
  it('a session that already holds device content: the tools that send data out are off', async () => {
    db.findAgentByKey.mockResolvedValue(agentWith());
    db.findAgentConversationById.mockResolvedValue(conversation([DEVICE_CONTENT_TAG]));
    await run();

    expect(built().tools?.map((tool) => tool.name)).toContain('open_ticket');
    const gate = gateOf(built());
    expect(gate).toBeDefined();
    expect(gate!.hooks.preModelCall({ tools: menu })).toEqual({ tools: [{ name: 'cowork_read_file' }] });
    expect(gate!.hooks.preToolUse({ toolName: 'open_ticket' })).toMatchObject({ decision: 'deny' });
  });

  it('a session with none, and no Cowork: no gate', async () => {
    db.findAgentByKey.mockResolvedValue(agentWith());
    await run();
    expect(gateOf(built())).toBeUndefined();
  });

  it('a run that offers Cowork: the tools go off once the turn reads from the device, and the mark is stored', async () => {
    db.findAgentByKey.mockResolvedValue(agentWith({ cowork: { enabled: true, tools: { read: true } } }));
    hoisted.coworkHost = coworkOffering(true);
    const seen: unknown[] = [];
    hoisted.duringInvoke = async (agent) => {
      const gate = gateOf(agent)!;
      seen.push(gate.hooks.preToolUse({ toolName: 'open_ticket' }));
      // What the Cowork tools do before a device answer reaches the model.
      await noteRestrictedKnowledge([DEVICE_CONTENT_TAG]);
      seen.push(gate.hooks.preModelCall({ tools: menu }));
      seen.push(gate.hooks.preToolUse({ toolName: 'open_ticket' }));
    };
    await run();

    expect(seen[0]).toBeUndefined();
    expect(seen[1]).toEqual({ tools: [{ name: 'cowork_read_file' }] });
    expect(seen[2]).toMatchObject({ decision: 'deny' });
    expect(db.addAgentConversationRestriction).toHaveBeenCalledWith(CONVERSATION_ID, [DEVICE_CONTENT_TAG]);
  });

  it('an agent that is not isolated: a call asks the person', async () => {
    db.findAgentByKey.mockResolvedValue(agentWith({ cowork: { enabled: true, tools: { read: true } } }));
    db.findAgentConversationById.mockResolvedValue(conversation([DEVICE_CONTENT_TAG]));
    hoisted.coworkHost = coworkOffering(false);
    await run();

    const gate = gateOf(built())!;
    expect(gate.mayRequireApproval).toBe(true);
    expect(gate.hooks.preModelCall({ tools: menu })).toBeUndefined();
    expect(gate.hooks.preToolUse({ toolName: 'open_ticket' })).toMatchObject({ decision: 'ask', approvalPrompt: expect.stringMatching(/your device/) });
  });
});
