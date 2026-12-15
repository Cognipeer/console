/**
 * The token-authenticated MCP routes (/api/client/v1/mcp/...): what a message
 * body may be, how a rejected call is reported next to a failed one, and that a
 * token caller still sees the detail of a failure — with secret values masked.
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

vi.mock('@/lib/database', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/database')>()),
  getDatabase: vi.fn(),
}));

vi.mock('@/lib/services/mcp', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/services/mcp')>()),
  getMcpServerByKey: vi.fn(),
  executeMcpTool: vi.fn(),
  logMcpRequest: vi.fn(),
  updateMcpServer: vi.fn(),
}));

import { requireApiTokenFromHeader } from '@/lib/services/apiTokenAuth';
import { getDatabase, type IMcpServer } from '@/lib/database';
import { getConfigSource, setConfigSource } from '@/lib/core/config';
import { executeMcpTool, getMcpServerByKey, logMcpRequest, McpOAuthRequiredError, McpRateLimitedError, McpServerConfigError, McpToolInputError, McpUnknownToolError, McpUpstreamError, updateMcpServer } from '@/lib/services/mcp';
import type { McpOAuthRequiredReason } from '@/lib/services/mcp';
import { __resetMcpConnectLinkResolverForTests, registerMcpConnectLinkResolver } from '@/enterprise/mcp-connect-links';
import { clientMcpApiPlugin } from '@/server/api/plugins/client-mcp';
import { clientMcpConsoleApiPlugin } from '@/server/api/plugins/client-mcp-console';
import { createMockDb } from '../helpers/db.mock';
import { buildMcpTestApp } from '../helpers/mcp-http';

const originalSource = getConfigSource();
const SECRET = 'sk-live-0123456789abcdef';

const plugins: FastifyPluginAsync = async (app) => {
  await app.register(clientMcpConsoleApiPlugin);
  await app.register(clientMcpApiPlugin);
};

function server(): IMcpServer {
  return {
    _id: 'srv-1',
    tenantId: 'tenant-1',
    projectId: 'proj-1',
    key: 'crm',
    name: 'CRM',
    status: 'active',
    sourceType: 'stdio',
    stdioConfig: { runtime: 'npx', packageName: 'crm-mcp', executionMode: 'subprocess', env: { CRM_API_KEY: SECRET } },
    exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token' },
    tools: [{ name: 'lookup', description: 'Look up', inputSchema: { type: 'object', properties: {} } }],
  } as unknown as IMcpServer;
}

interface Rpc {
  error?: { code: number; message: string };
  result?: { isError?: boolean; content?: Array<{ text: string }> };
}

describe('token MCP routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.resetAllMocks();
    setConfigSource({ name: 'test', get: () => undefined });
    const db = createMockDb();
    vi.mocked(getDatabase).mockResolvedValue(db as never);
    vi.mocked(requireApiTokenFromHeader).mockResolvedValue({
      token: 'raw',
      tokenRecord: { _id: 'tok-1', userId: 'user-1', servicePermissions: null },
      tenant: { licenseType: 'ENTERPRISE' },
      tenantId: 'tenant-1',
      tenantSlug: 'acme',
      tenantDbName: 'tenant_acme',
      projectId: 'proj-1',
      user: { _id: 'user-1', role: 'owner', tenantId: 'tenant-1' },
    } as never);
    vi.mocked(getMcpServerByKey).mockResolvedValue(server());
    vi.mocked(executeMcpTool).mockResolvedValue({ result: { found: 1 }, latencyMs: 4 });
    app = await buildMcpTestApp(plugins);
  });

  afterEach(async () => {
    await app.close();
    setConfigSource(originalSource);
  });

  const headers = { authorization: 'Bearer raw', 'content-type': 'application/json' };
  const post = (url: string, payload: unknown) =>
    app.inject({ method: 'POST', url, headers, payload: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  const callTool = (name = 'lookup') => ({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: {} } });

  describe.each([
    ['an ordinary server', '/api/client/v1/mcp/crm/message'],
    ['the console server', '/api/client/v1/mcp/console/message'],
  ])('the message endpoint of %s', (_label, url) => {
    it.each([
      ['null', 'null'],
      ['an array', '[]'],
      ['a number', '5'],
      ['a string', '"hello"'],
    ])('answers a body that is %s with 400 and -32600, not 500', async (_name, body) => {
      const response = await post(url, body);
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error).toEqual({ code: -32600, message: 'Invalid Request' });
    });

    it('answers text that is not JSON with 400 and -32700', async () => {
      const response = await post(url, '{');
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error.code).toBe(-32700);
    });

    it('answers a request without a usable method with 400 and -32600', async () => {
      for (const body of [{ jsonrpc: '2.0', id: 1 }, { jsonrpc: '2.0', id: 1, method: { a: 1 } }]) {
        const response = await post(url, body);
        expect(response.statusCode).toBe(400);
        expect(JSON.parse(response.body).error.code).toBe(-32600);
      }
    });

    it('answers a message that names an unknown session with 404, not with an inline result', async () => {
      const response = await post(`${url}?sessionId=00000000-0000-4000-8000-000000000001`, { jsonrpc: '2.0', id: 1, method: 'ping' });
      expect(response.statusCode).toBe(404);
      expect(JSON.parse(response.body).error).toEqual({ code: -32001, message: 'Session not found' });
    });

    it('does not echo a long method name back', async () => {
      const response = await post(url, { jsonrpc: '2.0', id: 1, method: 'm'.repeat(5000) });
      expect(JSON.parse(response.body).error.message.length).toBeLessThan(200);
    });

    it('refuses an id that is not a string, a number or null', async () => {
      const response = await post(url, { jsonrpc: '2.0', id: { a: 1 }, method: 'ping' });
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body)).toMatchObject({ id: null, error: { code: -32600 } });
    });

    it('refuses a page on an origin that is not allowed, and serves callers that send none', async () => {
      const foreign = await app.inject({
        method: 'POST', url, headers: { ...headers, origin: 'https://other-site.example.net' }, payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      expect(foreign.statusCode).toBe(403);
      expect(JSON.parse(foreign.body).error).toEqual({ code: -32600, message: 'Origin not allowed' });
      expect((await post(url, { jsonrpc: '2.0', id: 1, method: 'ping' })).statusCode).toBe(200);
    });
  });

  describe('instructions', () => {
    const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} };

    it('carries the operator\'s text over the one the source supplied', async () => {
      vi.mocked(getMcpServerByKey).mockResolvedValue({
        ...server(),
        metadata: { instructions: 'Operator text', discoveredInstructions: 'Upstream text' },
      } as IMcpServer);
      const body = JSON.parse((await post('/api/client/v1/mcp/crm/message', initialize)).body);
      expect(body.result.instructions).toBe('Operator text');
    });

    it('falls back to the source\'s text, and leaves the field out when there is none', async () => {
      vi.mocked(getMcpServerByKey).mockResolvedValueOnce({
        ...server(),
        metadata: { discoveredInstructions: 'Upstream text' },
      } as IMcpServer);
      const withSource = JSON.parse((await post('/api/client/v1/mcp/crm/message', initialize)).body);
      expect(withSource.result.instructions).toBe('Upstream text');

      const without = JSON.parse((await post('/api/client/v1/mcp/crm/message', initialize)).body);
      expect(without.result).not.toHaveProperty('instructions');
    });

    it('gives the console server its own text', async () => {
      const body = JSON.parse((await post('/api/client/v1/mcp/console/message', initialize)).body);
      expect(body.result.instructions).toContain('get_session');
    });

    it('turns down instructions that are not text, or too long, with 400', async () => {
      for (const instructions of [42, 'x'.repeat(8001)]) {
        const response = await app.inject({
          method: 'PATCH',
          url: '/api/client/v1/mcp/crm',
          headers,
          payload: JSON.stringify({ instructions }),
        });
        expect(response.statusCode).toBe(400);
      }
      expect(updateMcpServer).not.toHaveBeenCalled();
    });
  });

  describe('updating a server', () => {
    it('answers settings the server cannot take with 400, not 500', async () => {
      vi.mocked(updateMcpServer).mockRejectedValue(new McpServerConfigError('Console identity is available for remote MCP and OpenAPI servers only'));
      const response = await app.inject({
        method: 'PATCH',
        url: '/api/client/v1/mcp/crm',
        headers,
        payload: JSON.stringify({ upstreamAuth: { type: 'console_identity' } }),
      });
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error).toBe('Console identity is available for remote MCP and OpenAPI servers only');
    });

    const patchLimits = (rateLimits: unknown) =>
      app.inject({ method: 'PATCH', url: '/api/client/v1/mcp/crm', headers, payload: JSON.stringify({ rateLimits }) });

    it('turns down malformed rate limits with 400 and a clear message, saving nothing', async () => {
      const bad: Array<[unknown, RegExp]> = [
        [[], /rateLimits must be/],
        [{ server: [{ max: 0, window: 'minute', per: 'all' }] }, /"max" must be an integer/],
        [{ server: [{ max: 5, window: 'week', per: 'all' }] }, /"window" must be/],
        [{ tools: { lookup: [{ max: 5, window: 'minute', per: 'everyone' }] } }, /"per" must be/],
        [{ server: [{ max: 5, window: 'minute', per: 'all' }, { max: 9, window: 'minute', per: 'all' }] }, /same window/],
      ];
      for (const [value, message] of bad) {
        const response = await patchLimits(value);
        expect(response.statusCode).toBe(400);
        expect(JSON.parse(response.body).error).toMatch(message);
      }
      expect(updateMcpServer).not.toHaveBeenCalled();
    });

    it('hands valid rate limits to the update, and null as a removal', async () => {
      vi.mocked(updateMcpServer).mockResolvedValue(server());
      const limits = { server: [{ max: 100, window: 'hour', per: 'caller' }], tools: { lookup: [{ max: 60, window: 'minute', per: 'all' }] } };
      expect((await patchLimits(limits)).statusCode).toBe(200);
      expect(vi.mocked(updateMcpServer).mock.calls[0][3]).toMatchObject({ rateLimits: limits });

      expect((await patchLimits(null)).statusCode).toBe(200);
      expect(vi.mocked(updateMcpServer).mock.calls[1][3]).toMatchObject({ rateLimits: null });
    });

    it('answers a rate limit the server cannot take (a composite, an unknown tool) with 400', async () => {
      vi.mocked(updateMcpServer).mockRejectedValue(new McpServerConfigError('This server has no tool named "nope"'));
      const response = await patchLimits({ tools: { nope: [{ max: 1, window: 'day', per: 'all' }] } });
      expect(response.statusCode).toBe(400);
    });
  });

  describe('the REST execute endpoints', () => {
    it.each([
      ['an ordinary server', '/api/client/v1/mcp/crm/execute'],
      ['the console server', '/api/client/v1/mcp/console/execute'],
    ])('answer a body that is not a JSON object on %s with 400', async (_label, url) => {
      for (const body of ['null', '[]', '7', '"x"', '{', '']) {
        const response = await post(url, body);
        expect(response.statusCode, body).toBe(400);
        expect(JSON.parse(response.body).error, body).toBe('A JSON object body is required');
      }
    });

    it('report a rejected call as a bad request and a failed one as a bad gateway', async () => {
      vi.mocked(executeMcpTool).mockRejectedValueOnce(new McpToolInputError('Unknown tool'));
      const rejected = await post('/api/client/v1/mcp/crm/execute', { tool: 'nope', arguments: {} });
      expect(rejected.statusCode).toBe(400);
      expect(JSON.parse(rejected.body)).toEqual({ error: 'Unknown tool' });

      vi.mocked(executeMcpTool).mockRejectedValueOnce(new McpUpstreamError('Upstream API error (500): crm is down', 500));
      const failed = await post('/api/client/v1/mcp/crm/execute', { tool: 'lookup', arguments: {} });
      expect(failed.statusCode).toBe(502);
      expect(JSON.parse(failed.body)).toEqual({ error: 'Upstream API error (500): crm is down' });
    });

    const limited = () => new McpRateLimitedError({
      retryAfterSeconds: 12,
      rule: { max: 60, window: 'minute', per: 'all' },
      ruleText: '60 calls per minute',
      target: 'tool',
      toolName: 'lookup',
    });

    it('answer a call over a rate limit with 429 and Retry-After, and log it as an error', async () => {
      vi.mocked(executeMcpTool).mockRejectedValueOnce(limited());
      const response = await post('/api/client/v1/mcp/crm/execute', { tool: 'lookup', arguments: {} });
      expect(response.statusCode).toBe(429);
      expect(response.headers['retry-after']).toBe('12');
      expect(JSON.parse(response.body).error).toBe(
        'Rate limit reached for tool "lookup" on this server (60 calls per minute). Try again in 12 seconds.',
      );
      const [, entry] = vi.mocked(logMcpRequest).mock.calls[0];
      expect(entry).toMatchObject({ status: 'error', toolName: 'lookup' });
      expect((entry as { errorMessage: string }).errorMessage).toMatch(/^Rate limit reached/);
    });

    it('answer a refusal that came back from another node (its text only) the same way', async () => {
      vi.mocked(executeMcpTool).mockRejectedValueOnce(new Error(limited().message));
      const response = await post('/api/client/v1/mcp/crm/execute', { tool: 'lookup', arguments: {} });
      expect(response.statusCode).toBe(429);
      expect(response.headers['retry-after']).toBe('12');
    });

    it('keep the server-wide body limit, which the public endpoints\' smaller one does not apply to', async () => {
      const response = await post('/api/client/v1/mcp/crm/execute', {
        tool: 'lookup',
        arguments: { text: 'x'.repeat(2 * 1024 * 1024) },
      });
      expect(response.statusCode).toBe(200);
    });

    it('still answer a successful call', async () => {
      const response = await post('/api/client/v1/mcp/crm/execute', { tool: 'lookup', arguments: { id: 1 } });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body).result).toEqual({ found: 1 });
    });
  });

  describe('an OAuth upstream without a usable connection', () => {
    const META = 'io.cognipeer/auth_required';
    const required = (ownerType: 'user' | 'tenant', reason: McpOAuthRequiredReason) =>
      new McpOAuthRequiredError({ serverId: 'srv-1', serverKey: 'crm', serverName: 'CRM', ownerType, reason });
    const rpc = async () => JSON.parse((await post('/api/client/v1/mcp/crm/message', callTool())).body) as {
      result: { isError: boolean; content: Array<{ text: string }>; _meta?: Record<string, Record<string, unknown>> };
    };

    it('is a failed tool call that says where the person connects their own account', async () => {
      vi.mocked(executeMcpTool).mockRejectedValueOnce(required('user', 'not_connected'));
      const { result } = await rpc();
      expect(result.isError).toBe(true);
      const outcome = result._meta?.[META];
      expect(outcome).toMatchObject({ reason: 'not_connected', ownerType: 'user', serverKey: 'crm' });
      expect(String(outcome?.connectUrl)).toMatch(/\/dashboard\/account\/connections\?server=srv-1$/);
      expect(result.content[0].text).toContain('OAuth sign-in required for MCP server "CRM"');
      expect(result.content[0].text).toContain(`Open ${String(outcome?.connectUrl)}, sign in as yourself`);
    });

    it('links to a portal of the person\'s that uses the server when there is one (a portal user never sees the Console)', async () => {
      const asked: unknown[] = [];
      registerMcpConnectLinkResolver(async (input) => {
        asked.push(input);
        return 'https://help.acme.example/help?mcp=srv-1';
      });
      try {
        vi.mocked(executeMcpTool).mockRejectedValueOnce(required('user', 'needs_reauth'));
        const { result } = await rpc();
        expect(result._meta?.[META]?.connectUrl).toBe('https://help.acme.example/help?mcp=srv-1');
        expect(result.content[0].text).toContain('Open https://help.acme.example/help?mcp=srv-1, sign in as yourself');
        expect(result.content[0].text).not.toContain('/dashboard/');
        expect(asked).toEqual([{ tenantId: 'tenant-1', tenantDbName: 'tenant_acme', userId: 'user-1', serverId: 'srv-1' }]);

        // No portal of theirs uses it (or the lookup fails): the Console page, as before.
        registerMcpConnectLinkResolver(async () => null);
        vi.mocked(executeMcpTool).mockRejectedValueOnce(required('user', 'not_connected'));
        expect(String((await rpc()).result._meta?.[META]?.connectUrl)).toMatch(/\/dashboard\/account\/connections\?server=srv-1$/);
        registerMcpConnectLinkResolver(async () => { throw new Error('portal store down'); });
        vi.mocked(executeMcpTool).mockRejectedValueOnce(required('user', 'not_connected'));
        expect(String((await rpc()).result._meta?.[META]?.connectUrl)).toMatch(/\/dashboard\/account\/connections\?server=srv-1$/);
      } finally {
        __resetMcpConnectLinkResolverForTests();
      }
    });

    it('gives no link where a sign-in does not help: a shared connection, a call without a person, a refused channel', async () => {
      for (const [ownerType, reason] of [['tenant', 'not_connected'], ['user', 'no_person'], ['user', 'channel_denied'], ['user', 'unattended']] as const) {
        vi.mocked(executeMcpTool).mockRejectedValueOnce(required(ownerType, reason));
        const { result } = await rpc();
        expect(result.isError).toBe(true);
        expect(result._meta?.[META]).toEqual({ reason, ownerType, serverKey: 'crm' });
        expect(result.content[0].text).not.toContain('/dashboard/account/connections');
      }
    });

    it('gives no link to an external account a host application acts for', async () => {
      vi.mocked(requireApiTokenFromHeader).mockResolvedValue({
        token: 'raw',
        tokenRecord: { _id: 'tok-1', userId: 'ext-1', servicePermissions: null },
        tenant: { licenseType: 'ENTERPRISE' },
        tenantId: 'tenant-1',
        tenantSlug: 'acme',
        tenantDbName: 'tenant_acme',
        projectId: 'proj-1',
        user: { _id: 'ext-1', role: 'user', tenantId: 'tenant-1' },
        delegation: { state: 'active', issuer: 'https://host.example.test', subject: 's-1', kind: 'external', appOwnerId: 'user-1', created: false },
      } as never);
      vi.mocked(executeMcpTool).mockRejectedValueOnce(required('user', 'not_connected'));
      const { result } = await rpc();
      expect(result._meta?.[META]).toEqual({ reason: 'not_connected', ownerType: 'user', serverKey: 'crm' });
      expect(result.content[0].text).toContain('cannot connect an account here');
      expect(result.content[0].text).not.toContain('/dashboard/account/connections');
    });

    it('reads a call routed to another node back from its message', async () => {
      vi.mocked(executeMcpTool).mockRejectedValueOnce(new Error(required('user', 'needs_reauth').message));
      const { result } = await rpc();
      expect(result._meta?.[META]).toMatchObject({ reason: 'needs_reauth', ownerType: 'user', serverKey: 'crm' });
      expect(String(result._meta?.[META]?.connectUrl)).toMatch(/server=srv-1$/);
    });

    it('is a 409 auth_required on the REST execute endpoint, not a bad gateway', async () => {
      vi.mocked(executeMcpTool).mockRejectedValueOnce(required('user', 'not_connected'));
      const response = await post('/api/client/v1/mcp/crm/execute', { tool: 'lookup', arguments: {} });
      expect(response.statusCode).toBe(409);
      const body = JSON.parse(response.body);
      expect(body).toMatchObject({ code: 'auth_required', authRequired: { reason: 'not_connected', ownerType: 'user', serverKey: 'crm' } });
      expect(body.error).toContain('/dashboard/account/connections?server=srv-1');
    });
  });

  describe('a server that belongs to an agent', () => {
    // Created inside an agent, it is used only inside that agent: the client API answers as for an unknown key.
    beforeEach(() => {
      vi.mocked(getMcpServerByKey).mockResolvedValue({ ...server(), owner: { kind: 'agent', agentId: 'agent-1' } } as IMcpServer);
    });

    it('is not served over JSON-RPC', async () => {
      const rpc = JSON.parse((await post('/api/client/v1/mcp/crm/message', callTool())).body) as Rpc;
      expect(rpc.error?.code).toBe(-32001);
      expect(executeMcpTool).not.toHaveBeenCalled();
    });

    it('cannot be called, changed or deleted through the REST routes', async () => {
      expect((await post('/api/client/v1/mcp/crm/execute', { tool: 'lookup', arguments: {} })).statusCode).toBe(404);
      const patched = await app.inject({ method: 'PATCH', url: '/api/client/v1/mcp/crm', headers, payload: JSON.stringify({ name: 'Renamed' }) });
      expect(patched.statusCode).toBe(404);
      const deleted = await app.inject({ method: 'DELETE', url: '/api/client/v1/mcp/crm', headers });
      expect(deleted.statusCode).toBe(404);
      expect(executeMcpTool).not.toHaveBeenCalled();
      expect(updateMcpServer).not.toHaveBeenCalled();
    });
  });

  describe('a token limited to some servers', () => {
    const limitTo = (ids: string[]) => {
      vi.mocked(requireApiTokenFromHeader).mockResolvedValue({
        token: 'raw',
        tokenRecord: { _id: 'tok-1', userId: 'user-1', servicePermissions: null, allowedMcpServerIds: ids },
        tenant: { licenseType: 'ENTERPRISE' },
        tenantId: 'tenant-1',
        tenantSlug: 'acme',
        tenantDbName: 'tenant_acme',
        projectId: 'proj-1',
        user: { _id: 'user-1', role: 'owner', tenantId: 'tenant-1' },
      } as never);
    };

    it('cannot call, change, delete or refresh a server outside its list', async () => {
      limitTo(['srv-other']);
      expect((await post('/api/client/v1/mcp/crm/execute', { tool: 'lookup', arguments: {} })).statusCode).toBe(404);
      const patched = await app.inject({ method: 'PATCH', url: '/api/client/v1/mcp/crm', headers, payload: JSON.stringify({ name: 'Renamed' }) });
      expect(patched.statusCode).toBe(404);
      expect((await app.inject({ method: 'DELETE', url: '/api/client/v1/mcp/crm', headers })).statusCode).toBe(404);
      expect((await post('/api/client/v1/mcp/crm/refresh-tools', {})).statusCode).toBe(404);
      expect(executeMcpTool).not.toHaveBeenCalled();
      expect(updateMcpServer).not.toHaveBeenCalled();
    });

    it('still changes a server on its list', async () => {
      limitTo(['srv-1']);
      vi.mocked(updateMcpServer).mockResolvedValue({ ...server(), name: 'Renamed' } as IMcpServer);
      const patched = await app.inject({ method: 'PATCH', url: '/api/client/v1/mcp/crm', headers, payload: JSON.stringify({ name: 'Renamed' }) });
      expect(patched.statusCode).toBe(200);
      expect(updateMcpServer).toHaveBeenCalled();
    });

    it('does not create new servers', async () => {
      limitTo(['srv-1']);
      const created = await post('/api/client/v1/mcp', { name: 'New', sourceType: 'remote', remoteConfig: { url: 'https://mcp.example.com/mcp' } });
      expect(created.statusCode).toBe(403);
      expect(JSON.parse(created.body).error).toMatch(/limited to specific MCP servers/);
    });
  });

  describe('a failed call, as the token caller sees it', () => {
    it('keeps the detail of the failure', async () => {
      vi.mocked(executeMcpTool).mockRejectedValueOnce(
        new McpUpstreamError('Upstream API error (404): {"detail":"customer 42 not found"}', 404),
      );
      const response = await post('/api/client/v1/mcp/crm/message', callTool());
      const body = JSON.parse(response.body) as Rpc;
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0].text).toBe('Upstream API error (404): {"detail":"customer 42 not found"}');
    });

    it('masks the values the server holds, even in an error that did not pass through an executor', async () => {
      vi.mocked(executeMcpTool).mockRejectedValueOnce(new Error(`login rejected for key ${SECRET}`));
      const rpc = JSON.parse((await post('/api/client/v1/mcp/crm/message', callTool())).body) as Rpc;
      expect(rpc.result?.content?.[0].text).toBe('login rejected for key [REDACTED]');

      vi.mocked(executeMcpTool).mockRejectedValueOnce(new Error(`login rejected for key ${SECRET}`));
      const rest = await post('/api/client/v1/mcp/crm/execute', { tool: 'lookup' });
      expect(JSON.parse(rest.body).error).toBe('login rejected for key [REDACTED]');
    });

    it('bounds the message to MCP_ERROR_MESSAGE_MAX_CHARS', async () => {
      setConfigSource({ name: 'test', get: (key) => (key === 'MCP_ERROR_MESSAGE_MAX_CHARS' ? '300' : undefined) });
      vi.mocked(executeMcpTool).mockRejectedValueOnce(new Error(`${SECRET} ${'z'.repeat(5000)}`));
      const rpc = JSON.parse((await post('/api/client/v1/mcp/crm/message', callTool())).body) as Rpc;
      const text = rpc.result?.content?.[0].text ?? '';
      expect(text.length).toBeLessThanOrEqual(300);
      expect(text).not.toContain(SECRET);
    });

    it('reports an unknown tool as invalid params (-32602), not as a failed call', async () => {
      vi.mocked(executeMcpTool).mockRejectedValueOnce(new McpUnknownToolError());
      const response = await post('/api/client/v1/mcp/crm/message', callTool('nope'));
      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body) as Rpc & { id: number };
      expect(body.error).toEqual({ code: -32602, message: 'Unknown tool' });
      expect(body.id).toBe(9);
    });

    it('returns a bad argument as a tool result with isError, so the model can correct it', async () => {
      vi.mocked(executeMcpTool).mockRejectedValueOnce(new McpToolInputError('Missing required path parameter "id"'));
      const body = JSON.parse((await post('/api/client/v1/mcp/crm/message', callTool())).body) as Rpc;
      expect(body.error).toBeUndefined();
      expect(body.result).toEqual({
        content: [{ type: 'text', text: 'Missing required path parameter "id"' }],
        isError: true,
      });
    });

    it('returns a call over a rate limit as a tool result with isError, with the wait in the text', async () => {
      vi.mocked(executeMcpTool).mockRejectedValueOnce(new McpRateLimitedError({
        retryAfterSeconds: 12,
        rule: { max: 60, window: 'minute', per: 'all' },
        ruleText: '60 calls per minute',
        target: 'tool',
        toolName: 'lookup',
      }));
      const response = await post('/api/client/v1/mcp/crm/message', callTool());
      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body) as Rpc;
      expect(body.error).toBeUndefined();
      expect(body.result).toEqual({
        content: [{
          type: 'text',
          text: 'Rate limit reached for tool "lookup" on this server (60 calls per minute). Try again in 12 seconds.',
        }],
        isError: true,
      });
    });

    it('logs the failure with its full text', async () => {
      vi.mocked(executeMcpTool).mockRejectedValueOnce(new Error('boom: details'));
      await post('/api/client/v1/mcp/crm/message', callTool());
      const [, entry] = vi.mocked(logMcpRequest).mock.calls[0];
      expect(entry).toMatchObject({ status: 'error', errorMessage: 'boom: details', callerType: 'api' });
    });
  });

  describe('the host\'s _meta in the request log', () => {
    const META = { 'openai/subject': 'v1/abc123', 'openai/locale': 'en-US' };
    const callWithMeta = (meta: unknown) => ({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'lookup', arguments: {}, _meta: meta },
    });

    it('is handed to the log write on a successful call, without the address or user agent', async () => {
      await post('/api/client/v1/mcp/crm/message', callWithMeta(META));
      const [, , , options] = vi.mocked(logMcpRequest).mock.calls[0];
      expect(options).toEqual({ client: { meta: META } });
    });

    it('is handed to the log write on a failed call', async () => {
      vi.mocked(executeMcpTool).mockRejectedValueOnce(new Error('boom'));
      await post('/api/client/v1/mcp/crm/message', callWithMeta(META));
      const [, entry, , options] = vi.mocked(logMcpRequest).mock.calls[0];
      expect(entry.status).toBe('error');
      expect(options).toEqual({ client: { meta: META } });
    });

    it('leaves out runtime_context, which is logged by header name only', async () => {
      await post('/api/client/v1/mcp/crm/message', callWithMeta({
        ...META,
        runtime_context: { headers: { 'x-tenant-token': 'never-in-the-log-1234' } },
      }));
      const [, , , options] = vi.mocked(logMcpRequest).mock.calls[0];
      expect(options).toEqual({ client: { meta: META } });
    });

    it('carries no meta when the call has no _meta', async () => {
      await post('/api/client/v1/mcp/crm/message', callTool());
      const [, , , options] = vi.mocked(logMcpRequest).mock.calls[0];
      expect(options?.client).toBeUndefined();
    });

    it('is not recorded for a REST /execute call, even when the body carries one', async () => {
      await post('/api/client/v1/mcp/crm/execute', { tool: 'lookup', arguments: {}, _meta: META });
      const [, , , options] = vi.mocked(logMcpRequest).mock.calls[0];
      expect(options?.client).toBeUndefined();
    });
  });

  describe('media tool results', () => {
    const image = {
      kind: 'tool_output',
      content: [
        { type: 'text', text: 'shot' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        { type: 'audio', mimeType: 'audio/wav', data: 'BBBB' },
      ],
    };

    it('sends a ToolOutput as native MCP image and audio blocks', async () => {
      vi.mocked(executeMcpTool).mockResolvedValue({ result: image, latencyMs: 4 } as never);
      const response = await post('/api/client/v1/mcp/crm/message', callTool());
      const content = JSON.parse(response.body).result.content;
      expect(content).toEqual([
        { type: 'text', text: 'shot' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        { type: 'audio', data: 'BBBB', mimeType: 'audio/wav' },
      ]);
    });

    it('keeps a text-only result as one text block', async () => {
      const response = await post('/api/client/v1/mcp/crm/message', callTool());
      const result = JSON.parse(response.body).result as Rpc['result'];
      expect(result?.content).toEqual([{ type: 'text', text: '{"found":1}' }]);
      expect(result?.isError).toBe(false);
    });
  });
});
