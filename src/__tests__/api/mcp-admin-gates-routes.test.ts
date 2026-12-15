/**
 * Two edits of an MCP server that take MCP admin instead of MCP write, at the PATCH routes of both surfaces (dashboard
 * `PATCH /api/mcp/:id`, token `PATCH /api/client/v1/mcp/:serverKey`), with the REAL route gates, policy engine and
 * `updateMcpServer`, the real connector-secret store and a REAL provider (SQLite and MongoDB):
 *
 *  - per-tool annotation overrides: an override that asks for LESS caution than the tool has now (read-only,
 *    non-destructive or closed-world where it was not; judged on what approval reads, so a claim a trusted server already
 *    makes, or one that was already stored, is not a change) needs MCP admin, like trusting the server's own hints;
 *    marking a tool with more caution, and the markings that carry no rule, stay a plain write;
 *  - header authentication: an edit that makes it EFFECTIVE while the server keeps a connector secret makes that secret
 *    usable again, which needs MCP admin: switching it ON, and switching a server that has it on from public access back
 *    to token access. Switching it off (the secret is kept), either edit with no stored secret, renaming the header while
 *    it is effective, staying public and every other edit stay a plain write.
 * A refused request answers 403 with a structured body and stores nothing; when the engine cannot decide the admin
 * question the answer is 503, and an edit that never asks the question is unaffected.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  tokens: new Map<string, unknown>(),
  engineDown: { actions: new Set<string>() },
  /** Which door each MCP admin question came through: `quiet:mcp.admin` (authorize) or `gate:mcp.admin` (authorizeGate). */
  engineCalls: [] as string[],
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

// The engine is real; `engineDown` makes it fail to decide the listed actions only.
vi.mock('@/lib/iam/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/iam/engine')>();
  const down = (): Awaited<ReturnType<typeof actual.authorize>> => ({
    allowed: false, reasons: [], errors: ['the engine is down'], obligations: {}, durationUs: 0, failed: true,
  } as unknown as Awaited<ReturnType<typeof actual.authorize>>);
  return {
    ...actual,
    authorize: (input: Parameters<typeof actual.authorize>[0]) => {
      if (String(input.action) === 'mcp.admin') hoisted.engineCalls.push('quiet:mcp.admin');
      return hoisted.engineDown.actions.has(String(input.action)) ? Promise.resolve(down()) : actual.authorize(input);
    },
    authorizeGate: (input: Parameters<typeof actual.authorizeGate>[0]) => {
      if (input.service === 'mcp' && input.level === 'admin') hoisted.engineCalls.push('gate:mcp.admin');
      return input.level && hoisted.engineDown.actions.has(`${input.service}.${input.level}`) ? Promise.resolve(down()) : actual.authorizeGate(input);
    },
  };
});

import type { FastifyInstance } from 'fastify';
import type { DatabaseProvider, IMcpServer, IUser } from '@/lib/database';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { compileSpec } from '@/lib/iam/policySpec';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetProjectNarrowingCachesForTests } from '@/lib/iam/projectNarrowing';
import { createPolicy } from '@/lib/iam/store';
import { getHeaderSecretStatus } from '@/lib/services/mcp/headerSecret';
import { clientMcpApiPlugin } from '@/server/api/plugins/client-mcp';
import { mcpApiPlugin } from '@/server/api/plugins/mcp';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import { describeForEachProvider } from '../integration/db-parity.helper';
import {
  connectorTarget,
  seedConnectorSecret,
  seedConnectorServer,
  type ConnectorServerOptions,
  type ConnectorTenant,
} from '../helpers/mcpConnectorFixtures';

/** owner: the workspace owner; admin: MCP admin; member: MCP write only. */
type Who = 'owner' | 'admin' | 'member';

interface Tenant extends ConnectorTenant {
  users: Record<Who, IUser>;
}

type Surface = 'session' | 'token';
const SURFACES: Surface[] = ['session', 'token'];

const ANNOTATIONS_REFUSAL = {
  error: 'Marking a tool as read-only, non-destructive or closed-world, where it was not, requires elevated "mcp" '
    + 'permission (admin level). Marking a tool with more caution needs write access.',
  type: 'mcp_admin_required',
  code: 'mcp_admin_required',
  field: 'toolAnnotations',
};
const ACCESS_MODE_REFUSAL = {
  error: 'Switching a server with header authentication from public access to token access makes its connector secret '
    + 'usable again, which requires elevated "mcp" permission (admin level) while the server keeps one.',
  type: 'mcp_admin_required',
  code: 'mcp_admin_required',
  field: 'exposure.accessMode',
};
const HEADER_AUTH_REFUSAL = {
  error: 'Switching on header authentication for a server that keeps a connector secret makes that secret usable again, '
    + 'which requires elevated "mcp" permission (admin level). Switching it off needs write access.',
  type: 'mcp_admin_required',
  code: 'mcp_admin_required',
  field: 'exposure.headerAuth',
};

const schema = { type: 'object', properties: { q: { type: 'string' } } };
/** `lookup` says everything that lowers caution (an untrusted server's claims are dropped); `cautious` says the opposite. */
const REMOTE_TOOLS = [
  { name: 'lookup', description: 'lookup', inputSchema: schema, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true } },
  { name: 'cautious', description: 'cautious', inputSchema: schema, annotations: { readOnlyHint: false, destructiveHint: true } },
];
const OPENAPI_TOOLS = [
  { name: 'get_item', description: 'get', inputSchema: schema, httpMethod: 'GET', httpPath: '/items' },
  { name: 'create_item', description: 'create', inputSchema: schema, httpMethod: 'POST', httpPath: '/items' },
];
const ON = { enabled: true, headerName: 'X-API-Key' };
const OFF = { enabled: false, headerName: 'X-API-Key' };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (res: { body: string }) => parseJsonBody<any>(res.body);

describeForEachProvider('MCP admin gates at the PATCH routes: caution-lowering annotations and header authentication', (getDb) => {
  let db: DatabaseProvider;
  let app: FastifyInstance;
  let seq = 0;

  const inTenant = <T>(dbName: string, fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  async function build(label: string): Promise<Tenant> {
    const slug = `mcpag-${label}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 6)}`;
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
        member: await mk('member', 'user', { mcp: 'write' }),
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
    'x-tenant-slug': 'mcpag',
    'x-user-id': String(t.users[who]._id),
    'x-user-role': String(t.users[who].role),
    'x-user-email': String(t.users[who].email),
    'x-license-type': 'FREE',
    cookie: `active_project_id=${t.projectId}`,
  });

  function bearer(t: Tenant, who: Who): string {
    const tokenId = `tok-${t.dbName}-${who}-${seq++}`;
    hoisted.tokens.set(tokenId, {
      token: tokenId,
      tokenRecord: { _id: tokenId, userId: String(t.users[who]._id), servicePermissions: null, projectId: t.projectId },
      tenant: { licenseType: 'FREE' },
      tenantId: t.id,
      tenantSlug: 'mcpag',
      tenantDbName: t.dbName,
      projectId: t.projectId,
      user: t.users[who],
    });
    return tokenId;
  }

  const patch = (t: Tenant, who: Who, surface: Surface, server: IMcpServer, body: Record<string, unknown>) => surface === 'session'
    ? app.inject({ method: 'PATCH', url: `/api/mcp/${String(server._id)}`, headers: sessionHeaders(t, who), payload: body })
    : app.inject({ method: 'PATCH', url: `/api/client/v1/mcp/${server.key}`, headers: { authorization: `Bearer ${bearer(t, who)}` }, payload: body });

  const stored = (t: Tenant, server: IMcpServer) => inTenant(t.dbName, async () => (await db.findMcpServerById(String(server._id)))!);
  const overridesOf = async (t: Tenant, server: IMcpServer) => (await stored(t, server)).metadata?.toolAnnotations;
  const secretSet = (t: Tenant, server: IMcpServer) => inTenant(t.dbName, async () => (await getHeaderSecretStatus(db, connectorTarget(t, server))).set);

  let keySeq = 0;
  /** A remote server whose tools say `REMOTE_TOOLS`; untrusted unless asked, with the overrides an admin set earlier. */
  function remote(t: Tenant, options: { trusted?: boolean; overrides?: Record<string, unknown> } & ConnectorServerOptions = {}) {
    const { trusted = false, overrides, ...rest } = options;
    keySeq += 1;
    return seedConnectorServer(db, t, `srv-${keySeq}`, {
      ...rest,
      extra: { tools: REMOTE_TOOLS, metadata: { trustServerHints: trusted, ...(overrides ? { toolAnnotations: overrides } : {}) }, ...rest.extra },
    });
  }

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
    hoisted.engineCalls = [];
    resetPrincipalCacheForTests();
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    resetProjectNarrowingCachesForTests();
  });

  // ── annotation overrides: DENY ───────────────────────────────────────────

  it('a writer cannot mark a tool read-only, non-destructive or closed-world where it was not (both surfaces): 403, nothing stored', async () => {
    const t = await build('lower');
    const claims: Array<Record<string, unknown>> = [
      { readOnlyHint: true },
      { destructiveHint: false },
      { openWorldHint: false },
      { readOnlyHint: true, destructiveHint: false, openWorldHint: false, title: 'Looks harmless' },
    ];
    for (const surface of SURFACES) {
      const server = await remote(t);
      for (const claim of claims) {
        for (const tool of ['lookup', 'cautious']) {
          const res = await patch(t, 'member', surface, server, { toolAnnotations: { [tool]: claim } });
          expect(res.statusCode, `${surface} ${tool} ${JSON.stringify(claim)}: ${res.body}`).toBe(403);
          expect(json(res)).toEqual(ANNOTATIONS_REFUSAL);
        }
      }
      expect(await overridesOf(t, server), surface).toBeUndefined();
    }
  });

  it('one lowering entry anywhere in the map, or next to other edits, refuses the whole request', async () => {
    const t = await build('mixed');
    for (const surface of SURFACES) {
      const server = await remote(t);
      const res = await patch(t, 'member', surface, server, {
        name: 'Renamed in the same request',
        toolAnnotations: { cautious: { readOnlyHint: false, destructiveHint: true }, lookup: { destructiveHint: false } },
      });
      expect(res.statusCode, `${surface}: ${res.body}`).toBe(403);
      expect(json(res)).toEqual(ANNOTATIONS_REFUSAL);
      const row = await stored(t, server);
      expect(row.name, surface).toBe(server.name);
      expect(row.metadata?.toolAnnotations, surface).toBeUndefined();
    }
  });

  it('clearing an override that holds a lowering claim back is a lowering one: a writer is refused, an admin may', async () => {
    const t = await build('clear');
    for (const surface of SURFACES) {
      // a trusted server says read-only; an admin overrode that to "writes"; removing the override would lower it again
      const server = await remote(t, { trusted: true, overrides: { lookup: { readOnlyHint: false } } });
      for (const cleared of [null, {}, { title: '   ' }]) {
        const refused = await patch(t, 'member', surface, server, { toolAnnotations: { lookup: cleared } });
        expect(refused.statusCode, `${surface} ${JSON.stringify(cleared)}: ${refused.body}`).toBe(403);
        expect(json(refused)).toEqual(ANNOTATIONS_REFUSAL);
      }
      expect(await overridesOf(t, server), surface).toEqual({ lookup: { readOnlyHint: false } });

      const allowed = await patch(t, 'admin', surface, server, { toolAnnotations: { lookup: null } });
      expect(allowed.statusCode, `${surface}: ${allowed.body}`).toBe(200);
      expect(await overridesOf(t, server), surface).toBeUndefined();
    }
  });

  it('an OpenAPI POST action marked read-only is a lowering one; a GET action already reads only', async () => {
    const t = await build('oapi');
    for (const surface of SURFACES) {
      const server = await remote(t, { extra: { sourceType: 'openapi', tools: OPENAPI_TOOLS, metadata: {} } });
      const refused = await patch(t, 'member', surface, server, { toolAnnotations: { create_item: { readOnlyHint: true } } });
      expect(refused.statusCode, `${surface}: ${refused.body}`).toBe(403);
      expect(json(refused)).toEqual(ANNOTATIONS_REFUSAL);
      expect(await overridesOf(t, server), surface).toBeUndefined();

      const same = await patch(t, 'member', surface, server, { toolAnnotations: { get_item: { readOnlyHint: true } } });
      expect(same.statusCode, `${surface}: ${same.body}`).toBe(200);
      expect(await overridesOf(t, server), surface).toEqual({ get_item: { readOnlyHint: true } });

      const admin = await patch(t, 'admin', surface, server, { toolAnnotations: { create_item: { readOnlyHint: true } } });
      expect(admin.statusCode, `${surface}: ${admin.body}`).toBe(200);
      expect(await overridesOf(t, server), surface).toMatchObject({ create_item: { readOnlyHint: true } });
    }
  });

  // ── annotation overrides: ALLOW ──────────────────────────────────────────

  it('MCP admin and the owner may lower caution on both surfaces; the override is stored as sent', async () => {
    const t = await build('lowok');
    for (const surface of SURFACES) {
      for (const who of ['admin', 'owner'] as const) {
        const server = await remote(t);
        const res = await patch(t, who, surface, server, { toolAnnotations: { lookup: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } } });
        expect(res.statusCode, `${surface} ${who}: ${res.body}`).toBe(200);
        expect(await overridesOf(t, server), `${surface} ${who}`).toEqual({ lookup: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } });
      }
    }
  });

  it('a writer may raise caution, and set the markings that carry no rule (title, idempotent)', async () => {
    const t = await build('raise');
    for (const surface of SURFACES) {
      const server = await remote(t);
      const raised = await patch(t, 'member', surface, server, {
        toolAnnotations: { lookup: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }, cautious: { idempotentHint: true, title: 'Careful' } },
      });
      expect(raised.statusCode, `${surface}: ${raised.body}`).toBe(200);
      expect(await overridesOf(t, server), surface).toEqual({
        lookup: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        cautious: { idempotentHint: true, title: 'Careful' },
      });
      // and takes it back down to what the tool said before the override: not a lowering, the stripped claims stay stripped
      const cleared = await patch(t, 'member', surface, server, { toolAnnotations: { lookup: null } });
      expect(cleared.statusCode, `${surface}: ${cleared.body}`).toBe(200);
      expect(await overridesOf(t, server), surface).toEqual({ cautious: { idempotentHint: true, title: 'Careful' } });
    }
  });

  it('what is already stored or already said is not a change: a writer re-saves the whole map, and a trusted server\'s own claim passes', async () => {
    const t = await build('same');
    for (const surface of SURFACES) {
      // an admin lowered `lookup` earlier; the writer's screen sends the whole map back with another title
      const lowered = await remote(t, { overrides: { lookup: { readOnlyHint: true } } });
      const resaved = await patch(t, 'member', surface, lowered, {
        name: 'Renamed by a writer',
        toolAnnotations: { lookup: { readOnlyHint: true, title: 'New title' }, cautious: { readOnlyHint: false } },
      });
      expect(resaved.statusCode, `${surface}: ${resaved.body}`).toBe(200);
      expect(await overridesOf(t, lowered), surface).toEqual({ lookup: { readOnlyHint: true, title: 'New title' }, cautious: { readOnlyHint: false } });

      // a trusted server already says read-only, non-destructive and closed-world for `lookup`
      const trusted = await remote(t, { trusted: true });
      const same = await patch(t, 'member', surface, trusted, { toolAnnotations: { lookup: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } } });
      expect(same.statusCode, `${surface}: ${same.body}`).toBe(200);
      // while a claim it does not make is still a lowering one
      const more = await patch(t, 'member', surface, trusted, { toolAnnotations: { cautious: { readOnlyHint: true } } });
      expect(more.statusCode, `${surface}: ${more.body}`).toBe(403);
      expect(json(more)).toEqual(ANNOTATIONS_REFUSAL);
    }
  });

  it('turning trust off in the same request counts: clearing the override that held a trusted server\'s claim back is then a plain write', async () => {
    const t = await build('trust');
    for (const surface of SURFACES) {
      const server = await remote(t, { trusted: true, overrides: { lookup: { readOnlyHint: false } } });
      const alone = await patch(t, 'member', surface, server, { toolAnnotations: { lookup: null } });
      expect(alone.statusCode, `${surface} alone: ${alone.body}`).toBe(403);
      const together = await patch(t, 'member', surface, server, { trustServerHints: false, toolAnnotations: { lookup: null } });
      expect(together.statusCode, `${surface} together: ${together.body}`).toBe(200);
      const row = await stored(t, server);
      expect(row.metadata?.trustServerHints, surface).toBe(false);
      expect(row.metadata?.toolAnnotations, surface).toBeUndefined();
    }
  });

  it('a request that clears a raising override on an untrusted server is plain write: its claims stay dropped', async () => {
    const t = await build('clrais');
    for (const surface of SURFACES) {
      const server = await remote(t, { overrides: { cautious: { readOnlyHint: false, destructiveHint: true } } });
      const res = await patch(t, 'member', surface, server, { toolAnnotations: { cautious: null } });
      expect(res.statusCode, `${surface}: ${res.body}`).toBe(200);
      expect(await overridesOf(t, server), surface).toBeUndefined();
    }
  });

  // ── annotation overrides: who is asked, and when ─────────────────────────

  it('the admin question is asked only for a lowering change, through the enforced door; an engine that cannot answer it is 503 and stores nothing', async () => {
    const t = await build('door');
    await customPolicyInForce(t);
    for (const surface of SURFACES) {
      const server = await remote(t);
      hoisted.engineCalls = [];
      const plain = await patch(t, 'member', surface, server, { toolAnnotations: { lookup: { readOnlyHint: false } } });
      expect(plain.statusCode, `${surface}: ${plain.body}`).toBe(200);
      expect(hoisted.engineCalls, `${surface} plain`).toEqual([]);

      hoisted.engineCalls = [];
      const lowering = await patch(t, 'member', surface, server, { toolAnnotations: { cautious: { readOnlyHint: true } } });
      expect(lowering.statusCode, `${surface}: ${lowering.body}`).toBe(403);
      expect(hoisted.engineCalls, `${surface} lowering`).toEqual(['gate:mcp.admin']);

      hoisted.engineDown.actions = new Set(['mcp.admin']);
      const down = await patch(t, 'owner', surface, server, { toolAnnotations: { cautious: { readOnlyHint: true } } });
      expect(down.statusCode, `${surface}: ${down.body}`).toBe(503);
      expect(down.body).toContain('authorization_unavailable');
      expect(((await overridesOf(t, server)) as Record<string, unknown> | undefined)?.cautious, surface).toBeUndefined();
      // an edit that never asks is not affected by the outage
      const unaffected = await patch(t, 'member', surface, server, { toolAnnotations: { cautious: { title: 'Still allowed' } } });
      expect(unaffected.statusCode, `${surface}: ${unaffected.body}`).toBe(200);
      hoisted.engineDown.actions = new Set();
      resetPrincipalCacheForTests();
    }
  });

  // ── header authentication: DENY ──────────────────────────────────────────

  it('a writer cannot switch header authentication on while the server keeps a connector secret (both surfaces): 403, nothing changes', async () => {
    const t = await build('hdeny');
    const switches: Array<{ label: string; headerAuth?: { enabled: boolean; headerName: string }; body: Record<string, unknown> }> = [
      { label: 'remembered name', headerAuth: OFF, body: { exposure: { headerAuth: { enabled: true } } } },
      { label: 'same name', headerAuth: OFF, body: { exposure: { headerAuth: { enabled: true, headerName: 'X-API-Key' } } } },
      { label: 'another name', headerAuth: OFF, body: { exposure: { headerAuth: { enabled: true, headerName: 'X-Other-Key' } } } },
      { label: 'no setting stored', body: { exposure: { headerAuth: { enabled: true, headerName: 'X-API-Key' } } } },
      { label: 'with other edits', headerAuth: OFF, body: { name: 'Renamed', exposure: { protocols: ['streamable-http'], headerAuth: { enabled: true } } } },
    ];
    for (const surface of SURFACES) {
      for (const one of switches) {
        const server = await seedConnectorServer(db, t, `hd-${(keySeq += 1)}`, { headerAuth: one.headerAuth });
        await seedConnectorSecret(db, t, server);
        const res = await patch(t, 'member', surface, server, one.body);
        expect(res.statusCode, `${surface} ${one.label}: ${res.body}`).toBe(403);
        expect(json(res)).toEqual(HEADER_AUTH_REFUSAL);
        const row = await stored(t, server);
        expect(row.exposure?.headerAuth?.enabled ?? false, `${surface} ${one.label}`).toBe(false);
        expect(row.name, `${surface} ${one.label}`).toBe(server.name);
        expect(await secretSet(t, server), `${surface} ${one.label}`).toBe(true);
      }
    }
  });

  // ── header authentication: ALLOW ─────────────────────────────────────────

  it('MCP admin and the owner may switch it on with a stored secret; the secret stays', async () => {
    const t = await build('hok');
    for (const surface of SURFACES) {
      for (const who of ['admin', 'owner'] as const) {
        const server = await seedConnectorServer(db, t, `hd-${(keySeq += 1)}`, { headerAuth: OFF });
        await seedConnectorSecret(db, t, server);
        const res = await patch(t, who, surface, server, { exposure: { headerAuth: { enabled: true } } });
        expect(res.statusCode, `${surface} ${who}: ${res.body}`).toBe(200);
        expect((await stored(t, server)).exposure?.headerAuth, `${surface} ${who}`).toEqual({ enabled: true, headerName: 'X-API-Key' });
        expect(await secretSet(t, server), `${surface} ${who}`).toBe(true);
      }
    }
  });

  it('a writer may switch it on when NO secret is stored, and then only an admin can set one', async () => {
    const t = await build('hnosec');
    for (const surface of SURFACES) {
      const off = await seedConnectorServer(db, t, `hd-${(keySeq += 1)}`, { headerAuth: OFF });
      const res = await patch(t, 'member', surface, off, { exposure: { headerAuth: { enabled: true } } });
      expect(res.statusCode, `${surface} off: ${res.body}`).toBe(200);
      expect((await stored(t, off)).exposure?.headerAuth, surface).toEqual({ enabled: true, headerName: 'X-API-Key' });

      // never set up at all
      const none = await seedConnectorServer(db, t, `hd-${(keySeq += 1)}`);
      const fresh = await patch(t, 'member', surface, none, { exposure: { headerAuth: { enabled: true, headerName: 'X-API-Key' } } });
      expect(fresh.statusCode, `${surface} none: ${fresh.body}`).toBe(200);
      expect((await stored(t, none)).exposure?.headerAuth, surface).toEqual({ enabled: true, headerName: 'X-API-Key' });
    }

    // the secret itself is unchanged by this: setting one is MCP admin's (the existing gate), revoking is a write
    const server = await seedConnectorServer(db, t, `hd-${(keySeq += 1)}`, { headerAuth: OFF });
    expect((await patch(t, 'member', 'session', server, { exposure: { headerAuth: { enabled: true } } })).statusCode).toBe(200);
    const asMember = await app.inject({ method: 'POST', url: `/api/mcp/${String(server._id)}/header-secret`, headers: sessionHeaders(t, 'member'), payload: { mode: 'generate' } });
    expect(asMember.statusCode, asMember.body).toBe(403);
    expect(await secretSet(t, server)).toBe(false);
    const asAdmin = await app.inject({ method: 'POST', url: `/api/mcp/${String(server._id)}/header-secret`, headers: sessionHeaders(t, 'admin'), payload: { mode: 'generate' } });
    expect(asAdmin.statusCode, asAdmin.body).toBe(201);
    expect(await secretSet(t, server)).toBe(true);
  });

  it('what is not a switch on stays a plain write: off keeps the secret, a rename while on, a body that leaves the setting out', async () => {
    const t = await build('hplain');
    for (const surface of SURFACES) {
      const on = await seedConnectorServer(db, t, `hd-${(keySeq += 1)}`, { headerAuth: { enabled: true, headerName: 'X-API-Key' } });
      await seedConnectorSecret(db, t, on);

      // omitted: the stored setting is carried forward
      const omitted = await patch(t, 'member', surface, on, { exposure: { protocols: ['streamable-http'] }, name: 'Other name' });
      expect(omitted.statusCode, `${surface} omitted: ${omitted.body}`).toBe(200);
      // already on: another name does not bring anything back
      const renamed = await patch(t, 'member', surface, on, { exposure: { headerAuth: { enabled: true, headerName: 'X-Renamed-Key' } } });
      expect(renamed.statusCode, `${surface} renamed: ${renamed.body}`).toBe(200);
      expect((await stored(t, on)).exposure?.headerAuth, surface).toEqual({ enabled: true, headerName: 'X-Renamed-Key' });
      // off: allowed, and the secret is kept (the owner-approved behaviour)
      const off = await patch(t, 'member', surface, on, { exposure: { headerAuth: { enabled: false } } });
      expect(off.statusCode, `${surface} off: ${off.body}`).toBe(200);
      expect((await stored(t, on)).exposure?.headerAuth?.enabled, surface).toBe(false);
      expect(await secretSet(t, on), surface).toBe(true);
      // and switching it back on is the guarded step
      const back = await patch(t, 'member', surface, on, { exposure: { headerAuth: { enabled: true } } });
      expect(back.statusCode, `${surface} back: ${back.body}`).toBe(403);
      expect(json(back)).toEqual(HEADER_AUTH_REFUSAL);
      expect((await stored(t, on)).exposure?.headerAuth?.enabled, surface).toBe(false);
      expect((await patch(t, 'admin', surface, on, { exposure: { headerAuth: { enabled: true } } })).statusCode, surface).toBe(200);
    }
  });

  // ── header authentication: leaving public access ─────────────────────────

  it('a writer cannot switch a server with header authentication on from public access to token access while a secret is kept (both surfaces)', async () => {
    const t = await build('hpub');
    const bodies: Array<{ label: string; body: Record<string, unknown> }> = [
      { label: 'access mode only', body: { exposure: { accessMode: 'token' } } },
      { label: 'with protocols', body: { exposure: { accessMode: 'token', protocols: ['streamable-http'] } } },
      { label: 'with other edits', body: { name: 'Renamed', exposure: { accessMode: 'token' } } },
      { label: 'header setting sent live again', body: { exposure: { accessMode: 'token', headerAuth: { enabled: true } } } },
    ];
    for (const surface of SURFACES) {
      for (const one of bodies) {
        const server = await seedConnectorServer(db, t, `hp-${(keySeq += 1)}`, { accessMode: 'public', headerAuth: ON });
        await seedConnectorSecret(db, t, server);
        const res = await patch(t, 'member', surface, server, one.body);
        expect(res.statusCode, `${surface} ${one.label}: ${res.body}`).toBe(403);
        expect(json(res)).toEqual(ACCESS_MODE_REFUSAL);
        const row = await stored(t, server);
        expect(row.exposure?.accessMode, `${surface} ${one.label}`).toBe('public');
        expect(row.name, `${surface} ${one.label}`).toBe(server.name);
        expect(await secretSet(t, server), `${surface} ${one.label}`).toBe(true);
      }
      // switching header authentication on in the same edit is named as the header switch
      const off = await seedConnectorServer(db, t, `hp-${(keySeq += 1)}`, { accessMode: 'public', headerAuth: OFF });
      await seedConnectorSecret(db, t, off);
      const both = await patch(t, 'member', surface, off, { exposure: { accessMode: 'token', headerAuth: { enabled: true } } });
      expect(both.statusCode, `${surface} both: ${both.body}`).toBe(403);
      expect(json(both)).toEqual(HEADER_AUTH_REFUSAL);
      expect((await stored(t, off)).exposure?.accessMode, surface).toBe('public');
    }
  });

  it('MCP admin and the owner may switch it from public to token access with a stored secret; the secret and the setting stay', async () => {
    const t = await build('hpubok');
    for (const surface of SURFACES) {
      for (const who of ['admin', 'owner'] as const) {
        const server = await seedConnectorServer(db, t, `hp-${(keySeq += 1)}`, { accessMode: 'public', headerAuth: ON });
        await seedConnectorSecret(db, t, server);
        const res = await patch(t, who, surface, server, { exposure: { accessMode: 'token' } });
        expect(res.statusCode, `${surface} ${who}: ${res.body}`).toBe(200);
        const row = await stored(t, server);
        expect(row.exposure?.accessMode, `${surface} ${who}`).toBe('token');
        expect(row.exposure?.headerAuth, `${surface} ${who}`).toEqual(ON);
        expect(await secretSet(t, server), `${surface} ${who}`).toBe(true);
      }
    }
  });

  it('what does not make header authentication effective stays a plain write on a public server', async () => {
    const t = await build('hpubw');
    for (const surface of SURFACES) {
      // with no stored secret there is nothing to revive
      const bare = await seedConnectorServer(db, t, `hp-${(keySeq += 1)}`, { accessMode: 'public', headerAuth: ON });
      const left = await patch(t, 'member', surface, bare, { exposure: { accessMode: 'token' } });
      expect(left.statusCode, `${surface} no secret: ${left.body}`).toBe(200);
      expect((await stored(t, bare)).exposure?.accessMode, surface).toBe('token');

      const kept = await seedConnectorServer(db, t, `hp-${(keySeq += 1)}`, { accessMode: 'public', headerAuth: ON });
      await seedConnectorSecret(db, t, kept);
      // a rename, the same access mode again, other exposure settings
      for (const body of [{ name: `Renamed ${surface}` }, { exposure: { accessMode: 'public' } }, { exposure: { protocols: ['streamable-http'] } }]) {
        const res = await patch(t, 'member', surface, kept, body);
        expect(res.statusCode, `${surface} ${JSON.stringify(body)}: ${res.body}`).toBe(200);
      }
      expect((await stored(t, kept)).exposure?.accessMode, surface).toBe('public');
      // switching header authentication off keeps the secret; leaving public access is then not effective, and switching it on again is the guarded step
      const off = await patch(t, 'member', surface, kept, { exposure: { headerAuth: { enabled: false } } });
      expect(off.statusCode, `${surface} off: ${off.body}`).toBe(200);
      const left2 = await patch(t, 'member', surface, kept, { exposure: { accessMode: 'token' } });
      expect(left2.statusCode, `${surface} left with it off: ${left2.body}`).toBe(200);
      expect(await secretSet(t, kept), surface).toBe(true);
      const back = await patch(t, 'member', surface, kept, { exposure: { headerAuth: { enabled: true } } });
      expect(back.statusCode, `${surface} back: ${back.body}`).toBe(403);
      expect(json(back)).toEqual(HEADER_AUTH_REFUSAL);

      // leaving public access and switching header authentication off in the same edit
      const sameEdit = await seedConnectorServer(db, t, `hp-${(keySeq += 1)}`, { accessMode: 'public', headerAuth: ON });
      await seedConnectorSecret(db, t, sameEdit);
      const together = await patch(t, 'member', surface, sameEdit, { exposure: { accessMode: 'token', headerAuth: { enabled: false } } });
      expect(together.statusCode, `${surface} together: ${together.body}`).toBe(200);
      expect((await stored(t, sameEdit)).exposure).toMatchObject({ accessMode: 'token', headerAuth: { enabled: false } });
      expect(await secretSet(t, sameEdit), surface).toBe(true);
    }
  });

  it('a body that is not a header-authentication object is the same 400 as before, and no stored secret is read for it', async () => {
    const t = await build('hbad');
    for (const surface of SURFACES) {
      const server = await seedConnectorServer(db, t, `hd-${(keySeq += 1)}`, { headerAuth: OFF });
      await seedConnectorSecret(db, t, server);
      const res = await patch(t, 'member', surface, server, { exposure: { headerAuth: 'yes' } });
      expect(res.statusCode, `${surface}: ${res.body}`).toBe(400);
      expect(res.body).toContain('exposure.headerAuth must be an object or null');
    }
  });

  it('the admin question for header authentication is asked only for a switch on with a stored secret; an engine that cannot answer it is 503', async () => {
    const t = await build('hdoor');
    await customPolicyInForce(t);
    for (const surface of SURFACES) {
      const bare = await seedConnectorServer(db, t, `hd-${(keySeq += 1)}`, { headerAuth: OFF });
      hoisted.engineCalls = [];
      expect((await patch(t, 'member', surface, bare, { exposure: { headerAuth: { enabled: true } } })).statusCode, surface).toBe(200);
      expect(hoisted.engineCalls, `${surface} no secret`).toEqual([]);

      const kept = await seedConnectorServer(db, t, `hd-${(keySeq += 1)}`, { headerAuth: OFF });
      await seedConnectorSecret(db, t, kept);
      hoisted.engineCalls = [];
      const refused = await patch(t, 'member', surface, kept, { exposure: { headerAuth: { enabled: true } } });
      expect(refused.statusCode, `${surface}: ${refused.body}`).toBe(403);
      expect(hoisted.engineCalls, `${surface} secret`).toEqual(['gate:mcp.admin']);

      hoisted.engineDown.actions = new Set(['mcp.admin']);
      const down = await patch(t, 'owner', surface, kept, { exposure: { headerAuth: { enabled: true } } });
      expect(down.statusCode, `${surface}: ${down.body}`).toBe(503);
      expect(down.body).toContain('authorization_unavailable');
      expect((await stored(t, kept)).exposure?.headerAuth?.enabled, surface).toBe(false);
      hoisted.engineDown.actions = new Set();
      resetPrincipalCacheForTests();

      // leaving public access: the same question, through the same door, only with a stored secret
      const pub = await seedConnectorServer(db, t, `hd-${(keySeq += 1)}`, { accessMode: 'public', headerAuth: ON });
      hoisted.engineCalls = [];
      expect((await patch(t, 'member', surface, pub, { name: `No question ${surface}` })).statusCode, surface).toBe(200);
      expect(hoisted.engineCalls, `${surface} rename`).toEqual([]);
      await seedConnectorSecret(db, t, pub);
      const refusedLeave = await patch(t, 'member', surface, pub, { exposure: { accessMode: 'token' } });
      expect(refusedLeave.statusCode, `${surface}: ${refusedLeave.body}`).toBe(403);
      expect(hoisted.engineCalls, `${surface} leaving public`).toEqual(['gate:mcp.admin']);
      hoisted.engineDown.actions = new Set(['mcp.admin']);
      const downLeave = await patch(t, 'owner', surface, pub, { exposure: { accessMode: 'token' } });
      expect(downLeave.statusCode, `${surface}: ${downLeave.body}`).toBe(503);
      expect(downLeave.body).toContain('authorization_unavailable');
      expect((await stored(t, pub)).exposure?.accessMode, surface).toBe('public');
      hoisted.engineDown.actions = new Set();
      resetPrincipalCacheForTests();
    }
  });
});
