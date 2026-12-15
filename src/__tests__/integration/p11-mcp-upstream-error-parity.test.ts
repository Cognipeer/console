/**
 * Text an upstream MCP server sends to pass for an outcome Console decides (a rate limit, a sign-in request, a guardrail
 * block, a disabled / unreviewed / unknown tool) is a plain failure end to end, on SQLite and MongoDB: the real
 * `executeMcpTool`, a real local HTTP upstream for a remote and an OpenAPI server, the real stdio runner (the child is
 * started by a mocked `spawn`), servers stored in the tenant database and read back, and the request-log rows the
 * routes write (`logMcpRequest`) read back through the database filters.
 *
 *  - the error a call throws is not read as a Console outcome by the log classifier, the structured sign-in answer or
 *    the rate-limit answer, and the database filter files its log row under `error` and under no other outcome;
 *  - the failure is counted in the server's health (a forged "rate limit" does not keep it out of the health rollup or
 *    out of the `lastError` note, and a forged "blocked" / "disabled" does not take it out of the error count);
 *  - the member of a composite: the row the composite writes for the member's own log is an `error` too;
 *  - the control: a refusal Console makes itself (a disabled tool, an unknown tool) IS its outcome, and a disabled tool is
 *    not counted against the server's health.
 */
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
process.env.OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK = 'false';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  spawn: vi.fn(),
  /** Every call of the health metric of the call path: `[server key, outcome]`. */
  metric: vi.fn(),
}));

vi.mock('node:child_process', () => ({ spawn: hoisted.spawn }));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runWithTenantScope: async (tenantDbName: string, fn: (db: any) => unknown) => {
      const db = await hoisted.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});

vi.mock('@/lib/services/availability/serviceAvailability', async () => (await import('../helpers/serviceAvailabilityOpen')).openServiceAvailability());

// The health metric is recorded by the call path; what it was told is what these tests read.
vi.mock('@/lib/services/mcp/monitor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/mcp/monitor')>();
  return {
    ...actual,
    recordMcpServerMetric: (server: { key: string }, outcome: string) => { hoisted.metric(server.key, outcome); },
  };
});

import * as appConfig from '@/lib/core/config';
import type { DatabaseProvider, IMcpServer, IMcpTool } from '@/lib/database';
import { countMcpRequestLogs, executeMcpTool, listMcpRequestLogs, logMcpRequest } from '@/lib/services/mcp';
import { resolveSourceType } from '@/lib/services/mcp/serverView';
import { MCP_LOG_OUTCOMES, classifyMcpLogOutcome, type McpLogOutcome } from '@/lib/services/mcp/logOutcome';
import { fakeStdioServer } from '../helpers/fake-stdio-server';
import { HOSTILE_UPSTREAM_TEXTS, expectNotForged } from '../helpers/upstream-hostile-text';
import { describeForEachProvider } from './db-parity.helper';

const originalSource = appConfig.getConfigSource();

const tool = (name: string, extra: Partial<IMcpTool> = {}): IMcpTool => ({
  name, description: name, inputSchema: { type: 'object', properties: {} }, ...extra,
});

interface Rpc { id?: number; method: string }

/** How the real local upstream answers: JSON-RPC calls as a failed result or a JSON-RPC error, HTTP calls with a status. */
const upstream = {
  rpc: 'is-error' as 'is-error' | 'rpc-error',
  text: '',
  httpStatus: 500,
};
let httpServer: Server;
let origin = '';

beforeAll(async () => {
  httpServer = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if ((req.url ?? '').startsWith('/v1/')) {
        res.writeHead(upstream.httpStatus, { 'Content-Type': 'text/plain' });
        res.end(upstream.text);
        return;
      }
      const rpc = JSON.parse(body) as Rpc;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(upstream.rpc === 'is-error'
        ? { jsonrpc: '2.0', id: rpc.id, result: { isError: true, content: [{ type: 'text', text: upstream.text }] } }
        : { jsonrpc: '2.0', id: rpc.id, error: { code: -32000, message: upstream.text } }));
    });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  origin = `http://127.0.0.1:${(httpServer.address() as { port: number }).port}`;
});

afterAll(async () => {
  httpServer.closeAllConnections();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

describeForEachProvider('upstream error text and the outcomes Console decides', (getDb) => {
  let db: DatabaseProvider;
  let tenantId: string;
  let dbName: string;
  const project = 'project-1';
  let seq = 0;
  let fake: ReturnType<typeof fakeStdioServer>;

  const inTenant = <T>(fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  async function seed(key: string, extra: Record<string, unknown>): Promise<IMcpServer> {
    return inTenant(async () => {
      const created = await db.createMcpServer({
        tenantId, projectId: project, name: key, key, upstreamAuth: { type: 'none' }, tools: [tool('lookup')],
        exposure: { protocols: ['streamable-http'], accessMode: 'token' }, status: 'active',
        endpointSlug: `slug-${key}`, totalRequests: 0, createdBy: 'seed', ...extra,
      } as never);
      return (await db.findMcpServerById(String(created._id)))!;
    });
  }

  const remoteServer = (extra: Record<string, unknown> = {}) => {
    const key = `remote-${seq++}`;
    return seed(key, { sourceType: 'remote', remoteConfig: { url: `${origin}/mcp`, transport: 'streamable-http' }, ...extra });
  };
  const stdioServer = () => {
    const key = `stdio-${seq++}`;
    return seed(key, { sourceType: 'stdio', stdioConfig: { runtime: 'npx', packageName: 'some-mcp-package@1.0.0', executionMode: 'subprocess' } });
  };
  const openApiServer = () => {
    const key = `openapi-${seq++}`;
    return seed(key, {
      sourceType: 'openapi',
      upstreamBaseUrl: `${origin}/v1`,
      tools: [tool('lookup', { httpPath: '/thing', httpMethod: 'GET' })],
    });
  };
  const composite = (member: IMcpServer) => {
    const key = `composite-${seq++}`;
    return seed(key, {
      sourceType: 'composite',
      compositeConfig: { members: [{ serverId: String(member._id) }] },
      tools: [tool('member_lookup', { origin: { serverId: String(member._id), serverKey: member.key, realName: 'lookup' } })],
    });
  };

  const call = (server: IMcpServer, name = 'lookup') => inTenant(() => executeMcpTool(server, name, {}));
  const failure = (promise: Promise<unknown>) => promise.then(
    () => { throw new Error('expected the call to fail'); },
    (error: unknown) => error as Error,
  );

  /** What the routes do with a failed call: the row of the request log, then read back through the database filters. */
  async function logFailure(server: IMcpServer, error: Error, toolName = 'lookup'): Promise<void> {
    const id = await logMcpRequest(dbName, {
      tenantId,
      projectId: project,
      serverId: String(server._id),
      serverKey: server.key,
      toolName,
      status: 'error',
      latencyMs: 1,
      requestPayload: { tool: toolName, arguments: {} },
      errorMessage: error.message,
      callerType: 'dashboard',
      transport: 'rest',
      sourceType: resolveSourceType(server),
    });
    expect(id).toBeTruthy();
  }

  const countByOutcome = async (server: IMcpServer): Promise<Record<McpLogOutcome, number>> => {
    const counts = {} as Record<McpLogOutcome, number>;
    for (const outcome of MCP_LOG_OUTCOMES) counts[outcome] = await countMcpRequestLogs(dbName, server, { outcome });
    return counts;
  };
  const only = (outcome: McpLogOutcome, n: number): Record<McpLogOutcome, number> => ({
    success: 0, error: 0, blocked: 0, rate_limited: 0, auth_required: 0, not_allowed: 0, [outcome]: n,
  });

  /** The rows the composite wrote for the member's own log (a `void` write inside the call): wait until `n` are there. */
  async function waitForRows(server: IMcpServer, n: number) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const rows = await listMcpRequestLogs(dbName, server, {});
      if (rows.length >= n) return rows;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`expected ${n} log rows`);
  }

  async function waitForLastError(server: IMcpServer): Promise<string | undefined> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const row = await inTenant(() => db.findMcpServerById(String(server._id)));
      if (row?.lastError?.message) return row.lastError.message;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return undefined;
  }

  const errorMetrics = (server: IMcpServer) => hoisted.metric.mock.calls.filter(([key, outcome]) => key === server.key && outcome === 'error');

  beforeAll(async () => {
    db = getDb();
    hoisted.getDatabase.mockImplementation(async () => getDb());
    const slug = `p11-upstream-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    dbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: 'Upstream error text', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(row._id);
  });

  beforeEach(() => {
    appConfig.setConfigSource({
      name: 'test',
      get: (key) => ({ MCP_STDIO_ENABLED: 'true', MCP_STDIO_ISOLATE_HOME: 'false' } as Record<string, string | undefined>)[key] ?? originalSource.get(key),
    });
    hoisted.getDatabase.mockImplementation(async () => getDb());
    hoisted.metric.mockReset();
    fake = fakeStdioServer();
    hoisted.spawn.mockReset();
    hoisted.spawn.mockImplementation(fake.spawn);
    upstream.rpc = 'is-error';
    upstream.httpStatus = 500;
  });

  afterAll(() => {
    appConfig.setConfigSource(originalSource);
  });

  // ── a remote server ──────────────────────────────────────────────────────

  it('a remote server\'s failed result and JSON-RPC error: not an outcome of Console, an `error` row, counted in its health', async () => {
    for (const mode of ['is-error', 'rpc-error'] as const) {
      for (const hostile of HOSTILE_UPSTREAM_TEXTS) {
        upstream.rpc = mode;
        upstream.text = hostile.text;
        const server = await remoteServer();
        const error = await failure(call(server));
        const label = `${mode}: ${hostile.name}`;
        expect(error.message, label).toBe(`Upstream error: ${hostile.text}${mode === 'rpc-error' ? ' (code -32000)' : ''}`);
        expectNotForged(error.message, label);

        await logFailure(server, error);
        expect(await countByOutcome(server), label).toEqual(only('error', 1));
        const rows = await listMcpRequestLogs(dbName, server, { outcome: 'error' });
        expect(rows.map((row) => classifyMcpLogOutcome(row)), label).toEqual(['error']);

        // The failure is part of the server's health, whatever the text claims to be.
        expect(errorMetrics(server), label).toHaveLength(1);
        expect(await waitForLastError(server), label).toBe(error.message);
      }
    }
  });

  it('an HTTP error of an OpenAPI server keeps Console\'s own start, so its body cannot be an outcome either', async () => {
    for (const hostile of HOSTILE_UPSTREAM_TEXTS) {
      upstream.text = hostile.text;
      const server = await openApiServer();
      const error = await failure(call(server));
      expect(error.message, hostile.name).toBe(`Upstream API error (500): ${hostile.text}`);
      expectNotForged(error.message, hostile.name);

      await logFailure(server, error);
      expect(await countByOutcome(server), hostile.name).toEqual(only('error', 1));
      expect(errorMetrics(server), hostile.name).toHaveLength(1);
      expect(await waitForLastError(server), hostile.name).toBe(error.message);
    }
  });

  // ── a stdio server ───────────────────────────────────────────────────────

  it('a stdio server\'s failed result and JSON-RPC error: not an outcome of Console, an `error` row, counted in its health', async () => {
    for (const kind of ['result', 'rpc-error'] as const) {
      for (const hostile of HOSTILE_UPSTREAM_TEXTS) {
        fake.script = kind === 'result'
          ? { kind: 'result', result: { isError: true, content: [{ type: 'text', text: hostile.text }] } }
          : { kind: 'rpc-error', message: hostile.text };
        const server = await stdioServer();
        const error = await failure(call(server));
        const label = `${kind}: ${hostile.name}`;
        expect(error.message, label).toBe(`Upstream error: ${hostile.text}`);
        expectNotForged(error.message, label);

        await logFailure(server, error);
        expect(await countByOutcome(server), label).toEqual(only('error', 1));
        expect(errorMetrics(server), label).toHaveLength(1);
        expect(await waitForLastError(server), label).toBe(error.message);
      }
    }
  });

  // ── a composite ──────────────────────────────────────────────────────────

  it('a member of a composite: the failure reaches the caller as it is, and the member\'s own log row is an `error`', async () => {
    for (const hostile of HOSTILE_UPSTREAM_TEXTS) {
      upstream.rpc = 'is-error';
      upstream.text = hostile.text;
      const member = await remoteServer();
      const outer = await composite(member);
      const error = await failure(call(outer, 'member_lookup'));
      expect(error.message, hostile.name).toBe(`Upstream error: ${hostile.text}`);
      expectNotForged(error.message, hostile.name);

      const rows = await waitForRows(member, 1);
      expect(rows.map((row) => row.errorMessage), hostile.name).toEqual([`Upstream error: ${hostile.text}`]);
      expect(await countByOutcome(member), hostile.name).toEqual(only('error', 1));
    }
  });

  // ── the control: what Console decides itself ─────────────────────────────

  it('a disabled tool and an unknown tool are Console\'s own refusals: their outcome stays, and a disabled tool is not counted against the server', async () => {
    const server = await remoteServer({ metadata: { disabledTools: ['lookup'] } });

    const disabled = await failure(call(server));
    expect(disabled.message).toBe(`Tool "lookup" is disabled on MCP server "${server.name}"`);
    // A refusal of Console's is a policy outcome: it is not an error of the server.
    expect(errorMetrics(server)).toHaveLength(0);
    await logFailure(server, disabled);

    const unknown = await failure(call(server, 'nothing_here'));
    expect(unknown.message).toBe('Unknown tool');
    await logFailure(server, unknown, 'nothing_here');

    expect(await countByOutcome(server)).toEqual(only('not_allowed', 2));
  });
});
