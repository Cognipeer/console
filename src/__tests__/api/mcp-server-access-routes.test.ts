/**
 * The access list of an MCP server (`mcp-server.use`) at the routes that reach a server for a PERSON, with the REAL
 * policy engine, the real `createMcpServer` / `updateMcpServer` / `executeMcpTool` and people stored in the tenant
 * database, on SQLite and MongoDB. Only the internal provider behind the servers is a stub (nothing opens a socket).
 *
 *  - the dashboard playground (`POST /api/mcp/:id/execute`): the list is a boundary there too, an administrator and the
 *    workspace owner it does not admit are refused (403) before anything is logged or run; an engine that cannot decide
 *    answers 503; a server open to everyone is unchanged;
 *  - saving a composite from the dashboard (`POST /api/mcp`, `PATCH /api/mcp/:id`): whoever saves it must be allowed to
 *    use every member (a member they may not use is refused exactly like an id that does not exist: 400, the same
 *    words, nothing stored); an edit that sends no member list asks nothing; an engine that cannot decide answers 503;
 *  - calling a composite: through the playground and through an API token, the person the call is made for (the
 *    signed-in person, the token's owner) must be on each member's list; a token's own server limit is NOT applied to
 *    the members.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  tokens: new Map<string, unknown>(),
  engineDown: { actions: new Set<string>() },
  executed: [] as Array<{ instanceKey: string; tool: string; userId?: string }>,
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

vi.mock('@/lib/services/apiTokenAuth', () => {
  class ApiTokenAuthError extends Error {
    status: number;

    constructor(message: string, status = 401) {
      super(message);
      this.name = 'ApiTokenAuthError';
      this.status = status;
    }
  }
  return {
    ApiTokenAuthError,
    requireApiTokenFromHeader: async (header: string | null) => {
      const ctx = hoisted.tokens.get(String(header).replace(/^Bearer /, ''));
      if (!ctx) throw new ApiTokenAuthError('Invalid API token', 401);
      return ctx;
    },
  };
});

vi.mock('@/lib/services/availability/serviceAvailability', async () => (await import('../helpers/serviceAvailabilityOpen')).openServiceAvailability());

// The provider behind the servers: one tool per instance, and a spy on what runs.
vi.mock('@/lib/services/mcp/internal/registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/mcp/internal/registry')>();
  const provider = {
    id: 'agent-observability',
    label: 'stub',
    description: 'stub',
    configFields: [],
    tokenOnly: false,
    listInstances: async () => [],
    validateInstance: async () => undefined,
    buildTools: async (_ctx: unknown, instanceKey: string) => ({
      tools: [{ name: `read_${instanceKey}`, description: `read ${instanceKey}`, inputSchema: { type: 'object', properties: {} } }],
      suggestedName: instanceKey,
    }),
    execute: async (ctx: { identity?: { userId?: string } }, instanceKey: string, _config: unknown, toolName: string) => {
      hoisted.executed.push({ instanceKey, tool: toolName, userId: ctx.identity?.userId });
      return { ok: true, instanceKey };
    },
  };
  return { ...actual, requireInternalMcpProvider: (id: string) => (id === provider.id ? provider : actual.requireInternalMcpProvider(id)) };
});

// The engine is real; `engineDown` makes it fail to decide the listed actions only (here: `mcp-server.use`).
vi.mock('@/lib/iam/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/iam/engine')>();
  const down = (): Awaited<ReturnType<typeof actual.authorize>> => ({
    allowed: false, reasons: [], errors: ['the engine is down'], obligations: {}, durationUs: 0, failed: true,
  } as unknown as Awaited<ReturnType<typeof actual.authorize>>);
  return {
    ...actual,
    authorize: (input: Parameters<typeof actual.authorize>[0]) => (hoisted.engineDown.actions.has(String(input.action))
      ? Promise.resolve(down())
      : actual.authorize(input)),
  };
});

import type { FastifyInstance } from 'fastify';
import type { DatabaseProvider, IMcpServer, IUser } from '@/lib/database';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { invalidateTenantPolicies } from '@/lib/iam/events';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetProjectNarrowingCachesForTests } from '@/lib/iam/projectNarrowing';
import { resetResourceAuthzThrottleForTests } from '@/lib/iam/resourceAuthz';
import { createMcpServer } from '@/lib/services/mcp';
import { clientMcpApiPlugin } from '@/server/api/plugins/client-mcp';
import { mcpApiPlugin } from '@/server/api/plugins/mcp';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import { ALL_MCP_OPTIONS } from '../helpers/mcp-capabilities';
import { describeForEachProvider } from '../integration/db-parity.helper';

/** owner: workspace owner. admin: workspace administrator. listed: on the restricted server's list. other: not on it. */
type Who = 'owner' | 'admin' | 'listed' | 'other';
const WHO: Who[] = ['owner', 'admin', 'listed', 'other'];
const NOT_LISTED: Who[] = ['other', 'admin', 'owner'];

interface Tenant {
  dbName: string;
  id: string;
  pj1: string;
  users: Record<Who, IUser>;
  /** Open to everyone. Its tool is `read_open`. */
  open: IMcpServer;
  /** Restricted to `listed`. Its tool is `read_restricted`. */
  restricted: IMcpServer;
}

const FORBIDDEN_BODY = {
  error: 'You do not have access to use this MCP server.',
  code: 'forbidden',
  message: 'You do not have access to use this MCP server.',
  service: 'mcp',
  required: 'read',
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (res: { body: string }) => parseJsonBody<any>(res.body);

describeForEachProvider('MCP server access list at the playground, composite saves and token calls', (getDb) => {
  let db: DatabaseProvider;
  let app: FastifyInstance;
  let seq = 0;

  const inTenant = <T>(dbName: string, fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  async function build(label: string): Promise<Tenant> {
    const slug = `mcpacc-${label}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: `MCP ${label}`, slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    const id = String(row._id);
    return inTenant(dbName, async () => {
      const mk = (name: string, role: 'owner' | 'admin' | 'user') => db.createUser({
        tenantId: id, email: `${name}@${slug}.example`, name, password: '$2b$10$x', role, licenseId: 'FREE', features: [],
        ...(role === 'user' ? { servicePermissions: { mcp: 'write' } } : {}),
      } as never) as Promise<IUser>;
      const pj1 = String((await db.createProject({ tenantId: id, key: 'pj1', name: 'Project One', createdBy: 'x' }))._id);
      const users: Record<Who, IUser> = {
        owner: await mk('owner', 'owner'),
        admin: await mk('admin', 'admin'),
        listed: await mk('listed', 'user'),
        other: await mk('other', 'user'),
      };
      for (const user of Object.values(users)) {
        await db.upsertUserProject({ tenantId: id, userId: String(user._id), projectId: pj1, role: 'member' } as never);
      }
      const member = (key: string, access?: { mode: 'selected'; userIds: string[]; groupIds: string[] }) => createMcpServer(
        dbName, id, 'seed', pj1,
        {
          name: key, key, sourceType: 'internal', upstreamAuth: { type: 'none' },
          internalConfig: { provider: 'agent-observability', instanceKey: key.replace('member-', '') },
          ...(access ? { access } : {}),
        } as never,
        undefined,
        ALL_MCP_OPTIONS,
      );
      const open = await member('member-open');
      const restricted = await member('member-restricted', { mode: 'selected', userIds: [String(users.listed._id)], groupIds: [] });
      return { dbName, id, pj1, users, open, restricted };
    });
  }

  const sessionHeaders = (t: Tenant, who: Who) => ({
    'x-tenant-db-name': t.dbName,
    'x-tenant-id': t.id,
    'x-tenant-slug': 'mcpacc',
    'x-user-id': String(t.users[who]._id),
    'x-user-role': String(t.users[who].role),
    'x-user-email': String(t.users[who].email),
    'x-license-type': 'FREE',
    cookie: `active_project_id=${t.pj1}`,
  });

  /** A token of the person, limited to these servers (`allowedMcpServerIds`) or to none in particular. */
  function bearer(t: Tenant, who: Who, limitedTo?: IMcpServer[]): string {
    const tokenId = `tok-${t.dbName}-${who}-${seq++}`;
    hoisted.tokens.set(tokenId, {
      token: tokenId,
      tokenRecord: {
        _id: tokenId, userId: String(t.users[who]._id), servicePermissions: null, projectId: t.pj1,
        ...(limitedTo ? { allowedMcpServerIds: limitedTo.map((s) => String(s._id)) } : {}),
      },
      tenant: { licenseType: 'FREE' },
      tenantId: t.id,
      tenantSlug: 'mcpacc',
      tenantDbName: t.dbName,
      projectId: t.pj1,
      user: t.users[who],
    });
    return tokenId;
  }

  const members = (...servers: IMcpServer[]) => ({ members: servers.map((s) => ({ serverId: String(s._id) })) });

  /** A stored composite, made by the real service as a caller who may use every member. */
  const seedComposite = (t: Tenant, key: string, servers: IMcpServer[]) => createMcpServer(
    t.dbName, t.id, 'seed', t.pj1,
    { name: key, key, sourceType: 'composite', upstreamAuth: { type: 'none' }, compositeConfig: members(...servers) } as never,
    undefined,
    ALL_MCP_OPTIONS,
  );

  const execute = (t: Tenant, who: Who, server: IMcpServer, tool: string) => app.inject({
    method: 'POST', url: `/api/mcp/${String(server._id)}/execute`, headers: sessionHeaders(t, who), payload: { tool, arguments: {} },
  });
  const tokenExecute = (t: Tenant, who: Who, server: IMcpServer, tool: string, limitedTo?: IMcpServer[]) => app.inject({
    method: 'POST',
    url: `/api/client/v1/mcp/${server.key}/execute`,
    headers: { authorization: `Bearer ${bearer(t, who, limitedTo)}` },
    payload: { tool, arguments: {} },
  });
  const createComposite = (t: Tenant, who: Who, name: string, servers: IMcpServer[]) => app.inject({
    method: 'POST', url: '/api/mcp', headers: sessionHeaders(t, who),
    payload: { name, sourceType: 'composite', upstreamAuth: { type: 'none' }, compositeConfig: members(...servers) },
  });
  const editComposite = (t: Tenant, who: Who, composite: IMcpServer, body: Record<string, unknown>) => app.inject({
    method: 'PATCH', url: `/api/mcp/${String(composite._id)}`, headers: sessionHeaders(t, who), payload: body,
  });

  const rows = (t: Tenant) => inTenant(t.dbName, () => db.listMcpServers({ projectId: t.pj1 }));
  const stored = (t: Tenant, server: IMcpServer) => inTenant(t.dbName, () => db.findMcpServerById(String(server._id)));
  const toolNames = (server: IMcpServer | null) => (server?.tools ?? []).map((tool) => tool.name).sort();
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /** The playground audit rows of a server (written in the background: wait for the ones that are due). */
  async function playgroundAudit(t: Tenant, server: IMcpServer, expected: number) {
    let found: unknown[] = [];
    for (let i = 0; i < 50; i += 1) {
      found = await inTenant(t.dbName, () => db.listMcpAuditLogs({ projectId: t.pj1, serverKey: server.key, action: 'playground_execute', limit: 50 }));
      if (found.length >= expected) break;
      await wait(20);
    }
    await wait(120);
    return inTenant(t.dbName, () => db.listMcpAuditLogs({ projectId: t.pj1, serverKey: server.key, action: 'playground_execute', limit: 50 }));
  }

  /** A custom rule in force, written the way the policy store does. */
  async function putPolicy(t: Tenant, policyId: string, cedar: string): Promise<void> {
    const now = new Date().toISOString();
    await inTenant(t.dbName, async () => {
      await db.iamDocPut('iam_policies', policyId, {
        _id: policyId, policyId, name: policyId, cedar, spec: null, enabled: true,
        createdBy: 'tester', updatedBy: 'tester', createdAt: now, updatedAt: now,
      });
      await db.iamDocIncrement('iam_meta', 'policy_version', 'value', 1);
    });
    invalidateTenantPolicies(t.dbName);
    resetPrincipalCacheForTests();
  }

  beforeAll(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    app = await createFastifyApiTestApp(async (instance) => {
      await instance.register(mcpApiPlugin);
      await instance.register(clientMcpApiPlugin);
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  beforeEach(() => {
    hoisted.engineDown.actions = new Set();
    hoisted.executed.length = 0;
    resetPrincipalCacheForTests();
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    resetResourceAuthzThrottleForTests();
    resetProjectNarrowingCachesForTests();
  });

  // ── playground ───────────────────────────────────────────────────────────

  it('playground: a server open to everyone runs for everyone, as before', async () => {
    const t = await build('pg-open');
    for (const who of WHO) {
      const res = await execute(t, who, t.open, 'read_open');
      expect(res.statusCode, `${who}: ${res.body}`).toBe(200);
      expect(json(res).result).toMatchObject({ ok: true, instanceKey: 'open' });
    }
    expect(hoisted.executed.map((e) => e.userId).sort()).toEqual(WHO.map((who) => String(t.users[who]._id)).sort());
  });

  it('playground: a person on the list runs the restricted server; everyone else is refused with 403, the administrator and the owner too', async () => {
    const t = await build('pg-restricted');
    const allowed = await execute(t, 'listed', t.restricted, 'read_restricted');
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(json(allowed).result).toMatchObject({ ok: true, instanceKey: 'restricted' });

    for (const who of NOT_LISTED) {
      const res = await execute(t, who, t.restricted, 'read_restricted');
      expect(res.statusCode, `${who}: ${res.body}`).toBe(403);
      expect(json(res), who).toMatchObject(FORBIDDEN_BODY);
      expect(res.body, who).not.toContain('managed:access');
    }
    // Only the listed person's call ran.
    expect(hoisted.executed).toEqual([{ instanceKey: 'restricted', tool: 'read_restricted', userId: String(t.users.listed._id) }]);
  });

  it('playground: a refused call is neither audited nor logged; the allowed one is', async () => {
    const t = await build('pg-audit');
    for (const who of NOT_LISTED) await execute(t, who, t.restricted, 'read_restricted');
    expect(await playgroundAudit(t, t.restricted, 0)).toHaveLength(0);
    await execute(t, 'listed', t.restricted, 'read_restricted');
    expect(await playgroundAudit(t, t.restricted, 1)).toHaveLength(1);
    const logs = await inTenant(t.dbName, () => db.listMcpRequestLogs({ serverId: String(t.restricted._id), serverKey: t.restricted.key }, { limit: 20 }));
    expect(logs).toHaveLength(1);
  });

  it('playground: the access answer comes before "disabled", and an unknown server is still 404', async () => {
    const t = await build('pg-order');
    await inTenant(t.dbName, () => db.updateMcpServer(String(t.restricted._id), { status: 'disabled' } as never));
    expect((await execute(t, 'other', t.restricted, 'read_restricted')).statusCode).toBe(403);
    const disabled = await execute(t, 'listed', t.restricted, 'read_restricted');
    expect(disabled.statusCode).toBe(400);
    expect(json(disabled).error).toBe('MCP server is disabled');
    const unknown = await execute(t, 'owner', { ...t.restricted, _id: 'no-such-server' } as IMcpServer, 'read_restricted');
    expect(unknown.statusCode).toBe(404);
  });

  it('playground: a custom rule that forbids the person from using servers refuses them even on an open server', async () => {
    const t = await build('pg-forbid');
    await putPolicy(t, 'no-use-for-listed', `forbid (principal == User::"${String(t.users.listed._id)}", action == Action::"mcp-server.use", resource);`);
    for (const server of [t.open, t.restricted]) {
      const res = await execute(t, 'listed', server, server === t.open ? 'read_open' : 'read_restricted');
      expect(res.statusCode, `${server.key}: ${res.body}`).toBe(403);
    }
    expect((await execute(t, 'other', t.open, 'read_open')).statusCode).toBe(200);
    expect(hoisted.executed.map((e) => e.userId)).toEqual([String(t.users.other._id)]);
  });

  it('playground: when the engine cannot decide, the answer is 503 authorization_unavailable and nothing runs', async () => {
    const t = await build('pg-down');
    hoisted.engineDown.actions = new Set(['mcp-server.use']);
    for (const server of [t.open, t.restricted]) {
      for (const who of ['listed', 'owner'] as const) {
        const res = await execute(t, who, server, server === t.open ? 'read_open' : 'read_restricted');
        expect(res.statusCode, `${server.key} ${who}: ${res.body}`).toBe(503);
        expect(res.body).toContain('authorization_unavailable');
      }
    }
    expect(hoisted.executed).toEqual([]);
    expect(await playgroundAudit(t, t.restricted, 0)).toHaveLength(0);
    hoisted.engineDown.actions = new Set();
    resetPrincipalCacheForTests();
    expect((await execute(t, 'listed', t.restricted, 'read_restricted')).statusCode).toBe(200);
  });

  it('playground, composite: the person must be on each member\'s list (403 for the others, nothing runs), and a listed person runs the member through it', async () => {
    const t = await build('pg-composite');
    const composite = await seedComposite(t, 'composite', [t.open, t.restricted]);
    const allowed = await execute(t, 'listed', composite, 'read_restricted');
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(json(allowed).result).toMatchObject({ ok: true, instanceKey: 'restricted' });

    for (const who of NOT_LISTED) {
      const res = await execute(t, who, composite, 'read_restricted');
      expect(res.statusCode, `${who}: ${res.body}`).toBe(403);
      expect(json(res).error, who).toMatch(/^Member server access refused/);
    }
    // The open member stays reachable for everyone through the same composite.
    for (const who of NOT_LISTED) {
      expect((await execute(t, who, composite, 'read_open')).statusCode, who).toBe(200);
    }
    expect(hoisted.executed.filter((e) => e.instanceKey === 'restricted')).toHaveLength(1);
  });

  // ── saving a composite ───────────────────────────────────────────────────

  it('create: a person on the restricted member\'s list saves the composite (201); everyone else gets the answer for a member that does not exist, and nothing is stored', async () => {
    const t = await build('save-create');
    const missing = await createComposite(t, 'other', 'by-missing', [{ ...t.open, _id: 'no-such-server' } as IMcpServer]);
    expect(missing.statusCode, missing.body).toBe(400);
    for (const who of NOT_LISTED) {
      const res = await createComposite(t, who, `by-${who}`, [t.open, t.restricted]);
      // The same status and the same words as for an id that names no server; nothing of the server in them.
      expect(res.statusCode, `${who}: ${res.body}`).toBe(400);
      expect(json(res), who).toEqual({ error: `Member server "${String(t.restricted._id)}" does not exist, or you may not use it.` });
      expect(res.body, who).toBe(missing.body.replace('no-such-server', String(t.restricted._id)));
      expect(res.body, who).not.toContain('member-restricted');
    }
    expect(await rows(t)).toHaveLength(2);

    const saved = await createComposite(t, 'listed', 'by-listed', [t.open, t.restricted]);
    expect(saved.statusCode, saved.body).toBe(201);
    expect(await rows(t)).toHaveLength(3);
  });

  it('create: a composite of open members is saved by anyone who may write MCP', async () => {
    const t = await build('save-open');
    for (const who of WHO) {
      const res = await createComposite(t, who, `open-${who}`, [t.open]);
      expect(res.statusCode, `${who}: ${res.body}`).toBe(201);
    }
    expect(await rows(t)).toHaveLength(2 + WHO.length);
  });

  it('edit: a new member list with the restricted member is saved by a person on the list and refused for the others (the composite stays as it was)', async () => {
    const t = await build('save-edit');
    const composite = await seedComposite(t, 'composite', [t.open]);
    for (const who of NOT_LISTED) {
      const res = await editComposite(t, who, composite, { compositeConfig: members(t.open, t.restricted) });
      expect(res.statusCode, `${who}: ${res.body}`).toBe(400);
      expect(json(res), who).toEqual({ error: `Member server "${String(t.restricted._id)}" does not exist, or you may not use it.` });
    }
    expect(toolNames(await stored(t, composite))).toEqual(['read_open']);

    const saved = await editComposite(t, 'listed', composite, { compositeConfig: members(t.open, t.restricted) });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(toolNames(await stored(t, composite))).toEqual(['read_open', 'read_restricted']);
  });

  it('edit: an edit that sends no member list asks nothing: someone off the member\'s list can rename a composite that includes it', async () => {
    const t = await build('save-rename');
    const composite = await seedComposite(t, 'composite', [t.open, t.restricted]);
    const res = await editComposite(t, 'other', composite, { name: 'Renamed' });
    expect(res.statusCode, res.body).toBe(200);
    expect((await stored(t, composite))?.name).toBe('Renamed');
    expect(toolNames(await stored(t, composite))).toEqual(['read_open', 'read_restricted']);
  });

  it('create and edit: when the engine cannot decide, the answer is 503 authorization_unavailable and nothing is stored or changed', async () => {
    const t = await build('save-down');
    const composite = await seedComposite(t, 'composite', [t.open]);
    hoisted.engineDown.actions = new Set(['mcp-server.use']);
    const created = await createComposite(t, 'listed', 'down', [t.open]);
    expect(created.statusCode, created.body).toBe(503);
    expect(created.body).toContain('authorization_unavailable');
    const edited = await editComposite(t, 'listed', composite, { compositeConfig: members(t.open, t.restricted) });
    expect(edited.statusCode, edited.body).toBe(503);
    expect(edited.body).toContain('authorization_unavailable');
    expect(await rows(t)).toHaveLength(3);
    expect(toolNames(await stored(t, composite))).toEqual(['read_open']);
    // A rename needs no answer from the engine.
    expect((await editComposite(t, 'listed', composite, { name: 'Still works' })).statusCode).toBe(200);
  });

  // ── API token calls ──────────────────────────────────────────────────────

  it('token: a composite call is decided for the token\'s owner on each member\'s list; the token\'s own server limit is not applied to the members', async () => {
    const t = await build('tok-composite');
    const composite = await seedComposite(t, 'composite', [t.open, t.restricted]);
    // Limited to exactly the composite: the members are outside the limit, and that does not matter.
    const listed = await tokenExecute(t, 'listed', composite, 'read_restricted', [composite]);
    expect(listed.statusCode, listed.body).toBe(200);
    expect(json(listed).result).toMatchObject({ ok: true, instanceKey: 'restricted' });
    // Not limited at all: the same.
    expect((await tokenExecute(t, 'listed', composite, 'read_restricted')).statusCode).toBe(200);

    for (const who of NOT_LISTED) {
      const res = await tokenExecute(t, who, composite, 'read_restricted', [composite]);
      expect(res.statusCode, `${who}: ${res.body}`).toBe(403);
      expect(json(res).error, who).toMatch(/^Member server access refused/);
    }
    // The open member is reachable through the same composite for every owner.
    for (const who of WHO) {
      expect((await tokenExecute(t, who, composite, 'read_open', [composite])).statusCode, who).toBe(200);
    }
    expect(hoisted.executed.filter((e) => e.instanceKey === 'restricted').map((e) => e.userId)).toEqual([
      String(t.users.listed._id), String(t.users.listed._id),
    ]);
  });

  it('token: a token whose owner is off the restricted server\'s list does not reach it directly either (404, as before)', async () => {
    const t = await build('tok-direct');
    expect((await tokenExecute(t, 'listed', t.restricted, 'read_restricted')).statusCode).toBe(200);
    for (const who of NOT_LISTED) {
      const res = await tokenExecute(t, who, t.restricted, 'read_restricted');
      expect(res.statusCode, `${who}: ${res.body}`).toBe(404);
    }
  });
});
