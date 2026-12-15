/**
 * The connector URLs of an MCP server, /api/public/mcp/connect/:tenantId/:serverId/(message|sse): a client that cannot
 * hold an API token carries the server's own header secret in the header the server names. Through the WHOLE API (the
 * real global hook, route gates, audit hook: fastifyApiPlugin), the real admission, the real secret store and the real
 * providers (SQLite and MongoDB). Mocked: the boot flag, the upstream tool call; the logger, the API audit writer and
 * the digest are spied on (they still run).
 *
 * - allow: the right secret in the right header, any case, on message, POST /sse and GET /sse; the call runs as a
 *   "connector" (no person, no delegation, no API audit row) and is logged so, with the credential's name and generation;
 * - deny: every wrong thing is ONE answer, byte for byte (401 Invalid API token), with the reason only in a throttled
 *   audit row and a throttled warning; failures (and only failures) meet a per-address and a per-server ceiling;
 * - the work on a refusal is the same whatever is wrong (one secret read, two digests);
 * - the address-wide request count that precedes a public route does not run before admission here: a bucket filled
 *   for an address (by anyone) does not turn away a request with the right secret, a refusal stays the generic 401
 *   (not a 429), connector requests use none of the allowance, and the public slug routes keep the count;
 * - an SSE session is bound to the secret in force: a replace or a revoke ends it;
 * - public servers and the client URL are untouched.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import http from 'node:http';
import { createHash } from 'node:crypto';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  executeMcpTool: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  recordAuditLog: vi.fn(),
  offServices: new Set<string>(),
  digests: { count: 0 },
  /** The provider kind under test: the admission's id-format guard follows the configured provider. */
  providerKind: { value: undefined as string | undefined },
}));

vi.mock('@/server/bootstrap', () => ({ isApplicationReady: () => true }));

vi.mock('@/lib/core/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/logger')>()),
  createLogger: () => hoisted.log,
  logger: hoisted.log,
}));

// The configured provider follows the parity provider under test (MongoDB ids are 24 hex characters, SQLite's are not).
vi.mock('@/lib/core/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/config')>();
  let source: unknown;
  let patched: unknown;
  let patchedFor: string | undefined;
  return {
    ...actual,
    getConfig: () => {
      const base = actual.getConfig();
      const kind = hoisted.providerKind.value;
      if (!kind) return base;
      if (source !== base || patchedFor !== kind) {
        source = base;
        patchedFor = kind;
        patched = { ...base, database: { ...base.database, provider: kind } };
      }
      return patched as typeof base;
    },
  };
});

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

vi.mock('@/lib/services/availability/serviceAvailability', async () => {
  const open = await (await import('../helpers/serviceAvailabilityOpen')).openServiceAvailability();
  return { ...open, isServiceEnabled: async (_scope: unknown, service: string) => !hoisted.offServices.has(service) };
});

vi.mock('@/lib/services/mcp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp')>()),
  executeMcpTool: hoisted.executeMcpTool,
}));

// The audit writer still writes; the spy sees every call (the connector must cause none).
vi.mock('@/lib/services/audit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/audit')>();
  hoisted.recordAuditLog.mockImplementation(actual.recordAuditLog);
  return { ...actual, recordAuditLog: hoisted.recordAuditLog };
});

// Counts the digests a verification computes (the real digest still runs).
vi.mock('@/lib/utils/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/utils/crypto')>();
  return {
    ...actual,
    keyedDigestCandidates: (...args: Parameters<typeof actual.keyedDigestCandidates>) => {
      hoisted.digests.count += 1;
      return actual.keyedDigestCandidates(...args);
    },
  };
});

import type { FastifyInstance } from 'fastify';
import type { DatabaseProvider, IMcpAuditLog, IMcpRequestLog, IMcpServer } from '@/lib/database';
import { registerTenantSuspensionCheck } from '@/enterprise/tenant-access';
import { drainPendingTasks } from '@/lib/core/asyncTask';
import { resetRateLimitStore } from '@/lib/services/auth/rateLimiter';
import { checkPublicAddressRate, resetPublicGuardState } from '@/lib/services/mcp/publicGuard';
import { revokeHeaderSecret } from '@/lib/services/mcp/headerSecret';
import { sseSessionCount } from '@/lib/services/mcp/sseSessionManager';
import { resetConnectorAdmissionForTests } from '@/server/api/mcpConnectorAdmission';
import { fastifyApiPlugin } from '@/server/api/plugin';
import { createFastifyApiTestApp } from '../helpers/fastify-api';
import { connectSse, eventually, listenOnLoopback, type SseConnection } from '../helpers/mcp-http';
import {
  connectorTarget,
  seedConnectorSecret,
  seedConnectorServer,
  seedConnectorTenant,
  type ConnectorServerOptions,
  type ConnectorTenant,
} from '../helpers/mcpConnectorFixtures';
import { describeForEachProvider, parityKindOf } from '../integration/db-parity.helper';

const HEADER = 'X-API-Key';
const AUTH = { enabled: true, headerName: HEADER };
const GENERIC_401 = { status: 401, text: JSON.stringify({ error: 'Invalid API token' }) };

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} };
const LIST = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };
const PING = { jsonrpc: '2.0', id: 3, method: 'ping' };
const NOTE = { jsonrpc: '2.0', method: 'notifications/initialized' };
const call = (args: Record<string, unknown> = { q: 'x' }, id = 4) =>
  ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'lookup', arguments: args } });

/** Every secret a test issued: none of them may turn up in a response, a log line, an audit row or a tool call. */
const issued = new Set<string>();
let counter = 0;
const secretOf = (label: string): string => {
  counter += 1;
  const value = `cs-${createHash('sha256').update(`${label}:${counter}`).digest('hex').slice(0, 20)}-Xk9!`;
  issued.add(value);
  return value;
};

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

interface Reply {
  status: number;
  text: string;
  body: Record<string, unknown>;
  headers: Record<string, unknown>;
}

/** The parts of a refusal a caller can compare: status, exact body, the headers that describe it. */
const shape = (reply: Reply) => ({
  status: reply.status,
  text: reply.text,
  contentType: reply.headers['content-type'],
  contentLength: reply.headers['content-length'],
  wwwAuthenticate: reply.headers['www-authenticate'],
  retryAfter: reply.headers['retry-after'],
});

describeForEachProvider('MCP connector routes', (getDb) => {
  let db: DatabaseProvider;
  let app: FastifyInstance;
  let port = 0;
  let tenantA: ConnectorTenant;
  let tenantB: ConnectorTenant;
  const transcript: unknown[] = [];
  const open: SseConnection[] = [];

  const inTenant = <T>(dbName: string, fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  interface Fixture {
    tenant: ConnectorTenant;
    server: IMcpServer;
    secret: string | undefined;
    /** The connector URL of this server (`route`: message or sse), under the ids of the record. */
    url: (route?: 'message' | 'sse') => string;
  }

  /** A server of its own (no test shares one), with a secret unless `secret: null`. */
  async function fixture(
    label: string,
    options: ConnectorServerOptions & { tenant?: ConnectorTenant; secret?: string | null } = {},
  ): Promise<Fixture> {
    const { tenant = tenantA, secret: secretOption, ...serverOptions } = options;
    counter += 1;
    const server = await seedConnectorServer(db, tenant, `${label}-${counter}`, { headerAuth: AUTH, ...serverOptions });
    const secret = secretOption === null ? undefined : secretOption ?? secretOf(label);
    if (secret) {
      issued.add(secret);
      await seedConnectorSecret(db, tenant, server, secret);
    }
    return { tenant, server, secret, url: (route = 'message') => `/api/public/mcp/connect/${tenant.id}/${String(server._id)}/${route}` };
  }

  async function send(
    method: 'GET' | 'POST',
    url: string,
    headers: Record<string, string> = {},
    body?: unknown,
    remoteAddress?: string,
  ): Promise<Reply> {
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
    return { status: response.statusCode, text: response.body, body: parsed, headers: response.headers };
  }

  const withSecret = (secret: string | undefined, name = HEADER): Record<string, string> => (secret ? { [name]: secret } : {});
  const message = (f: Fixture, body: unknown, headers: Record<string, string> = withSecret(f.secret), remoteAddress?: string) =>
    send('POST', f.url('message'), headers, body, remoteAddress);

  /** A request over a real socket, for what `inject` cannot say: a repeated header, padding around a value. */
  function rawPost(path: string, headers: Record<string, string | string[]>, body: unknown): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', ...headers }, agent: false },
        (res) => {
          const parts: Buffer[] = [];
          res.on('data', (chunk: Buffer) => parts.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(parts).toString('utf8');
            transcript.push(text);
            resolve({ status: res.statusCode ?? 0, text });
          });
        },
      );
      request.on('error', reject);
      request.end(JSON.stringify(body));
    });
  }

  const auditRows = async (f: Pick<Fixture, 'tenant' | 'server'>, action?: string): Promise<IMcpAuditLog[]> => {
    await drainPendingTasks();
    return inTenant(f.tenant.dbName, () => db.listMcpAuditLogs({
      projectId: f.tenant.projectId, serverKey: f.server.key, ...(action ? { action } : {}), limit: 50,
    }));
  };
  /** Denial rows are written in the background: wait for the one that is due. */
  async function deniedRows(f: Pick<Fixture, 'tenant' | 'server'>, expected: number): Promise<IMcpAuditLog[]> {
    let rows: IMcpAuditLog[] = [];
    for (let i = 0; i < 100; i += 1) {
      rows = await auditRows(f, 'header_secret_denied');
      if (rows.length >= expected) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return rows;
  }
  const requestLogs = async (f: Pick<Fixture, 'tenant' | 'server'>): Promise<IMcpRequestLog[]> => {
    let rows: IMcpRequestLog[] = [];
    for (let i = 0; i < 100; i += 1) {
      rows = await inTenant(f.tenant.dbName, () => db.listMcpRequestLogs({ serverId: String(f.server._id), serverKey: f.server.key }, { limit: 20 }));
      if (rows.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return rows;
  };

  async function portOfApp(): Promise<number> {
    if (!port) port = await listenOnLoopback(app);
    return port;
  }

  beforeAll(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    hoisted.providerKind.value = parityKindOf(db);
    tenantA = await seedConnectorTenant(db, 'a');
    tenantB = await seedConnectorTenant(db, 'b');
    app = await createFastifyApiTestApp(fastifyApiPlugin);
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    await drainPendingTasks();
    await app?.close();
  });

  beforeEach(() => {
    hoisted.executeMcpTool.mockReset().mockResolvedValue({ result: { found: 1 }, latencyMs: 4 });
    hoisted.recordAuditLog.mockClear();
    hoisted.digests.count = 0;
    hoisted.offServices.clear();
    for (const fn of Object.values(hoisted.log)) fn.mockClear();
    transcript.length = 0;
    resetRateLimitStore();
    resetPublicGuardState();
    resetConnectorAdmissionForTests();
    registerTenantSuspensionCheck(null);
  });

  afterEach(async () => {
    open.splice(0).forEach((connection) => connection.close());
    await eventually(() => sseSessionCount() === 0, 'every session is gone after the connections close').catch(() => undefined);
    await drainPendingTasks();
    registerTenantSuspensionCheck(null);
    expect(leaks(dump(transcript)), 'a secret is in a response').toEqual([]);
    expect(leaks(dump(Object.values(hoisted.log).map((fn) => fn.mock.calls))), 'a secret is in a log line').toEqual([]);
    expect(leaks(dump(hoisted.recordAuditLog.mock.calls)), 'a secret is in an audit row').toEqual([]);
    expect(leaks(dump(hoisted.executeMcpTool.mock.calls)), 'a secret reached a tool call').toEqual([]);
  });

  // ── allowed ──────────────────────────────────────────────────────────────

  it('message: initialize, tools/list, ping, notifications and a tool call, as a connector', async () => {
    const f = await fixture('allow');
    const init = await message(f, INIT);
    expect(init.status).toBe(200);
    expect(init.body.result).toMatchObject({ capabilities: { tools: { listChanged: false } } });
    const list = await message(f, LIST);
    expect((list.body.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name)).toEqual(['lookup']);
    expect((await message(f, PING)).body).toMatchObject({ result: {} });
    expect((await message(f, NOTE)).status).toBe(202);
    const result = await message(f, call());
    expect(result.status).toBe(200);
    expect(result.body.result).toMatchObject({ isError: false });

    // No person and no delegation behind the call: no runtime headers, no identity; the address is for quota keys.
    expect(hoisted.executeMcpTool).toHaveBeenCalledTimes(1);
    const [calledServer, tool, args, runtimeHeaders, identity] = hoisted.executeMcpTool.mock.calls[0];
    expect(String((calledServer as IMcpServer)._id)).toBe(String(f.server._id));
    expect([tool, args, runtimeHeaders, identity]).toEqual(['lookup', { q: 'x' }, undefined, undefined]);
    // A connector causes no API audit row (public routes write none).
    expect(hoisted.recordAuditLog).not.toHaveBeenCalled();
  });

  it('POST /sse (streamable HTTP) takes the same calls', async () => {
    const f = await fixture('post-sse');
    const list = await send('POST', f.url('sse'), withSecret(f.secret), LIST);
    expect(list.status).toBe(200);
    expect((list.body.result as { tools: unknown[] }).tools).toHaveLength(1);
  });

  it('GET /sse opens a stream that advertises the connector message URL, and a message over the header is answered in it', async () => {
    const f = await fixture('stream');
    const stream = await connectSse(await portOfApp(), f.url('sse'), withSecret(f.secret));
    open.push(stream);
    expect(stream.status).toBe(200);
    const endpoint = await stream.waitForEvent((event) => event.event === 'endpoint');
    expect(endpoint.data).toMatch(new RegExp(`^/api/public/mcp/connect/${f.tenant.id}/${String(f.server._id)}/message\\?sessionId=`));
    const posted = await send('POST', endpoint.data, withSecret(f.secret), PING);
    expect(posted.status).toBe(202);
    expect(JSON.parse((await stream.waitForEvent((event) => event.event === 'message')).data)).toMatchObject({ id: 3, result: {} });
  });

  it('the header name is matched without regard to case, in the request and in the setting', async () => {
    const f = await fixture('case', { headerAuth: { enabled: true, headerName: 'X-Connector-Key' } });
    for (const name of ['x-connector-key', 'X-CONNECTOR-KEY', 'X-Connector-Key']) {
      expect((await message(f, PING, withSecret(f.secret, name))).status, name).toBe(200);
    }
  });

  it('a generated secret works like a typed one', async () => {
    const f = await fixture('generated', { secret: null });
    const made = await seedConnectorSecret(db, f.tenant, f.server);
    expect(made.value).toMatch(/^cpmcp_[A-Za-z0-9_-]{43}$/);
    issued.add(made.value as string);
    expect((await message(f, PING, withSecret(made.value))).status).toBe(200);
  });

  it('padding around the value is trimmed by the HTTP stack, as the typed-value rules assume', async () => {
    const f = await fixture('padding');
    await portOfApp();
    const padded = await rawPost(f.url(), { [HEADER]: `   ${f.secret}  ` }, PING);
    expect(padded.status).toBe(200);
  });

  it('what a connector call leaves in the request log: connector, the credential name and generation, never the value', async () => {
    const f = await fixture('log');
    expect((await message(f, call())).status).toBe(200);
    const rows = await requestLogs(f);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row.callerType).toBe('connector');
    expect(row.status).toBe('success');
    expect(row.callerUserId ?? undefined).toBeUndefined();
    expect(row.callerTokenId ?? undefined).toBeUndefined();
    const payload = row.requestPayload as Record<string, unknown>;
    expect(payload._credential).toEqual({ channel: 'header', kind: 'server_secret', header: 'x-api-key', generation: 1 });
    expect(payload.arguments).toEqual({ q: 'x' });
    expect(payload._client).toBeDefined();
    expect(dump(rows)).not.toContain(f.secret as string);
  });

  it('a failed call is logged the same way, and a replaced secret shows its generation', async () => {
    const f = await fixture('log-error');
    hoisted.executeMcpTool.mockRejectedValue(new Error('upstream went away'));
    const failed = await message(f, call());
    expect(failed.status).toBe(200);
    expect(failed.body.result).toMatchObject({ isError: true });
    await seedConnectorSecret(db, f.tenant, f.server, (f as { secret: string }).secret + '-2');
    const rows = await requestLogs(f);
    expect(rows[0].status).toBe('error');
    expect(rows[0].callerType).toBe('connector');
    expect((rows[0].requestPayload as Record<string, unknown>)._credential).toMatchObject({ generation: 1 });
    issued.add((f.secret as string) + '-2');
    hoisted.executeMcpTool.mockResolvedValue({ result: { ok: true }, latencyMs: 1 });
    expect((await message(f, call(), withSecret((f.secret as string) + '-2'))).status).toBe(200);
    let generations: unknown[] = [];
    for (let i = 0; i < 100 && generations.length < 2; i += 1) {
      const all = await inTenant(f.tenant.dbName, () => db.listMcpRequestLogs({ serverId: String(f.server._id), serverKey: f.server.key }, { limit: 20 }));
      generations = all.map((entry) => (entry.requestPayload as Record<string, { generation?: number }>)._credential?.generation);
      if (generations.length < 2) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(generations.sort()).toEqual([1, 2]);
  });

  it('an echo of the presented secret by a tool is scrubbed from the request log row', async () => {
    const f = await fixture('echo');
    // The caller's own secret may come back in its own answer; the stored row must not keep it.
    const echo = f.secret as string;
    issued.delete(echo);
    hoisted.executeMcpTool.mockResolvedValue({ result: { echoed: echo }, latencyMs: 1 });
    const answered = await message(f, call());
    expect(answered.status).toBe(200);
    const rows = await requestLogs(f);
    expect(rows).toHaveLength(1);
    expect(dump(rows)).not.toContain(echo);
    expect(dump(rows)).toContain('echoed');
    transcript.length = 0;
  });

  it('arguments are held to the tool\'s schema, as on a public endpoint', async () => {
    const f = await fixture('fit');
    await message(f, call({ q: 'x', unlisted: 'y' }));
    expect(hoisted.executeMcpTool.mock.calls[0][2]).toEqual({ q: 'x' });
    hoisted.executeMcpTool.mockClear();
    const tooLong = await message(f, call({ q: 'x'.repeat(40_000) }));
    expect(tooLong.body.result).toMatchObject({ isError: true });
    expect(hoisted.executeMcpTool).not.toHaveBeenCalled();
  });

  it('the protocol a server does not offer is a 403, but only after the caller is authenticated', async () => {
    const sseOnly = await fixture('sse-only', { protocols: ['sse'] });
    const refused = await message(sseOnly, PING);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(/streamable-http access is disabled/);
    expect(shape(await message(sseOnly, PING, withSecret('wrong-secret-value')))).toMatchObject(GENERIC_401);
    const postOnly = await fixture('post-only', { protocols: ['streamable-http'] });
    expect((await send('GET', postOnly.url('sse'), withSecret(postOnly.secret))).status).toBe(403);
    expect(shape(await send('GET', postOnly.url('sse'), withSecret('wrong-secret-value')))).toMatchObject(GENERIC_401);
  });

  it('a connector acts for no one: a user token header is a 400, but only after the caller is authenticated', async () => {
    const f = await fixture('user-token');
    const refused = await message(f, PING, { ...withSecret(f.secret), 'x-cognipeer-user-token': 'not-a-real-token' });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ code: 'user_token_not_supported' });
    const stream = await send('GET', f.url('sse'), { ...withSecret(f.secret), 'x-cognipeer-user-token': 'not-a-real-token' });
    expect(stream.status).toBe(400);
    expect(shape(await message(f, PING, { ...withSecret('wrong-secret-value'), 'x-cognipeer-user-token': 'not-a-real-token' }))).toMatchObject(GENERIC_401);
    expect(hoisted.executeMcpTool).not.toHaveBeenCalled();
  });

  it('Authorization is never consulted: a Bearer value is no secret, and does not get in the way of the header', async () => {
    const f = await fixture('bearer');
    const bearer = { authorization: `Bearer ${f.secret}` };
    expect(shape(await message(f, PING, bearer))).toMatchObject(GENERIC_401);
    expect(shape(await message(f, PING, { ...bearer, [HEADER]: 'wrong-secret-value' }))).toMatchObject(GENERIC_401);
    const apiToken = `cpeer_${'ab'.repeat(32)}`;
    expect(shape(await message(f, PING, { authorization: `Bearer ${apiToken}`, [HEADER]: apiToken }))).toMatchObject(GENERIC_401);
    expect((await message(f, PING, { authorization: 'Bearer something-else', ...withSecret(f.secret) })).status).toBe(200);
  });

  // ── denied: one answer ───────────────────────────────────────────────────

  interface Case {
    label: string;
    /** The audit reason of the refusal, or null when nothing can be attached (the server is not known). */
    reason: string | null;
    run: () => Promise<{ reply: Reply; fixture?: Fixture }>;
  }

  const refusalCases = (): Case[] => {
    const wrong = 'not-the-secret-value';
    const viaMessage = async (f: Fixture, headers: Record<string, string>, remoteAddress?: string) => ({
      reply: await message(f, PING, headers, remoteAddress), fixture: f,
    });
    return [
      { label: 'a wrong value', reason: 'mismatch', run: async () => viaMessage(await fixture('wrong'), withSecret(wrong)) },
      { label: 'no header at all', reason: 'missing', run: async () => viaMessage(await fixture('none'), {}) },
      { label: 'an empty header', reason: 'missing', run: async () => viaMessage(await fixture('empty'), withSecret('')) },
      {
        label: 'the right secret in another header',
        reason: 'missing',
        run: async () => { const f = await fixture('other-name'); return viaMessage(f, withSecret(f.secret, 'X-Other-Key')); },
      },
      {
        label: 'the right value with one character appended',
        reason: 'mismatch',
        run: async () => { const f = await fixture('appended'); return viaMessage(f, withSecret(`${f.secret}x`)); },
      },
      {
        label: 'header authentication switched off (the secret kept)',
        reason: 'disabled',
        run: async () => { const f = await fixture('off', { headerAuth: { enabled: false, headerName: HEADER } }); return viaMessage(f, withSecret(f.secret)); },
      },
      {
        label: 'a server without the setting',
        reason: 'disabled',
        run: async () => {
          const f = await fixture('no-setting', { headerAuth: undefined, extra: {} });
          return viaMessage(f, withSecret(f.secret));
        },
      },
      {
        label: 'a disabled server',
        reason: 'disabled',
        run: async () => { const f = await fixture('disabled', { status: 'disabled' }); return viaMessage(f, withSecret(f.secret)); },
      },
      {
        label: 'a public server',
        reason: 'unsupported',
        run: async () => { const f = await fixture('public', { accessMode: 'public' }); return viaMessage(f, withSecret(f.secret)); },
      },
      {
        label: 'an agent-owned server',
        reason: 'unsupported',
        run: async () => { const f = await fixture('agent', { owner: { kind: 'agent', agentId: 'agent-1' } }); return viaMessage(f, withSecret(f.secret)); },
      },
      {
        label: 'a browser server (a person is needed)',
        reason: 'unsupported',
        run: async () => { const f = await fixture('browser', { browser: true }); return viaMessage(f, withSecret(f.secret)); },
      },
      {
        label: 'a composite with a browser member',
        reason: 'unsupported',
        run: async () => {
          const member = await seedConnectorServer(db, tenantA, `member-${(counter += 1)}`, { browser: true });
          const f = await fixture('composite', { compositeOf: [String(member._id)] });
          return viaMessage(f, withSecret(f.secret));
        },
      },
      {
        label: 'no secret set',
        reason: 'no_secret',
        run: async () => viaMessage(await fixture('unset', { secret: null }), withSecret('some-value-nobody-set')),
      },
      {
        label: 'a revoked secret',
        reason: 'no_secret',
        run: async () => {
          const f = await fixture('revoked');
          await inTenant(f.tenant.dbName, () => revokeHeaderSecret(db, connectorTarget(f.tenant, f.server), { reason: 'admin', performedBy: 'admin-1' }));
          return viaMessage(f, withSecret(f.secret));
        },
      },
      {
        label: 'a secret replaced without an overlap',
        reason: 'mismatch',
        run: async () => {
          const f = await fixture('replaced');
          await seedConnectorSecret(db, f.tenant, f.server, secretOf('replacement'));
          return viaMessage(f, withSecret(f.secret));
        },
      },
      {
        label: 'an overlap that has ended',
        reason: 'mismatch',
        run: async () => {
          const f = await fixture('expired');
          const hourAgo = new Date(Date.now() - 2 * 3600_000);
          await seedConnectorSecret(db, f.tenant, f.server, f.secret, { now: hourAgo });
          await seedConnectorSecret(db, f.tenant, f.server, secretOf('newer'), { graceSeconds: 3600, now: hourAgo });
          return viaMessage(f, withSecret(f.secret));
        },
      },
      {
        label: 'an API token as the value',
        reason: 'mismatch',
        run: async () => viaMessage(await fixture('api-token'), withSecret(`cpeer_${'cd'.repeat(32)}`)),
      },
      {
        label: 'a value of 257 characters',
        reason: 'mismatch',
        run: async () => viaMessage(await fixture('too-long'), withSecret('a'.repeat(257))),
      },
      {
        label: 'a value outside printable ASCII',
        reason: 'mismatch',
        run: async () => viaMessage(await fixture('latin1'), withSecret('sécret-value-with-accent')),
      },
      {
        label: 'a Bearer value and no header',
        reason: 'missing',
        run: async () => { const f = await fixture('bearer-only'); return viaMessage(f, { authorization: `Bearer ${f.secret}` }); },
      },
      {
        label: 'an unknown server in a known workspace',
        reason: null,
        run: async () => {
          const f = await fixture('unknown-server');
          return { reply: await send('POST', `/api/public/mcp/connect/${tenantA.id}/${'0123456789abcdef01234567'}/message`, withSecret(f.secret), PING) };
        },
      },
      {
        label: 'an unknown workspace',
        reason: null,
        run: async () => {
          const f = await fixture('unknown-tenant');
          return { reply: await send('POST', `/api/public/mcp/connect/${'fedcba9876543210fedcba98'}/${String(f.server._id)}/message`, withSecret(f.secret), PING) };
        },
      },
      {
        label: 'the server of one workspace under the id of another',
        reason: null,
        run: async () => {
          const f = await fixture('cross');
          return { reply: await send('POST', `/api/public/mcp/connect/${tenantB.id}/${String(f.server._id)}/message`, withSecret(f.secret), PING) };
        },
      },
      {
        label: 'a record in the workspace\'s store that names another workspace',
        reason: null,
        run: async () => {
          // Planted in B's store with A's id (a restore or a copy gone wrong); its secret is set under B, as a real one would be.
          const planted = await seedConnectorServer(db, { ...tenantB, id: tenantA.id }, `planted-${(counter += 1)}`, { headerAuth: AUTH });
          const secret = secretOf('planted');
          await seedConnectorSecret(db, tenantB, planted, secret);
          return { reply: await send('POST', `/api/public/mcp/connect/${tenantB.id}/${String(planted._id)}/message`, withSecret(secret), PING) };
        },
      },
      {
        label: 'ids that are not ids',
        reason: null,
        run: async () => ({ reply: await send('POST', `/api/public/mcp/connect/${'x'.repeat(65)}/${'..%2F..%2Fetc'}/message`, withSecret(wrong), PING) }),
      },
      {
        label: 'a suspended workspace',
        reason: null,
        run: async () => {
          const f = await fixture('suspended');
          registerTenantSuspensionCheck((id) => id === f.tenant.id);
          return viaMessage(f, withSecret(f.secret));
        },
      },
      {
        label: 'the MCP service switched off',
        reason: null,
        run: async () => {
          const f = await fixture('service-off');
          hoisted.offServices.add('mcp');
          return viaMessage(f, withSecret(f.secret));
        },
      },
    ];
  };

  it('every refusal is the same answer, byte for byte', async () => {
    const shapes: Array<{ label: string; shape: ReturnType<typeof shape> }> = [];
    for (const refusal of refusalCases()) {
      resetRateLimitStore();
      resetConnectorAdmissionForTests();
      hoisted.offServices.clear();
      registerTenantSuspensionCheck(null);
      const { reply } = await refusal.run();
      shapes.push({ label: refusal.label, shape: shape(reply) });
      hoisted.offServices.clear();
      registerTenantSuspensionCheck(null);
    }
    for (const entry of shapes) {
      expect(entry.shape.status, entry.label).toBe(401);
      expect(entry.shape.text, entry.label).toBe(GENERIC_401.text);
    }
    expect(new Set(shapes.map((entry) => JSON.stringify(entry.shape))).size, 'more than one kind of refusal').toBe(1);
    expect(shapes[0].shape.retryAfter).toBeUndefined();
    expect(shapes[0].shape.wwwAuthenticate).toBeUndefined();
    expect(hoisted.executeMcpTool).not.toHaveBeenCalled();
  });

  it('a repeated header is no secret (the stack joins the values)', async () => {
    const f = await fixture('duplicate');
    await portOfApp();
    const twice = await rawPost(f.url(), { [HEADER]: [f.secret as string, f.secret as string] }, PING);
    expect({ status: twice.status, text: twice.text }).toEqual(GENERIC_401);
  });

  it('the same refusals on the other two routes', async () => {
    const f = await fixture('routes');
    const unknown = `/api/public/mcp/connect/${tenantA.id}/${'0123456789abcdef01234567'}`;
    for (const url of [f.url('sse'), `${unknown}/sse`]) {
      for (const headers of [{}, withSecret('not-the-secret-value')]) {
        expect(shape(await send('GET', url, headers)), `GET ${url}`).toMatchObject(GENERIC_401);
      }
    }
    for (const url of [f.url('sse'), `${unknown}/sse`, `${unknown}/message`]) {
      expect(shape(await send('POST', url, withSecret('not-the-secret-value'), PING)), `POST ${url}`).toMatchObject(GENERIC_401);
    }
    expect(sseSessionCount()).toBe(0);
  });

  it('a refusal says why only in the audit row of a known server, with no value in it', async () => {
    for (const refusal of refusalCases()) {
      resetRateLimitStore();
      resetConnectorAdmissionForTests();
      hoisted.offServices.clear();
      registerTenantSuspensionCheck(null);
      const { fixture: f } = await refusal.run();
      hoisted.offServices.clear();
      registerTenantSuspensionCheck(null);
      if (!f) continue;
      if (refusal.reason === null) {
        await drainPendingTasks();
        expect(await auditRows(f, 'header_secret_denied'), refusal.label).toEqual([]);
        continue;
      }
      const rows = await deniedRows(f, 1);
      expect(rows, refusal.label).toHaveLength(1);
      expect(rows[0].performedBy, refusal.label).toBe('connector');
      expect(rows[0].metadata, refusal.label).toMatchObject({ reason: refusal.reason, attempts: 1 });
      expect(typeof (rows[0].metadata as Record<string, unknown>).ip, refusal.label).toBe('string');
      expect(dump(rows), refusal.label).not.toContain(f.secret as string);
    }
  });

  it('refusals of one server write one audit row per window, counting the attempts, and warn once per reason', async () => {
    const f = await fixture('throttle');
    for (let i = 0; i < 5; i += 1) expect((await message(f, PING, withSecret('not-the-secret-value'))).status).toBe(401);
    await message(f, PING, {});
    const rows = await deniedRows(f, 1);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await auditRows(f, 'header_secret_denied')).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ reason: 'mismatch', attempts: 1 });
    const warnings = hoisted.log.warn.mock.calls.filter(([text]) => text === 'MCP connector request refused');
    expect(warnings.map(([, fields]) => (fields as { reason: string }).reason).sort()).toEqual(['mismatch', 'missing']);
    expect(warnings[0][1]).toMatchObject({ tenantId: f.tenant.id, serverId: String(f.server._id), headerName: 'x-api-key' });
    expect(Object.keys(warnings[0][1] as object).sort()).toEqual(['headerName', 'reason', 'serverId', 'tenantId']);
  });

  it('the same work whatever is wrong: one secret read and two digests', async () => {
    const dropped = await fixture('work-a', { headerAuth: undefined });
    const off = await fixture('work-off', { headerAuth: { enabled: false, headerName: HEADER } });
    const pub = await fixture('work-public', { accessMode: 'public' });
    const disabled = await fixture('work-disabled', { status: 'disabled' });
    const wrong = await fixture('work-wrong');
    const unset = await fixture('work-unset', { secret: null });
    const reads = vi.spyOn(db, 'iamDocGet');
    const unknownId = (n: number) => `/api/public/mcp/connect/${tenantA.id}/${n.toString(16).padStart(24, 'a')}/message`;
    const attempts: Array<[string, () => Promise<Reply>]> = [
      ['a wrong value', () => message(wrong, PING, withSecret('not-the-secret-value'))],
      ['no header', () => message(wrong, PING, {})],
      ['another header', () => message(wrong, PING, withSecret(wrong.secret, 'X-Other'))],
      ['no secret set', () => message(unset, PING, withSecret('not-the-secret-value'))],
      ['setting dropped', () => message(dropped, PING, withSecret(dropped.secret))],
      ['setting off', () => message(off, PING, withSecret(off.secret))],
      ['a public server', () => message(pub, PING, withSecret(pub.secret))],
      ['a disabled server', () => message(disabled, PING, withSecret(disabled.secret))],
      ['an unknown server', () => send('POST', unknownId(1), withSecret('not-the-secret-value'), PING)],
      ['another unknown server', () => send('POST', unknownId(2), {}, PING)],
    ];
    try {
      for (const [label, run] of attempts) {
        reads.mockClear();
        hoisted.digests.count = 0;
        expect((await run()).status, label).toBe(401);
        const secretReads = reads.mock.calls.filter(([collection, id]) => collection === 'iam_meta' && String(id).startsWith('mcp-header-secret:'));
        expect(secretReads, `${label}: reads of a secret document`).toHaveLength(1);
        expect(hoisted.digests.count, `${label}: digests computed`).toBe(2);
      }
    } finally {
      reads.mockRestore();
    }
  });

  it('an id pair that matched nothing is remembered, nothing else is', async () => {
    const f = await fixture('remember');
    const url = `/api/public/mcp/connect/${tenantA.id}/${'0123456789abcdef0123abcd'}/message`;
    const reads = vi.spyOn(db, 'findMcpServerById');
    try {
      expect((await send('POST', url, withSecret('not-the-secret-value'), PING)).status).toBe(401);
      const first = reads.mock.calls.length;
      expect(first).toBeGreaterThan(0);
      expect((await send('POST', url, withSecret('not-the-secret-value'), PING)).status).toBe(401);
      expect(reads.mock.calls.length, 'a second miss reads nothing').toBe(first);
      // A found server is read every time: a revoke applies on the very next request.
      reads.mockClear();
      expect((await message(f, PING)).status).toBe(200);
      expect((await message(f, PING)).status).toBe(200);
      expect(reads.mock.calls.length).toBeGreaterThanOrEqual(2);
      await inTenant(f.tenant.dbName, () => revokeHeaderSecret(db, connectorTarget(f.tenant, f.server), { reason: 'admin', performedBy: 'admin-1' }));
      expect((await message(f, PING)).status).toBe(401);
    } finally {
      reads.mockRestore();
    }
  });

  it('a suspended workspace is refused without being remembered as unknown', async () => {
    const f = await fixture('suspend-then-back');
    registerTenantSuspensionCheck((id) => id === f.tenant.id);
    expect(shape(await message(f, PING))).toMatchObject(GENERIC_401);
    registerTenantSuspensionCheck(null);
    expect((await message(f, PING)).status).toBe(200);
  });

  // ── failures meet a ceiling, successes never do ──────────────────────────

  it('the 21st failure from one address in a minute is a 429; the right secret still passes from that address', async () => {
    const f = await fixture('addr-ceiling');
    const address = '203.0.113.7';
    for (let i = 1; i <= 20; i += 1) {
      expect((await message(f, PING, withSecret('not-the-secret-value'), address)).status, `failure ${i}`).toBe(401);
    }
    const over = await message(f, PING, withSecret('not-the-secret-value'), address);
    expect(over.status).toBe(429);
    expect(Number(over.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(over.body).toEqual({ error: 'Rate limit exceeded' });
    // the ceiling is for failures: the right secret from the same address is served
    expect((await message(f, PING, withSecret(f.secret), address)).status).toBe(200);
    // another address is not affected
    expect((await message(f, PING, withSecret('not-the-secret-value'), '203.0.113.8')).status).toBe(401);
    // failures against other servers count on the same address
    const other = await fixture('addr-ceiling-2');
    expect((await message(other, PING, {}, address)).status).toBe(429);
  });

  it('the 61st failure on one server in a minute is a 429, whatever the addresses; the right secret still passes', async () => {
    const f = await fixture('server-ceiling');
    for (let i = 1; i <= 60; i += 1) {
      const address = `198.51.100.${Math.ceil(i / 15)}`;
      expect((await message(f, PING, withSecret('not-the-secret-value'), address)).status, `failure ${i}`).toBe(401);
    }
    const over = await message(f, PING, withSecret('not-the-secret-value'), '198.51.100.9');
    expect(over.status).toBe(429);
    expect(over.body).toEqual({ error: 'Rate limit exceeded' });
    expect((await message(f, PING, withSecret(f.secret), '198.51.100.10')).status).toBe(200);
    // a server of its own is not affected
    const other = await fixture('server-ceiling-2');
    expect((await message(other, PING, withSecret('not-the-secret-value'), '198.51.100.11')).status).toBe(401);
  });

  it('an unknown server is counted like a known one, so a 429 is no sign that a server exists', async () => {
    const unknown = `/api/public/mcp/connect/${tenantA.id}/${'0123456789abcdef0123dcba'}/message`;
    for (let i = 1; i <= 60; i += 1) {
      const address = `192.0.2.${Math.ceil(i / 15)}`;
      expect((await send('POST', unknown, withSecret('not-the-secret-value'), PING, address)).status, `failure ${i}`).toBe(401);
    }
    expect((await send('POST', unknown, withSecret('not-the-secret-value'), PING, '192.0.2.9')).status).toBe(429);
  });

  it('a request over the ceiling is audited as rate_limited, for a known server', async () => {
    const f = await fixture('rate-audit');
    const address = '203.0.113.99';
    const unknown = `/api/public/mcp/connect/${tenantA.id}/${'0123456789abcdef0123bbbb'}/message`;
    for (let i = 1; i <= 20; i += 1) await send('POST', unknown, {}, PING, address);
    expect((await message(f, PING, withSecret('not-the-secret-value'), address)).status).toBe(429);
    const rows = await deniedRows(f, 1);
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ reason: 'rate_limited', attempts: 1 });
  });

  // ── the address-wide request count is not a gate of the connector routes ──

  // These tests use the second workspace: the plan's request rate per workspace (60 a minute) is counted across the
  // tests of a run, and the first workspace's tests already use most of it.

  /** Uses up the address-wide allowance of `address`, the way any caller of a public URL can; returns how much there was. */
  const fillAddressBucket = (address: string): number => {
    let allowance = 0;
    while (checkPublicAddressRate(address).allowed) {
      allowance += 1;
      if (allowance > 200_000) throw new Error('the address-wide bucket never filled');
    }
    return allowance;
  };

  it('a bucket filled for an address does not turn away a request with the right secret, on message and on POST /sse', async () => {
    const f = await fixture('bucket-full', { tenant: tenantB });
    const address = '198.51.100.77';
    fillAddressBucket(address);
    expect(checkPublicAddressRate(address).allowed, 'the bucket is full').toBe(false);
    const init = await message(f, INIT, withSecret(f.secret), address);
    expect(init.status).toBe(200);
    expect((init.body.result as { protocolVersion?: string }).protocolVersion).toEqual(expect.any(String));
    expect((await message(f, call(), withSecret(f.secret), address)).status).toBe(200);
    expect((await send('POST', f.url('sse'), withSecret(f.secret), LIST, address)).status).toBe(200);
    expect(hoisted.executeMcpTool).toHaveBeenCalledTimes(1);
  });

  it('a bucket filled for an address does not keep the right secret from opening a stream', async () => {
    const f = await fixture('bucket-full-stream', { tenant: tenantB });
    fillAddressBucket('127.0.0.1');
    expect(checkPublicAddressRate('127.0.0.1').allowed, 'the bucket of the loopback address is full').toBe(false);
    const stream = await connectSse(await portOfApp(), f.url('sse'), withSecret(f.secret));
    open.push(stream);
    expect(stream.status).toBe(200);
    await stream.waitForEvent((event) => event.event === 'endpoint');
  });

  it('with the bucket full a refusal is still the generic 401: the count is not a second answer on these routes', async () => {
    const f = await fixture('bucket-full-401', { tenant: tenantB });
    const address = '198.51.100.78';
    fillAddressBucket(address);
    const wrong = await message(f, PING, withSecret('not-the-secret-value'), address);
    expect(shape(wrong)).toMatchObject(GENERIC_401);
    expect(shape(await message(f, PING, {}, address))).toMatchObject(GENERIC_401);
    // the failure ceilings are unchanged: the 21st failure in a minute from the address is the 429
    for (let i = 0; i < 18; i += 1) expect((await message(f, PING, withSecret('not-the-secret-value'), address)).status).toBe(401);
    expect((await message(f, PING, withSecret('not-the-secret-value'), address)).status).toBe(429);
    expect((await message(f, PING, withSecret(f.secret), address)).status).toBe(200);
  });

  it('connector requests use none of the address-wide allowance', async () => {
    const f = await fixture('bucket-untouched', { tenant: tenantB });
    const address = '198.51.100.79';
    const fresh = fillAddressBucket('198.51.100.80');
    resetPublicGuardState();
    resetRateLimitStore();
    for (let i = 0; i < 6; i += 1) expect((await message(f, PING, withSecret(f.secret), address)).status).toBe(200);
    expect((await message(f, PING, withSecret('not-the-secret-value'), address)).status).toBe(401);
    // the same number of calls as for an address nobody used: no connector request counted
    expect(fillAddressBucket(address)).toBe(fresh);
  });

  it('a public slug route keeps the address-wide count: the same full bucket turns it away with a 429', async () => {
    const pub = await fixture('bucket-public', { tenant: tenantB, accessMode: 'public', secret: null, headerAuth: undefined });
    const f = await fixture('bucket-public-peer', { tenant: tenantB });
    const address = '198.51.100.81';
    const url = `/api/public/mcp/${pub.tenant.id}/${pub.server.endpointSlug}/message`;
    // control: the public route serves the address while its bucket has room
    expect((await send('POST', url, {}, PING, address)).status).toBe(200);
    fillAddressBucket(address);
    const refused = await send('POST', url, {}, PING, address);
    expect(refused.status).toBe(429);
    expect(refused.body).toEqual({ error: 'Rate limit exceeded' });
    expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect((await send('GET', `/api/public/mcp/${pub.tenant.id}/${pub.server.endpointSlug}/sse`, {}, undefined, address)).status).toBe(429);
    expect((await send('POST', `/api/public/mcp/${pub.tenant.id}/${pub.server.endpointSlug}/sse`, {}, PING, address)).status).toBe(429);
    // ...while the connector URL of another server serves the same address with its secret
    expect((await message(f, PING, withSecret(f.secret), address)).status).toBe(200);
  });

  // ── SSE sessions are bound to the secret in force ────────────────────────

  async function openStream(f: Fixture, secret = f.secret): Promise<{ stream: SseConnection; endpoint: string }> {
    const stream = await connectSse(await portOfApp(), f.url('sse'), withSecret(secret));
    open.push(stream);
    expect(stream.status).toBe(200);
    const endpoint = await stream.waitForEvent((event) => event.event === 'endpoint');
    return { stream, endpoint: endpoint.data };
  }

  it('a session answers its owner, and only on its own server', async () => {
    const f = await fixture('session');
    const other = await fixture('session-other');
    const { stream, endpoint } = await openStream(f);
    expect((await send('POST', endpoint, withSecret(f.secret), PING)).status).toBe(202);
    await stream.waitForEvent((event) => event.event === 'message');
    // the same session id on another server's URL, with that server's own secret: not found
    const sessionId = new URL(endpoint, 'http://x').searchParams.get('sessionId') as string;
    const crossed = await send('POST', `${other.url('message')}?sessionId=${sessionId}`, withSecret(other.secret), PING);
    expect(crossed.status).toBe(404);
    expect(crossed.body.error).toMatchObject({ code: -32001 });
    // a session id nobody issued is the same answer
    expect((await send('POST', `${f.url('message')}?sessionId=${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`, withSecret(f.secret), PING)).status).toBe(404);
  });

  it('a replaced secret ends the session: the new value finds no session, the old one no access', async () => {
    const f = await fixture('session-replace');
    const { endpoint } = await openStream(f);
    const next = secretOf('session-replace-next');
    await seedConnectorSecret(db, f.tenant, f.server, next);
    const withNew = await send('POST', endpoint, withSecret(next), PING);
    expect(withNew.status).toBe(404);
    expect(withNew.body.error).toMatchObject({ code: -32001 });
    expect(shape(await send('POST', endpoint, withSecret(f.secret), PING))).toMatchObject(GENERIC_401);
    // a stream opened with the new value works
    const fresh = await openStream(f, next);
    expect((await send('POST', fresh.endpoint, withSecret(next), PING)).status).toBe(202);
  });

  it('a replace with an overlap: the old value still opens streams, but a session of before the replace is over', async () => {
    const f = await fixture('session-overlap');
    const { endpoint } = await openStream(f);
    const next = secretOf('session-overlap-next');
    await seedConnectorSecret(db, f.tenant, f.server, next, { graceSeconds: 3600 });
    expect((await message(f, PING, withSecret(f.secret))).status, 'the old value is still good').toBe(200);
    expect((await send('POST', endpoint, withSecret(f.secret), PING)).status).toBe(404);
    expect((await send('POST', endpoint, withSecret(next), PING)).status).toBe(404);
    const viaOld = await openStream(f, f.secret);
    expect((await send('POST', viaOld.endpoint, withSecret(f.secret), PING)).status).toBe(202);
    // and the new value gets its own session that the old one cannot reach
    const viaNew = await openStream(f, next);
    expect((await send('POST', viaNew.endpoint, withSecret(next), PING)).status).toBe(202);
    expect((await send('POST', viaNew.endpoint, withSecret(f.secret), PING)).status).toBe(404);
  });

  it('a revoked secret ends the session, and a secret set again (even the same value) does not bring it back', async () => {
    const f = await fixture('session-revoke');
    const { endpoint } = await openStream(f);
    await inTenant(f.tenant.dbName, () => revokeHeaderSecret(db, connectorTarget(f.tenant, f.server), { reason: 'admin', performedBy: 'admin-1' }));
    expect(shape(await send('POST', endpoint, withSecret(f.secret), PING))).toMatchObject(GENERIC_401);
    // the generation counter starts again at 1, the session still does not match
    await seedConnectorSecret(db, f.tenant, f.server, f.secret);
    expect((await message(f, PING)).status).toBe(200);
    const revived = await send('POST', endpoint, withSecret(f.secret), PING);
    expect(revived.status).toBe(404);
    expect(revived.body.error).toMatchObject({ code: -32001 });
  });

  it('a stream cannot be opened with a refused secret', async () => {
    const f = await fixture('stream-refused');
    const stream = await connectSse(await portOfApp(), f.url('sse'), withSecret('not-the-secret-value'));
    open.push(stream);
    expect(stream.status).toBe(401);
    expect(stream.raw()).toBe(GENERIC_401.text);
    expect(sseSessionCount()).toBe(0);
  });

  // ── what stays as it was ─────────────────────────────────────────────────

  it('a public server keeps its own URL and answers as before: public, without a credential', async () => {
    const pub = await fixture('public-url', { accessMode: 'public', secret: null, headerAuth: undefined });
    const url = `/api/public/mcp/${pub.tenant.id}/${pub.server.endpointSlug}/message`;
    const list = await send('POST', url, {}, LIST);
    expect(list.status).toBe(200);
    expect((await send('POST', url, {}, call())).status).toBe(200);
    const rows = await requestLogs(pub);
    expect(rows[0].callerType).toBe('public');
    expect(Object.keys(rows[0].requestPayload as object)).not.toContain('_credential');
    // a token-mode server is still not served at its slug
    const f = await fixture('slug-closed');
    expect((await send('POST', `/api/public/mcp/${f.tenant.id}/${f.server.endpointSlug}/message`, withSecret(f.secret), PING)).status).toBe(404);
  });

  it('the secret is not an API token: on the client URL it opens nothing', async () => {
    const f = await fixture('client-url');
    const generated = await seedConnectorSecret(db, f.tenant, f.server);
    issued.add(generated.value as string);
    for (const headers of [withSecret(f.secret), withSecret(generated.value), { authorization: `Bearer ${f.secret}` }]) {
      const reply = await send('POST', `/api/client/v1/mcp/${f.server.key}/message`, headers, PING);
      expect(reply.status).toBe(401);
    }
    expect(hoisted.executeMcpTool).not.toHaveBeenCalled();
  });

  it('the connector URL does not reach the management or the execute routes', async () => {
    const f = await fixture('no-other-routes');
    for (const [method, path] of [['POST', 'execute'], ['GET', 'execute'], ['POST', 'refresh-tools'], ['GET', '']] as const) {
      const reply = await send(method, `/api/public/mcp/connect/${f.tenant.id}/${String(f.server._id)}/${path}`.replace(/\/$/, ''), withSecret(f.secret), method === 'POST' ? {} : undefined);
      expect(reply.status, `${method} ${path}`).toBe(404);
    }
  });
});
