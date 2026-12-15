/**
 * The API token in a custom header on the MCP protocol routes (/api/client/v1/mcp/:serverKey/message and /sse), through
 * the REAL route wrapper, plugin and gate, with the server records in a REAL database (SQLite, MongoDB, and PostgreSQL
 * when PARITY_POSTGRES_URL is set). Token authentication is stood in for (a token string maps to a context), and so is
 * the global hook (`admitMcpHeaderCredential` is registered as the hook; the real global hook is the other test file),
 * and the upstream tool call.
 *
 * Every behaviour is pinned both ways: what is allowed and what is refused. Whatever happens, the secret never shows
 * up in a response, a log line, a request-log payload or a tool call (checked after every test).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  tokens: new Map<string, unknown>(),
  authHeaders: [] as string[],
  executeMcpTool: vi.fn(),
  logMcpRequest: vi.fn(),
  getMcpServerByKey: vi.fn(),
  assertApiRequestRate: vi.fn(),
  resolveDelegatedCaller: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/core/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/logger')>()),
  createLogger: () => hoisted.log,
  logger: hoisted.log,
}));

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

vi.mock('@/lib/services/apiTokenAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/apiTokenAuth')>();
  return {
    ...actual,
    requireApiTokenFromHeader: async (header: string | null | undefined) => {
      hoisted.authHeaders.push(String(header));
      const context = hoisted.tokens.get(String(header).replace(/^Bearer /, ''));
      if (!context) {
        throw new actual.ApiTokenAuthError(header ? 'Invalid API token' : 'Missing or invalid authorization header', 401);
      }
      return context;
    },
  };
});

vi.mock('@/lib/services/mcp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/mcp')>();
  // the real lookup, spied on: how many reads a request makes is part of what is pinned
  hoisted.getMcpServerByKey.mockImplementation(actual.getMcpServerByKey);
  return {
    ...actual,
    executeMcpTool: hoisted.executeMcpTool,
    logMcpRequest: hoisted.logMcpRequest,
    getMcpServerByKey: hoisted.getMcpServerByKey,
  };
});

vi.mock('@/lib/limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/limits')>()),
  assertApiRequestRate: hoisted.assertApiRequestRate,
}));

vi.mock('@/lib/iam/delegationGate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/iam/delegationGate')>()),
  resolveDelegatedCaller: hoisted.resolveDelegatedCaller,
}));

import type { DatabaseProvider, IMcpServer, IUser } from '@/lib/database';
import type { UserServicePermissions } from '@/lib/security/rbac';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { resetEnforceStatsForTests } from '@/lib/iam/enforce';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetProjectNarrowingCachesForTests } from '@/lib/iam/projectNarrowing';
import { sseSessionCount } from '@/lib/services/mcp/sseSessionManager';
import { mcpHeaderAuthRouteConfig, resetMcpHeaderRefusalThrottleForTests } from '@/server/api/mcpHeaderCredential';
import { clientMcpApiPlugin } from '@/server/api/plugins/client-mcp';
import { clientMcpConsoleApiPlugin } from '@/server/api/plugins/client-mcp-console';
import { withClientApiRequestContext } from '@/server/api/fastify-utils';
import { describeForEachProvider } from '../integration/db-parity.helper';
import { buildMcpTestApp, connectSse, eventually, listenOnLoopback, rawRequest, type SseConnection } from '../helpers/mcp-http';

const HEADER = 'X-API-Key';
/** The service permissions a connector token may have: the MCP service and nothing else. */
const MCP_ONLY: UserServicePermissions = { mcp: 'write' };
const secretOf = (label: string) => `cpeer_${createHash('sha256').update(`mcp-header-auth:${label}`).digest('hex')}`;

/** Every secret handed out in this file: none of them may show up anywhere but in `Authorization` / the header. */
const issued = new Set<string>();

function dump(value: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(value, (_key, item) => {
    if (item instanceof Error) return { name: item.name, message: item.message, stack: item.stack };
    if (typeof item === 'object' && item !== null) {
      if (seen.has(item)) return '[circular]';
      seen.add(item);
    }
    return item;
  }) ?? '';
}

function leaks(text: string): string[] {
  return [...issued].filter((secret) => text.includes(secret));
}

interface Rpc {
  error?: { code: number; message: string };
  result?: { isError?: boolean; content?: Array<{ text: string }>; tools?: Array<{ name: string }> };
}

describeForEachProvider('API token in a custom header on the MCP protocol routes', (getDb) => {
  let db: DatabaseProvider;
  let seq = 0;
  let tenantA: { id: string; dbName: string; owner: IUser };
  let tenantB: { id: string; dbName: string; owner: IUser };
  let app: FastifyInstance;
  let port = 0;
  const open: SseConnection[] = [];

  /** What every request in a test returned (status, headers, body): the secret must not be in it. */
  const transcript: unknown[] = [];
  /** The headers and the marker a request carried when the route took it, and its marker when it was answered. */
  const seenAtRoute: Array<{ headers: Record<string, unknown>; marker: unknown }> = [];
  const finalMarkers: Array<{ url: string; marker: unknown }> = [];
  const hubHandler = vi.fn();

  const inTenant = <T>(dbName: string, fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  async function makeTenant(label: string) {
    const slug = `mcphc-${label}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 7)}`;
    const dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: `MCP HC ${label}`, slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    const id = String(tenant._id);
    const owner = await inTenant(dbName, () => db.createUser({
      tenantId: id, email: `owner-${slug}@example.test`, name: 'Owner', password: '$2b$10$x', role: 'owner', licenseId: 'FREE', features: [],
    })) as IUser;
    return { id, dbName, owner };
  }

  async function seedServer(
    tenant: { id: string; dbName: string },
    key: string,
    options: { headerAuth?: unknown; exposure?: Record<string, unknown>; projectId?: string; owner?: { kind: 'agent'; agentId: string } | { kind: 'person'; userId: string }; omitHeaderAuth?: boolean; access?: unknown } = {},
  ): Promise<IMcpServer> {
    const exposure = options.exposure ?? {
      protocols: ['streamable-http', 'sse'],
      accessMode: 'token',
      ...(options.omitHeaderAuth || options.headerAuth === undefined ? {} : { headerAuth: options.headerAuth }),
    };
    return inTenant(tenant.dbName, () => db.createMcpServer({
      tenantId: tenant.id,
      projectId: options.projectId ?? 'proj-1',
      key,
      name: key,
      sourceType: 'remote',
      remoteConfig: { url: 'https://mcp.example.test/mcp', transport: 'streamable-http' },
      upstreamAuth: { type: 'none' },
      exposure,
      status: 'active',
      endpointSlug: `slug-${key}`,
      totalRequests: 0,
      createdBy: 'tester',
      tools: [{ name: 'lookup', description: 'Look up', inputSchema: { type: 'object', properties: {} } }],
      ...(options.owner ? { owner: options.owner } : {}),
      ...(options.access ? { access: options.access } : {}),
    } as never)) as Promise<IMcpServer>;
  }

  /** Registers a token for the stand-in authentication and returns its secret. */
  function token(
    label: string,
    tenant = tenantA,
    options: {
      servers?: IMcpServer[] | null;
      projectId?: string;
      /** The token's service permissions: `null` (the default) is an unscoped token, which inherits its owner's. */
      permissions?: UserServicePermissions | null;
      /** The account the token belongs to (default: the workspace owner). */
      owner?: IUser;
    } = {},
  ): string {
    const secret = secretOf(label);
    issued.add(secret);
    const owner = options.owner ?? tenant.owner;
    hoisted.tokens.set(secret, {
      token: secret,
      tokenRecord: {
        _id: `tok-${label}`,
        userId: String(owner._id),
        servicePermissions: options.permissions ?? null,
        allowedMcpServerIds: options.servers ? options.servers.map((server) => String(server._id)) : null,
      },
      tenant: { licenseType: 'FREE' },
      tenantId: tenant.id,
      tenantSlug: 'acme',
      tenantDbName: tenant.dbName,
      projectId: options.projectId ?? 'proj-1',
      user: owner,
    });
    return secret;
  }

  const unique = (base: string) => `${base}-${seq++}`;

  const stubHubs: FastifyPluginAsync = async (instance) => {
    // The shape of the hub catalog route of the enterprise module: a static `hubs` segment next to `:serverKey/sse`,
    // authenticated with the token wrapper, and not flagged for header credentials.
    instance.get('/client/v1/mcp/hubs/sse', withClientApiRequestContext(async (_request, reply) => {
      hubHandler();
      return reply.code(200).send({ hubs: [] });
    }));
  };

  const ungatedHandler = vi.fn();
  const stubUngated: FastifyPluginAsync = async (instance) => {
    // A route that carries the flag the global hook looks for but passes no gate: it must refuse the channel, never serve it.
    instance.post('/client/v1/mcp-probe/ungated', { config: mcpHeaderAuthRouteConfig() }, withClientApiRequestContext(async (_request, reply) => {
      ungatedHandler();
      return reply.code(200).send({ ok: true });
    }, { rbac: false }));
  };

  const plugins: FastifyPluginAsync = async (instance) => {
    instance.addHook('preHandler', async (request) => {
      seenAtRoute.push({ headers: { ...request.headers }, marker: request.mcpHeaderAuth ? { ...request.mcpHeaderAuth } : undefined });
    });
    instance.addHook('onResponse', async (request) => {
      finalMarkers.push({ url: request.url, marker: request.mcpHeaderAuth ? { ...request.mcpHeaderAuth } : undefined });
    });
    await instance.register(clientMcpConsoleApiPlugin);
    await instance.register(stubHubs);
    await instance.register(stubUngated);
    await instance.register(clientMcpApiPlugin);
  };

  const base = (key: string) => `/api/client/v1/mcp/${key}`;

  async function call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) {
    const response = await app.inject({
      method,
      url,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
    const parsed = response.body ? (() => { try { return JSON.parse(response.body); } catch { return response.body; } })() : undefined;
    transcript.push({ status: response.statusCode, headers: response.headers, body: response.body });
    // the audit-side hooks of the app run after the answer is sent
    await new Promise((resolve) => setImmediate(resolve));
    return { status: response.statusCode, body: parsed as Record<string, unknown> & Rpc, headers: response.headers };
  }

  const rpc = (key: string, body: unknown, headers: Record<string, string>, path: 'message' | 'sse' = 'message') =>
    call('POST', `${base(key)}/${path}`, headers, body);
  const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} };
  const LIST = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };
  const PING = { jsonrpc: '2.0', id: 3, method: 'ping' };
  const NOTE = { jsonrpc: '2.0', method: 'notifications/initialized' };
  const CALL = { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'lookup', arguments: { q: 'x' } } };
  const viaHeader = (secret: string, name = HEADER) => ({ [name]: secret });
  const viaBearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

  /** The body every refusal that is not a scope refusal must have: the answer to a bad token. */
  const GENERIC_401 = { status: 401, body: { error: 'Invalid API token' } };

  const shapeOf = (response: { status: number; body: unknown }) => ({ status: response.status, body: response.body });

  async function expectGeneric401(response: { status: number; body: unknown }) {
    expect({ status: response.status, body: response.body }).toEqual(GENERIC_401);
  }

  beforeAll(async () => {
    db = getDb();
    hoisted.getDatabase.mockImplementation(async () => getDb());
    tenantA = await makeTenant('a');
    tenantB = await makeTenant('b');
  }, 60_000);

  beforeEach(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    vi.clearAllMocks();
    hoisted.authHeaders.length = 0;
    transcript.length = 0;
    seenAtRoute.length = 0;
    finalMarkers.length = 0;
    resetMcpHeaderRefusalThrottleForTests();
    resetPrincipalCacheForTests();
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    resetProjectNarrowingCachesForTests();
    resetEnforceStatsForTests();
    hoisted.executeMcpTool.mockResolvedValue({ result: { found: 1 }, latencyMs: 4 });
    hoisted.logMcpRequest.mockResolvedValue(undefined);
    hoisted.assertApiRequestRate.mockResolvedValue({});
    hoisted.resolveDelegatedCaller.mockResolvedValue(null);
    app = await buildMcpTestApp(plugins, { admitHeaderCredential: true });
  });

  afterEach(async () => {
    open.splice(0).forEach((connection) => connection.close());
    await app?.close();
    await eventually(() => sseSessionCount() === 0, 'every session is gone after the connections close').catch(() => {
      // a leaked session of a failed test must not hide the failure
    });
    // The secret is in `Authorization` (and the header it came in) and nowhere else: not in an answer, a log line, a
    // request-log row or a tool call.
    expect(leaks(dump(transcript)), 'the secret is in a response').toEqual([]);
    expect(leaks(dump(Object.values(hoisted.log).map((fn) => fn.mock.calls))), 'the secret is in a log line').toEqual([]);
    expect(leaks(dump(hoisted.logMcpRequest.mock.calls)), 'the secret is in a request-log row').toEqual([]);
    expect(leaks(dump(hoisted.executeMcpTool.mock.calls)), 'the secret reached a tool call').toEqual([]);
    // (a request whose Authorization was present keeps whatever else it sent: only an admitted one is held to this)
    for (const seen of seenAtRoute.filter((entry) => entry.marker !== undefined)) {
      const carriers = Object.entries(seen.headers).filter(([, value]) => leaks(dump(value)).length > 0).map(([name]) => name);
      expect(carriers.filter((name) => name !== 'authorization'), 'the secret is under another header name').toEqual([]);
    }
  });

  /** A server with header authentication ON under `X-API-Key` and a token limited to it and to the MCP service. */
  async function enabledServer(label: string, name = HEADER) {
    const server = await seedServer(tenantA, unique(label), { headerAuth: { enabled: true, headerName: name } });
    return { server, key: server.key, secret: token(unique(`${label}-tok`), tenantA, { servers: [server], permissions: MCP_ONLY }) };
  }

  // ── allowed ──────────────────────────────────────────────────────────────

  describe('allowed: header authentication on, a token limited to the server', () => {
    it('serves initialize, tools/list, ping and notifications on /message, answered like Bearer', async () => {
      const { key, secret } = await enabledServer('allow');
      const init = await rpc(key, INIT, viaHeader(secret));
      expect(init.status).toBe(200);
      expect(init.body.result).toMatchObject({ protocolVersion: expect.any(String), capabilities: { tools: { listChanged: false } } });
      const list = await rpc(key, LIST, viaHeader(secret));
      expect(list.status).toBe(200);
      expect(list.body.result?.tools?.map((tool) => tool.name)).toEqual(['lookup']);
      expect((await rpc(key, PING, viaHeader(secret))).body).toMatchObject({ result: {} });
      expect((await rpc(key, NOTE, viaHeader(secret))).status).toBe(202);
      // the same calls over Bearer answer the same
      expect((await rpc(key, INIT, viaBearer(secret))).body).toEqual(init.body);
      expect((await rpc(key, LIST, viaBearer(secret))).body).toEqual(list.body);
    });

    it('serves a tool call, and the request log records the channel and the header NAME only', async () => {
      const { key, secret } = await enabledServer('toolcall');
      const response = await rpc(key, CALL, viaHeader(secret));
      expect(response.status).toBe(200);
      expect(response.body.result).toMatchObject({ isError: false });
      expect(hoisted.executeMcpTool).toHaveBeenCalledTimes(1);
      expect(hoisted.logMcpRequest).toHaveBeenCalledTimes(1);
      const row = hoisted.logMcpRequest.mock.calls[0][1] as { requestPayload: Record<string, unknown>; callerTokenId: string };
      expect(row.requestPayload).toMatchObject({ tool: 'lookup', arguments: { q: 'x' }, _credential: { channel: 'header', header: 'x-api-key' } });
      expect(row.callerTokenId).toMatch(/^tok-toolcall/);
    });

    it('a tool call over the header runs exactly like one over Bearer: same arguments, same log row except `_credential`', async () => {
      const { key, secret } = await enabledServer('same');
      await rpc(key, CALL, viaBearer(secret));
      await rpc(key, CALL, viaHeader(secret));
      const [bearerRun, headerRun] = hoisted.executeMcpTool.mock.calls;
      expect(headerRun.slice(1)).toEqual(bearerRun.slice(1));
      expect(String((headerRun[0] as IMcpServer)._id)).toBe(String((bearerRun[0] as IMcpServer)._id));
      const [bearerRow, headerRow] = hoisted.logMcpRequest.mock.calls.map((callArgs) => callArgs[1] as { requestPayload: Record<string, unknown> });
      expect(bearerRow.requestPayload).not.toHaveProperty('_credential');
      const { _credential, ...rest } = headerRow.requestPayload;
      expect(_credential).toEqual({ channel: 'header', header: 'x-api-key' });
      expect({ ...headerRow, requestPayload: rest }).toEqual({ ...bearerRow, requestPayload: bearerRow.requestPayload });
    });

    it('serves POST /sse (streamable HTTP on the advertised URL)', async () => {
      const { key, secret } = await enabledServer('postsse');
      const response = await rpc(key, LIST, viaHeader(secret), 'sse');
      expect(response.status).toBe(200);
      expect(response.body.result?.tools?.map((tool) => tool.name)).toEqual(['lookup']);
    });

    it('the header name is matched case-insensitively, in the setting and in the request', async () => {
      const { key, secret } = await enabledServer('case', 'X-API-KEY');
      for (const name of ['x-api-key', 'X-Api-Key', 'X-API-KEY']) {
        expect((await rpc(key, PING, viaHeader(secret, name))).status, name).toBe(200);
      }
    });

    it('a name that does not start with x- works the same (Claude-approved names are free)', async () => {
      const { key, secret } = await enabledServer('plainname', 'Api-Key');
      expect((await rpc(key, PING, viaHeader(secret, 'api-key'))).status).toBe(200);
    });

    it('GET /sse opens the stream and an SSE session message is accepted, both over the header', async () => {
      const { server, key, secret } = await enabledServer('stream');
      port = await listenOnLoopback(app);
      const stream = await connectSse(port, `${base(key)}/sse`, viaHeader(secret));
      open.push(stream);
      expect(stream.status).toBe(200);
      const endpoint = await stream.waitForEvent((event) => event.event === 'endpoint');
      expect(endpoint.data).toMatch(new RegExp(`^/api/client/v1/mcp/${key}/message\\?sessionId=`));
      const posted = await rawRequest(port, {
        method: 'POST',
        path: endpoint.data,
        headers: { 'content-type': 'application/json', ...viaHeader(secret) },
        body: JSON.stringify(PING),
      });
      expect(posted.status).toBe(202);
      const message = await stream.waitForEvent((event) => event.event === 'message');
      expect(JSON.parse(message.data)).toMatchObject({ id: 3, result: {} });
      // the session belongs to the token: the same session through a message POST with no credential is refused
      const anonymous = await rawRequest(port, { method: 'POST', path: endpoint.data, headers: { 'content-type': 'application/json' }, body: JSON.stringify(PING) });
      expect(anonymous.status).toBe(401);
      // and a refused channel cannot post into it either: the setting was turned off
      await inTenant(tenantA.dbName, () => db.updateMcpServer(String(server._id), {
        exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token', headerAuth: { enabled: false, headerName: HEADER } },
      } as never));
      const afterOff = await rawRequest(port, { method: 'POST', path: endpoint.data, headers: { 'content-type': 'application/json', ...viaHeader(secret) }, body: JSON.stringify(PING) });
      expect(afterOff.status).toBe(401);
      expect(JSON.parse(afterOff.body)).toEqual({ error: 'Invalid API token' });
      transcript.push(posted, anonymous, afterOff);
    });

    it('GET /sse refuses the stream (no session is opened) for every refusal', async () => {
      const off = await seedServer(tenantA, unique('sse-off'));
      const { key, secret } = await enabledServer('sse-refuse');
      const unscoped = token(unique('sse-unscoped'));
      port = await listenOnLoopback(app);
      const wrongName = await connectSse(port, `${base(key)}/sse`, viaHeader(secret, 'X-Other-Key'));
      const notEnabled = await connectSse(port, `${base(off.key)}/sse`, viaHeader(token(unique('sse-offtok'), tenantA, { servers: [off], permissions: MCP_ONLY })));
      const notScoped = await connectSse(port, `${base(key)}/sse`, viaHeader(unscoped));
      open.push(wrongName, notEnabled, notScoped);
      expect([wrongName.status, notEnabled.status, notScoped.status]).toEqual([401, 401, 403]);
      expect(sseSessionCount()).toBe(0);
      expect(JSON.parse(wrongName.raw())).toEqual({ error: 'Invalid API token' });
      expect(JSON.parse(notEnabled.raw())).toEqual({ error: 'Invalid API token' });
      transcript.push(wrongName.raw(), notEnabled.raw(), notScoped.raw());
    });
  });

  // ── Bearer is unchanged ──────────────────────────────────────────────────

  describe('Authorization: Bearer keeps working, whatever the server says', () => {
    it.each([
      ['no header authentication', undefined],
      ['switched off, name remembered', { enabled: false, headerName: HEADER }],
      ['a stored null', null],
      ['switched on', { enabled: true, headerName: HEADER }],
    ])('%s', async (_label, headerAuth) => {
      const server = await seedServer(tenantA, unique('bearer'), { headerAuth });
      // an UNSCOPED token: the scope rule belongs to the header channel only
      const secret = token(unique('bearer-tok'));
      const response = await rpc(server.key, CALL, viaBearer(secret));
      expect(response.status).toBe(200);
      expect(hoisted.executeMcpTool).toHaveBeenCalledTimes(1);
      expect(hoisted.logMcpRequest.mock.calls[0][1]).toMatchObject({ requestPayload: expect.not.objectContaining({ _credential: expect.anything() }) });
      expect(seenAtRoute.at(-1)?.marker).toBeUndefined();
    });

    it('Authorization wins: the custom header is not looked at, and its token is never used', async () => {
      const { key, secret } = await enabledServer('both');
      const bearer = token(unique('bearer-wins'));
      const response = await rpc(key, PING, { ...viaBearer(bearer), ...viaHeader(secret) });
      // the Bearer token is not limited to the server and the server accepts Bearer from any token: allowed
      expect(response.status).toBe(200);
      expect(hoisted.authHeaders).toEqual([`Bearer ${bearer}`]);
      expect(seenAtRoute.at(-1)?.marker).toBeUndefined();
      // the custom header is left where it was
      expect(seenAtRoute.at(-1)?.headers['x-api-key']).toBe(secret);
    });

    it('a bad Authorization is not rescued by a good custom header', async () => {
      const { key, secret } = await enabledServer('badauth');
      await expectGeneric401(await rpc(key, PING, { authorization: `Bearer ${secretOf('nobody')}`, ...viaHeader(secret) }));
      await expectGeneric401(await rpc(key, PING, { authorization: 'Bearer not-a-token', ...viaHeader(secret) }));
      expect(hoisted.authHeaders.every((header) => !header.includes(secret))).toBe(true);
    });

    it('a non-Bearer Authorization is not rescued either', async () => {
      const { key, secret } = await enabledServer('basic');
      const response = await rpc(key, PING, { authorization: 'Basic dXNlcjpwYXNz', ...viaHeader(secret) });
      expect(response.status).toBe(401);
      expect(hoisted.authHeaders).toEqual(['Basic dXNlcjpwYXNz']);
    });
  });

  // ── refused: the generic 401 ─────────────────────────────────────────────

  describe('refused with the answer of a bad token (401 Invalid API token)', () => {
    it.each([
      ['no header authentication at all', undefined],
      ['switched off, name remembered', { enabled: false, headerName: HEADER }],
      ['a stored null', null],
      ['enabled is the string "true"', { enabled: 'true', headerName: HEADER }],
      ['enabled without a name', { enabled: true }],
      ['a name that is reserved by now', { enabled: true, headerName: 'Cookie' }],
      ['a name that is not a name', { enabled: true, headerName: 'two words' }],
    ])('feature off: %s', async (_label, headerAuth) => {
      const server = await seedServer(tenantA, unique('off'), { headerAuth });
      const secret = token(unique('off-tok'), tenantA, { servers: [server], permissions: MCP_ONLY });
      await expectGeneric401(await rpc(server.key, CALL, viaHeader(secret)));
      expect(hoisted.executeMcpTool).not.toHaveBeenCalled();
      expect(finalMarkers.at(-1)?.marker).toEqual({ headerName: 'x-api-key', refusal: 'not_enabled' });
    });

    it('a valid token under another header name than the one the server named', async () => {
      const { key, secret } = await enabledServer('wrongname');
      for (const name of ['X-Other-Key', 'X-API-Key-2', 'Api-Key', 'X-Token']) {
        await expectGeneric401(await rpc(key, PING, viaHeader(secret, name)));
      }
      expect(finalMarkers.at(-1)?.marker).toEqual({ headerName: 'x-token', refusal: 'name_mismatch' });
      expect(hoisted.executeMcpTool).not.toHaveBeenCalled();
    });

    it('the gate also stops ping and notifications (they load no server)', async () => {
      const server = await seedServer(tenantA, unique('gatedall'));
      const secret = token(unique('gatedall-tok'), tenantA, { servers: [server], permissions: MCP_ONLY });
      for (const body of [PING, NOTE, INIT, LIST, CALL]) {
        await expectGeneric401(await rpc(server.key, body, viaHeader(secret)));
        await expectGeneric401(await rpc(server.key, body, viaHeader(secret), 'sse'));
      }
    });

    it('unknown server key, another project, an agent-owned server: 401, not 404', async () => {
      const { secret } = await enabledServer('exists');
      await expectGeneric401(await rpc(unique('no-such-key'), PING, viaHeader(secret)));

      const elsewhere = await seedServer(tenantA, unique('other-project'), { headerAuth: { enabled: true, headerName: HEADER }, projectId: 'proj-2' });
      const inOther = token(unique('other-project-tok'), tenantA, { servers: [elsewhere], permissions: MCP_ONLY }); // the token works in proj-1
      await expectGeneric401(await rpc(elsewhere.key, PING, viaHeader(inOther)));
      expect(finalMarkers.at(-1)?.marker).toEqual({ headerName: 'x-api-key', refusal: 'server_not_found' });

      for (const owner of [{ kind: 'agent', agentId: 'agent-1' }, { kind: 'person', userId: 'user-1' }] as const) {
        const owned = await seedServer(tenantA, unique('owned'), { headerAuth: { enabled: true, headerName: HEADER }, owner });
        await expectGeneric401(await rpc(owned.key, PING, viaHeader(token(unique('owned-tok'), tenantA, { servers: [owned], permissions: MCP_ONLY }))));
      }
    });

    it('a token of another workspace cannot reach a server by its key', async () => {
      const { key } = await enabledServer('tenant-a');
      const foreign = token(unique('foreign'), tenantB); // has no server of that key
      await expectGeneric401(await rpc(key, PING, viaHeader(foreign)));
      // the same key in the other workspace, with the setting on, is that workspace's own server (never A's)
      const own = await seedServer(tenantB, key, { headerAuth: { enabled: true, headerName: HEADER } });
      const ownSecret = token(unique('foreign-scoped'), tenantB, { servers: [own], permissions: MCP_ONLY });
      expect((await rpc(key, PING, viaHeader(ownSecret))).status).toBe(200);
      // and a token of A limited to A's server cannot be used against B's server of the same key
      const aServer = (await inTenant(tenantA.dbName, () => db.findMcpServerByKey(key, 'proj-1')))!;
      expect(String(aServer._id)).not.toBe(String(own._id));
    });

    it('a token that is not known at all, in the header, answers like a bad Bearer token', async () => {
      const { key } = await enabledServer('unknown-token');
      const viaHeaderResponse = await rpc(key, PING, viaHeader(secretOf('never-issued')));
      const viaBearerResponse = await rpc(key, PING, viaBearer(secretOf('never-issued')));
      await expectGeneric401(viaHeaderResponse);
      expect({ status: viaHeaderResponse.status, body: viaHeaderResponse.body }).toEqual({ status: viaBearerResponse.status, body: viaBearerResponse.body });
    });

    it('every refusal looks the same from the outside: the same status and body, whatever the reason', async () => {
      const on = await enabledServer('same-401');
      const off = await seedServer(tenantA, unique('same-401-off'));
      const offToken = token(unique('same-401-offtok'), tenantA, { servers: [off], permissions: MCP_ONLY });
      const answers = [
        await rpc(on.key, PING, viaHeader(on.secret, 'X-Wrong')),        // name mismatch
        await rpc(off.key, PING, viaHeader(offToken)),                   // not enabled
        await rpc(unique('nope'), PING, viaHeader(on.secret)),           // unknown server
        await rpc(on.key, PING, viaHeader(secretOf('unknown'))),         // bad token
      ];
      const shapes = answers.map((answer) => ({ status: answer.status, body: dump(answer.body), type: answer.headers['content-type'] }));
      expect(new Set(shapes.map((shape) => JSON.stringify(shape))).size).toBe(1);
      expect(shapes[0]).toMatchObject({ status: 401, body: '{"error":"Invalid API token"}' });
      // ... and the reason is on the record the audit row is made from
      expect(finalMarkers.slice(0, 3).map((entry) => (entry.marker as { refusal?: string })?.refusal)).toEqual(['name_mismatch', 'not_enabled', 'server_not_found']);
      expect((finalMarkers[3].marker as { refusal?: string } | undefined)?.refusal).toBeUndefined();
    });

    it('the reason goes to one throttled warning per tenant, server and reason; it names the header and never the secret', async () => {
      const { key, secret } = await enabledServer('warn');
      for (let attempt = 0; attempt < 4; attempt++) await rpc(key, PING, viaHeader(secret, 'X-Wrong'));
      const refused = () => hoisted.log.warn.mock.calls.filter(([message]) => message === 'MCP header credential refused');
      expect(refused()).toHaveLength(1);
      expect(refused()[0][1]).toEqual({ tenantId: tenantA.id, serverKey: key, headerName: 'x-wrong', reason: 'name_mismatch' });
      await rpc(unique('gone'), PING, viaHeader(secret)); // another reason: another line
      expect(refused()).toHaveLength(2);
      expect(refused()[1][1]).toMatchObject({ reason: 'server_not_found' });
      // after the interval the same refusal is logged again
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(Date.now() + 31_000);
        await rpc(key, PING, viaHeader(secret, 'X-Wrong'));
      } finally {
        vi.useRealTimers();
      }
      expect(refused()).toHaveLength(3);
    });

    it('the refusal bodies carry neither the header name nor the secret', async () => {
      const { key, secret } = await enabledServer('noecho');
      const answers = [
        await rpc(key, PING, viaHeader(secret, 'X-Secret-Name-Probe')),
        await rpc(unique('probe'), PING, viaHeader(secret, 'X-Secret-Name-Probe')),
      ];
      for (const answer of answers) {
        expect(dump(answer.body).toLowerCase()).not.toContain('x-secret-name-probe');
        expect(dump(answer.headers).toLowerCase()).not.toContain('x-secret-name-probe');
      }
    });

    it('a setting that is turned off or renamed applies to the very next request (nothing is cached)', async () => {
      const { server, key, secret } = await enabledServer('live');
      expect((await rpc(key, PING, viaHeader(secret))).status).toBe(200);
      const setting = (headerAuth: unknown) => inTenant(tenantA.dbName, () => db.updateMcpServer(String(server._id), {
        exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token', headerAuth },
      } as never));
      await setting({ enabled: false, headerName: HEADER });
      await expectGeneric401(await rpc(key, PING, viaHeader(secret)));
      await setting({ enabled: true, headerName: 'Api-Key' });
      await expectGeneric401(await rpc(key, PING, viaHeader(secret))); // the old name
      expect((await rpc(key, PING, viaHeader(secret, 'Api-Key'))).status).toBe(200);
    });
  });

  // ── the token must be limited to the server and to the MCP service ───────

  describe('the token must be limited to this server and to the MCP service', () => {
    const NOT_SCOPED = {
      status: 403,
      body: { error: expect.stringContaining('limited to this MCP server and to the MCP service'), code: 'mcp_header_token_not_scoped' },
    };
    const refusalOfLastRequest = () => (finalMarkers.at(-1)?.marker as { refusal?: string } | undefined)?.refusal;

    /** A fresh account of the workspace that is not its owner, for a token whose owner may be left out of an access list. */
    async function makeMember(label: string): Promise<IUser> {
      const slug = `member-${label}-${seq++}`;
      return inTenant(tenantA.dbName, () => db.createUser({
        tenantId: tenantA.id, email: `${slug}@example.test`, name: slug, password: '$2b$10$x', role: 'user', licenseId: 'FREE', features: [],
      })) as Promise<IUser>;
    }

    describe('allowed', () => {
      it.each([
        ['mcp write', { mcp: 'write' }],
        ['mcp admin', { mcp: 'admin' }],
        ['mcp write and other services named none', { mcp: 'write', models: 'none', agents: 'none' }],
      ] as Array<[string, UserServicePermissions]>)('a token limited to this server with %s', async (_label, permissions) => {
        const server = await seedServer(tenantA, unique('allow-scope'), { headerAuth: { enabled: true, headerName: HEADER } });
        const secret = token(unique('allow-scope-tok'), tenantA, { servers: [server], permissions });
        expect((await rpc(server.key, CALL, viaHeader(secret))).status).toBe(200);
        expect((await rpc(server.key, LIST, viaHeader(secret), 'sse')).status).toBe(200);
        expect(hoisted.executeMcpTool).toHaveBeenCalledTimes(1);
      });

      it('a token whose limit lists only this server (twice) is limited to it', async () => {
        const server = await seedServer(tenantA, unique('twice'), { headerAuth: { enabled: true, headerName: HEADER } });
        const secret = token(unique('twice-tok'), tenantA, { servers: [server, server], permissions: MCP_ONLY });
        expect((await rpc(server.key, PING, viaHeader(secret))).status).toBe(200);
      });

      it('the rule belongs to the header channel: over Bearer the same broad tokens work as before', async () => {
        const { server, key } = await enabledServer('bearer-broad');
        const other = await seedServer(tenantA, unique('bearer-broad-other'));
        const broad = [
          token(unique('bb-unscoped')),                                                                       // no limit, no scope
          token(unique('bb-server-only'), tenantA, { servers: [server] }),                                    // this server, unscoped
          token(unique('bb-other-services'), tenantA, { servers: [server], permissions: { mcp: 'write', models: 'read' } }),
          token(unique('bb-two-servers'), tenantA, { servers: [server, other], permissions: MCP_ONLY }),
        ];
        for (const secret of broad) {
          expect((await rpc(key, CALL, viaBearer(secret))).status).toBe(200);
          expect(seenAtRoute.at(-1)?.marker).toBeUndefined();
        }
        expect(hoisted.executeMcpTool).toHaveBeenCalledTimes(broad.length);
      });
    });

    describe('refused with 403 mcp_header_token_not_scoped: the token can reach the server but is broader than allowed', () => {
      it('a token with no server limit', async () => {
        const { key } = await enabledServer('unlimited');
        const unlimited = token(unique('unlimited-tok'), tenantA, { permissions: MCP_ONLY });
        const response = await rpc(key, CALL, viaHeader(unlimited));
        expect({ status: response.status, body: response.body }).toEqual(NOT_SCOPED);
        expect(hoisted.executeMcpTool).not.toHaveBeenCalled();
        expect(finalMarkers.at(-1)?.marker).toEqual({ headerName: 'x-api-key', refusal: 'token_not_scoped' });
        // the same token is fine over Bearer
        expect((await rpc(key, PING, viaBearer(unlimited))).status).toBe(200);
      });

      it('a token limited to this server whose service permissions are not restricted (inherits its owner)', async () => {
        const { server, key } = await enabledServer('no-scope');
        const secret = token(unique('no-scope-tok'), tenantA, { servers: [server], permissions: null });
        const response = await rpc(key, CALL, viaHeader(secret));
        expect({ status: response.status, body: response.body }).toEqual(NOT_SCOPED);
        expect(hoisted.executeMcpTool).not.toHaveBeenCalled();
        expect(refusalOfLastRequest()).toBe('token_not_scoped');
        expect((await rpc(key, PING, viaBearer(secret))).status).toBe(200);
      });

      it.each([
        ['mcp and another service', { mcp: 'write', models: 'read' }],
        ['mcp and an admin service', { mcp: 'write', agents: 'admin' }],
      ] as Array<[string, UserServicePermissions]>)('a token limited to this server that also grants %s', async (_label, permissions) => {
        const server = await seedServer(tenantA, unique('other-service'), { headerAuth: { enabled: true, headerName: HEADER } });
        const secret = token(unique('other-service-tok'), tenantA, { servers: [server], permissions });
        const response = await rpc(server.key, PING, viaHeader(secret));
        expect({ status: response.status, body: response.body }).toEqual(NOT_SCOPED);
        expect(refusalOfLastRequest()).toBe('token_not_scoped');
      });

      it('an MCP-only token that also reaches other servers (a list with more than this one)', async () => {
        const { server, key } = await enabledServer('wider');
        const other = await seedServer(tenantA, unique('wider-other'));
        const secret = token(unique('wider-tok'), tenantA, { servers: [server, other], permissions: MCP_ONLY });
        const response = await rpc(key, PING, viaHeader(secret));
        expect({ status: response.status, body: response.body }).toEqual(NOT_SCOPED);
        expect(refusalOfLastRequest()).toBe('token_not_scoped');
      });

      it('a wholly unrestricted token (no limit, no scope), also on /sse', async () => {
        const { key } = await enabledServer('unscoped-sse');
        const unscoped = token(unique('unscoped-sse-tok'));
        expect(shapeOf(await rpc(key, PING, viaHeader(unscoped), 'sse'))).toEqual(NOT_SCOPED);
        expect(shapeOf(await rpc(key, PING, viaHeader(unscoped)))).toEqual(NOT_SCOPED);
      });

      it('a token that may reach the server through its access list (a listed member) is told, an unlisted one is not', async () => {
        const listed = await makeMember('listed');
        const unlisted = await makeMember('unlisted');
        const server = await seedServer(tenantA, unique('listed'), {
          headerAuth: { enabled: true, headerName: HEADER },
          access: { mode: 'selected', userIds: [String(listed._id)], groupIds: [] },
        });
        const asListed = token(unique('listed-tok'), tenantA, { permissions: MCP_ONLY, owner: listed });
        const asUnlisted = token(unique('unlisted-tok'), tenantA, { permissions: MCP_ONLY, owner: unlisted });
        expect(shapeOf(await rpc(server.key, PING, viaHeader(asListed)))).toEqual(NOT_SCOPED);
        await expectGeneric401(await rpc(server.key, PING, viaHeader(asUnlisted)));
        expect(refusalOfLastRequest()).toBe('server_not_reachable');
      });
    });

    describe('refused with the answer of a bad token (401): the token cannot reach the server, so nothing is said about it', () => {
      /** What a wrong header name answers on a server: the answer every other refusal must be identical to. */
      const wrongNameAnswer = (key: string, secret: string) => rpc(key, PING, viaHeader(secret, 'X-Wrong'));

      it('a token limited to server A, used on server B that has header authentication on under that name', async () => {
        const a = await enabledServer('reach-a');
        const b = await enabledServer('reach-b');
        const response = await rpc(b.key, CALL, viaHeader(a.secret));
        await expectGeneric401(response);
        expect(refusalOfLastRequest()).toBe('server_not_reachable');
        expect(hoisted.executeMcpTool).not.toHaveBeenCalled();
        // identical to a wrong header name on that server, in status, body and headers
        const wrong = await wrongNameAnswer(b.key, a.secret);
        expect(refusalOfLastRequest()).toBe('name_mismatch');
        expect({ status: response.status, body: response.body, type: response.headers['content-type'] })
          .toEqual({ status: wrong.status, body: wrong.body, type: wrong.headers['content-type'] });
        // and a server that does not exist, or has the feature off
        const off = await seedServer(tenantA, unique('reach-off'));
        for (const answer of [await rpc(off.key, CALL, viaHeader(a.secret)), await rpc(unique('reach-none'), CALL, viaHeader(a.secret))]) {
          expect({ status: answer.status, body: answer.body, type: answer.headers['content-type'] })
            .toEqual({ status: response.status, body: response.body, type: response.headers['content-type'] });
        }
      });

      it.each([
        ['limited to A, otherwise unscoped', { permissions: null }],
        ['limited to A, with other services', { permissions: { mcp: 'write', models: 'read' } }],
        ['limited to A and C', { permissions: MCP_ONLY, extraServer: true }],
      ] as Array<[string, { permissions: UserServicePermissions | null; extraServer?: boolean }]>)('a token %s, used on B: 401, never the scope 403', async (_label, { permissions, extraServer }) => {
        const a = await enabledServer('reach-broad-a');
        const b = await enabledServer('reach-broad-b');
        const c = await seedServer(tenantA, unique('reach-broad-c'));
        const secret = token(unique('reach-broad-tok'), tenantA, { servers: extraServer ? [a.server, c] : [a.server], permissions });
        await expectGeneric401(await rpc(b.key, PING, viaHeader(secret)));
        expect(refusalOfLastRequest()).toBe('server_not_reachable');
        await expectGeneric401(await rpc(b.key, PING, viaHeader(secret), 'sse'));
      });

      it('a token without the mcp service (whatever it names), on a server it has no limit to: 401, not 403', async () => {
        const { key } = await enabledServer('no-mcp');
        for (const [label, permissions] of [
          ['another service only', { models: 'read' }],
          ['nothing at all', {}],
          ['mcp named none', { mcp: 'none', models: 'read' }],
        ] as Array<[string, UserServicePermissions]>) {
          const secret = token(unique('no-mcp-tok'), tenantA, { permissions });
          await expectGeneric401(await rpc(key, PING, viaHeader(secret)));
          expect(refusalOfLastRequest(), label).toBe('server_not_reachable');
        }
      });

      it('a token whose mcp level is too low for the route (read on a POST) is not told either; on GET /sse it is', async () => {
        const { key } = await enabledServer('read-only');
        const secret = token(unique('read-only-tok'), tenantA, { permissions: { mcp: 'read' } });
        await expectGeneric401(await rpc(key, PING, viaHeader(secret)));
        port = await listenOnLoopback(app);
        const stream = await connectSse(port, `${base(key)}/sse`, viaHeader(secret));
        open.push(stream);
        expect(stream.status).toBe(403);
        expect(JSON.parse(stream.raw())).toMatchObject({ code: 'mcp_header_token_not_scoped' });
        transcript.push(stream.raw());
      });

      it('a token whose owner is not on the server\'s access list (no limit, MCP-only): 401, like a name that does not match', async () => {
        const listed = await makeMember('acl-listed');
        const outsider = await makeMember('acl-outsider');
        const server = await seedServer(tenantA, unique('acl'), {
          headerAuth: { enabled: true, headerName: HEADER },
          access: { mode: 'selected', userIds: [String(listed._id)], groupIds: [] },
        });
        const secret = token(unique('acl-tok'), tenantA, { permissions: MCP_ONLY, owner: outsider });
        const response = await rpc(server.key, PING, viaHeader(secret));
        await expectGeneric401(response);
        expect(refusalOfLastRequest()).toBe('server_not_reachable');
        const wrong = await wrongNameAnswer(server.key, secret);
        expect({ status: response.status, body: response.body, type: response.headers['content-type'] })
          .toEqual({ status: wrong.status, body: wrong.body, type: wrong.headers['content-type'] });
        // over Bearer the same token is not served the server either (the handler answers "not found")
        expect((await rpc(server.key, LIST, viaBearer(secret))).body).toMatchObject({ error: { code: -32001 } });
      });

      it('is reached only after the setting is checked: a wrong name or a disabled server is the same 401 for a broad token', async () => {
        const { key } = await enabledServer('order');
        const unscoped = token(unique('order-tok'));
        await expectGeneric401(await rpc(key, PING, viaHeader(unscoped, 'X-Wrong')));
        expect(refusalOfLastRequest()).toBe('name_mismatch');
        const off = await seedServer(tenantA, unique('order-off'));
        await expectGeneric401(await rpc(off.key, PING, viaHeader(unscoped)));
        expect(refusalOfLastRequest()).toBe('not_enabled');
        await expectGeneric401(await rpc(unique('order-none'), PING, viaHeader(unscoped)));
        expect(refusalOfLastRequest()).toBe('server_not_found');
      });

      it('no refusal of this kind is counted against the plan or reaches delegation', async () => {
        const a = await enabledServer('quiet-a');
        const b = await enabledServer('quiet-b');
        const userToken = { 'x-cognipeer-user-token': 'eyJhbGciOiJIUzI1NiJ9.e30.sig' };
        await rpc(b.key, PING, { ...viaHeader(a.secret), ...userToken });
        expect(hoisted.assertApiRequestRate).not.toHaveBeenCalled();
        expect(hoisted.resolveDelegatedCaller).not.toHaveBeenCalled();
      });

      it('the reason is one throttled warning that names the server key and the header, never the token', async () => {
        const a = await enabledServer('warn-a');
        const b = await enabledServer('warn-b');
        for (let attempt = 0; attempt < 3; attempt++) await rpc(b.key, PING, viaHeader(a.secret));
        const refused = hoisted.log.warn.mock.calls.filter(([message]) => message === 'MCP header credential refused');
        expect(refused).toHaveLength(1);
        expect(refused[0][1]).toEqual({ tenantId: tenantA.id, serverKey: b.key, headerName: 'x-api-key', reason: 'server_not_reachable' });
      });
    });
  });

  // ── what is never admitted ───────────────────────────────────────────────

  describe('what the hook never takes as a credential', () => {
    it('two headers that each carry a token: no credential at all', async () => {
      const { key, secret } = await enabledServer('two');
      const response = await rpc(key, PING, { ...viaHeader(secret), 'X-Other-Key': secret });
      expect(response.status).toBe(401);
      expect(hoisted.authHeaders).toEqual(['null']);
      expect(hoisted.executeMcpTool).not.toHaveBeenCalled();
    });

    it('one token-shaped header next to headers that are not', async () => {
      const { key, secret } = await enabledServer('one-of-many');
      const response = await rpc(key, PING, { ...viaHeader(secret), 'X-Request-Source': 'claude', 'X-Trace': 'abc', 'X-Short': 'cpeer_short' });
      expect(response.status).toBe(200);
    });

    it.each([
      ['a reserved name (cookie)', 'Cookie'],
      ['a reserved name (x-cognipeer-user-token)', 'X-Cognipeer-User-Token'],
      ['a reserved name (x-forwarded-for)', 'X-Forwarded-For'],
      ['a reserved name (x-cpr-hdr-anything)', 'X-Cpr-Hdr-Anything'],
      ['a reserved name (idempotency-key)', 'Idempotency-Key'],
    ])('%s', async (_label, name) => {
      const { key, secret } = await enabledServer('reserved');
      const response = await rpc(key, PING, viaHeader(secret, name));
      // not a candidate: nothing authenticates the call. (X-Cognipeer-User-Token is read as the user token, which this
      // route then refuses as a malformed one or ignores; either way the call is not served as the token's owner.)
      expect(hoisted.authHeaders).toEqual(['null']);
      expect(response.status).toBe(401);
    });

    it('a reserved name stored by hand never enables the channel', async () => {
      const server = await seedServer(tenantA, unique('reserved-stored'), { headerAuth: { enabled: true, headerName: 'Cookie' } });
      const secret = token(unique('reserved-stored-tok'), tenantA, { servers: [server], permissions: MCP_ONLY });
      expect((await rpc(server.key, PING, viaHeader(secret, 'Cookie'))).status).toBe(401);
      expect(hoisted.authHeaders).toEqual(['null']);
    });

    it.each([
      ['a value that is not token-shaped', 'cpeer_short'],
      ['a Bearer prefix', `Bearer ${secretOf('prefixed')}`],
      ['a token with a user token appended', `${secretOf('combined')}~eyJhbGciOiJIUzI1NiJ9.e30.x`],
      ['an over-long token', `cpeer_${'a'.repeat(201)}`],
      ['text around the token', `key=${secretOf('around')}`],
    ])('%s', async (_label, value) => {
      const { key } = await enabledServer('shape');
      const response = await rpc(key, PING, { [HEADER]: value });
      expect(response.status).toBe(401);
      expect(hoisted.authHeaders).toEqual(['null']);
    });
  });

  describe('routes that do not take the header', () => {
    it('execute (GET and POST), the management routes, and the console server answer 401 and run nothing', async () => {
      const { key, secret } = await enabledServer('other-routes');
      const header = viaHeader(secret);
      const responses = [
        await call('POST', `${base(key)}/execute`, header, { tool: 'lookup', arguments: {} }),
        await call('GET', `${base(key)}/execute`, header),
        await call('POST', '/api/client/v1/mcp', header, { name: 'x', sourceType: 'remote', remoteConfig: { url: 'https://mcp.example.test' } }),
        await call('PATCH', base(key), header, { name: 'renamed' }),
        await call('DELETE', base(key), header),
        await call('POST', `${base(key)}/refresh-tools`, header, {}),
        await call('POST', `${base('console')}/message`, header, PING),
        await call('GET', `${base('console')}/sse`, header),
      ];
      expect(responses.map((response) => response.status)).toEqual(responses.map(() => 401));
      expect(hoisted.authHeaders).toEqual(responses.map(() => 'null'));
      expect(hoisted.executeMcpTool).not.toHaveBeenCalled();
      // and the server is untouched
      expect((await inTenant(tenantA.dbName, () => db.findMcpServerByKey(key, 'proj-1')))?.name).toBe(key);
    });

    it('the MCP hub catalog (a hub named "sse" shares the shape of a server route) never admits the header', async () => {
      const { secret } = await enabledServer('hubs');
      const response = await call('GET', '/api/client/v1/mcp/hubs/sse', viaHeader(secret));
      expect(response.status).toBe(401);
      expect(hubHandler).not.toHaveBeenCalled();
      expect(hoisted.authHeaders).toEqual(['null']);
    });
  });

  describe('a route cannot accept the channel by accident', () => {
    it('a flagged route that passes no gate refuses every header call (fail closed) and serves Bearer as before', async () => {
      const { secret } = await enabledServer('ungated');
      const refused = await call('POST', '/api/client/v1/mcp-probe/ungated', viaHeader(secret), {});
      await expectGeneric401(refused);
      expect(ungatedHandler).not.toHaveBeenCalled();
      expect(finalMarkers.at(-1)?.marker).toEqual({ headerName: 'x-api-key', refusal: 'route_not_gated' });
      expect(hoisted.assertApiRequestRate).not.toHaveBeenCalled();
      expect((await call('POST', '/api/client/v1/mcp-probe/ungated', viaBearer(secret), {})).status).toBe(200);
      expect(ungatedHandler).toHaveBeenCalledTimes(1);
    });
  });

  describe('the server is read once per request', () => {
    it('the handler serves the record the gate vetted: a header call reads the server exactly once, like a Bearer call', async () => {
      const { key, secret } = await enabledServer('reads');
      for (const body of [LIST, CALL, INIT]) {
        hoisted.getMcpServerByKey.mockClear();
        expect((await rpc(key, body, viaHeader(secret))).status).toBe(200);
        expect(hoisted.getMcpServerByKey, `header ${body.method}`).toHaveBeenCalledTimes(1);
        hoisted.getMcpServerByKey.mockClear();
        expect((await rpc(key, body, viaBearer(secret))).status).toBe(200);
        expect(hoisted.getMcpServerByKey, `bearer ${body.method}`).toHaveBeenCalledTimes(1);
      }
      // ping and notifications load no server: the gate's read is the only one
      hoisted.getMcpServerByKey.mockClear();
      await rpc(key, PING, viaHeader(secret));
      expect(hoisted.getMcpServerByKey).toHaveBeenCalledTimes(1);
    });
  });

  // ── order of the checks, side effects ────────────────────────────────────

  describe('what a refused call does not do', () => {
    it('is not counted against the plan, and reaches no delegation; an allowed call is counted once', async () => {
      const { key, secret } = await enabledServer('effects');
      const userToken = { 'x-cognipeer-user-token': 'eyJhbGciOiJIUzI1NiJ9.e30.sig' };
      await rpc(key, PING, { ...viaHeader(secret, 'X-Wrong'), ...userToken });
      await rpc(key, PING, { ...viaHeader(token(unique('effects-unscoped'))), ...userToken });
      expect(hoisted.assertApiRequestRate).not.toHaveBeenCalled();
      expect(hoisted.resolveDelegatedCaller).not.toHaveBeenCalled();

      expect((await rpc(key, PING, { ...viaHeader(secret), ...userToken })).status).toBe(200);
      expect(hoisted.assertApiRequestRate).toHaveBeenCalledTimes(1);
      // the user token is honoured by the unchanged delegation step, after the gate
      expect(hoisted.resolveDelegatedCaller).toHaveBeenCalledTimes(1);
      expect(hoisted.resolveDelegatedCaller.mock.calls[0][0]).toMatchObject({ headerValue: userToken['x-cognipeer-user-token'], tokenId: expect.stringMatching(/^tok-effects-tok/) });
    });

    it('a call over Bearer is counted exactly as before', async () => {
      const { key, secret } = await enabledServer('bearer-rate');
      await rpc(key, PING, viaBearer(secret));
      expect(hoisted.assertApiRequestRate).toHaveBeenCalledTimes(1);
    });
  });

  // ── the scanner of this file is not blind ────────────────────────────────

  it('control: the secret scan sees a secret in a log line, a response and a request-log row', () => {
    const secret = secretOf('control');
    issued.add(secret);
    expect(leaks(dump([[`token ${secret}`]]))).toEqual([secret]);
    expect(leaks(dump({ headers: { 'x-whatever': secret } }))).toEqual([secret]);
    expect(leaks(dump(new Error(`failed with ${secret}`)))).toEqual([secret]);
    issued.delete(secret);
  });
});
