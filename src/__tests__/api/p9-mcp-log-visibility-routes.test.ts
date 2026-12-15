/**
 * What the dashboard's MCP request logs show of a call: the monitor's recent calls (`GET /api/mcp/monitor`), a server's
 * logs tab (`GET /api/mcp/:id/logs`) and `includeLogs` on a server (`GET /api/mcp/:id?includeLogs=true`), with the REAL
 * routes, policy engine and a REAL provider (SQLite and MongoDB).
 *
 * On a server that fetches with each person's own OAuth connection (connection mode `user`, or `user_then_tenant` where
 * the shared fallback is off), and on a composite that includes one, the arguments, the result and the error text of
 * ANOTHER caller's call are shown only to MCP admin (the owner included): a reader and a writer see the row (tool,
 * outcome, time, caller) with the content marked withheld. The person who made the call reads their own rows. Every
 * other server is unchanged. The decision comes from the stored server and the row, never from a payload; when it
 * cannot be made (the engine cannot answer the admin question) the content stays withheld and the list still answers.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  engineDown: { actions: new Set<string>() },
  /** Every `mcp.admin` question the quiet door (authorize) put to the engine. */
  adminQuestions: [] as string[],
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

vi.mock('@/lib/services/availability/serviceAvailability', async () => (await import('../helpers/serviceAvailabilityOpen')).openServiceAvailability());

// The engine is real; `engineDown` makes it fail to decide the listed actions only.
vi.mock('@/lib/iam/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/iam/engine')>();
  const down = (): Awaited<ReturnType<typeof actual.authorize>> => ({
    allowed: false, reasons: [], errors: ['the engine is down'], obligations: {}, durationUs: 0, failed: true,
  } as unknown as Awaited<ReturnType<typeof actual.authorize>>);
  return {
    ...actual,
    authorize: (input: Parameters<typeof actual.authorize>[0]) => {
      if (String(input.action) === 'mcp.admin') hoisted.adminQuestions.push('mcp.admin');
      return hoisted.engineDown.actions.has(String(input.action)) ? Promise.resolve(down()) : actual.authorize(input);
    },
    authorizeGate: actual.authorizeGate,
  };
});

import type { FastifyInstance } from 'fastify';
import type { DatabaseProvider, IMcpRequestLog, IMcpServer, IUser } from '@/lib/database';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { compileSpec } from '@/lib/iam/policySpec';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetProjectNarrowingCachesForTests } from '@/lib/iam/projectNarrowing';
import { createPolicy } from '@/lib/iam/store';
import { mcpApiPlugin } from '@/server/api/plugins/mcp';
import { isPerUserConnectionServer } from '@/server/api/mcpLogVisibility';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import { describeForEachProvider } from '../integration/db-parity.helper';
import { seedConnectorServer, type ConnectorTenant } from '../helpers/mcpConnectorFixtures';

/** owner: the workspace owner; admin: MCP admin; writer: MCP write; reader: MCP read; caller: MCP read, made some of the calls. */
type Who = 'owner' | 'admin' | 'writer' | 'reader' | 'caller';
const ALL: Who[] = ['owner', 'admin', 'writer', 'reader', 'caller'];

interface Tenant extends ConnectorTenant {
  users: Record<Who, IUser>;
}

type Kind = 'personal' | 'userThenTenant' | 'shared' | 'clientCredentials' | 'plain' | 'leftover' | 'compositeOfPersonal' | 'compositeOfShared';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const json = (res: { body: string }): Json => parseJsonBody<Json>(res.body);

const WITHHELD_ARGUMENTS = { omitted: true, reason: 'personal' };

describeForEachProvider('MCP request logs: whose arguments and results a reader sees', (getDb) => {
  let db: DatabaseProvider;
  let app: FastifyInstance;
  let seq = 0;

  const inTenant = <T>(dbName: string, fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  async function build(label: string): Promise<Tenant> {
    const slug = `mcplog-${label}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: `MCP ${label}`, slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    const id = String(row._id);
    return inTenant(dbName, async () => {
      const mk = (name: string, role: 'owner' | 'user', servicePermissions?: Record<string, string>) => db.createUser({
        tenantId: id, email: `${name}@${slug}.example`, name, password: '$2b$10$x', role, licenseId: 'FREE', features: [],
        ...(servicePermissions ? { servicePermissions } : {}),
      } as never);
      const projectId = String((await db.createProject({ tenantId: id, key: 'pj1', name: 'Project One', createdBy: 'x' }))._id);
      const users: Record<Who, IUser> = {
        owner: await mk('owner', 'owner'),
        admin: await mk('admin', 'user', { mcp: 'admin' }),
        writer: await mk('writer', 'user', { mcp: 'write' }),
        reader: await mk('reader', 'user', { mcp: 'read' }),
        caller: await mk('caller', 'user', { mcp: 'read' }),
      };
      for (const user of Object.values(users)) {
        await db.upsertUserProject({ tenantId: id, userId: String(user._id), projectId, role: 'member' } as never);
      }
      return { dbName, id, projectId, users };
    });
  }

  const sessionHeaders = (t: Tenant, who: Who) => ({
    'x-tenant-db-name': t.dbName,
    'x-tenant-id': t.id,
    'x-tenant-slug': 'mcplog',
    'x-user-id': String(t.users[who]._id),
    'x-user-role': String(t.users[who].role),
    'x-user-email': String(t.users[who].email),
    'x-license-type': 'FREE',
    cookie: `active_project_id=${t.projectId}`,
  });

  const get = (t: Tenant, who: Who, url: string) => app.inject({ method: 'GET', url, headers: sessionHeaders(t, who) });

  let keySeq = 0;
  /** A server of the kind, and its key. */
  async function serverOf(t: Tenant, kind: Kind, members: Partial<Record<'personal' | 'shared', IMcpServer>> = {}): Promise<IMcpServer> {
    keySeq += 1;
    const key = `lg-${keySeq}`;
    const oauth = (connectionMode: string, extra: Record<string, unknown> = {}) => ({
      extra: { upstreamAuth: { type: 'oauth2', oauth: { connectionMode, ...extra } } },
    });
    switch (kind) {
      case 'personal': return seedConnectorServer(db, t, key, oauth('user'));
      case 'userThenTenant': return seedConnectorServer(db, t, key, oauth('user_then_tenant'));
      case 'shared': return seedConnectorServer(db, t, key, oauth('tenant'));
      case 'clientCredentials': return seedConnectorServer(db, t, key, oauth('user', { grant: 'client_credentials' }));
      case 'plain': return seedConnectorServer(db, t, key);
      // an OAuth setting left behind on a server that no longer signs in with OAuth
      case 'leftover': return seedConnectorServer(db, t, key, { extra: { upstreamAuth: { type: 'none', oauth: { connectionMode: 'user' } } } });
      case 'compositeOfPersonal': return seedConnectorServer(db, t, key, { compositeOf: [String(members.personal!._id)] });
      case 'compositeOfShared': return seedConnectorServer(db, t, key, { compositeOf: [String(members.shared!._id)] });
    }
  }

  /** What a call by `by` (a user of the tenant; none: a connector) asked and answered. */
  async function logCall(
    t: Tenant,
    server: IMcpServer,
    by: Who | 'connector',
    options: { status?: 'success' | 'error'; tag?: string; payloadClaims?: Record<string, unknown>; keyOnly?: boolean } = {},
  ): Promise<{ id: string; tag: string }> {
    const tag = options.tag ?? `${by}-${(seq += 1)}`;
    const row = await inTenant(t.dbName, () => db.createMcpRequestLog({
      tenantId: t.id,
      projectId: t.projectId,
      ...(options.keyOnly ? {} : { serverId: String(server._id) }),
      serverKey: server.key,
      toolName: 'search',
      status: options.status ?? 'success',
      latencyMs: 12,
      requestPayload: { tool: 'search', arguments: { q: `ARGS-[${tag}]` }, _runtimeAuth: { headers: ['x-region'] } },
      responsePayload: { content: [{ type: 'text', text: `RESULT-[${tag}]` }], ...options.payloadClaims },
      ...(options.status === 'error' ? { errorMessage: `ERROR-[${tag}]` } : {}),
      callerType: by === 'connector' ? 'connector' : 'dashboard',
      ...(by === 'connector' ? {} : { callerUserId: String(t.users[by]._id) }),
      transport: 'rest',
      sourceType: 'remote',
    } as Omit<IMcpRequestLog, '_id' | 'createdAt'>));
    return { id: String(row._id), tag };
  }

  /** Does anything of the row carry the call's arguments, its result or its error text? */
  const showsContent = (row: Json, tag: string) => JSON.stringify(row).includes(`ARGS-[${tag}]`)
    || JSON.stringify(row).includes(`RESULT-[${tag}]`)
    || JSON.stringify(row).includes(`ERROR-[${tag}]`);

  /** The rows of one call, found by its log id, as each read point returns them. */
  const byId = (rows: Json[], id: string) => rows.find((row) => String(row._id) === id) as Json | undefined;

  async function logsTab(t: Tenant, who: Who, server: IMcpServer): Promise<Json[]> {
    const res = await get(t, who, `/api/mcp/${String(server._id)}/logs?limit=100`);
    expect(res.statusCode, `${who} logs: ${res.body}`).toBe(200);
    return json(res).logs;
  }

  async function includeLogs(t: Tenant, who: Who, server: IMcpServer): Promise<Json[]> {
    const res = await get(t, who, `/api/mcp/${String(server._id)}?includeLogs=true`);
    expect(res.statusCode, `${who} includeLogs: ${res.body}`).toBe(200);
    return json(res).logs;
  }

  async function monitor(t: Tenant, who: Who): Promise<Json[]> {
    const res = await get(t, who, '/api/mcp/monitor');
    expect(res.statusCode, `${who} monitor: ${res.body}`).toBe(200);
    return json(res).recentLogs;
  }

  const READ_POINTS: Array<[string, (t: Tenant, who: Who, server: IMcpServer) => Promise<Json[]>]> = [
    ['the logs tab', logsTab],
    ['includeLogs', includeLogs],
    ['the monitor', (t, who) => monitor(t, who)],
  ];

  /** A custom rule in force (naming nobody here), so the engine is asked instead of the managed arithmetic. */
  async function customPolicyInForce(t: Tenant): Promise<void> {
    const compiled = await compileSpec({
      effect: 'forbid', principals: { users: ['nobody-here'] }, actions: ['webhooks.admin'], resources: { services: ['webhooks'] },
    });
    expect(compiled.errors).toEqual([]);
    await createPolicy(t.dbName, { policyId: 'unrelated', name: 'unrelated', cedar: compiled.cedar, spec: compiled.spec }, 'tester');
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    resetPrincipalCacheForTests();
  }

  beforeAll(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    app = await createFastifyApiTestApp(async (instance) => {
      await instance.register(mcpApiPlugin);
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  beforeEach(() => {
    hoisted.engineDown.actions = new Set();
    hoisted.adminQuestions = [];
    resetPrincipalCacheForTests();
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    resetProjectNarrowingCachesForTests();
  });

  // ── which servers hold a person's own results ────────────────────────────

  it('names the servers that fetch with each person\'s own connection: OAuth in mode user or user_then_tenant (fallback off), not the shared kinds', async () => {
    const t = await build('kinds');
    const kinds: Array<[Kind, boolean]> = [
      ['personal', true], ['userThenTenant', true], ['shared', false], ['clientCredentials', false], ['plain', false], ['leftover', false],
    ];
    for (const [kind, expected] of kinds) {
      expect(isPerUserConnectionServer(await serverOf(t, kind)), kind).toBe(expected);
    }
  });

  // ── DENY: a reader and a writer do not read another person's call ────────

  it.each(READ_POINTS)('%s: a reader and a writer see the row of another person\'s call without its content on a per-user server', async (_label, read) => {
    const t = await build('deny');
    for (const kind of ['personal', 'userThenTenant'] as const) {
      const server = await serverOf(t, kind);
      const ok = await logCall(t, server, 'caller');
      const failed = await logCall(t, server, 'caller', { status: 'error' });
      const system = await logCall(t, server, 'connector');
      for (const who of ['reader', 'writer'] as const) {
        const rows = await read(t, who, server);
        for (const call of [ok, failed, system]) {
          const row = byId(rows, call.id);
          expect(row, `${kind} ${who} ${call.tag}: the row is listed`).toBeDefined();
          expect(showsContent(row, call.tag), `${kind} ${who} ${call.tag}`).toBe(false);
          expect(row, `${kind} ${who} ${call.tag}`).toMatchObject({
            toolName: 'search',
            restricted: true,
            personal: true,
            requestPayload: { tool: 'search', arguments: WITHHELD_ARGUMENTS },
            responsePayload: { omitted: true, reason: 'personal' },
          });
          expect(row.errorMessage, `${kind} ${who} ${call.tag}`).toBeUndefined();
        }
        // what the row is about stays: the outcome, the time, and who called
        expect(byId(rows, failed.id), `${kind} ${who}`).toMatchObject({ status: 'error', callerType: 'dashboard', callerUserId: String(t.users.caller._id) });
        expect(byId(rows, ok.id).createdAt, `${kind} ${who}`).toBeDefined();
        expect(byId(rows, system.id), `${kind} ${who}`).toMatchObject({ callerType: 'connector' });
      }
    }
  });

  it.each(READ_POINTS)('%s: a payload that claims to be open does not make the row open: the decision is made from the server and the caller', async (_label, read) => {
    const t = await build('claims');
    const server = await serverOf(t, 'personal');
    const claimed = await logCall(t, server, 'caller', { payloadClaims: { personal: false, restricted: false, omitted: false } });
    const rows = await read(t, 'reader', server);
    expect(showsContent(byId(rows, claimed.id), claimed.tag)).toBe(false);
  });

  it.each(READ_POINTS)('%s: a composite that includes a per-user member holds the same results, and is held to the same rule', async (_label, read) => {
    const t = await build('comp');
    const member = await serverOf(t, 'personal');
    const composite = await serverOf(t, 'compositeOfPersonal', { personal: member });
    const call = await logCall(t, composite, 'caller');
    const asReader = byId(await read(t, 'reader', composite), call.id);
    expect(asReader, 'the row is listed').toBeDefined();
    expect(showsContent(asReader, call.tag)).toBe(false);
    expect(asReader).toMatchObject({ restricted: true, personal: true });
    expect(showsContent(byId(await read(t, 'admin', composite), call.id), call.tag)).toBe(true);
  });

  it.each(READ_POINTS)('%s: a composite whose member cannot be read is read as the strictest', async (_label, read) => {
    const t = await build('orphan');
    const member = await serverOf(t, 'shared');
    const composite = await serverOf(t, 'compositeOfShared', { shared: member });
    const call = await logCall(t, composite, 'caller');
    expect(showsContent(byId(await read(t, 'reader', composite), call.id), call.tag), 'while the member exists').toBe(true);
    await inTenant(t.dbName, async () => db.deleteMcpServer(String(member._id)));
    expect(showsContent(byId(await read(t, 'reader', composite), call.id), call.tag), 'once it is gone').toBe(false);
    expect(showsContent(byId(await read(t, 'admin', composite), call.id), call.tag)).toBe(true);
  });

  // ── ALLOW: the caller, MCP admin and the owner ───────────────────────────

  it.each(READ_POINTS)('%s: the person who made the call, MCP admin and the owner read it in full; nobody else does', async (_label, read) => {
    const t = await build('allow');
    const server = await serverOf(t, 'personal');
    const byCaller = await logCall(t, server, 'caller', { status: 'error' });
    const byWriter = await logCall(t, server, 'writer');
    const system = await logCall(t, server, 'connector');
    const expectations: Record<Who, { sees: string[]; withheld: string[] }> = {
      caller: { sees: [byCaller.id], withheld: [byWriter.id, system.id] },
      writer: { sees: [byWriter.id], withheld: [byCaller.id, system.id] },
      reader: { sees: [], withheld: [byCaller.id, byWriter.id, system.id] },
      admin: { sees: [byCaller.id, byWriter.id, system.id], withheld: [] },
      owner: { sees: [byCaller.id, byWriter.id, system.id], withheld: [] },
    };
    const tags = new Map([[byCaller.id, byCaller.tag], [byWriter.id, byWriter.tag], [system.id, system.tag]]);
    for (const who of ALL) {
      const rows = await read(t, who, server);
      for (const id of expectations[who].sees) {
        const row = byId(rows, id);
        expect(showsContent(row, tags.get(id)!), `${who} reads ${tags.get(id)}`).toBe(true);
        expect(row.personal, `${who} ${tags.get(id)}`).toBeUndefined();
        expect(row.restricted, `${who} ${tags.get(id)}`).toBeUndefined();
      }
      for (const id of expectations[who].withheld) {
        expect(showsContent(byId(rows, id), tags.get(id)!), `${who} does not read ${tags.get(id)}`).toBe(false);
      }
    }
    // the error text of the caller's failed call is part of the content
    const rows = await read(t, 'caller', server);
    expect(byId(rows, byCaller.id).errorMessage).toBe(`ERROR-[${byCaller.tag}]`);
  });

  // ── unchanged: every other server ────────────────────────────────────────

  it.each(READ_POINTS)('%s: a reader still sees the content on a shared-connection server, a client-credentials server, a plain server, one with a leftover OAuth setting and a composite of shared ones', async (_label, read) => {
    const t = await build('same');
    const shared = await serverOf(t, 'shared');
    const servers: Array<[string, IMcpServer]> = [
      ['shared', shared],
      ['clientCredentials', await serverOf(t, 'clientCredentials')],
      ['plain', await serverOf(t, 'plain')],
      ['leftover', await serverOf(t, 'leftover')],
      ['compositeOfShared', await serverOf(t, 'compositeOfShared', { shared })],
    ];
    for (const [kind, server] of servers) {
      const call = await logCall(t, server, 'writer', { status: 'error' });
      const row = byId(await read(t, 'reader', server), call.id);
      expect(showsContent(row, call.tag), kind).toBe(true);
      expect(row.personal, kind).toBeUndefined();
      expect(row.restricted, kind).toBeUndefined();
    }
  });

  // Only the monitor lists them: a server's own logs are read by its id.
  it('the monitor: an older row that names its server by key only is judged by that server, in the project of the request', async () => {
    const t = await build('legacy');
    const shared = await serverOf(t, 'shared');
    const mine = await serverOf(t, 'personal');
    const sharedCall = await logCall(t, shared, 'writer', { keyOnly: true });
    const personalCall = await logCall(t, mine, 'writer', { keyOnly: true });
    const readerRows = await monitor(t, 'reader');
    expect(showsContent(byId(readerRows, sharedCall.id), sharedCall.tag)).toBe(true);
    const personalRow = byId(readerRows, personalCall.id);
    expect(personalRow.personal).toBe(true);
    expect(showsContent(personalRow, personalCall.tag)).toBe(false);
    expect(showsContent(byId(await monitor(t, 'writer'), personalCall.id), personalCall.tag)).toBe(true);
  });

  it.each(READ_POINTS)('%s: a call that handed on knowledge the viewer may not read keeps its own restriction, beside this one', async (_label, read) => {
    const t = await build('kb');
    const server = await serverOf(t, 'plain');
    const call = await logCall(t, server, 'writer', { payloadClaims: { restrictedKnowledge: [`${t.projectId}:handbook`] } });
    const asReader = byId(await read(t, 'reader', server), call.id);
    expect(asReader).toMatchObject({ restricted: true, requestPayload: { tool: 'search', arguments: { omitted: true, reason: 'restricted' } } });
    expect(asReader.personal).toBeUndefined();
    expect(JSON.stringify(asReader)).not.toContain(`ARGS-[${call.tag}]`);
    // the person it was made for, and whoever reads every knowledge base through the admin exception, read it
    expect(JSON.stringify(byId(await read(t, 'writer', server), call.id))).toContain(`ARGS-[${call.tag}]`);
    expect(JSON.stringify(byId(await read(t, 'owner', server), call.id))).toContain(`ARGS-[${call.tag}]`);
  });

  it('the monitor lists every project server\'s calls, each judged by its own server', async () => {
    const t = await build('mixed');
    const personal = await serverOf(t, 'personal');
    const plain = await serverOf(t, 'plain');
    const secret = await logCall(t, personal, 'writer');
    const open = await logCall(t, plain, 'writer');
    const rows = await monitor(t, 'reader');
    expect(showsContent(byId(rows, secret.id), secret.tag)).toBe(false);
    expect(showsContent(byId(rows, open.id), open.tag)).toBe(true);
  });

  it('a call of a server that is gone is read as the strictest in the monitor: withheld from a reader, shown to an admin', async () => {
    const t = await build('gone');
    const doomed = await serverOf(t, 'plain');
    const call = await logCall(t, doomed, 'writer');
    await inTenant(t.dbName, async () => db.deleteMcpServer(String(doomed._id)));
    const asReader = byId(await monitor(t, 'reader'), call.id);
    expect(asReader, 'the row is listed').toBeDefined();
    expect(showsContent(asReader, call.tag)).toBe(false);
    expect(showsContent(byId(await monitor(t, 'admin'), call.id), call.tag)).toBe(true);
  });

  // ── who is asked, and when ───────────────────────────────────────────────

  it('the admin question is asked once per request, and only when another person\'s call on a per-user server is in the list', async () => {
    const t = await build('door');
    await customPolicyInForce(t);
    const personal = await serverOf(t, 'personal');
    const plain = await serverOf(t, 'plain');
    await logCall(t, plain, 'writer');
    await logCall(t, personal, 'reader');

    // nothing of another person on a per-user server: no question
    hoisted.adminQuestions = [];
    expect((await get(t, 'reader', `/api/mcp/${String(plain._id)}/logs`)).statusCode).toBe(200);
    expect(hoisted.adminQuestions, 'plain server').toEqual([]);
    // the viewer's own call on a per-user server: no question either
    hoisted.adminQuestions = [];
    expect((await get(t, 'reader', `/api/mcp/${String(personal._id)}/logs`)).statusCode).toBe(200);
    expect(hoisted.adminQuestions, 'own call').toEqual([]);

    // several calls of others on a per-user server: one question
    await logCall(t, personal, 'writer');
    await logCall(t, personal, 'writer');
    await logCall(t, personal, 'connector');
    hoisted.adminQuestions = [];
    expect((await get(t, 'reader', `/api/mcp/${String(personal._id)}/logs`)).statusCode).toBe(200);
    expect(hoisted.adminQuestions, 'three rows of others').toEqual(['mcp.admin']);
  });

  it('an engine that cannot answer the admin question withholds the content (an admin included) and the list still answers', async () => {
    const t = await build('outage');
    await customPolicyInForce(t);
    const server = await serverOf(t, 'personal');
    const byWriter = await logCall(t, server, 'writer');
    const byAdmin = await logCall(t, server, 'admin');
    hoisted.engineDown.actions = new Set(['mcp.admin']);
    for (const [label, read] of READ_POINTS) {
      const rows = await read(t, 'admin', server);
      expect(showsContent(byId(rows, byWriter.id), byWriter.tag), `${label}: another person's call`).toBe(false);
      expect(showsContent(byId(rows, byAdmin.id), byAdmin.tag), `${label}: the admin's own call`).toBe(true);
    }
    // a server that holds no personal results never asks, so the outage does not touch it
    const plain = await serverOf(t, 'plain');
    const open = await logCall(t, plain, 'writer');
    expect(showsContent(byId(await logsTab(t, 'reader', plain), open.id), open.tag)).toBe(true);
    hoisted.engineDown.actions = new Set();
    resetPrincipalCacheForTests();
    expect(showsContent(byId(await logsTab(t, 'admin', server), byWriter.id), byWriter.tag)).toBe(true);
  });

  it('the logs tab keeps its filters, its caller names and its count when rows are withheld', async () => {
    const t = await build('shape');
    const server = await serverOf(t, 'personal');
    await logCall(t, server, 'writer');
    await logCall(t, server, 'writer', { status: 'error' });
    const res = await get(t, 'reader', `/api/mcp/${String(server._id)}/logs?outcome=error&limit=10`);
    expect(res.statusCode, res.body).toBe(200);
    const body = json(res);
    expect(body.total).toBe(1);
    expect(body.logs).toHaveLength(1);
    expect(body.logs[0]).toMatchObject({ status: 'error', personal: true });
    expect(body.callers.users[String(t.users.writer._id)]).toBeDefined();
  });
});
