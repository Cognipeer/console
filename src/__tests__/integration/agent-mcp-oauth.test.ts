/**
 * "Connect your account", end to end: an agent turn in front of a person calls a remote MCP server that uses each
 * person's own OAuth account, and the person has not connected theirs.
 *
 * The client-tools harness (a REAL SQLite provider, the REAL agent-sdk loop driven by a scripted chat model, the
 * playground path and the resolve service) with a real MCP server record and a local mock OAuth MCP server
 * (helpers/mockOAuthMcp.ts). What is checked: the turn pauses as an `mcp_oauth` action that names the server; only
 * the person whose account it is can say "connected", and only once they are; connected, the SAME call runs again
 * with their token and the turn goes on; given up or timed out, the model reads that the tool did not run.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK = 'false';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  getModelByKey: vi.fn(),
  buildGatewayChatModel: vi.fn(),
  publish: vi.fn(),
  getUserAuthState: vi.fn(),
  recordAuditLog: vi.fn(),
  publishWebhook: vi.fn(),
  sendEmail: vi.fn(),
  db: { current: null as unknown },
}));

vi.mock('@/lib/services/users/userAuthState', () => ({ getUserAuthState: hoisted.getUserAuthState }));
vi.mock('@/lib/core/queue', () => ({ getQueue: vi.fn(async () => ({ publish: hoisted.publish })) }));
vi.mock('@/lib/services/audit/auditService', () => ({ recordAuditLog: hoisted.recordAuditLog }));
vi.mock('@/lib/services/webhooks/webhookService', () => ({ publishWebhookEvent: hoisted.publishWebhook }));
vi.mock('@/lib/services/models/modelService', () => ({ getModelByKey: hoisted.getModelByKey }));
vi.mock('@/lib/services/agents/gatewayChatModel', () => ({ buildGatewayChatModel: hoisted.buildGatewayChatModel, isDynamicModel: () => false }));
vi.mock('@/lib/email/mailer', () => ({ sendEmail: hoisted.sendEmail }));
vi.mock('@/lib/services/agents/agentSandboxTools', () => ({
  buildAgentSandboxTools: vi.fn(async () => ({ tools: [], definitions: [], cleanup: async () => undefined, collectOutputs: async () => ({ attachments: [], warnings: [] }) })),
  destroyConversationSandbox: vi.fn(),
  resolveSandboxAvailability: vi.fn(),
}));
vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    runWithTenantScope: async (_tenantDbName: string, fn: (db: unknown) => unknown) => fn(hoisted.db.current),
  };
});

import { getDatabase } from '@/lib/database';
import type { IAgentConversation } from '@/lib/database';
import { SQLiteProvider } from '@/lib/database/sqlite.provider';
import { reloadConfig } from '@/lib/core/config';
import { executePlaygroundChatLocal } from '@/lib/services/agents/agentService';
import { resolveAgentPendingAction, sweepExpiredPendingActions, type ResolveActor } from '@/lib/services/agents/agentActionResolution';
import { runAgentJobLocal } from '@/lib/services/agents/agentRunService';
import { MCP_OAUTH_NOT_CONNECTED_MESSAGE, MCP_OAUTH_TIMED_OUT_MESSAGE } from '@/lib/services/agents/agentMcpOAuth';
import { sealAuthConfig } from '@/lib/services/mcp/secretVault';
import { DEFAULT_ACCOUNT_KEY, clientFingerprintOf, newClientRevision } from '@/lib/services/oauth';
import { sealAppSecret, sealCredential } from '@/lib/services/oauth/seal';
import { readConversation } from '../helpers/conversationMessages';
import { MOCK_CLIENT_ID,MOCK_CLIENT_SECRET, startMockOAuthMcp, type MockOAuthMcp } from '../helpers/mockOAuthMcp';

const DB_NAME = 'tenant_mcp_oauth_turn';
const PROJECT_ID = 'proj-1';
const AGENT_KEY = 'sales-agent';
const OWNER = 'user-1';
const OTHER = 'user-2';

type Reply = Record<string, unknown>;
const toolCall = (id: string, name: string, args: Record<string, unknown>) => ({
  id, type: 'function', function: { name, arguments: JSON.stringify(args) },
});

class ScriptedModel {
  readonly modelName = 'scripted-model';
  seen: Array<Array<{ role: string; content: unknown }>> = [];
  constructor(private readonly script: (call: number, messages: Array<{ role: string; content: unknown }>) => Reply) {}
  bindTools() {
    return this;
  }
  async invoke(messages: Array<{ role: string; content: unknown }>): Promise<Reply> {
    const reply = this.script(this.seen.length, messages);
    this.seen.push(messages);
    return reply;
  }
}

/** Queries the CRM once, then answers with what the tool said. */
const crmScript = () => (call: number, messages: Array<{ role: string; content: unknown }>): Reply => {
  if (call === 0) return { role: 'assistant', content: '', tool_calls: [toolCall('c1', 'soql_query', { q: 'SELECT Id FROM Opportunity' })] };
  const toolMessage = [...messages].reverse().find((m) => m.role === 'tool');
  return { role: 'assistant', content: `CRM says: ${String(toolMessage?.content ?? '')}` };
};

let db: SQLiteProvider;
let tmpDir: string;
let tenantId: string;
let mock: MockOAuthMcp;
let serverId: string;
let agentId: string;
let appId: string;
let appClientRevision: string;

function scriptModel(): ScriptedModel {
  const model = new ScriptedModel(crmScript());
  hoisted.buildGatewayChatModel.mockResolvedValue(model);
  return model;
}

async function setUp() {
  // The workspace OAuth app the server signs in with (Settings → OAuth apps).
  const clientRevision = newClientRevision();
  const endpoints = { issuer: mock.baseUrl, authorization: mock.authorizeUrl, token: mock.tokenUrl };
  const app = await db.createOAuthApp({
    tenantId,
    key: 'crm',
    name: 'CRM app',
    provider: 'generic',
    registration: 'manual',
    status: 'active',
    endpoints,
    grants: ['authorization_code'],
    clientId: MOCK_CLIENT_ID,
    clientAuth: 'client_secret_post',
    sealedSecret: sealAppSecret({ tenantId, key: 'crm', clientRevision }, { clientSecret: MOCK_CLIENT_SECRET }),
    pkce: true,
    allowedScopes: ['mcp_api', 'refresh_token'],
    allowedHosts: [new URL(mock.baseUrl).hostname],
    usage: { consumers: ['mcp'], projects: 'all' },
    clientFingerprint: clientFingerprintOf({ provider: 'generic', endpoints, clientId: MOCK_CLIENT_ID }),
    clientRevision,
    revision: 'app-revision-1',
    createdBy: OWNER,
  });
  appId = String(app!._id);
  appClientRevision = clientRevision;
  const server = await db.createMcpServer({
    tenantId,
    projectId: PROJECT_ID,
    key: 'crm',
    name: 'CRM',
    sourceType: 'remote',
    remoteConfig: { url: mock.mcpUrl, transport: 'streamable-http' },
    tools: [{ name: 'soql_query', description: 'Run a query', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }],
    upstreamAuth: sealAuthConfig({
      type: 'oauth2',
      oauth: { grant: 'authorization_code', appId, scopes: ['mcp_api', 'refresh_token'], connectionMode: 'user' },
    }),
    status: 'active',
    endpointSlug: 'crm',
    createdBy: OWNER,
  } as never);
  serverId = String(server._id);
  const agent = await db.createAgent({
    tenantId, projectId: PROJECT_ID, key: AGENT_KEY, name: 'Sales agent',
    config: agentConfig(),
    status: 'active', createdBy: OWNER,
  } as never);
  agentId = String(agent._id);
}

/** Tool approval off unless a test asks for it: the sign-in is the only pause. */
function agentConfig(humanInTheLoop: Record<string, unknown> = { toolApproval: { enabled: true, defaultPolicy: 'never' } }) {
  return { modelKey: 'gpt-4o', toolBindings: [{ source: 'mcp', sourceKey: 'crm', toolNames: ['soql_query'] }], humanInTheLoop };
}

/** The person signs in: what the callback stores for their own connection of the server's app. */
async function connect(userId: string): Promise<string> {
  const accessToken = `person-token-${userId}-${Math.random().toString(36).slice(2)}`;
  mock.accessTokens.add(accessToken);
  const key = {
    tenantId, appId, ownerType: 'user' as const, ownerId: userId, accountKey: DEFAULT_ACCOUNT_KEY, clientRevision: appClientRevision,
  };
  await db.putOAuthConnectionIfUnchanged({
    ...key, status: 'active', grant: 'authorization_code',
    credential: sealCredential(key, { accessToken, tokenType: 'Bearer' }), scopes: ['mcp_api', 'refresh_token'],
    expiresAt: new Date(Date.now() + 60 * 60_000), expirySource: 'expires_in',
    connectedAt: new Date(), connectedBy: userId, revision: `sign-in-${userId}`,
  }, null);
  return accessToken;
}

async function newConversation(): Promise<IAgentConversation> {
  return db.createAgentConversation({
    tenantId, projectId: PROJECT_ID, agentKey: AGENT_KEY, title: 'New conversation', createdBy: OWNER,
  });
}

function chat(conversationId: string, userMessage: string) {
  return executePlaygroundChatLocal({
    tenantDbName: DB_NAME, tenantId, projectId: PROJECT_ID, agentKey: AGENT_KEY,
    conversationId, userMessage, runtimeContext: { userId: OWNER, source: 'playground' },
  });
}

const allowAll = async () => ({ allowed: true as const });

function resolve(conversationId: string, actionId: string, body: Record<string, unknown>, actor: ResolveActor = { userId: OWNER, channel: 'dashboard' }) {
  return resolveAgentPendingAction({
    tenantDbName: DB_NAME, tenantId, projectId: PROJECT_ID, conversationId, actionId, body,
    actor, authorize: allowAll, mode: 'sync',
  });
}

beforeAll(async () => {
  mock = await startMockOAuthMcp();
});
afterAll(async () => {
  await mock.close();
});

beforeEach(async () => {
  vi.clearAllMocks();
  mock.reset();
  tmpDir = mkdtempSync(path.join(tmpdir(), 'agent-mcp-oauth-'));
  db = new SQLiteProvider(tmpDir, 'test_main');
  await db.connect();
  hoisted.getDatabase.mockResolvedValue(db);
  hoisted.db.current = db;
  (getDatabase as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  const tenant = await db.createTenant({
    companyName: 'Acme', slug: 'acme-mcp-oauth', dbName: DB_NAME, licenseType: 'FREE', ownerId: 'owner-1',
  });
  tenantId = String(tenant._id);
  await db.switchToTenant(DB_NAME);
  hoisted.getModelByKey.mockResolvedValue({
    key: 'gpt-4o', name: 'GPT-4o', category: 'llm', providerKey: 'openai', providerDriver: 'openai',
    modelId: 'gpt-4o', tenantId, projectId: PROJECT_ID, settings: {},
  });
  hoisted.publish.mockResolvedValue(undefined);
  hoisted.getUserAuthState.mockResolvedValue('active');
  hoisted.recordAuditLog.mockResolvedValue(undefined);
  hoisted.publishWebhook.mockResolvedValue(undefined);
  hoisted.sendEmail.mockResolvedValue(true);
  process.env.AGENT_BACKGROUND_MAX_DURATION_MS = '10000';
  process.env.AGENT_RUN_HEARTBEAT_INTERVAL_MS = '1000';
  reloadConfig();
  await setUp();
});

afterEach(async () => {
  delete process.env.AGENT_BACKGROUND_MAX_DURATION_MS;
  delete process.env.AGENT_RUN_HEARTBEAT_INTERVAL_MS;
  reloadConfig();
  await db.disconnect();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('an MCP call that needs the person\'s own account', () => {
  it('pauses the turn as an mcp_oauth action naming the server, until the sign-in times out', async () => {
    scriptModel();
    const id = String((await newConversation())._id);

    const result = await chat(id, 'how many open deals?');

    expect(result.stopReason).toBe('paused');
    expect(result.stopDetail).toBe('waiting for the person to connect their account');
    expect(result.pendingActions).toEqual([expect.objectContaining({
      kind: 'mcp_oauth',
      toolName: 'soql_query',
      args: { serverId, serverKey: 'crm', serverName: 'CRM', reason: 'not_connected' },
      status: 'pending',
    })]);
    const [action] = await db.listAgentPendingActions(id, { status: 'pending' });
    // MCP_OAUTH_AUTHORIZE_TIMEOUT_SECONDS (default 15 minutes), not the approvals' day.
    expect(new Date(action.expiresAt!).getTime() - new Date(action.requestedAt).getTime()).toBe(900_000);
    expect((await db.findAgentConversationById(id))!.runtimeStatus).toBe('requires_action');
    // Nothing reached the MCP server without a token, and nobody was e-mailed: the card asks.
    expect(mock.mcpAuthorizations).toEqual([]);
    expect(hoisted.sendEmail).not.toHaveBeenCalled();
  });

  it('runs the SAME call again with the person\'s token once they connected, and the turn goes on', async () => {
    const model = scriptModel();
    const id = String((await newConversation())._id);
    const paused = await chat(id, 'how many open deals?');
    const actionId = paused.pendingActions![0].id;

    // Saying "connected" before connecting is refused, and leaves the request open.
    const early = await resolve(id, actionId, { connected: true });
    expect(early).toMatchObject({ kind: 'invalid', message: expect.stringMatching(/not connected to this MCP server yet/) });
    expect((await db.findAgentPendingActionById(actionId))?.status).toBe('pending');

    const token = await connect(OWNER);
    const outcome = await resolve(id, actionId, { connected: true });

    expect(outcome.kind).toBe('resumed');
    if (outcome.kind !== 'resumed') return;
    expect(mock.mcpAuthorizations.at(-1)).toBe(`Bearer ${token}`);
    expect(String(model.seen.at(-1)!.find((m) => m.role === 'tool')?.content)).toBe('ran soql_query');
    expect(outcome.result.content).toBe('CRM says: ran soql_query');
    const stored = await readConversation(db, id);
    expect(stored.runtimeStatus).toBe('idle');
    expect(stored.messages[1].pendingActions?.[0]).toMatchObject({ kind: 'mcp_oauth', status: 'resolved', resolution: { connected: true } });
    const resolved = (await db.listAgentSessionEvents(id)).find((e) => e.type === 'action.resolved')!.data;
    expect(resolved).toMatchObject({ kind: 'mcp_oauth', ok: true });
    const audit = hoisted.recordAuditLog.mock.calls.map((call) => call[1]).find((entry) => entry.event === 'agent.mcp_oauth.resolve');
    expect(audit).toBeTruthy();
    expect(JSON.stringify(audit)).not.toContain(token);
  });

  it('lets only the person whose account it is say "connected"', async () => {
    scriptModel();
    const id = String((await newConversation())._id);
    const paused = await chat(id, 'how many open deals?');
    await connect(OTHER);
    const other = await resolve(id, paused.pendingActions![0].id, { connected: true }, { userId: OTHER, channel: 'dashboard' });
    expect(other).toMatchObject({ kind: 'forbidden', message: expect.stringMatching(/Only the person whose account is needed/) });
    expect((await db.findAgentPendingActionById(paused.pendingActions![0].id))?.status).toBe('pending');
  });

  it('hands the model "the tool did not run" when the person gives it up', async () => {
    const model = scriptModel();
    const id = String((await newConversation())._id);
    const paused = await chat(id, 'how many open deals?');

    const outcome = await resolve(id, paused.pendingActions![0].id, { cancelled: true });

    expect(outcome.kind).toBe('resumed');
    expect(String(model.seen.at(-1)!.find((m) => m.role === 'tool')?.content)).toBe(`Error executing tool: ${MCP_OAUTH_NOT_CONNECTED_MESSAGE}`);
    expect(mock.mcpAuthorizations).toEqual([]);
    const stored = await readConversation(db, id);
    expect(stored.messages[2].steps?.find((step) => step.name === 'soql_query')).toMatchObject({ status: 'error' });
  });

  it('hands the model "not in time" when nobody finished the sign-in, whatever onTimeout says about approvals', async () => {
    const model = scriptModel();
    expect(await db.updateAgent(agentId, {
      config: agentConfig({ toolApproval: { enabled: true, defaultPolicy: 'never' }, onTimeout: 'cancel' }),
    } as never)).toBeTruthy();
    const id = String((await newConversation())._id);
    const paused = await chat(id, 'how many open deals?');
    const actionId = paused.pendingActions![0].id;
    await db.updateAgentPendingAction(actionId, { expiresAt: new Date(Date.now() - 1000) });

    const swept = await sweepExpiredPendingActions(db, DB_NAME, new Date());
    expect(swept).toMatchObject({ expired: 0, denied: 1, continued: 1 });
    expect(await db.findAgentPendingActionById(actionId)).toMatchObject({
      status: 'resolved', resolvedBy: 'system:timeout', resolution: { connected: false, timedOut: true },
    });
    const [, , payload] = hoisted.publish.mock.calls.find((call) => call[1] === 'resume')!;
    await runAgentJobLocal({ runId: (payload as { runId: string }).runId, tenantId, tenantDbName: DB_NAME });
    expect(String(model.seen.at(-1)!.find((m) => m.role === 'tool')?.content)).toBe(`Error executing tool: ${MCP_OAUTH_TIMED_OUT_MESSAGE}`);
    expect((await db.listAgentSessionEvents(id)).find((e) => e.type === 'action.resolved')?.data).toMatchObject({ kind: 'mcp_oauth', ok: false, timedOut: true });
  });

  it('does not pause a person who is connected: the call simply runs with their token', async () => {
    const model = scriptModel();
    const token = await connect(OWNER);
    const id = String((await newConversation())._id);
    const result = await chat(id, 'how many open deals?');
    expect(result.stopReason).not.toBe('paused');
    expect(result.content).toBe('CRM says: ran soql_query');
    expect(mock.mcpAuthorizations.at(-1)).toBe(`Bearer ${token}`);
    expect(model.seen).toHaveLength(2);
  });

  it('asks for the tool approval first, then the sign-in, and does not ask for the approval again once connected', async () => {
    const model = scriptModel();
    expect(await db.updateAgent(agentId, { config: agentConfig({ toolApproval: { enabled: true, defaultPolicy: 'always' } }) } as never)).toBeTruthy();
    const id = String((await newConversation())._id);
    const paused = await chat(id, 'how many open deals?');
    expect(paused.pendingActions).toEqual([expect.objectContaining({ kind: 'tool_approval', toolName: 'soql_query' })]);

    const approved = await resolve(id, paused.pendingActions![0].id, { decision: 'allow' });
    expect(approved.kind).toBe('resumed');
    const [signIn] = await db.listAgentPendingActions(id, { status: 'pending' });
    expect(signIn).toMatchObject({ kind: 'mcp_oauth', toolName: 'soql_query' });

    const token = await connect(OWNER);
    const outcome = await resolve(id, String(signIn._id), { connected: true });
    expect(outcome.kind).toBe('resumed');
    if (outcome.kind !== 'resumed') return;
    expect(outcome.result.content).toBe('CRM says: ran soql_query');
    expect(await db.listAgentPendingActions(id, { status: 'pending' })).toEqual([]);
    expect(mock.mcpAuthorizations.at(-1)).toBe(`Bearer ${token}`);
    expect(String(model.seen.at(-1)!.find((m) => m.role === 'tool')?.content)).toBe('ran soql_query');
  });
});
