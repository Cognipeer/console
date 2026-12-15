/**
 * `session` on the Runs and Responses APIs: the scope of the session a call opens (`scope`, `key`) and what its message
 * does when that session is busy (`when_busy`). A client that relies on the 409 keeps it: without `when_busy` a busy
 * conversation answers 409 exactly as before. Asked to wait, the message waits (202) when the agent lets it; the agent's
 * setting is the ceiling. A call picks `conversation` or the agent's own scope; another shared scope needs the agent's
 * permission, and a workspace without the rooms feature answers 400 instead of a quiet single conversation.
 *
 * The run engine and the rooms module are stood in for; the option parsing and the busy table are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getAgentByKey: vi.fn(),
  getConversationById: vi.fn(),
  startAgentRun: vi.fn(),
  lookupIdempotentAgentRun: vi.fn(),
  resolveAgentRunLimits: vi.fn(),
  listAgentRuns: vi.fn(),
  requireApiTokenFromHeader: vi.fn(),
  getDatabase: vi.fn(),
  prepareInvocationSession: vi.fn(),
}));

vi.mock('@/lib/database', () => ({
  getDatabase: hoisted.getDatabase,
  runWithTenantScope: async (_tenantDbName: string, fn: (db: unknown) => unknown) => fn(await hoisted.getDatabase()),
}));
vi.mock('@/lib/core/lifecycle', () => ({ isShuttingDown: vi.fn().mockReturnValue(false) }));
vi.mock('@/lib/services/apiTokenAuth', () => {
  class ApiTokenAuthError extends Error {
    status: number;
    constructor(message: string, status = 401) {
      super(message);
      this.status = status;
    }
  }
  return { ApiTokenAuthError, requireApiTokenFromHeader: hoisted.requireApiTokenFromHeader };
});
vi.mock('@/lib/services/agents/agentService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/agents/agentService')>()),
  getAgentByKey: hoisted.getAgentByKey,
  getConversationById: hoisted.getConversationById,
}));
vi.mock('@/lib/services/agents/agentRunService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/agents/agentRunService')>()),
  startAgentRun: hoisted.startAgentRun,
  lookupIdempotentAgentRun: hoisted.lookupIdempotentAgentRun,
  resolveAgentRunLimits: hoisted.resolveAgentRunLimits,
  listAgentRuns: hoisted.listAgentRuns,
}));
vi.mock('@/server/api/plugins/agent-invocation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/api/plugins/agent-invocation')>()),
  prepareInvocationSession: hoisted.prepareInvocationSession,
}));

import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import { createMockDb } from '../helpers/db.mock';
import { clientAgentRunsApiPlugin } from '@/server/api/plugins/client-agent-runs';
import { clientAgentsApiPlugin } from '@/server/api/plugins/client-agents';
import { busyAnswerFor, parseApiSessionOption } from '@/server/api/plugins/agent-session-option';
import { registerAgentRoomsHost, type AgentRoomsHost } from '@/enterprise/agent-rooms';

const AUTH_CTX = {
  token: 'tok_abc',
  tokenRecord: { _id: 'tok-1', userId: 'user-1' },
  tenant: { licenseType: 'ENTERPRISE' },
  tenantId: 'tenant-1',
  tenantSlug: 'acme',
  tenantDbName: 'tenant_acme',
  projectId: 'proj-1',
  user: { _id: 'user-1', role: 'owner', tenantId: 'tenant-1' },
};
/** A single conversation the token's owner started (no room). */
const PLAIN = { _id: 'conv-1', tenantId: 'tenant-1', projectId: 'proj-1', agentKey: 'support-agent', createdBy: 'user-1', metadata: {}, messages: [] };
const ROOM = { _id: 'room-1', tenantId: 'tenant-1', projectId: 'proj-1', agentKey: 'support-agent', createdBy: 'user-1', scopeKind: 'workspace', metadata: {}, messages: [] };
const RUN = { _id: 'run-1', status: 'queued', mode: 'async', conversationId: 'conv-new', agentKey: 'support-agent', tenantId: 'tenant-1', projectId: 'proj-1' };

const queueBusyMessage = vi.fn();
const busyMode = vi.fn();
const apiScopeRefusal = vi.fn();
const joinRoom = vi.fn();

function host(): AgentRoomsHost {
  return {
    queueBusyMessage,
    busyMode,
    apiScopeRefusal,
    joinRoom,
    letsIn: vi.fn(async () => true),
    isActive: vi.fn(async () => true),
  } as unknown as AgentRoomsHost;
}

let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;

beforeEach(async () => {
  vi.clearAllMocks();
  hoisted.getDatabase.mockResolvedValue(createMockDb());
  hoisted.requireApiTokenFromHeader.mockResolvedValue(AUTH_CTX);
  hoisted.getAgentByKey.mockResolvedValue({
    _id: 'agent-1', tenantId: 'tenant-1', projectId: 'proj-1', key: 'support-agent', name: 'Support', status: 'active',
    config: { modelKey: 'gpt-4o', busy: { mode: 'steer' }, session: { scope: 'workspace' }, attachments: { enabled: true, bucketKey: 'files' } },
    createdBy: 'user-1',
  });
  hoisted.getConversationById.mockImplementation(async (_db: string, id: string) => (id === 'room-1' ? ROOM : id === 'conv-1' ? PLAIN : null));
  hoisted.resolveAgentRunLimits.mockResolvedValue({ syncWaitMs: 60_000, maxDurationMs: 1_800_000, maxActivePerTenant: 10, maxActivePerProject: 0 });
  hoisted.lookupIdempotentAgentRun.mockResolvedValue({ kind: 'none' });
  hoisted.startAgentRun.mockResolvedValue({ kind: 'conflict' });
  hoisted.listAgentRuns.mockResolvedValue([{ _id: 'run-busy', status: 'running' }]);
  hoisted.prepareInvocationSession.mockImplementation(async (_ctx: unknown, input: { conversation: { _id: string } | null }) => ({
    conversationId: input.conversation ? String(input.conversation._id) : 'conv-new',
    conversation: input.conversation,
    created: !input.conversation,
    attachments: [],
    namedAttachments: [],
  }));
  queueBusyMessage.mockResolvedValue({ id: 'in-1', mode: 'steer', body: { object: 'session.input', id: 'in-1', mode: 'steer' } });
  busyMode.mockResolvedValue('steer');
  apiScopeRefusal.mockResolvedValue(null);
  joinRoom.mockResolvedValue(null);
  registerAgentRoomsHost(host());
  app = await createFastifyApiTestApp(async (instance) => {
    await instance.register(clientAgentRunsApiPlugin);
    await instance.register(clientAgentsApiPlugin);
  });
});

afterEach(async () => {
  registerAgentRoomsHost(null);
  await app.close();
});

const runs = (payload: Record<string, unknown>) => app.inject({
  method: 'POST',
  url: '/api/client/v1/agents/support-agent/runs',
  headers: { authorization: 'Bearer tok_abc', 'content-type': 'application/json' },
  payload,
});

const responses = (payload: Record<string, unknown>) => app.inject({
  method: 'POST',
  url: '/api/client/v1/agents/responses',
  headers: { authorization: 'Bearer tok_abc', 'content-type': 'application/json' },
  payload: { model: 'support-agent', ...payload },
});

type ErrorBody = { error: { code: string; type?: string; param?: string; details?: Record<string, unknown> } };

describe('the session option', () => {
  it('reads scope, key and when_busy, and refuses what it cannot be', () => {
    expect(parseApiSessionOption(undefined, { sessionNamed: false })).toEqual({ ok: true, option: {} });
    expect(parseApiSessionOption({ scope: 'key', key: ' release-42 ', when_busy: 'queue' }, { sessionNamed: false }))
      .toEqual({ ok: true, option: { scope: 'key', key: 'release-42', whenBusy: 'queue' } });
    const refused = (value: unknown, sessionNamed = false) => {
      const parsed = parseApiSessionOption(value, { sessionNamed });
      return parsed.ok ? null : parsed.failure.param;
    };
    expect(refused('steer')).toBe('session');
    expect(refused({ scope: 'trigger' })).toBe('session.scope');
    expect(refused({ scope: 'key' })).toBe('session.key');
    expect(refused({ key: 'x' })).toBe('session.key');
    expect(refused({ scope: 'workspace', key: 'x' })).toBe('session.key');
    expect(refused({ scope: 'key', key: 'x'.repeat(201) })).toBe('session.key');
    expect(refused({ when_busy: 'later' })).toBe('session.when_busy');
    expect(refused({ whenBusy: 'steer' })).toBe('session.whenBusy');
    // A call that continues a session it names cannot choose another one; when_busy still applies.
    expect(refused({ scope: 'conversation' }, true)).toBe('session.scope');
    expect(parseApiSessionOption({ when_busy: 'steer' }, { sessionNamed: true }).ok).toBe(true);
  });

  it('answers a busy session by when_busy, with the agent setting as the ceiling', () => {
    // absent: a single conversation refuses (409 as before); a room follows its agent where the API always let it (Runs)
    expect(busyAnswerFor(undefined, false, true, 'steer')).toEqual({ kind: 'refuse', byAgent: false });
    expect(busyAnswerFor(undefined, true, true, 'queue')).toEqual({ kind: 'queue' });
    expect(busyAnswerFor(undefined, true, false, 'steer')).toEqual({ kind: 'refuse', byAgent: false });
    // asked: waits when the agent lets it; queue never steers; agent = the agent's own mode
    expect(busyAnswerFor('steer', false, true, 'steer')).toEqual({ kind: 'queue' });
    expect(busyAnswerFor('steer', false, true, 'queue')).toEqual({ kind: 'queue' });
    expect(busyAnswerFor('queue', true, true, 'steer')).toEqual({ kind: 'queue', atMost: 'queue' });
    expect(busyAnswerFor('agent', false, false, 'queue')).toEqual({ kind: 'queue' });
    // the ceiling: an agent that takes nothing while it works refuses whatever is asked, and says so
    expect(busyAnswerFor('steer', false, true, 'off')).toEqual({ kind: 'refuse', byAgent: true });
    expect(busyAnswerFor('agent', true, true, 'off')).toEqual({ kind: 'refuse', byAgent: true });
    // reject: a 409, the agent is not asked
    expect(busyAnswerFor('reject', true, true, 'steer')).toEqual({ kind: 'refuse', byAgent: false });
  });
});

describe('runs: a message for a busy session', () => {
  it('without when_busy a busy single conversation answers 409, unchanged, and nothing waits', async () => {
    const res = await runs({ input: 'one more thing', session_id: 'conv-1' });
    expect(res.statusCode, res.body).toBe(409);
    const body = parseJsonBody<ErrorBody>(res.body);
    expect(body.error.code).toBe('agent_run_conflict');
    expect(body.error.details).toBeUndefined();
    expect(busyMode).not.toHaveBeenCalled();
    expect(queueBusyMessage).not.toHaveBeenCalled();
  });

  it('when_busy steer: the message waits (202, session.input) and the running turn may take it in', async () => {
    const res = await runs({ input: 'one more thing', session_id: 'conv-1', session: { when_busy: 'steer' } });
    expect(res.statusCode, res.body).toBe(202);
    expect(parseJsonBody<{ object: string }>(res.body).object).toBe('session.input');
    expect(queueBusyMessage).toHaveBeenCalledTimes(1);
    const message = queueBusyMessage.mock.calls[0][1];
    expect(message).toMatchObject({ text: 'one more thing', from: { kind: 'api', userId: 'user-1' } });
    expect(message.atMost).toBeUndefined();
  });

  it('when_busy queue: never steered into the running turn, even where the agent steers', async () => {
    queueBusyMessage.mockResolvedValue({ id: 'in-2', mode: 'queue', body: { object: 'session.input', id: 'in-2', mode: 'queue' } });
    const res = await runs({ input: 'later', session_id: 'conv-1', session: { when_busy: 'queue' } });
    expect(res.statusCode, res.body).toBe(202);
    expect(parseJsonBody<{ mode: string }>(res.body).mode).toBe('queue');
    expect(queueBusyMessage.mock.calls[0][1].atMost).toBe('queue');
  });

  it('the agent setting is the ceiling: an agent that takes nothing while it works answers 409 with details.when_busy off', async () => {
    busyMode.mockResolvedValue('off');
    const res = await runs({ input: 'one more thing', session_id: 'conv-1', session: { when_busy: 'steer' } });
    expect(res.statusCode, res.body).toBe(409);
    const body = parseJsonBody<ErrorBody>(res.body);
    expect(body.error.code).toBe('agent_run_conflict');
    expect(body.error.details).toEqual({ when_busy: 'off' });
    expect(queueBusyMessage).not.toHaveBeenCalled();
  });

  it('when_busy reject refuses a busy room that would take the message, without asking the agent', async () => {
    const res = await runs({ input: 'one more thing', session_id: 'room-1', session: { when_busy: 'reject' } });
    expect(res.statusCode, res.body).toBe(409);
    expect(busyMode).not.toHaveBeenCalled();
    expect(queueBusyMessage).not.toHaveBeenCalled();
  });

  it('a busy room without when_busy still follows its agent (202), as before', async () => {
    const res = await runs({ input: 'one more thing', session_id: 'room-1' });
    expect(res.statusCode, res.body).toBe(202);
    expect(busyMode).toHaveBeenCalledTimes(1);
  });

  it('a message with files cannot wait: 409 attachments_not_queued', async () => {
    hoisted.prepareInvocationSession.mockResolvedValue({ conversationId: 'conv-1', conversation: PLAIN, created: false, attachments: ['f1'], namedAttachments: ['a.txt'] });
    const res = await runs({
      session_id: 'conv-1',
      session: { when_busy: 'steer' },
      input: [{ role: 'user', content: [
        { type: 'input_text', text: 'see this' },
        { type: 'input_file', filename: 'a.txt', file_data: 'data:text/plain;base64,aGk=' },
      ] }],
    });
    expect(res.statusCode, res.body).toBe(409);
    expect(parseJsonBody<ErrorBody>(res.body).error.code).toBe('attachments_not_queued');
    expect(queueBusyMessage).not.toHaveBeenCalled();
  });

  it('stream + busy + when_busy: 202 JSON with the waiting message, no stream opened', async () => {
    const res = await runs({ input: 'one more thing', session_id: 'conv-1', stream: true, session: { when_busy: 'steer' } });
    expect(res.statusCode, res.body).toBe(202);
    expect(String(res.headers['content-type'])).toContain('application/json');
    expect(parseJsonBody<{ object: string }>(res.body).object).toBe('session.input');
    // (the run's own start found the session taken: no earlier read decides it)
    expect(hoisted.startAgentRun).toHaveBeenCalledTimes(1);
    expect(hoisted.listAgentRuns).not.toHaveBeenCalled();
  });

  it('stream + when_busy queue: a session another caller takes after it looked idle still answers 202 and queues', async () => {
    // The race: nothing active when anyone looks, the start itself conflicts (another caller took the session).
    hoisted.listAgentRuns.mockResolvedValue([]);
    queueBusyMessage.mockResolvedValue({ id: 'in-3', mode: 'queue', body: { object: 'session.input', id: 'in-3', mode: 'queue' } });
    const res = await runs({ input: 'later', session_id: 'conv-1', stream: true, session: { when_busy: 'queue' } });
    expect(res.statusCode, res.body).toBe(202);
    expect(String(res.headers['content-type'])).toContain('application/json');
    expect(res.body).not.toContain('agent_run_conflict');
    expect(parseJsonBody<{ object: string; mode: string }>(res.body)).toMatchObject({ object: 'session.input', mode: 'queue' });
    expect(queueBusyMessage).toHaveBeenCalledTimes(1);
    expect(queueBusyMessage.mock.calls[0][1]).toMatchObject({ text: 'later', atMost: 'queue' });
  });

  it('stream + when_busy on an idle session: the stream opens once the run has started, nothing waits', async () => {
    hoisted.startAgentRun.mockImplementation(async (input: { execution: { onStarted?: (run: unknown) => void } }) => {
      const run = { ...RUN, conversationId: 'conv-1', status: 'running', mode: 'inline' };
      input.execution.onStarted?.(run);
      return { kind: 'replay', run: { ...run, status: 'completed' } };
    });
    const res = await runs({ input: 'hi', session_id: 'conv-1', stream: true, session: { when_busy: 'queue' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(String(res.headers['content-type'])).toContain('text/event-stream');
    expect(res.body).toContain('response.created');
    expect(res.body).not.toContain('agent_run_conflict');
    expect(queueBusyMessage).not.toHaveBeenCalled();
  });

  it('stream + busy without when_busy: the stream opens and says 409 in band, as before', async () => {
    const res = await runs({ input: 'one more thing', session_id: 'conv-1', stream: true });
    expect(String(res.headers['content-type'])).toContain('text/event-stream');
    expect(res.body).toContain('agent_run_conflict');
    expect(hoisted.listAgentRuns).not.toHaveBeenCalled();
    expect(queueBusyMessage).not.toHaveBeenCalled();
  });

  it('without the rooms module (the community build) asking to wait still answers 409, details.when_busy off', async () => {
    registerAgentRoomsHost(null);
    const res = await runs({ input: 'one more thing', session_id: 'conv-1', session: { when_busy: 'steer' } });
    expect(res.statusCode, res.body).toBe(409);
    expect(parseJsonBody<ErrorBody>(res.body).error.details).toEqual({ when_busy: 'off' });
  });
});

describe('runs: the scope of a new session', () => {
  beforeEach(() => {
    hoisted.startAgentRun.mockResolvedValue({ kind: 'accepted', run: RUN });
  });

  it('a scope cannot go with session_id', async () => {
    const res = await runs({ input: 'hi', session_id: 'conv-1', session: { scope: 'conversation' } });
    expect(res.statusCode, res.body).toBe(400);
    expect(parseJsonBody<ErrorBody>(res.body).error).toMatchObject({ code: 'invalid_session', type: 'invalid_request_error' });
  });

  it('scope conversation opens a session of its own, whatever the agent shares', async () => {
    const res = await runs({ input: 'hi', session: { scope: 'conversation' } });
    expect(res.statusCode, res.body).toBe(202);
    expect(joinRoom).not.toHaveBeenCalled();
    expect(apiScopeRefusal).not.toHaveBeenCalled();
  });

  it('a key scope joins the room of the key the call names', async () => {
    joinRoom.mockResolvedValue({ conversation: { ...ROOM, _id: 'room-key', scopeKind: 'key' }, via: 'new' });
    const res = await runs({ input: 'hi', session: { scope: 'key', key: 'release-42' } });
    expect(res.statusCode, res.body).toBe(202);
    expect(apiScopeRefusal).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant-1', scope: 'key' }));
    expect(joinRoom).toHaveBeenCalledTimes(1);
    expect(joinRoom.mock.calls[0][1]).toMatchObject({
      overrides: [{ scope: 'key', key: 'release-42' }],
      entry: { kind: 'api', subjectUserId: 'user-1' },
    });
  });

  it('a shared scope the agent does not allow is refused (403), nothing joined', async () => {
    apiScopeRefusal.mockResolvedValue({ status: 403, code: 'session_scope_not_allowed', message: 'not allowed' });
    const res = await runs({ input: 'hi', session: { scope: 'user' } });
    expect(res.statusCode, res.body).toBe(403);
    expect(parseJsonBody<ErrorBody>(res.body).error).toMatchObject({ code: 'session_scope_not_allowed', type: 'permission_error' });
    expect(joinRoom).not.toHaveBeenCalled();
    expect(hoisted.startAgentRun).not.toHaveBeenCalled();
  });

  it('a shared scope without the rooms feature is a 400, not a quiet single conversation', async () => {
    registerAgentRoomsHost(null);
    const res = await runs({ input: 'hi', session: { scope: 'workspace' } });
    expect(res.statusCode, res.body).toBe(400);
    expect(parseJsonBody<ErrorBody>(res.body).error.code).toBe('session_scope_unavailable');
    expect(hoisted.startAgentRun).not.toHaveBeenCalled();
  });

  it('without a scope the call joins the room of the agent\'s own scope, as before', async () => {
    joinRoom.mockResolvedValue({ conversation: ROOM, via: 'scope' });
    const res = await runs({ input: 'hi' });
    expect(res.statusCode, res.body).toBe(202);
    expect(joinRoom).toHaveBeenCalledTimes(1);
    expect(joinRoom.mock.calls[0][1].overrides).toBeUndefined();
    expect(apiScopeRefusal).not.toHaveBeenCalled();
  });
});

describe('responses: the same session option', () => {
  it('without when_busy a busy session answers 409 in the OpenAI envelope, a room too', async () => {
    for (const sessionId of ['conv-1', 'room-1']) {
      const res = await responses({ input: 'one more thing', session_id: sessionId });
      expect(res.statusCode, res.body).toBe(409);
      expect(parseJsonBody<ErrorBody>(res.body).error.code).toBe('agent_run_conflict');
    }
    expect(busyMode).not.toHaveBeenCalled();
    expect(queueBusyMessage).not.toHaveBeenCalled();
  });

  it('when_busy steer: 202 with the waiting message', async () => {
    const res = await responses({ input: 'one more thing', session_id: 'conv-1', session: { when_busy: 'steer' } });
    expect(res.statusCode, res.body).toBe(202);
    expect(parseJsonBody<{ object: string }>(res.body).object).toBe('session.input');
  });

  it('stream + when_busy queue: a session another caller takes after it looked idle still answers 202 and queues', async () => {
    hoisted.listAgentRuns.mockResolvedValue([]);
    queueBusyMessage.mockResolvedValue({ id: 'in-4', mode: 'queue', body: { object: 'session.input', id: 'in-4', mode: 'queue' } });
    const res = await responses({ input: 'later', session_id: 'conv-1', stream: true, session: { when_busy: 'queue' } });
    expect(res.statusCode, res.body).toBe(202);
    expect(String(res.headers['content-type'])).toContain('application/json');
    expect(res.body).not.toContain('agent_run_conflict');
    expect(parseJsonBody<{ object: string; mode: string }>(res.body)).toMatchObject({ object: 'session.input', mode: 'queue' });
    expect(queueBusyMessage).toHaveBeenCalledTimes(1);
    expect(queueBusyMessage.mock.calls[0][1]).toMatchObject({ text: 'later', atMost: 'queue' });
  });

  it('stream + busy without when_busy: the stream opens and says 409 in band, as before', async () => {
    const res = await responses({ input: 'one more thing', session_id: 'conv-1', stream: true });
    expect(String(res.headers['content-type'])).toContain('text/event-stream');
    expect(res.body).toContain('agent_run_conflict');
    expect(queueBusyMessage).not.toHaveBeenCalled();
  });

  it('the agent ceiling answers 409 with details.when_busy off, in the OpenAI envelope', async () => {
    busyMode.mockResolvedValue('off');
    const res = await responses({ input: 'one more thing', session_id: 'conv-1', session: { when_busy: 'agent' } });
    expect(res.statusCode, res.body).toBe(409);
    const body = parseJsonBody<ErrorBody & { error: { param: unknown } }>(res.body);
    expect(body.error).toMatchObject({ code: 'agent_run_conflict', details: { when_busy: 'off' }, param: null });
  });

  it('joins a room only when the call asks for a shared scope', async () => {
    hoisted.startAgentRun.mockResolvedValue({ kind: 'detached', run: { ...RUN, conversationId: 'room-1', status: 'running' } });
    await responses({ input: 'hi' });
    expect(joinRoom).not.toHaveBeenCalled();
    joinRoom.mockResolvedValue({ conversation: ROOM, via: 'scope' });
    const res = await responses({ input: 'hi', session: { scope: 'workspace' } });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(joinRoom).toHaveBeenCalledTimes(1);
    expect(joinRoom.mock.calls[0][1].overrides).toEqual([{ scope: 'workspace' }]);
  });

  it('a scope cannot go with previous_response_id or session_id', async () => {
    const res = await responses({ input: 'hi', session_id: 'conv-1', session: { scope: 'workspace' } });
    expect(res.statusCode, res.body).toBe(400);
    expect(parseJsonBody<ErrorBody>(res.body).error).toMatchObject({ code: 'invalid_session', param: 'session.scope' });
  });

  it('a shared scope the agent does not allow: 403, the field named', async () => {
    apiScopeRefusal.mockResolvedValue({ status: 403, code: 'session_scope_not_allowed', message: 'not allowed' });
    const res = await responses({ input: 'hi', session: { scope: 'user' } });
    expect(res.statusCode, res.body).toBe(403);
    expect(parseJsonBody<ErrorBody>(res.body).error).toMatchObject({ code: 'session_scope_not_allowed', param: 'session.scope' });
    expect(joinRoom).not.toHaveBeenCalled();
  });
});
