/**
 * A message written into a busy room through the client API: it waits in the room's inbox (202), carries its
 * Idempotency-Key so a retry finds it, and a message with files is refused whole (409 attachments_not_queued) because
 * the inbox keeps text only. The run engine and the rooms module are stood in for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getAgentByKey: vi.fn(),
  getConversationById: vi.fn(),
  startAgentRun: vi.fn(),
  lookupIdempotentAgentRun: vi.fn(),
  resolveAgentRunLimits: vi.fn(),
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
}));
vi.mock('@/server/api/plugins/agent-invocation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/api/plugins/agent-invocation')>()),
  prepareInvocationSession: hoisted.prepareInvocationSession,
}));

import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import { createMockDb } from '../helpers/db.mock';
import { clientAgentRunsApiPlugin } from '@/server/api/plugins/client-agent-runs';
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
const ROOM = { _id: 'room-1', tenantId: 'tenant-1', projectId: 'proj-1', agentKey: 'support-agent', createdBy: 'user-1', scopeKind: 'workspace', metadata: {} };
const queueBusyMessage = vi.fn();

let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;

beforeEach(async () => {
  vi.clearAllMocks();
  hoisted.getDatabase.mockResolvedValue(createMockDb());
  hoisted.requireApiTokenFromHeader.mockResolvedValue(AUTH_CTX);
  hoisted.getAgentByKey.mockResolvedValue({
    _id: 'agent-1', tenantId: 'tenant-1', projectId: 'proj-1', key: 'support-agent', name: 'Support', status: 'active',
    config: { modelKey: 'gpt-4o', session: { whenBusy: 'queue' }, attachments: { enabled: true, bucketKey: 'files' } }, createdBy: 'user-1',
  });
  hoisted.getConversationById.mockResolvedValue(ROOM);
  hoisted.resolveAgentRunLimits.mockResolvedValue({ syncWaitMs: 60_000, maxDurationMs: 1_800_000, maxActivePerTenant: 10, maxActivePerProject: 0 });
  hoisted.lookupIdempotentAgentRun.mockResolvedValue({ kind: 'none' });
  hoisted.startAgentRun.mockResolvedValue({ kind: 'conflict' });
  hoisted.prepareInvocationSession.mockResolvedValue({ conversationId: 'room-1', conversation: ROOM, created: false, attachments: [], namedAttachments: [] });
  queueBusyMessage.mockResolvedValue({ id: 'in-1', mode: 'queue', body: { object: 'session.input', id: 'in-1' } });
  registerAgentRoomsHost({
    queueBusyMessage,
    // The room's agent queues (`session.whenBusy: queue`): the route asks before it queues.
    busyMode: vi.fn(async () => 'queue'),
    letsIn: vi.fn(async () => true),
    isActive: vi.fn(async () => true),
  } as unknown as AgentRoomsHost);
  app = await createFastifyApiTestApp(clientAgentRunsApiPlugin);
});

afterEach(async () => {
  registerAgentRoomsHost(null);
  await app.close();
});

const post = (payload: Record<string, unknown>, headers: Record<string, string> = {}) => app.inject({
  method: 'POST',
  url: '/api/client/v1/agents/support-agent/runs',
  headers: { authorization: 'Bearer tok_abc', 'content-type': 'application/json', ...headers },
  payload,
});

describe('a message for a busy room through the client API', () => {
  it('waits in the inbox (202), carrying the call\'s Idempotency-Key', async () => {
    const res = await post({ input: 'one more thing', session_id: 'room-1' }, { 'idempotency-key': 'retry-1' });
    expect(res.statusCode).toBe(202);
    expect(parseJsonBody<{ id: string }>(res.body).id).toBe('in-1');
    expect(queueBusyMessage).toHaveBeenCalledTimes(1);
    expect(queueBusyMessage.mock.calls[0][1]).toMatchObject({ text: 'one more thing', metadata: { idempotencyKey: 'retry-1' } });
  });

  it('is refused whole when it carries files: 409 attachments_not_queued, nothing queued', async () => {
    hoisted.prepareInvocationSession.mockResolvedValue({ conversationId: 'room-1', conversation: ROOM, created: false, attachments: ['f1'], namedAttachments: ['a.txt'] });
    const res = await post({
      session_id: 'room-1',
      input: [{ role: 'user', content: [
        { type: 'input_text', text: 'see this' },
        { type: 'input_file', filename: 'a.txt', file_data: 'data:text/plain;base64,aGk=' },
      ] }],
    });
    expect(res.statusCode, res.body).toBe(409);
    expect(parseJsonBody<{ error: { code: string } }>(res.body).error.code).toBe('attachments_not_queued');
    expect(queueBusyMessage).not.toHaveBeenCalled();
  });
});
