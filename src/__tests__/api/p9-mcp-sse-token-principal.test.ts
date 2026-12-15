/**
 * The principal of an SSE session opened with an API token: the token AND the person the call is made for. One
 * application token serves many people (it acts for each of them with a signed statement, see the delegation gate), so
 * a stream belongs to the person it was opened for: a message of another person through the same token is not
 * delivered into it and gets the same 404 as an unknown session, while the person it was opened for (and a token with
 * no person at all) keeps working. Over real sockets, on the token routes of an ordinary server and of the console
 * server; the context of a request is what the token layer would build (the delegated person is the context's
 * `tokenRecord.userId`).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';

vi.mock('@/lib/services/apiTokenAuth', () => {
  class ApiTokenAuthError extends Error {
    status: number;
    constructor(message: string, status = 401) {
      super(message);
      this.name = 'ApiTokenAuthError';
      this.status = status;
    }
  }
  return { ApiTokenAuthError, requireApiTokenFromHeader: vi.fn() };
});

vi.mock('@/lib/database', async (importActual) => {
  const getDatabase = vi.fn();
  return {
    ...(await importActual<typeof import('@/lib/database')>()),
    getDatabase,
    runWithTenantScope: async (_tenantDbName: string, fn: (db: unknown) => unknown) => fn(await getDatabase()),
  };
});

vi.mock('@/lib/services/mcp', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/services/mcp')>()),
  getMcpServerByKey: vi.fn(),
  executeMcpTool: vi.fn(),
  logMcpRequest: vi.fn(),
}));

import { requireApiTokenFromHeader } from '@/lib/services/apiTokenAuth';
import { getDatabase, type IMcpServer } from '@/lib/database';
import { getConfigSource, setConfigSource } from '@/lib/core/config';
import { getMcpServerByKey } from '@/lib/services/mcp';
import { resetRateLimitStore } from '@/lib/services/auth/rateLimiter';
import { sseSessionCount, tokenSsePrincipal } from '@/lib/services/mcp/sseSessionManager';
import { clientMcpApiPlugin } from '@/server/api/plugins/client-mcp';
import { clientMcpConsoleApiPlugin } from '@/server/api/plugins/client-mcp-console';
import { createMockDb } from '../helpers/db.mock';
import {
  buildMcpTestApp,
  connectSse,
  eventually,
  listenOnLoopback,
  rawRequest,
  type SseConnection,
} from '../helpers/mcp-http';

const originalSource = getConfigSource();
const CLIENT = '/api/client/v1/mcp/srv-a';
const CONSOLE = '/api/client/v1/mcp/console';

describe('the principal builder', () => {
  it('is the token alone without a person, and the token plus the person with one', () => {
    expect(tokenSsePrincipal('tok-1')).toBe('token:tok-1');
    expect(tokenSsePrincipal('tok-1', undefined)).toBe('token:tok-1');
    expect(tokenSsePrincipal('tok-1', null)).toBe('token:tok-1');
    expect(tokenSsePrincipal('tok-1', '')).toBe('token:tok-1');
    expect(tokenSsePrincipal('tok-1', 'alice')).toBe('token:tok-1:user:alice');
    expect(tokenSsePrincipal(undefined, 'alice')).toBe('token::user:alice');
  });

  it('tells two persons of one token apart, and one person of two tokens', () => {
    expect(tokenSsePrincipal('tok-1', 'alice')).not.toBe(tokenSsePrincipal('tok-1', 'bob'));
    expect(tokenSsePrincipal('tok-1', 'alice')).not.toBe(tokenSsePrincipal('tok-2', 'alice'));
    expect(tokenSsePrincipal('tok-1', 'alice')).not.toBe(tokenSsePrincipal('tok-1'));
    expect(tokenSsePrincipal('tok-1', 'alice')).toBe(tokenSsePrincipal('tok-1', 'alice'));
  });
});

function mcpServer(key: string): IMcpServer {
  return {
    _id: `id-${key}`,
    tenantId: 'tenant-1',
    projectId: 'proj-1',
    key,
    name: key,
    status: 'active',
    sourceType: 'openapi',
    exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token' },
    tools: [],
  } as unknown as IMcpServer;
}

/** The context of a call with the application token `tok-app`, made for `userId` (none: the token has no person). */
function context(userId: string | undefined, tokenId = 'tok-app') {
  return {
    token: `raw-${tokenId}`,
    tokenRecord: { _id: tokenId, ...(userId ? { userId } : {}), servicePermissions: null },
    tenant: { licenseType: 'ENTERPRISE' },
    tenantId: 'tenant-1',
    tenantSlug: 'acme',
    tenantDbName: 'tenant_acme',
    projectId: 'proj-1',
    user: { _id: userId ?? 'token-owner', role: 'owner', tenantId: 'tenant-1' },
  };
}

/** What each Bearer value stands for: the same application token acting for Alice, for Bob, for nobody, and another token of Alice. */
const CALLERS: Record<string, ReturnType<typeof context>> = {
  alice: context('alice'),
  bob: context('bob'),
  nobody: context(undefined),
  'alice-other-token': context('alice', 'tok-other'),
};

const auth = (caller: string) => ({ authorization: `Bearer ${caller}` });

const plugins: FastifyPluginAsync = async (app) => {
  await app.register(clientMcpConsoleApiPlugin);
  await app.register(clientMcpApiPlugin);
};

describe('SSE sessions of an application token that acts for several people', () => {
  let app: FastifyInstance;
  let port: number;
  const open: SseConnection[] = [];

  async function session(path: string, headers: Record<string, string>) {
    const connection = await connectSse(port, path, headers);
    open.push(connection);
    expect(connection.status).toBe(200);
    const endpoint = await connection.waitForEvent((event) => event.event === 'endpoint');
    return { connection, path: endpoint.data, sessionId: new URL(endpoint.data, 'http://x').searchParams.get('sessionId') ?? '' };
  }

  const post = (path: string, headers: Record<string, string>) => rawRequest(port, {
    method: 'POST',
    path,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });

  const messages = (connection: SseConnection) => connection.events.filter((event) => event.event === 'message');

  beforeEach(async () => {
    vi.resetAllMocks();
    resetRateLimitStore();
    setConfigSource({ name: 'test', get: () => undefined });
    const db = createMockDb();
    db.findTenantById.mockResolvedValue({ _id: 'tenant-1', dbName: 'tenant_acme' } as never);
    vi.mocked(getDatabase).mockResolvedValue(db as never);
    vi.mocked(getMcpServerByKey).mockImplementation((async (_db: string, key: string) => (key === 'srv-a' ? mcpServer(key) : null)) as never);
    vi.mocked(requireApiTokenFromHeader).mockImplementation((async (header: string | null) => {
      const found = CALLERS[(header ?? '').replace(/^Bearer /, '')];
      if (!found) throw new Error('Unauthorized');
      return found;
    }) as never);
    app = await buildMcpTestApp(plugins);
    port = await listenOnLoopback(app);
  });

  afterEach(async () => {
    open.splice(0).forEach((connection) => connection.close());
    await app?.close();
    await eventually(() => sseSessionCount() === 0, 'every session is gone after the connections close');
    setConfigSource(originalSource);
  });

  describe.each([
    ['an ordinary server', CLIENT],
    ['the console server', CONSOLE],
  ])('%s', (_label, base) => {
    it('delivers a message of the person the session was opened for, and the answer comes back on the stream (allow)', async () => {
      const { connection, sessionId } = await session(`${base}/sse`, auth('alice'));
      const own = await post(`${base}/message?sessionId=${sessionId}`, auth('alice'));
      expect(own.status).toBe(202);
      await connection.waitForEvent((event) => event.event === 'message');
    });

    it('refuses a message of another person through the same token: the same 404 as an unknown session, nothing on the stream (deny)', async () => {
      const { connection, sessionId } = await session(`${base}/sse`, auth('alice'));
      const unknown = await post(`${base}/message?sessionId=00000000-0000-4000-8000-000000000042`, auth('bob'));
      for (const caller of ['bob', 'nobody']) {
        const refused = await post(`${base}/message?sessionId=${sessionId}`, auth(caller));
        expect(refused.status, caller).toBe(404);
        expect(JSON.parse(refused.body).error, caller).toEqual({ code: -32001, message: 'Session not found' });
        expect(refused.body, caller).toBe(unknown.body);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(messages(connection)).toEqual([]);
      // the opener is not locked out by the refusals
      expect((await post(`${base}/message?sessionId=${sessionId}`, auth('alice'))).status).toBe(202);
      await connection.waitForEvent((event) => event.event === 'message');
    });

    it('refuses the same person through another token (deny)', async () => {
      const { connection, sessionId } = await session(`${base}/sse`, auth('alice'));
      const refused = await post(`${base}/message?sessionId=${sessionId}`, auth('alice-other-token'));
      expect(refused.status).toBe(404);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(messages(connection)).toEqual([]);
    });

    it('keeps two people of one token apart in both directions, each with a stream of their own', async () => {
      const alice = await session(`${base}/sse`, auth('alice'));
      const bob = await session(`${base}/sse`, auth('bob'));
      expect((await post(`${base}/message?sessionId=${alice.sessionId}`, auth('bob'))).status).toBe(404);
      expect((await post(`${base}/message?sessionId=${bob.sessionId}`, auth('alice'))).status).toBe(404);
      expect((await post(`${base}/message?sessionId=${bob.sessionId}`, auth('bob'))).status).toBe(202);
      await bob.connection.waitForEvent((event) => event.event === 'message');
      expect(messages(alice.connection)).toEqual([]);
    });

    it('a token that acts for no person keeps its own session working, and a person cannot borrow it', async () => {
      const { connection, sessionId } = await session(`${base}/sse`, auth('nobody'));
      expect((await post(`${base}/message?sessionId=${sessionId}`, auth('alice'))).status).toBe(404);
      expect((await post(`${base}/message?sessionId=${sessionId}`, auth('nobody'))).status).toBe(202);
      await connection.waitForEvent((event) => event.event === 'message');
    });
  });

  it('applies to the streamable-HTTP POST on the stream URL of an ordinary server as well', async () => {
    const { sessionId } = await session(`${CLIENT}/sse`, auth('alice'));
    expect((await post(`${CLIENT}/sse?sessionId=${sessionId}`, auth('bob'))).status).toBe(404);
    expect((await post(`${CLIENT}/sse?sessionId=${sessionId}`, auth('alice'))).status).toBe(202);
  });
});
