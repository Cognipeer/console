/**
 * Two approval rules of an agent run, end to end: a REAL SQLite provider and the REAL agent-sdk loop driven by a
 * scripted model. Only the tool executor and the memory service are faked.
 *
 *   shared names   a "never ask" saved under a bare tool name is not applied to tools of two sources that share the
 *                  name: the call waits for a person (or is refused on a run nobody can answer); with one source it runs
 *   outside text   after a turn used a tool of an outside source, a memory write that other people read waits for a
 *                  person whatever the tool's setting says; the fact records where it came from; a session-scope
 *                  memory, a first-party tool and approval left off are not held back
 */

import { settlingModel } from '../helpers/fakeGatewayModel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ScriptedModel, answer, callTools, shownText, toolCall, type Script } from '../helpers/subagentRun';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  getModelByKey: vi.fn(),
  buildGatewayChatModel: vi.fn(),
  publish: vi.fn(),
  getUserAuthState: vi.fn(),
  recordAuditLog: vi.fn(),
  publishWebhook: vi.fn(),
  db: { current: null as unknown },
  executeToolAction: vi.fn(),
  memory: {
    getMemoryStore: vi.fn(),
    listMemoryItems: vi.fn(),
    addMemory: vi.fn(),
    updateMemoryItem: vi.fn(),
    searchMemories: vi.fn(),
  },
}));

vi.mock('@/lib/services/users/userAuthState', () => ({ getUserAuthState: hoisted.getUserAuthState }));
vi.mock('@/lib/core/queue', () => ({ getQueue: vi.fn(async () => ({ publish: hoisted.publish })) }));
vi.mock('@/lib/services/audit/auditService', () => ({ recordAuditLog: hoisted.recordAuditLog }));
vi.mock('@/lib/services/webhooks/webhookService', () => ({ publishWebhookEvent: hoisted.publishWebhook }));
vi.mock('@/lib/services/models/modelService', () => ({ getModelByKey: hoisted.getModelByKey }));
vi.mock('@/lib/services/agents/gatewayChatModel', () => ({ buildGatewayChatModel: hoisted.buildGatewayChatModel, isDynamicModel: () => false }));
vi.mock('@/lib/services/agents/agentSandboxTools', () => ({
  buildAgentSandboxTools: vi.fn(async () => ({ tools: [], definitions: [], cleanup: async () => undefined, collectOutputs: async () => ({ attachments: [], warnings: [] }) })),
  destroyConversationSandbox: vi.fn(),
  resolveSandboxAvailability: vi.fn(),
}));
vi.mock('@/lib/services/memory/memoryService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/memory/memoryService')>()),
  ...hoisted.memory,
}));
vi.mock('@/lib/services/tools', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/tools')>();
  return { ...actual, executeToolAction: hoisted.executeToolAction };
});
vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    runWithTenantScope: async (_tenantDbName: string, fn: (db: unknown) => unknown) => fn(hoisted.db.current),
  };
});

import { getDatabase } from '@/lib/database';
import type { IAgentConfig, IAgentConversation } from '@/lib/database';
import { SQLiteProvider } from '@/lib/database/sqlite.provider';
import { reloadConfig } from '@/lib/core/config';
import { executeAgentChatLocal } from '@/lib/services/agents/agentService';
import { destroyCache } from '@/lib/core/cache';

const DB_NAME = 'tenant_p10_gates';
const PROJECT_ID = 'proj-1';
const AGENT_KEY = 'ops';
const OWNER = 'user-1';

let db: SQLiteProvider;
let tmpDir: string;
let tenantId: string;
let model: ScriptedModel;

const schema = { type: 'object', properties: { q: { type: 'string' }, key: { type: 'string' }, value: { type: 'string' } } };

async function createTools() {
  const base = { tenantId, projectId: PROJECT_ID, status: 'active', createdBy: OWNER };
  // Two tools with an action of the same name, a remote MCP tool (outside text) and a first-party connector.
  for (const key of ['alpha', 'beta']) {
    await db.createTool({
      ...base, key, name: key.toUpperCase(), type: 'openapi', upstreamAuth: { type: 'none' },
      actions: [{ key: 'search', name: 'search', description: 'Searches', inputSchema: schema, executionType: 'openapi_http', httpMethod: 'POST', httpPath: '/s' }],
    } as never);
  }
  await db.createTool({
    ...base, key: 'web', name: 'Web', type: 'mcp', upstreamAuth: { type: 'none' },
    actions: [{ key: 'fetch', name: 'fetch', description: 'Fetches a page', inputSchema: schema, executionType: 'mcp_call', mcpToolName: 'fetch' }],
  } as never);
  await db.createTool({
    ...base, key: 'mail', name: 'Mail', type: 'connector', upstreamAuth: { type: 'connector', connectorId: 'c1' },
    actions: [{ key: 'list_mail', name: 'list_mail', description: 'Lists', inputSchema: schema, executionType: 'connector_action', annotations: { readOnlyHint: true } }],
  } as never);
}

const memory = (scope: 'session' | 'user' | 'workspace' | 'tenant' = 'workspace') => ({ enabled: true, memoryStoreKey: 'notes', scope, tools: 'readwrite' as const });

async function createAgent(config: Partial<IAgentConfig> = {}) {
  return db.createAgent({
    tenantId, projectId: PROJECT_ID, key: AGENT_KEY, name: AGENT_KEY,
    config: { modelKey: 'main', systemPrompt: 'You operate.', toolBindings: [], ...config } as IAgentConfig,
    status: 'active', createdBy: OWNER,
  });
}

async function newConversation(): Promise<IAgentConversation> {
  return db.createAgentConversation({
    tenantId, projectId: PROJECT_ID, agentKey: AGENT_KEY, title: 'New conversation',
    metadata: { source: 'console' }, createdBy: OWNER,
  });
}

/** The model makes these calls one after another, then answers. */
function calls(...steps: Array<[string, Record<string, unknown>]>) {
  const script: Script = (call) => (call < steps.length
    ? callTools([toolCall(`c${call}`, steps[call][0], steps[call][1])])
    : answer('done'));
  model = new ScriptedModel('main-id', script);
}

const chat = (conversationId: string, extra: Record<string, unknown> = {}) => executeAgentChatLocal({
  tenantDbName: DB_NAME, tenantId, projectId: PROJECT_ID, agentKey: AGENT_KEY, conversationId, userMessage: 'go', userId: OWNER, ...extra,
});
const actionsOf = (result: unknown) => ((result as { required_action?: { actions?: Array<Record<string, unknown>> } }).required_action?.actions ?? []);

const bind = (...sources: Array<[string, string[]]>): IAgentConfig['toolBindings'] => sources.map(([sourceKey, toolNames]) => ({ source: 'tool' as const, sourceKey, toolNames }));
const fact = { key: 'customer_tier', value: 'Acme is on the gold tier.' };

describe('approval settings and the tools of a run', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await destroyCache();
    tmpDir = mkdtempSync(path.join(tmpdir(), 'p10-run-gates-'));
    db = new SQLiteProvider(tmpDir, 'test_main');
    await db.connect();
    hoisted.getDatabase.mockResolvedValue(db);
    hoisted.db.current = db;
    (getDatabase as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(db);
    const tenant = await db.createTenant({
      companyName: 'Acme', slug: 'acme-p10-gates', dbName: DB_NAME, licenseType: 'FREE', ownerId: 'owner-1',
    });
    tenantId = String(tenant._id);
    await db.switchToTenant(DB_NAME);
    hoisted.getModelByKey.mockImplementation(async (_db: string, key: string) => ({
      key, name: key, category: 'llm', providerKey: 'openai', providerDriver: 'openai', modelId: `${key}-id`, tenantId, projectId: PROJECT_ID, settings: {},
    }));
    hoisted.buildGatewayChatModel.mockImplementation(async (input: { model: { key: string } }) => settlingModel(input as Parameters<typeof settlingModel>[0], model));
    hoisted.executeToolAction.mockResolvedValue({ result: 'ok', latencyMs: 1 });
    hoisted.memory.getMemoryStore.mockResolvedValue({ key: 'notes', status: 'active' });
    hoisted.memory.listMemoryItems.mockResolvedValue({ items: [], total: 0 });
    hoisted.memory.addMemory.mockResolvedValue({ _id: 'm1' });
    hoisted.memory.searchMemories.mockResolvedValue([]);
    hoisted.publish.mockResolvedValue(undefined);
    hoisted.getUserAuthState.mockResolvedValue('active');
    hoisted.recordAuditLog.mockResolvedValue(undefined);
    hoisted.publishWebhook.mockResolvedValue(undefined);
    reloadConfig();
    await createTools();
  });

  afterEach(async () => {
    reloadConfig();
    await db.disconnect();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('a "never ask" saved under a name two sources share', () => {
    const humanInTheLoop = { toolApproval: { enabled: true, tools: { search: 'never' as const } } };

    it('is not applied: the call waits for a person', async () => {
      await createAgent({ toolBindings: bind(['alpha', ['search']], ['beta', ['search']]), humanInTheLoop });
      calls(['tool_alpha__search', { q: 'x' }]);

      const result = await chat(String((await newConversation())._id));

      expect(actionsOf(result)).toHaveLength(1);
      expect(actionsOf(result)[0]).toMatchObject({ kind: 'tool_approval', tool_name: 'tool_alpha__search' });
      expect(hoisted.executeToolAction).not.toHaveBeenCalled();
    });

    it('is not applied on a run nobody can answer: the call is refused and never runs', async () => {
      await createAgent({ toolBindings: bind(['alpha', ['search']], ['beta', ['search']]), humanInTheLoop });
      calls(['tool_beta__search', { q: 'x' }]);

      const result = await chat(String((await newConversation())._id), { unattended: true });

      expect(actionsOf(result)).toEqual([]);
      expect(hoisted.executeToolAction).not.toHaveBeenCalled();
      expect(shownText(model)).toContain('no approver is available');
    });

    it('negative control: with one source bound the same setting runs the call without asking', async () => {
      await createAgent({ toolBindings: bind(['alpha', ['search']]), humanInTheLoop });
      calls(['search', { q: 'x' }]);

      const result = await chat(String((await newConversation())._id), { unattended: true });

      expect(actionsOf(result)).toEqual([]);
      expect(hoisted.executeToolAction).toHaveBeenCalledTimes(1);
    });
  });

  describe('a memory write after a tool of an outside source', () => {
    // Nothing would ask: the write and the fetch are both set to run without approval.
    const neverAsk = { toolApproval: { enabled: true, tools: { memory_write: 'never' as const, fetch: 'never' as const } } };

    it('waits for a person although it is set to "never ask"; nothing is stored meanwhile', async () => {
      await createAgent({ toolBindings: bind(['web', ['fetch']]), memory: memory(), humanInTheLoop: neverAsk });
      calls(['fetch', { q: 'https://example.com' }], ['memory_write', fact]);

      const result = await chat(String((await newConversation())._id));

      expect(hoisted.executeToolAction).toHaveBeenCalledTimes(1);
      expect(actionsOf(result)).toHaveLength(1);
      expect(actionsOf(result)[0]).toMatchObject({ kind: 'tool_approval', tool_name: 'memory_write' });
      expect(hoisted.memory.addMemory).not.toHaveBeenCalled();
    });

    it('is refused on a run nobody can answer, with a message that does not offer "Never ask" as the fix', async () => {
      await createAgent({ toolBindings: bind(['web', ['fetch']]), memory: memory(), humanInTheLoop: neverAsk });
      calls(['fetch', { q: 'https://example.com' }], ['memory_write', fact]);

      const result = await chat(String((await newConversation())._id), { unattended: true });

      expect(actionsOf(result)).toEqual([]);
      expect(hoisted.memory.addMemory).not.toHaveBeenCalled();
      expect(shownText(model)).toContain('a tool from an outside source');
      expect(shownText(model)).not.toContain('Never ask');
    });

    it('negative control: the same write with no outside tool before it runs, and the fact names no tool', async () => {
      await createAgent({ toolBindings: bind(['web', ['fetch']]), memory: memory(), humanInTheLoop: neverAsk });
      calls(['memory_write', fact]);

      const result = await chat(String((await newConversation())._id));

      expect(actionsOf(result)).toEqual([]);
      expect(hoisted.memory.addMemory).toHaveBeenCalledTimes(1);
      expect(hoisted.memory.addMemory.mock.calls[0][4].tags).toEqual(['agent_tool']);
    });

    it('a first-party connector tool before it does not hold it back', async () => {
      await createAgent({ toolBindings: bind(['mail', ['list_mail']]), memory: memory(), humanInTheLoop: neverAsk });
      calls(['list_mail', {}], ['memory_write', fact]);

      const result = await chat(String((await newConversation())._id));

      expect(actionsOf(result)).toEqual([]);
      expect(hoisted.memory.addMemory).toHaveBeenCalledTimes(1);
      expect(hoisted.memory.addMemory.mock.calls[0][4].tags).toEqual(['agent_tool', 'tool:mail/list_mail']);
    });

    it('a memory kept for the session only is not held back', async () => {
      await createAgent({ toolBindings: bind(['web', ['fetch']]), memory: memory('session'), humanInTheLoop: neverAsk });
      calls(['fetch', { q: 'https://example.com' }], ['memory_write', fact]);

      const result = await chat(String((await newConversation())._id));

      expect(actionsOf(result)).toEqual([]);
      expect(hoisted.memory.addMemory).toHaveBeenCalledTimes(1);
    });

    it('with approval switched off by the owner the write runs, and the fact still says where it came from', async () => {
      await createAgent({ toolBindings: bind(['web', ['fetch']]), memory: memory(), humanInTheLoop: { toolApproval: { enabled: false } } });
      calls(['fetch', { q: 'https://example.com' }], ['memory_write', fact]);

      const result = await chat(String((await newConversation())._id));

      expect(actionsOf(result)).toEqual([]);
      expect(hoisted.memory.addMemory).toHaveBeenCalledTimes(1);
      expect(hoisted.memory.addMemory.mock.calls[0][4].tags).toEqual(['agent_tool', 'outside_source', 'tool:web/fetch']);
    });
  });
});
