/**
 * The API token in a custom header on the MCP protocol routes, through the WHOLE API: the real global hook that refuses
 * every client request without `Authorization: Bearer ...`, every plugin, the route gates and the audit hook
 * (fastifyApiPlugin), over a REAL SQLite database with REAL API tokens (stored as hashes) and real token
 * authentication: the IP allowlist, expiry, a disabled owner and project binding are the real ones. Mocked: the boot
 * flag, the upstream tool call, and the logger and audit writer are spied on (they still run).
 *
 * The route-level behaviour matrix (every provider) is in client-mcp-header-auth.test.ts; this file proves the pieces
 * fit: that the global hook admits the header on exactly the three protocol routes and nowhere else, that the real
 * authentication chain accepts the moved token, and that every refusal has the answer, and the audit row, it should.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

// SQLite + tmp dir BEFORE getDatabase() is imported.
const tmpRoot = mkdtempSync(path.join(tmpdir(), 'cognipeer-mcp-header-gate-'));
process.env.DB_PROVIDER = 'sqlite';
process.env.SQLITE_DATA_DIR = tmpRoot;
process.env.MAIN_DB_NAME = 'mcp_header_gate_main';

const hoisted = vi.hoisted(() => ({
  executeMcpTool: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  recordAuditLog: vi.fn(),
}));

vi.mock('@/server/bootstrap', () => ({ isApplicationReady: () => true }));

vi.mock('@/lib/core/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/logger')>()),
  createLogger: () => hoisted.log,
  logger: hoisted.log,
}));

vi.mock('@/lib/services/mcp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp')>()),
  executeMcpTool: hoisted.executeMcpTool,
}));

// The audit writer still writes (the real row lands in SQLite); the spy sees every call.
vi.mock('@/lib/services/audit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/audit')>();
  hoisted.recordAuditLog.mockImplementation(actual.recordAuditLog);
  return { ...actual, recordAuditLog: hoisted.recordAuditLog };
});

import type { FastifyInstance } from 'fastify';
import { reloadConfig } from '@/lib/core/config';
import { disconnectDatabase, getDatabase, type DatabaseProvider, type IMcpServer, type IUser } from '@/lib/database';
import { drainPendingTasks } from '@/lib/core/asyncTask';
import { hashApiToken } from '@/lib/services/apiTokens/tokenHashing';
import type { UserServicePermissions } from '@/lib/security/rbac';
import { resetMcpHeaderRefusalThrottleForTests } from '@/server/api/mcpHeaderCredential';
import { fastifyApiPlugin } from '@/server/api/plugin';
import { createFastifyApiTestApp } from '../helpers/fastify-api';
import { connectSse, eventually, listenOnLoopback, type SseConnection } from '../helpers/mcp-http';
import { sseSessionCount } from '@/lib/services/mcp/sseSessionManager';

const HEADER = 'X-API-Key';
/** The service permissions a connector token may have: the MCP service and nothing else. */
const MCP_ONLY: UserServicePermissions = { mcp: 'write' };
const secretOf = (label: string) => `cpeer_${createHash('sha256').update(`mcp-header-real-gate:${label}`).digest('hex')}`;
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
const leaks = (text: string) => [...issued].filter((secret) => text.includes(secret));

interface Tenant { id: string; dbName: string; owner: IUser; projectId: string; otherProjectId: string }

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} };
const LIST = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };
const PING = { jsonrpc: '2.0', id: 3, method: 'ping' };
const NOTE = { jsonrpc: '2.0', method: 'notifications/initialized' };
const CALL = { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'lookup', arguments: { q: 'x' } } };

const UNAUTHENTICATED = {
  status: 401,
  body: { error: 'Unauthorized', message: 'Missing or invalid Authorization header. Use: Bearer <token>', code: 'unauthenticated' },
};
const GENERIC_401 = { status: 401, body: { error: 'Invalid API token' } };

let app: FastifyInstance;
let db: DatabaseProvider;
let tenantA: Tenant;
let tenantB: Tenant;
const servers: Record<string, IMcpServer> = {};
const secrets: Record<string, string> = {};
const transcript: unknown[] = [];
const open: SseConnection[] = [];
let listeningPort = 0;
/** The app listens on a loopback port once, for the tests that need a real stream. */
async function portOfApp(): Promise<number> {
  if (!listeningPort) listeningPort = await listenOnLoopback(app);
  return listeningPort;
}

function mcpTool(name: string) {
  return { name, description: name, inputSchema: { type: 'object', properties: {} } };
}

async function seedTenant(label: string): Promise<Tenant> {
  const dbName = `tenant_mcp_hgate_${label}`;
  const tenant = await db.createTenant({ companyName: `Gate ${label}`, slug: `gate-${label}`, dbName, licenseType: 'FREE', ownerId: 'pending' });
  const id = String(tenant._id);
  await db.switchToTenant(dbName);
  const owner = await db.createUser({ tenantId: id, email: `owner-${label}@gate.example`, name: 'Owner', password: '$2b$10$x', role: 'owner', licenseId: 'FREE', features: [] });
  const project = await db.createProject({ tenantId: id, key: 'default', name: 'Default', createdBy: String(owner._id) });
  const other = await db.createProject({ tenantId: id, key: 'other', name: 'Other', createdBy: String(owner._id) });
  return { id, dbName, owner, projectId: String(project._id), otherProjectId: String(other._id) };
}

async function seedServer(tenant: Tenant, key: string, headerAuth: unknown, tools = ['lookup']): Promise<IMcpServer> {
  await db.switchToTenant(tenant.dbName);
  return db.createMcpServer({
    tenantId: tenant.id,
    projectId: tenant.projectId,
    key,
    name: key,
    sourceType: 'remote',
    remoteConfig: { url: 'https://mcp.example.test/mcp', transport: 'streamable-http' },
    upstreamAuth: { type: 'none' },
    exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token', ...(headerAuth === undefined ? {} : { headerAuth }) },
    status: 'active',
    endpointSlug: `slug-${tenant.dbName}-${key}`,
    totalRequests: 0,
    createdBy: 'tester',
    tools: tools.map(mcpTool),
  } as never);
}

async function seedToken(label: string, tenant: Tenant, options: {
  servers?: IMcpServer[]; projectId?: string; allowedIpRanges?: string[]; expiresAt?: Date; owner?: IUser; store?: boolean;
  /** The token's service permissions; `null` is an unscoped token (it inherits its owner's). Default: the MCP service only. */
  permissions?: UserServicePermissions | null;
} = {}): Promise<string> {
  const secret = secretOf(label);
  issued.add(secret);
  secrets[label] = secret;
  if (options.store === false) return secret;
  const permissions = options.permissions === undefined ? MCP_ONLY : options.permissions;
  await db.switchToTenant(tenant.dbName);
  await db.createApiToken({
    tenantId: tenant.id,
    userId: String((options.owner ?? tenant.owner)._id),
    projectId: options.projectId ?? tenant.projectId,
    label,
    tokenHash: hashApiToken(secret),
    tokenPrefix: secret.slice(0, 8),
    createdBy: String(tenant.owner._id),
    ...(permissions ? { servicePermissions: permissions } : {}),
    ...(options.servers ? { allowedMcpServerIds: options.servers.map((server) => String(server._id)) } : {}),
    ...(options.allowedIpRanges ? { allowedIpRanges: options.allowedIpRanges } : {}),
    ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
  } as never);
  return secret;
}

beforeAll(async () => {
  reloadConfig();
  db = await getDatabase();
  tenantA = await seedTenant('a');
  tenantB = await seedTenant('b');

  servers.crm = await seedServer(tenantA, 'crm', { enabled: true, headerName: HEADER });
  servers.off = await seedServer(tenantA, 'off', undefined);
  servers.other = await seedServer(tenantA, 'other', { enabled: true, headerName: 'Api-Key' });
  servers.crmB = await seedServer(tenantB, 'crm', { enabled: true, headerName: HEADER }, ['b_tool']);

  await seedToken('crm', tenantA, { servers: [servers.crm] });
  // the tokens the header channel refuses as too broad, each for one reason
  await seedToken('all', tenantA, { permissions: null });                                           // no server limit, no scope
  await seedToken('allMcpOnly', tenantA);                                                           // no server limit
  await seedToken('crmUnscoped', tenantA, { servers: [servers.crm], permissions: null });           // limited, scope not restricted
  await seedToken('crmOtherServices', tenantA, { servers: [servers.crm], permissions: { mcp: 'write', models: 'read' } });
  await seedToken('crmNoMcp', tenantA, { servers: [servers.crm], permissions: { models: 'read' } });
  await seedToken('off', tenantA, { servers: [servers.off] });
  await seedToken('other', tenantA, { servers: [servers.other] });
  await seedToken('two', tenantA, { servers: [servers.crm, servers.other] });
  await seedToken('ip', tenantA, { servers: [servers.crm], allowedIpRanges: ['10.0.0.0/8'] });
  await seedToken('expired', tenantA, { servers: [servers.crm], expiresAt: new Date(Date.now() - 60_000) });
  await seedToken('revoked', tenantA, { servers: [servers.crm], store: false });
  await seedToken('otherProject', tenantA, { servers: [servers.crm], projectId: tenantA.otherProjectId });
  await seedToken('b', tenantB, { servers: [servers.crmB] });
  await seedToken('bAll', tenantB, { permissions: null });
  await seedToken('never', tenantA, { store: false });

  await db.switchToTenant(tenantA.dbName);
  const disabled = await db.createUser({ tenantId: tenantA.id, email: 'disabled@gate.example', name: 'Gone', password: '$2b$10$x', role: 'owner', licenseId: 'FREE', features: [], status: 'disabled' } as never);
  await seedToken('disabledOwner', tenantA, { servers: [servers.crm], owner: disabled });

  app = await createFastifyApiTestApp(fastifyApiPlugin);
  await app.ready();
}, 60_000);

afterAll(async () => {
  await drainPendingTasks();
  await app?.close();
  await disconnectDatabase();
  rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  hoisted.executeMcpTool.mockReset().mockResolvedValue({ result: { found: 1 }, latencyMs: 4 });
  hoisted.recordAuditLog.mockClear();
  for (const fn of Object.values(hoisted.log)) fn.mockClear();
  transcript.length = 0;
  resetMcpHeaderRefusalThrottleForTests();
});

afterEach(async () => {
  open.splice(0).forEach((connection) => connection.close());
  await eventually(() => sseSessionCount() === 0, 'every session is gone after the connections close').catch(() => undefined);
  await drainPendingTasks();
  expect(leaks(dump(transcript)), 'the secret is in a response').toEqual([]);
  expect(leaks(dump(Object.values(hoisted.log).map((fn) => fn.mock.calls))), 'the secret is in a log line').toEqual([]);
  expect(leaks(dump(hoisted.recordAuditLog.mock.calls)), 'the secret is in an audit row').toEqual([]);
  expect(leaks(dump(hoisted.executeMcpTool.mock.calls)), 'the secret reached a tool call').toEqual([]);
});

// ── requests ─────────────────────────────────────────────────────────────

type Reply = { status: number; body: Record<string, unknown>; text: string };

async function send(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, remoteAddress?: string): Promise<Reply> {
  const response = await app.inject({
    method,
    url,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    ...(remoteAddress ? { remoteAddress } : {}),
  });
  transcript.push({ status: response.statusCode, headers: response.headers, body: response.body });
  let parsed: Record<string, unknown> = {};
  try { parsed = JSON.parse(response.body); } catch { /* not JSON */ }
  return { status: response.statusCode, body: parsed, text: response.body };
}

const mcp = (key: string, body: unknown, headers: Record<string, string>, route: 'message' | 'sse' = 'message', remoteAddress?: string) =>
  send('POST', `/api/client/v1/mcp/${key}/${route}`, headers, body, remoteAddress);
const viaHeader = (label: string, name = HEADER) => ({ [name]: secrets[label] });
const bearer = (label: string) => ({ authorization: `Bearer ${secrets[label]}` });
const shape = (reply: Reply) => ({ status: reply.status, body: reply.body });

/** The audit rows the last request wrote (the API audit trail: POSTs and refusals). */
async function auditRows() {
  await drainPendingTasks();
  return hoisted.recordAuditLog.mock.calls.map(([, entry]) => entry as {
    event: string; outcome: string; statusCode: number; apiTokenId?: string; actorType: string; service: string; metadata?: Record<string, unknown>;
  });
}
const lastRow = async () => (await auditRows()).at(-1);

// ── allowed ──────────────────────────────────────────────────────────────

describe('allowed: the global hook admits the header on the three protocol routes', () => {
  it('message: initialize, tools/list, ping, notifications and a tool call', async () => {
    const header = viaHeader('crm');
    const init = await mcp('crm', INIT, header);
    expect(init.status).toBe(200);
    expect(init.body.result).toMatchObject({ capabilities: { tools: { listChanged: false } } });
    const list = await mcp('crm', LIST, header);
    expect((list.body.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name)).toEqual(['lookup']);
    expect((await mcp('crm', PING, header)).body).toMatchObject({ result: {} });
    expect((await mcp('crm', NOTE, header)).status).toBe(202);
    const call = await mcp('crm', CALL, header);
    expect(call.status).toBe(200);
    expect(call.body.result).toMatchObject({ isError: false });
    expect(hoisted.executeMcpTool).toHaveBeenCalledTimes(1);
    // the same answers as Bearer
    expect(shape(await mcp('crm', LIST, bearer('crm')))).toEqual(shape(list));
  });

  it('POST /sse (streamable HTTP) and GET /sse (the stream, with a session message over the header)', async () => {
    expect((await mcp('crm', LIST, viaHeader('crm'), 'sse')).status).toBe(200);
    const port = await portOfApp();
    const stream = await connectSse(port, '/api/client/v1/mcp/crm/sse', viaHeader('crm'));
    open.push(stream);
    expect(stream.status).toBe(200);
    const endpoint = await stream.waitForEvent((event) => event.event === 'endpoint');
    expect(endpoint.data).toMatch(/^\/api\/client\/v1\/mcp\/crm\/message\?sessionId=/);
    const posted = await app.inject({ method: 'POST', url: endpoint.data, headers: { 'content-type': 'application/json', ...viaHeader('crm') }, payload: JSON.stringify(PING) });
    transcript.push(posted.body);
    expect(posted.statusCode).toBe(202);
    expect(JSON.parse((await stream.waitForEvent((event) => event.event === 'message')).data)).toMatchObject({ id: 3, result: {} });
  });

  it('GET /sse refuses with the same answers as the POST routes (no stream, no session)', async () => {
    const port = await portOfApp();
    const wrongName = await connectSse(port, '/api/client/v1/mcp/crm/sse', viaHeader('crm', 'X-Other-Key'));
    const notScoped = await connectSse(port, '/api/client/v1/mcp/crm/sse', viaHeader('all'));
    open.push(wrongName, notScoped);
    expect([wrongName.status, notScoped.status]).toEqual([401, 403]);
    expect(JSON.parse(wrongName.raw())).toEqual(GENERIC_401.body);
    expect(JSON.parse(notScoped.raw())).toMatchObject({ code: 'mcp_header_token_not_scoped' });
    expect(sseSessionCount()).toBe(0);
    transcript.push(wrongName.raw(), notScoped.raw());
  });

  it('the name is matched without regard to case, in the request', async () => {
    for (const name of ['x-api-key', 'X-API-KEY', 'X-Api-Key']) {
      expect((await mcp('crm', PING, viaHeader('crm', name))).status, name).toBe(200);
    }
  });

  it('the token is authenticated as itself: the tenant and the server are the token\'s', async () => {
    const list = await mcp('crm', LIST, viaHeader('b'));
    expect((list.body.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name)).toEqual(['b_tool']);
    // a token of the other workspace limited to its own `crm` cannot be used on A's servers
    await expect(mcp('other', PING, viaHeader('b', 'Api-Key'))).resolves.toMatchObject(GENERIC_401);
  });
});

// ── the hook ─────────────────────────────────────────────────────────────

describe('the global hook: only the three protocol routes admit a header credential', () => {
  const routes: Array<[string, 'GET' | 'POST' | 'PATCH' | 'DELETE', string, unknown?]> = [
    ['execute POST', 'POST', '/api/client/v1/mcp/crm/execute', { tool: 'lookup', arguments: {} }],
    ['execute GET', 'GET', '/api/client/v1/mcp/crm/execute'],
    ['create', 'POST', '/api/client/v1/mcp', { name: 'x', sourceType: 'remote', remoteConfig: { url: 'https://mcp.example.test' } }],
    ['update', 'PATCH', '/api/client/v1/mcp/crm', { name: 'renamed' }],
    ['delete', 'DELETE', '/api/client/v1/mcp/crm'],
    ['refresh-tools', 'POST', '/api/client/v1/mcp/crm/refresh-tools', {}],
    ['the console server message', 'POST', '/api/client/v1/mcp/console/message', PING],
    ['the console server stream', 'GET', '/api/client/v1/mcp/console/sse'],
    ['another client route', 'GET', '/api/client/v1/models'],
    ['a project route', 'GET', '/api/client/v1/projects'],
  ];

  it.each(routes)('%s: 401 unauthenticated from the hook, nothing runs', async (_label, method, url, body) => {
    const reply = await send(method, url, viaHeader('crm'), body);
    expect(shape(reply)).toEqual(UNAUTHENTICATED);
    expect(hoisted.executeMcpTool).not.toHaveBeenCalled();
  });

  it('the MCP hub catalog (a hub named "sse" has the shape of a server route) never serves a header credential', async () => {
    const reply = await send('GET', '/api/client/v1/mcp/hubs/sse', viaHeader('crm'));
    // the enterprise edition routes it to the hub catalog, which the hook refuses; the community edition has no hub
    // route, so it is the server route of a server named "hubs", which does not exist: refused like a bad token
    expect(reply.status).toBe(401);
    expect([UNAUTHENTICATED.body, GENERIC_401.body]).toContainEqual(reply.body);
    expect(hoisted.executeMcpTool).not.toHaveBeenCalled();
  });

  it('nothing was created, renamed or deleted by those calls', async () => {
    await db.switchToTenant(tenantA.dbName);
    expect((await db.findMcpServerByKey('crm', tenantA.projectId))?.name).toBe('crm');
    expect(await db.findMcpServerByKey('x', tenantA.projectId)).toBeNull();
  });

  it('a dashboard (session) route does not take it either', async () => {
    expect((await send('GET', '/api/mcp', viaHeader('crm'))).status).toBe(401);
    expect((await send('POST', '/api/mcp', viaHeader('crm'), { name: 'x' })).status).toBe(401);
  });

  it('a header on a route that does not take it is not turned into a credential on the way: no Authorization is made up', async () => {
    const reply = await send('GET', '/api/client/v1/mcp/crm/execute', viaHeader('crm'));
    expect(reply.body.code).toBe('unauthenticated');
    expect(await auditRows()).toEqual([]);
  });

  it('two headers that each carry a token: 401 unauthenticated, as if there were none', async () => {
    const reply = await mcp('crm', PING, { ...viaHeader('crm'), 'X-Other-Key': secrets.crm });
    expect(shape(reply)).toEqual(UNAUTHENTICATED);
  });

  it('a reserved name never carries it', async () => {
    for (const name of ['Cookie', 'X-Forwarded-For', 'X-Cognipeer-User-Token', 'Proxy-Authorization']) {
      expect(shape(await mcp('crm', PING, viaHeader('crm', name))).status, name).toBe(401);
    }
  });

  it('Authorization wins: a bad Bearer is not rescued by a good header, a non-Bearer one is refused by the hook', async () => {
    expect(shape(await mcp('crm', PING, { ...bearer('never'), ...viaHeader('crm') }))).toEqual(GENERIC_401);
    expect(shape(await mcp('crm', PING, { authorization: 'Basic dXNlcjpwYXNz', ...viaHeader('crm') }))).toEqual(UNAUTHENTICATED);
    // a good Bearer with any header: exactly Bearer
    expect((await mcp('crm', PING, { ...bearer('crm'), 'X-API-Key': 'cpeer_short' })).status).toBe(200);
  });

  it('a combined Authorization value (token~user token) is still split by the hook, with the header left alone', async () => {
    const reply = await mcp('crm', PING, { authorization: `Bearer ${secrets.crm}~not-a-user-token`, ...viaHeader('all') });
    // refused for the user token, not served as the header's token
    expect(reply.status).not.toBe(200);
  });
});

// ── refusals ─────────────────────────────────────────────────────────────

describe('every refusal that is not a scope refusal answers like a bad token', () => {
  it('feature off, wrong name, unknown server, a token of another workspace, another project, an unknown token: the same 401', async () => {
    const answers = {
      off: await mcp('off', PING, viaHeader('off')),
      wrongName: await mcp('crm', PING, viaHeader('crm', 'X-Wrong')),
      unknownServer: await mcp('nope', PING, viaHeader('crm')),
      otherWorkspace: await mcp('off', PING, viaHeader('b')),
      otherProject: await mcp('crm', PING, viaHeader('otherProject')),
      unknownToken: await mcp('crm', PING, viaHeader('never')),
      unknownTokenBearer: await mcp('crm', PING, bearer('never')),
    };
    for (const [label, reply] of Object.entries(answers)) expect(shape(reply), label).toEqual(GENERIC_401);
    expect(new Set(Object.values(answers).map((reply) => reply.text)).size).toBe(1);
    expect(hoisted.executeMcpTool).not.toHaveBeenCalled();
  });

  it('the reason is in the audit row and in one throttled warning, never in the answer', async () => {
    await mcp('off', PING, viaHeader('off'));
    expect(await lastRow()).toMatchObject({
      event: 'POST /api/client/v1/mcp/off/message',
      outcome: 'denied',
      statusCode: 401,
      actorType: 'api_token',
      apiTokenId: expect.any(String),
      metadata: { authChannel: 'header', authHeader: 'x-api-key', authRefusal: 'not_enabled' },
    });
    await mcp('crm', PING, viaHeader('crm', 'X-Wrong'));
    expect(await lastRow()).toMatchObject({ statusCode: 401, metadata: { authChannel: 'header', authHeader: 'x-wrong', authRefusal: 'name_mismatch' } });
    await mcp('crm', PING, viaHeader('otherProject'));
    expect(await lastRow()).toMatchObject({ statusCode: 401, metadata: { authRefusal: 'server_not_found' } });
    await mcp('nope', PING, viaHeader('crm'));
    expect(await lastRow()).toMatchObject({ metadata: { authRefusal: 'server_not_found' } });

    const warnings = hoisted.log.warn.mock.calls.filter(([message]) => message === 'MCP header credential refused');
    expect(warnings.map(([, fields]) => (fields as { reason: string }).reason)).toEqual(['not_enabled', 'name_mismatch', 'server_not_found', 'server_not_found']);
    expect(warnings[0][1]).toEqual({ tenantId: tenantA.id, serverKey: 'off', headerName: 'x-api-key', reason: 'not_enabled' });
    for (const [message, fields] of warnings) expect(dump([message, fields])).not.toMatch(/cpeer_/);
  });

  it('a bad token in the header has no tenant: no audit row, like a bad Bearer', async () => {
    await mcp('crm', PING, viaHeader('never'));
    await mcp('crm', PING, bearer('never'));
    expect(await auditRows()).toEqual([]);
  });
});

describe('the token must be limited to this server and to the MCP service', () => {
  const NOT_SCOPED = {
    status: 403,
    body: { error: expect.stringContaining('limited to this MCP server and to the MCP service'), code: 'mcp_header_token_not_scoped' },
  };

  it.each([
    ['no server limit and no scope', 'all'],
    ['no server limit (MCP-only)', 'allMcpOnly'],
    ['a limit to this server, but no scope', 'crmUnscoped'],
    ['a limit to this server, with another service in the scope', 'crmOtherServices'],
    ['a limit to this server and another', 'two'],
  ])('%s: 403, the token can reach the server but is broader than allowed', async (_label, label) => {
    const reply = await mcp('crm', CALL, viaHeader(label));
    expect(shape(reply)).toEqual(NOT_SCOPED);
    expect(hoisted.executeMcpTool).not.toHaveBeenCalled();
    expect(await lastRow()).toMatchObject({ outcome: 'denied', statusCode: 403, metadata: { authChannel: 'header', authHeader: 'x-api-key', authRefusal: 'token_not_scoped' } });
  });

  it('a token limited to another server, or one that has no mcp service at all: the answer of a wrong name, nothing said about this server', async () => {
    const wrongName = await mcp('crm', CALL, viaHeader('crm', 'X-Wrong'));
    expect(shape(wrongName)).toEqual(GENERIC_401);
    for (const label of ['other', 'crmNoMcp']) {
      const reply = await mcp('crm', CALL, viaHeader(label));
      expect(shape(reply), label).toEqual(GENERIC_401);
      expect(reply.text, label).toBe(wrongName.text);
      expect(await lastRow(), label).toMatchObject({ outcome: 'denied', statusCode: 401, metadata: { authChannel: 'header', authHeader: 'x-api-key', authRefusal: 'server_not_reachable' } });
      hoisted.recordAuditLog.mockClear();
    }
    expect(hoisted.executeMcpTool).not.toHaveBeenCalled();
  });

  it('the allowed token (this server, MCP-only) is served, and so is the same set of tokens over Bearer, as before', async () => {
    expect((await mcp('crm', CALL, viaHeader('crm'))).status).toBe(200);
    for (const label of ['crm', 'all', 'allMcpOnly', 'crmUnscoped', 'crmOtherServices', 'two']) {
      expect((await mcp('crm', CALL, bearer(label))).status, label).toBe(200);
    }
    // the unlimited token works on every server of the project over Bearer
    expect((await mcp('off', CALL, bearer('all'))).status).toBe(200);
  });

  it('only after every other check: with a wrong name or a server that has the feature off, a broad token gets the generic 401', async () => {
    expect(shape(await mcp('crm', PING, viaHeader('all', 'X-Wrong')))).toEqual(GENERIC_401);
    expect(shape(await mcp('off', PING, viaHeader('all')))).toEqual(GENERIC_401);
    expect(shape(await mcp('nope', PING, viaHeader('all')))).toEqual(GENERIC_401);
  });
});

describe('the real token chain applies to a token that came through the header', () => {
  it('IP allowlist: from outside 403 ip_not_allowed with its denial audit row, from inside 200', async () => {
    const outside = await mcp('crm', PING, viaHeader('ip'), 'message', '203.0.113.9');
    expect(shape(outside)).toMatchObject({ status: 403, body: { code: 'ip_not_allowed' } });
    // the refusal itself is audited (authentication refused it before any tenant context existed)
    await vi.waitFor(() => expect(dump(hoisted.recordAuditLog.mock.calls)).toContain('203.0.113.9'), { timeout: 3000 });
    const inside = await mcp('crm', PING, viaHeader('ip'), 'message', '10.1.2.3');
    expect(inside.status).toBe(200);
    // and over Bearer exactly the same
    expect((await mcp('crm', PING, bearer('ip'), 'message', '203.0.113.9')).status).toBe(403);
    expect((await mcp('crm', PING, bearer('ip'), 'message', '10.1.2.3')).status).toBe(200);
  });

  it('expired, revoked and disabled-owner tokens are refused, as over Bearer', async () => {
    for (const label of ['expired', 'revoked', 'disabledOwner']) {
      const viaTheHeader = await mcp('crm', PING, viaHeader(label));
      const viaTheBearer = await mcp('crm', PING, bearer(label));
      expect(viaTheHeader.status, label).toBe(401);
      expect(shape(viaTheHeader), label).toEqual(shape(viaTheBearer));
    }
    expect((await mcp('crm', PING, viaHeader('expired'))).body).toEqual({ error: 'API token has expired' });
    expect((await mcp('crm', PING, viaHeader('disabledOwner'))).body).toEqual({ error: 'API token owner is disabled' });
    expect((await mcp('crm', PING, viaHeader('revoked'))).body).toEqual({ error: 'Invalid API token' });
  });

  it('a token bound to another project cannot see the server of this one', async () => {
    expect(shape(await mcp('crm', PING, viaHeader('otherProject')))).toEqual(GENERIC_401);
    // the same token over Bearer: the server is not found in its project either
    expect((await mcp('crm', LIST, bearer('otherProject'))).body).toMatchObject({ error: { code: -32001 } });
  });
});

describe('audit and the request log', () => {
  it('an allowed call is audited with the channel and the header name; a Bearer call carries neither', async () => {
    await mcp('crm', CALL, viaHeader('crm'));
    expect(await lastRow()).toMatchObject({ outcome: 'success', statusCode: 200, actorType: 'api_token', metadata: { authChannel: 'header', authHeader: 'x-api-key' } });
    expect((await lastRow())?.metadata).not.toHaveProperty('authRefusal');
    hoisted.recordAuditLog.mockClear();
    await mcp('crm', CALL, bearer('crm'));
    const row = await lastRow();
    expect(row).toMatchObject({ outcome: 'success', statusCode: 200 });
    expect(row?.metadata ?? {}).not.toHaveProperty('authChannel');
    expect(row?.metadata ?? {}).not.toHaveProperty('authHeader');
  });

  it('the audit row of a header call names the token of the connection (the owner is the attributed account)', async () => {
    await mcp('crm', PING, viaHeader('crm'));
    const row = await lastRow();
    await db.switchToTenant(tenantA.dbName);
    expect(row?.apiTokenId).toBeTruthy();
  });
});
