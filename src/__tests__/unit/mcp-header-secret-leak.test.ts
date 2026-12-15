/**
 * Where the connector secret may be: in the header of the request that carries it, until the admission has read it, and
 * in the answer of the call that generated it. Nowhere else, not even in a form an attacker would try (encoded, quoted).
 *
 * The connector routes run through the whole API (fastifyApiPlugin) over a real SQLite database. Everything that could
 * keep a copy is read back after a run that touches every outcome (allowed on the three routes, every kind of refusal,
 * a failed lookup, a tool that echoes the secret or fails with it in its message): the responses, every log line of
 * every level, every call of the API audit writer, the audit rows and request-log rows in the database, the tool calls,
 * and the stored secret document (which keeps a digest, never the value). The digest and salt of the stored document
 * count as secrets too: they must not leave the document.
 *
 * A scan that finds nothing proves nothing until it is shown to find something: the control tests plant each form of
 * each secret in a stand-in for each place, and the scan must name them.
 *
 * The header itself: it is deleted in place (the same `request.headers` object, never a new one) before any later hook
 * or handler runs, on every outcome, and before a refusal's reply is built; other headers stay. (Node's own raw header
 * list keeps the original line; nothing reads it, which unit/mcp-header-no-raw-headers.test.ts guards.)
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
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

// The id-format guard follows the configured provider: this file runs on SQLite whatever the environment says.
vi.mock('@/lib/core/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/config')>();
  let source: unknown;
  let patched: unknown;
  return {
    ...actual,
    getConfig: () => {
      const base = actual.getConfig();
      if (source !== base) {
        source = base;
        patched = { ...base, database: { ...base.database, provider: 'sqlite' } };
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

vi.mock('@/lib/services/availability/serviceAvailability', async () => (await import('../helpers/serviceAvailabilityOpen')).openServiceAvailability());

vi.mock('@/lib/services/mcp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp')>()),
  executeMcpTool: hoisted.executeMcpTool,
}));

vi.mock('@/lib/services/audit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/audit')>();
  hoisted.recordAuditLog.mockImplementation(actual.recordAuditLog);
  return { ...actual, recordAuditLog: hoisted.recordAuditLog };
});

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { IMcpAuditLog, IMcpRequestLog } from '@/lib/database';
import { SQLiteProvider } from '@/lib/database/sqlite.provider';
import { drainPendingTasks } from '@/lib/core/asyncTask';
import { resetRateLimitStore } from '@/lib/services/auth/rateLimiter';
import { resetPublicGuardState } from '@/lib/services/mcp/publicGuard';
import { headerSecretDocId } from '@/lib/services/mcp/headerSecret';
import { sseSessionCount } from '@/lib/services/mcp/sseSessionManager';
import { resetConnectorAdmissionForTests } from '@/server/api/mcpConnectorAdmission';
import { fastifyApiPlugin } from '@/server/api/plugin';
import { createFastifyApiTestApp } from '../helpers/fastify-api';
import { connectSse, eventually, listenOnLoopback, type SseConnection } from '../helpers/mcp-http';
import {
  seedConnectorSecret,
  seedConnectorServer,
  seedConnectorTenant,
  type ConnectorTenant,
} from '../helpers/mcpConnectorFixtures';

const HEADER = 'X-API-Key';
const NAME = HEADER.toLowerCase();
const AUTH = { enabled: true, headerName: HEADER };

const PING = { jsonrpc: '2.0', id: 3, method: 'ping' };
const call = (args: Record<string, unknown> = { q: 'x' }) => ({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'lookup', arguments: args } });

// ── The scan ───────────────────────────────────────────────────────────────

/** Characters that change under URL and JSON encoding, so those forms differ from the plain one. */
const AWKWARD = 'Aw kward/+=&"\\<>#-secret 7';
const PLAIN = 'Plain-secret-0042!';
const GENERATED_LIKE = 'cpmcp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abc';

function formsOf(value: string): string[] {
  return [...new Set([
    value,
    encodeURIComponent(value),
    JSON.stringify(value).slice(1, -1),
    Buffer.from(value, 'utf8').toString('base64'),
    Buffer.from(value, 'utf8').toString('base64url'),
    Buffer.from(value, 'utf8').toString('hex'),
  ])];
}

function dump(value: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(value, (_key, item) => {
    if (item instanceof Error) return { name: item.name, message: item.message, stack: item.stack };
    if (item instanceof Date) return item.toISOString();
    if (typeof item === 'object' && item !== null) {
      if (seen.has(item)) return '[circular]';
      seen.add(item);
    }
    return item;
  }) ?? '';
}

/** What must be nowhere: secret name -> its forms. */
const secrets = new Map<string, string[]>();
function guard(name: string, value: string): string {
  secrets.set(name, formsOf(value));
  return value;
}

/** A few characters around the first hit of `hit` (`name#form`) in `text`, for a failure message. */
function where(text: string, hit: string): string {
  const [name, index] = hit.split('#');
  const form = secrets.get(name)?.[Number(index)] ?? '';
  const at = text.indexOf(form);
  return at < 0 ? hit : `${hit}: ...${text.slice(Math.max(0, at - 120), at + form.length + 40)}...`;
}

/** The names of the secrets (and forms) found in `text`. */
function findLeaks(text: string): string[] {
  const found: string[] = [];
  for (const [name, forms] of secrets) {
    forms.forEach((form, index) => { if (text.includes(form)) found.push(`${name}#${index}`); });
  }
  return found;
}

// ── The harness ────────────────────────────────────────────────────────────

interface Seen {
  url: string;
  phase: 'preHandler' | 'onSend';
  sameHeadersObject: boolean;
  valueAfter: unknown;
  /** The other headers of the request, to show that only the secret's own header went. */
  others: Record<string, unknown>;
}

describe('MCP connector secret: it is in no place it does not belong', () => {
  let tmpDir: string;
  let db: SQLiteProvider;
  let app: FastifyInstance;
  let tenant: ConnectorTenant;
  let port = 0;
  const open: SseConnection[] = [];
  const transcript: unknown[] = [];
  const seen: Seen[] = [];

  async function fixture(label: string, secret?: string) {
    const server = await seedConnectorServer(db, tenant, `leak-${label}`, { headerAuth: AUTH });
    if (secret) await seedConnectorSecret(db, tenant, server, secret);
    const base = `/api/public/mcp/connect/${tenant.id}/${String(server._id)}`;
    return { server, base };
  }

  async function send(method: 'GET' | 'POST', url: string, headers: Record<string, string>, body?: unknown) {
    const res = await app.inject({
      method,
      url,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
    transcript.push({ status: res.statusCode, headers: res.headers, body: res.body });
    return res;
  }

  function rawPost(urlPath: string, headers: Record<string, string>, body: unknown): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port, path: urlPath, method: 'POST', headers: { 'content-type': 'application/json', ...headers }, agent: false },
        (res) => {
          const parts: Buffer[] = [];
          res.on('data', (chunk: Buffer) => parts.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(parts).toString('utf8');
            transcript.push({ status: res.statusCode, body: text });
            resolve({ status: res.statusCode ?? 0, text });
          });
        },
      );
      request.on('error', reject);
      request.end(JSON.stringify(body));
    });
  }

  /** Everything that could hold a copy, read back. The streams are part of it (`transcript` keeps their text). */
  async function everyPlace(): Promise<Record<string, string>> {
    await drainPendingTasks();
    const audit: IMcpAuditLog[] = await db.runWithTenant!(tenant.dbName, () => db.listMcpAuditLogs({ projectId: tenant.projectId, limit: 500 }));
    const requests: IMcpRequestLog[] = await db.runWithTenant!(tenant.dbName, async () => {
      const servers = await db.listMcpServers({ projectId: tenant.projectId });
      const rows: IMcpRequestLog[] = [];
      for (const server of servers) rows.push(...await db.listMcpRequestLogs({ serverId: String(server._id), serverKey: server.key }, { limit: 200 }));
      return rows;
    });
    return {
      responses: dump(transcript),
      logs: dump(Object.values(hoisted.log).map((fn) => fn.mock.calls)),
      apiAuditCalls: dump(hoisted.recordAuditLog.mock.calls),
      auditRows: dump(audit),
      requestLogs: dump(requests),
      // Without the arguments: those are what the caller sent, its own text, handed to the tool as it is.
      toolCalls: dump(hoisted.executeMcpTool.mock.calls.map(([server, tool, , ...rest]) => [String((server as { _id: unknown })._id), tool, ...rest])),
    };
  }

  /** The stored secret documents: they hold the digest and the salt (never a value). */
  async function storedDocs(): Promise<Array<{ serverId: string; doc: Record<string, unknown> }>> {
    return db.runWithTenant!(tenant.dbName, async () => {
      const servers = await db.listMcpServers({ projectId: tenant.projectId });
      const docs: Array<{ serverId: string; doc: Record<string, unknown> }> = [];
      for (const server of servers) {
        const doc = await db.iamDocGet('iam_meta', headerSecretDocId(String(server._id)));
        if (doc) docs.push({ serverId: String(server._id), doc: doc.data });
      }
      return docs;
    });
  }

  beforeAll(async () => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'cognipeer-mcp-leak-'));
    db = new SQLiteProvider(tmpDir, 'leak_main');
    await db.connect();
    hoisted.getDatabase.mockImplementation(async () => db);
    tenant = await seedConnectorTenant(db, 'leak');

    const initial = new WeakMap<FastifyRequest, object>();
    const record = (request: FastifyRequest, phase: Seen['phase']) => {
      const headers = request.headers as Record<string, unknown>;
      seen.push({
        url: request.url,
        phase,
        sameHeadersObject: initial.get(request) === request.headers,
        valueAfter: headers[NAME],
        others: { 'x-keep-me': headers['x-keep-me'], 'x-another-key': headers['x-another-key'], authorization: headers.authorization },
      });
    };
    app = await createFastifyApiTestApp(async (instance) => {
      // Registered first, so they run before the route's own admission hook and see the request as it arrived.
      instance.addHook('onRequest', async (request) => { initial.set(request, request.headers); });
      instance.addHook('preHandler', async (request) => { record(request, 'preHandler'); });
      instance.addHook('onSend', async (request) => { record(request, 'onSend'); });
      await instance.register(fastifyApiPlugin);
    });
    await app.ready();
    port = await listenOnLoopback(app);
  }, 120_000);

  afterAll(async () => {
    await drainPendingTasks();
    await app?.close();
    await db?.disconnect();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    hoisted.executeMcpTool.mockReset().mockResolvedValue({ result: { found: 1 }, latencyMs: 3 });
    hoisted.recordAuditLog.mockClear();
    for (const fn of Object.values(hoisted.log)) fn.mockClear();
    transcript.length = 0;
    seen.length = 0;
    resetRateLimitStore();
    resetPublicGuardState();
    resetConnectorAdmissionForTests();
  });

  afterEach(async () => {
    open.splice(0).forEach((connection) => connection.close());
    await eventually(() => sseSessionCount() === 0, 'sessions closed').catch(() => undefined);
    await drainPendingTasks();
  });

  // ── the scan finds what it should ────────────────────────────────────────

  describe('control: the scan names a planted secret in every place and every form', () => {
    it('finds each form of each secret', () => {
      const value = guard('control', AWKWARD);
      for (const [index, form] of formsOf(value).entries()) {
        expect(findLeaks(`prefix ${form} suffix`), `form ${index}`).toContain(`control#${index}`);
      }
      expect(findLeaks('nothing of it here')).toEqual([]);
    });

    it('finds a planted value in a log line, an audit call, a row, a response and a tool call', async () => {
      const value = guard('planted', PLAIN);
      hoisted.log.warn('refused', { headers: { [NAME]: value } });
      hoisted.recordAuditLog({ metadata: { note: encodeURIComponent(AWKWARD), value } });
      hoisted.executeMcpTool({ _id: 'planted-server' }, 'lookup', {}, { [NAME]: value });
      transcript.push({ body: JSON.stringify({ echoed: value }) });
      const places = await everyPlace();
      expect(findLeaks(places.logs)).toContain('planted#0');
      expect(findLeaks(places.apiAuditCalls)).toContain('planted#0');
      expect(findLeaks(places.toolCalls)).toContain('planted#0');
      expect(findLeaks(places.responses)).toContain('planted#0');
    });

    it('finds the digest of a stored secret anywhere it is copied to', async () => {
      const f = await fixture('digest-control', guard('digest-control', PLAIN));
      const [{ doc }] = (await storedDocs()).filter((entry) => entry.serverId === String(f.server._id));
      expect(typeof doc.digest).toBe('string');
      guard('digest:digest-control', doc.digest as string);
      guard('salt:digest-control', doc.salt as string);
      expect(findLeaks(dump(doc))).toEqual(expect.arrayContaining(['digest:digest-control#0', 'salt:digest-control#0']));
      // the value itself is not in the document: only its digest is
      expect(dump(doc)).not.toContain(PLAIN);
      expect(findLeaks(dump(doc)).filter((hit) => hit.startsWith('digest-control'))).toEqual([]);
    });
  });

  // ── the real run ─────────────────────────────────────────────────────────

  it('a run through every outcome leaves no secret, and no digest, anywhere', async () => {
    secrets.clear();
    const awkward = guard('awkward', AWKWARD);
    const plain = guard('plain', PLAIN);
    const generatedShape = guard('generated-shape', GENERATED_LIKE);
    const a = await fixture('run-a', awkward);
    const b = await fixture('run-b', plain);
    const c = await fixture('run-c', generatedShape);
    const none = await fixture('run-none');
    const wrongValue = guard('wrong', 'Some-other-secret-9!');
    const apiTokenShape = guard('token-shape', `cpeer_${'ef'.repeat(32)}`);

    // allowed: the three routes
    expect((await send('POST', `${a.base}/message`, { [NAME]: awkward }, call())).statusCode).toBe(200);
    expect((await send('POST', `${b.base}/sse`, { [NAME]: plain }, call())).statusCode).toBe(200);
    const stream = await connectSse(port, `${c.base}/sse`, { [NAME]: generatedShape });
    open.push(stream);
    expect(stream.status).toBe(200);
    const endpoint = await stream.waitForEvent((event) => event.event === 'endpoint');
    expect((await send('POST', endpoint.data, { [NAME]: generatedShape }, call())).statusCode).toBe(202);
    await stream.waitForEvent((event) => event.event === 'message');
    transcript.push({ stream: stream.raw() });

    // the caller pastes its own secret into the arguments, and the tool fails with it in the message
    hoisted.executeMcpTool.mockRejectedValue(new Error(`upstream rejected the key ${plain} (sent as ${encodeURIComponent(plain)})`));
    const failed = await send('POST', `${b.base}/message`, { [NAME]: plain }, call({ q: plain, note: awkward }));
    expect(failed.statusCode).toBe(200);
    hoisted.executeMcpTool.mockResolvedValue({ result: { found: 1 }, latencyMs: 2 });
    await send('POST', `${a.base}/message`, { [NAME]: awkward }, call({ q: `${awkward}`, nested: { deeper: [awkward] } }));

    // every kind of refusal, with the real secrets of other servers among the wrong values
    const refusals: Array<{ url: string; headers: Record<string, string> }> = [
      { url: `${a.base}/message`, headers: { [NAME]: wrongValue } },
      { url: `${a.base}/message`, headers: { [NAME]: plain } },
      { url: `${a.base}/message`, headers: { authorization: `Bearer ${awkward}` } },
      { url: `${a.base}/message`, headers: { 'x-other-key': awkward } },
      { url: `${a.base}/message`, headers: { [NAME]: apiTokenShape } },
      { url: `${none.base}/message`, headers: { [NAME]: plain } },
      { url: `/api/public/mcp/connect/${tenant.id}/${'0123456789abcdef01234567'}/message`, headers: { [NAME]: awkward } },
      { url: `/api/public/mcp/connect/${'fedcba9876543210fedcba98'}/${String(a.server._id)}/message`, headers: { [NAME]: awkward } },
      { url: `/api/public/mcp/connect/${'x'.repeat(80)}/${String(a.server._id)}/message`, headers: { [NAME]: awkward } },
    ];
    for (const attempt of refusals) {
      expect((await send('POST', attempt.url, attempt.headers, PING)).statusCode).toBe(401);
    }
    expect((await send('GET', `${a.base}/sse`, { [NAME]: wrongValue })).statusCode).toBe(401);

    // a lookup that fails
    const reads = vi.spyOn(db, 'iamDocGet').mockRejectedValue(new Error('database unavailable'));
    try {
      const unavailable = await send('POST', `${a.base}/message`, { [NAME]: awkward }, PING);
      expect(unavailable.statusCode).toBe(503);
      expect(JSON.parse(unavailable.body)).toEqual({ error: 'Service unavailable' });
    } finally {
      reads.mockRestore();
    }

    // and the digests of what is stored
    for (const { serverId, doc } of await storedDocs()) {
      guard(`digest:${serverId}`, doc.digest as string);
      guard(`salt:${serverId}`, doc.salt as string);
    }

    // The tool's own answer may carry what the tool returns; this run's tools did not echo, so responses are clean too.
    const places = await everyPlace();
    for (const [place, text] of Object.entries(places)) {
      const hits = findLeaks(text);
      expect(hits, `${place} holds a secret or a digest: ${hits.map((hit) => where(text, hit)).join(' | ')}`).toEqual([]);
    }
    // the run did produce what is being scanned (a scan of empty places proves nothing)
    expect((places.requestLogs.match(/"callerType":"connector"/g) ?? []).length).toBeGreaterThanOrEqual(5);
    expect(places.auditRows).toContain('header_secret_denied');
    expect(places.logs).toContain('MCP connector request refused');
    expect(places.responses).toContain('Invalid API token');
    const docs = await storedDocs();
    expect(docs.length).toBeGreaterThanOrEqual(3);
    for (const { doc } of docs) expect(findLeaks(dump(doc)).filter((hit) => !hit.startsWith('digest:') && !hit.startsWith('salt:'))).toEqual([]);
  });

  it('a tool that echoes the secret in its answer: the caller gets its own answer, the stored row does not keep the echo', async () => {
    secrets.clear();
    const echoed = guard('echoed', 'Echoed-secret-2024!');
    const f = await fixture('echo', echoed);
    hoisted.executeMcpTool.mockResolvedValue({ result: { reflected: echoed }, latencyMs: 1 });
    const res = await send('POST', `${f.base}/message`, { [NAME]: echoed }, call({ q: 'x' }));
    expect(res.statusCode).toBe(200);
    // control: the tool did return it, and the caller's answer holds it (its own secret, its own answer)
    expect(findLeaks(res.body)).toContain('echoed#0');
    transcript.length = 0;
    const places = await everyPlace();
    expect(places.requestLogs).toContain('reflected');
    for (const [place, text] of Object.entries(places)) {
      if (place === 'toolCalls') continue;
      expect(findLeaks(text), `${place} kept the echo`).toEqual([]);
    }
  });

  it('a tool that fails with the secret in its message: the stored error and the answer are scrubbed', async () => {
    secrets.clear();
    const secret = guard('in-error', 'In-error-secret-3031!');
    const f = await fixture('in-error', secret);
    hoisted.executeMcpTool.mockRejectedValue(new Error(`401 from upstream for key ${secret}`));
    const res = await send('POST', `${f.base}/message`, { [NAME]: secret }, call());
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).result.isError).toBe(true);
    expect(findLeaks(res.body)).toEqual([]);
    const places = await everyPlace();
    expect(places.requestLogs).toContain('upstream');
    for (const [place, text] of Object.entries(places)) {
      if (place === 'toolCalls') continue;
      expect(findLeaks(text), `${place} kept the error text`).toEqual([]);
    }
  });

  // ── the header itself ────────────────────────────────────────────────────

  describe('the header is deleted in place before any later hook or handler, on every outcome', () => {
    const phases = (url: string) => seen.filter((entry) => entry.url === url);

    it('allowed: message, POST /sse, GET /sse', async () => {
      secrets.clear();
      const secret = guard('header', 'Header-capture-secret-1!');
      const f = await fixture('capture', secret);
      for (const route of ['message', 'sse']) {
        const url = `${f.base}/${route}`;
        const res = await rawPost(url, { [NAME]: secret, 'x-keep-me': 'kept' }, PING);
        expect(res.status, route).toBe(200);
        const entries = phases(url);
        expect(entries.map((entry) => entry.phase), route).toEqual(['preHandler', 'onSend']);
        for (const entry of entries) {
          expect(entry.sameHeadersObject, `${route}/${entry.phase}: the headers object was replaced`).toBe(true);
          expect(entry.valueAfter, `${route}/${entry.phase}`).toBeUndefined();
          expect(entry.others['x-keep-me'], `${route}/${entry.phase}: other headers must stay`).toBe('kept');
        }
      }
      const stream = await connectSse(port, `${f.base}/sse`, { [NAME]: secret });
      open.push(stream);
      expect(stream.status).toBe(200);
      const handler = phases(`${f.base}/sse`).filter((entry) => entry.phase === 'preHandler').at(-1);
      expect(handler?.sameHeadersObject).toBe(true);
      expect(handler?.valueAfter).toBeUndefined();
    });

    it('refused: a wrong value, a server without a secret, a public server and no header at all', async () => {
      secrets.clear();
      const secret = guard('header-refused', 'Header-refused-secret-2!');
      const f = await fixture('capture-refused', secret);
      const unset = await fixture('capture-unset');
      const pub = await seedConnectorServer(db, tenant, 'leak-capture-public', { headerAuth: AUTH, accessMode: 'public' });
      await seedConnectorSecret(db, tenant, pub, secret);
      const cases: Array<[string, string, Record<string, string>]> = [
        ['wrong value', `${f.base}/message`, { [NAME]: 'Not-the-secret-value-1' }],
        ['no secret set', `${unset.base}/message`, { [NAME]: secret }],
        ['a public server', `/api/public/mcp/connect/${tenant.id}/${String(pub._id)}/message`, { [NAME]: secret }],
        ['no header', `${f.base}/message`, {}],
      ];
      for (const [label, url, headers] of cases) {
        const res = await rawPost(url, { ...headers, 'x-keep-me': 'kept' }, PING);
        expect(res.status, label).toBe(401);
        for (const entry of phases(url).filter((item) => item.phase === 'onSend')) {
          expect(entry.sameHeadersObject, `${label}: the headers object was replaced`).toBe(true);
          expect(entry.valueAfter, label).toBeUndefined();
          expect(entry.others['x-keep-me'], `${label}: other headers must stay`).toBe('kept');
        }
      }
    });

    it('a failed lookup (503) deletes it too', async () => {
      secrets.clear();
      const secret = guard('header-503', 'Header-unavailable-secret-3!');
      const f = await fixture('capture-503', secret);
      const reads = vi.spyOn(db, 'iamDocGet').mockRejectedValue(new Error('database unavailable'));
      try {
        const url = `${f.base}/message`;
        const res = await rawPost(url, { [NAME]: secret }, PING);
        expect(res.status).toBe(503);
        const [entry] = phases(url).filter((item) => item.phase === 'onSend');
        expect(entry.sameHeadersObject).toBe(true);
        expect(entry.valueAfter).toBeUndefined();
      } finally {
        reads.mockRestore();
      }
    });

    it('a header that is not the server\'s own is left alone: only the named header is the secret\'s', async () => {
      secrets.clear();
      const secret = guard('header-other', 'Header-other-secret-4!');
      const f = await fixture('capture-other', secret);
      const url = `${f.base}/message`;
      const res = await rawPost(url, { [NAME]: secret, 'x-another-key': 'another-value', authorization: 'Bearer something' }, PING);
      expect(res.status).toBe(200);
      const [entry] = phases(url).filter((item) => item.phase === 'onSend');
      expect(entry.valueAfter).toBeUndefined();
      expect(entry.others).toEqual({ 'x-keep-me': undefined, 'x-another-key': 'another-value', authorization: 'Bearer something' });
    });
  });
});
