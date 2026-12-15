/**
 * The launch capability gate at the MCP authoring routes (dashboard `POST|PATCH /api/mcp`, token
 * `POST /api/client/v1/mcp` and `PATCH /api/client/v1/mcp/:serverKey`), with the REAL gates, the real policy engine
 * and the real `createMcpServer` / `updateMcpServer`, on SQLite and MongoDB. Only discovery and the internal sandbox
 * providers are stubbed (nothing opens a socket or starts a process).
 *
 *  - a stdio server started as a process of the host needs MCP admin; one that runs in a sandbox, or an internal server
 *    on a sandbox provider, needs Sandbox write in the project; both are refused with the routes' existing 403 bodies
 *    and nothing is stored or started;
 *  - allowed callers create and edit them; every other source type and every other edit is unaffected;
 *  - when the policy engine cannot decide the question the answer is 503 `authorization_unavailable`, on create too
 *    (the token route used to answer 500 there).
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  tokens: new Map<string, unknown>(),
  engineDown: { actions: new Set<string>() },
  /** Which door each MCP admin question came through: `quiet:mcp.admin` (authorize) or `gate:mcp.admin` (authorizeGate). */
  engineCalls: [] as string[],
  remoteDiscover: vi.fn(),
  stdioDiscover: vi.fn(),
  discoverToolsForServer: vi.fn(),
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

vi.mock('@/lib/services/mcp/remoteMcpClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp/remoteMcpClient')>()),
  remoteDiscover: hoisted.remoteDiscover,
}));

vi.mock('@/lib/services/mcp/stdioRunner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp/stdioRunner')>()),
  stdioDiscover: hoisted.stdioDiscover,
  isStdioRunnerEnabled: () => true,
}));

vi.mock('@/lib/services/mcp/serverDiscovery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp/serverDiscovery')>()),
  discoverToolsForServer: hoisted.discoverToolsForServer,
}));

// The persistent sandbox is a licence question (402) before it is a permission one: the tenant has it here.
vi.mock('@/lib/license/tenantLicense', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/license/tenantLicense')>()),
  isTenantModuleLicensed: async () => true,
}));

vi.mock('@/lib/services/mcp/internal/registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/mcp/internal/registry')>();
  const stub = (id: string) => ({
    id,
    label: id,
    description: id,
    configFields: [],
    tokenOnly: true,
    listInstances: async () => [],
    validateInstance: async () => undefined,
    buildTools: async () => ({ tools: [{ name: `${id}_tool`, description: id, inputSchema: { type: 'object', properties: {} } }], suggestedName: id }),
    execute: async () => ({}),
  });
  const stubs = new Map(['sandbox', 'sandbox-instance', 'browser'].map((id) => [id, stub(id)]));
  return { ...actual, requireInternalMcpProvider: (id: string) => stubs.get(id) ?? actual.requireInternalMcpProvider(id) };
});

// The engine is real; `engineDown` makes it fail to decide the listed actions only (the route gates ask MCP write).
// The handler-level questions come through two doors: the quiet ones (`authorize`) and the enforced one (`authorizeGate`).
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
import { mcpSandboxRunner } from '@/enterprise/registry';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { compileSpec } from '@/lib/iam/policySpec';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetProjectNarrowingCachesForTests } from '@/lib/iam/projectNarrowing';
import { createPolicy } from '@/lib/iam/store';
import { createMcpServer } from '@/lib/services/mcp';
import { MCP_SECRET_MASK } from '@/lib/services/mcp/secretVault';
import { clientMcpApiPlugin } from '@/server/api/plugins/client-mcp';
import { mcpApiPlugin } from '@/server/api/plugins/mcp';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import { ALL_MCP_OPTIONS } from '../helpers/mcp-capabilities';
import { describeForEachProvider } from '../integration/db-parity.helper';

/** owner: MCP admin and Sandbox admin; admin: MCP admin only; sbx: Sandbox write only; member: MCP write only. */
type Who = 'owner' | 'admin' | 'sbx' | 'member';

interface Tenant {
  dbName: string;
  id: string;
  pj1: string;
  users: Record<Who, IUser>;
}

const SUBPROCESS = { runtime: 'npx', packageName: '@acme/mcp@1.0.0', executionMode: 'subprocess' };
const SANDBOX = { runtime: 'npx', packageName: '@acme/mcp@1.0.0', args: ['--read-only'], executionMode: 'sandbox', sandbox: { templateKey: 'base' } };
const TOOL = { name: 'search', description: 'search', inputSchema: { type: 'object' as const, properties: {} } };

const STDIO_REFUSAL_SESSION = {
  error: 'Creating or editing a stdio MCP server with subprocess execution requires elevated "mcp" '
    + 'admin permission. Ask a tenant owner/admin, or have one grant your account admin-level MCP permission.',
};
const STDIO_REFUSAL_TOKEN = {
  error: 'Creating or editing a stdio MCP server with subprocess execution requires elevated "mcp" '
    + 'admin permission. Ask a tenant owner/admin, or have one grant your account (or token) admin-level MCP permission.',
};
const SANDBOX_REFUSAL_INTERNAL = {
  error: 'Serving a sandbox over MCP needs write access to Sandbox in this project.',
  type: 'sandbox_write_required',
  code: 'sandbox_write_required',
  field: 'internalConfig',
};
const SANDBOX_REFUSAL_STDIO = {
  error: 'Running an MCP server in a sandbox needs write access to Sandbox in this project.',
  type: 'sandbox_write_required',
  code: 'sandbox_write_required',
  field: 'stdioConfig',
};
const BROWSER_REFUSAL = {
  error: 'Serving a browser over MCP needs admin access to MCP.',
  type: 'mcp_admin_required',
  code: 'mcp_admin_required',
  field: 'internalConfig',
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (res: { body: string }) => parseJsonBody<any>(res.body);

describeForEachProvider('MCP launch capability gate at the authoring routes', (getDb) => {
  let db: DatabaseProvider;
  let app: FastifyInstance;
  let seq = 0;
  const previousRunner = mcpSandboxRunner.current;

  const inTenant = <T>(dbName: string, fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  async function build(label: string): Promise<Tenant> {
    const slug = `mcpcg-${label}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: `MCP ${label}`, slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    const id = String(row._id);
    return inTenant(dbName, async () => {
      const mk = (name: string, role: 'owner' | 'admin' | 'user', servicePermissions?: Record<string, string>) => db.createUser({
        tenantId: id, email: `${name}@${slug}.example`, name, password: '$2b$10$x', role, licenseId: 'FREE', features: [],
        ...(servicePermissions ? { servicePermissions } : {}),
      } as never);
      const pj1 = String((await db.createProject({ tenantId: id, key: 'pj1', name: 'Project One', createdBy: 'x' }))._id);
      const users: Record<Who, IUser> = {
        owner: await mk('owner', 'owner'),
        // an administrator of MCP whose Sandbox access is switched off
        admin: await mk('admin', 'user', { mcp: 'admin', sandbox: 'none' }),
        // Sandbox is an administrator-level service: write access to it is the admin level
        sbx: await mk('sbx', 'user', { mcp: 'write', sandbox: 'admin' }),
        member: await mk('member', 'user', { mcp: 'write' }),
      };
      for (const user of Object.values(users)) {
        await db.upsertUserProject({ tenantId: id, userId: String(user._id), projectId: pj1, role: 'member' } as never);
      }
      return { dbName, id, pj1, users };
    });
  }

  const sessionHeaders = (t: Tenant, who: Who) => ({
    'x-tenant-db-name': t.dbName,
    'x-tenant-id': t.id,
    'x-tenant-slug': 'mcpcg',
    'x-user-id': String(t.users[who]._id),
    'x-user-role': String(t.users[who].role),
    'x-user-email': String(t.users[who].email),
    'x-license-type': 'FREE',
    cookie: `active_project_id=${t.pj1}`,
  });

  function bearer(t: Tenant, who: Who): string {
    const tokenId = `tok-${t.dbName}-${who}-${seq++}`;
    hoisted.tokens.set(tokenId, {
      token: tokenId,
      tokenRecord: { _id: tokenId, userId: String(t.users[who]._id), servicePermissions: null, projectId: t.pj1 },
      tenant: { licenseType: 'FREE' },
      tenantId: t.id,
      tenantSlug: 'mcpcg',
      tenantDbName: t.dbName,
      projectId: t.pj1,
      user: t.users[who],
    });
    return tokenId;
  }

  type Surface = 'session' | 'token';
  const SURFACES: Surface[] = ['session', 'token'];

  const post = (t: Tenant, who: Who, surface: Surface, body: Record<string, unknown>) => surface === 'session'
    ? app.inject({ method: 'POST', url: '/api/mcp', headers: sessionHeaders(t, who), payload: { upstreamAuth: { type: 'none' }, ...body } })
    : app.inject({ method: 'POST', url: '/api/client/v1/mcp', headers: { authorization: `Bearer ${bearer(t, who)}` }, payload: { upstreamAuth: { type: 'none' }, ...body } });

  const patch = (t: Tenant, who: Who, surface: Surface, server: IMcpServer, body: Record<string, unknown>) => surface === 'session'
    ? app.inject({ method: 'PATCH', url: `/api/mcp/${String(server._id)}`, headers: sessionHeaders(t, who), payload: body })
    : app.inject({ method: 'PATCH', url: `/api/client/v1/mcp/${server.key}`, headers: { authorization: `Bearer ${bearer(t, who)}` }, payload: body });

  /** A stored server of any kind, made by the real service as a caller who holds every capability. */
  const seed = (t: Tenant, key: string, input: Record<string, unknown>) => createMcpServer(
    t.dbName, t.id, 'seed', t.pj1,
    { name: key, key, upstreamAuth: { type: 'none' }, ...input } as never,
    undefined,
    ALL_MCP_OPTIONS,
  );

  const rows = (t: Tenant) => inTenant(t.dbName, () => db.listMcpServers({ projectId: t.pj1 }));
  const stored = (t: Tenant, server: IMcpServer) => inTenant(t.dbName, () => db.findMcpServerById(String(server._id)));
  const refusalOf = (surface: Surface) => (surface === 'session' ? STDIO_REFUSAL_SESSION : STDIO_REFUSAL_TOKEN);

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
    mcpSandboxRunner.current = {} as never;
    app = await createFastifyApiTestApp(async (instance) => {
      await instance.register(mcpApiPlugin);
      await instance.register(clientMcpApiPlugin);
    });
    await app.ready();
  });

  afterAll(async () => {
    mcpSandboxRunner.current = previousRunner;
    await app?.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  beforeEach(() => {
    hoisted.engineDown.actions = new Set();
    hoisted.engineCalls = [];
    hoisted.remoteDiscover.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
    hoisted.stdioDiscover.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
    hoisted.discoverToolsForServer.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
    resetPrincipalCacheForTests();
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    resetProjectNarrowingCachesForTests();
  });

  // ── create ───────────────────────────────────────────────────────────────

  it('a stdio subprocess server: write access to MCP is refused (the same body as before, nothing stored or started); MCP admin creates it', async () => {
    const t = await build('proc');
    for (const surface of SURFACES) {
      for (const who of ['member', 'sbx'] as const) {
        const res = await post(t, who, surface, { name: `${surface}-${who}`, sourceType: 'stdio', stdioConfig: SUBPROCESS });
        expect(res.statusCode, `${surface} ${who}: ${res.body}`).toBe(403);
        expect(json(res)).toEqual(refusalOf(surface));
      }
    }
    expect(hoisted.stdioDiscover).not.toHaveBeenCalled();
    expect(await rows(t)).toHaveLength(0);

    for (const surface of SURFACES) {
      for (const who of ['owner', 'admin'] as const) {
        const res = await post(t, who, surface, { name: `${surface}-${who}`, sourceType: 'stdio', stdioConfig: SUBPROCESS });
        expect(res.statusCode, `${surface} ${who}: ${res.body}`).toBe(201);
      }
    }
    expect(hoisted.stdioDiscover).toHaveBeenCalledTimes(4);
    expect(await rows(t)).toHaveLength(4);
  });

  it('the authoring routes ask MCP admin through the enforced door (a refusal is logged with its decision), never the quiet one', async () => {
    const t = await build('door');
    await customPolicyInForce(t);
    for (const surface of SURFACES) {
      for (const [who, status] of [['member', 403], ['admin', 201]] as const) {
        hoisted.engineCalls = [];
        const res = await post(t, who, surface, { name: `${surface}-${who}`, sourceType: 'stdio', stdioConfig: SUBPROCESS });
        expect(res.statusCode, `${surface} ${who}: ${res.body}`).toBe(status);
        expect(hoisted.engineCalls, `${surface} ${who}`).toEqual(['gate:mcp.admin']);
      }
    }
  });

  it('a stdio server in a sandbox needs Sandbox write: refused without it (even for an MCP admin), created with it (even without MCP admin)', async () => {
    const t = await build('sbx');
    for (const surface of SURFACES) {
      for (const who of ['member', 'admin'] as const) {
        const res = await post(t, who, surface, { name: `${surface}-${who}`, sourceType: 'stdio', stdioConfig: SANDBOX });
        expect(res.statusCode, `${surface} ${who}: ${res.body}`).toBe(403);
        expect(json(res)).toEqual(SANDBOX_REFUSAL_STDIO);
      }
    }
    expect(hoisted.discoverToolsForServer).not.toHaveBeenCalled();
    expect(await rows(t)).toHaveLength(0);

    for (const surface of SURFACES) {
      for (const who of ['sbx', 'owner'] as const) {
        const res = await post(t, who, surface, { name: `${surface}-${who}`, sourceType: 'stdio', stdioConfig: SANDBOX });
        expect(res.statusCode, `${surface} ${who}: ${res.body}`).toBe(201);
      }
    }
    expect(await rows(t)).toHaveLength(4);
    expect(hoisted.stdioDiscover).not.toHaveBeenCalled();
  });

  it('an internal server on a sandbox provider needs Sandbox write on the dashboard (the existing body); the token route cannot create one', async () => {
    const t = await build('internal');
    for (const provider of ['sandbox', 'sandbox-instance']) {
      const body = { name: `on-${provider}`, sourceType: 'internal', internalConfig: { provider, instanceKey: 'inst-1' } };
      for (const who of ['member', 'admin'] as const) {
        const res = await post(t, who, 'session', body);
        expect(res.statusCode, `${provider} ${who}: ${res.body}`).toBe(403);
        expect(json(res)).toEqual(SANDBOX_REFUSAL_INTERNAL);
      }
      for (const who of ['sbx', 'owner'] as const) {
        const res = await post(t, who, 'session', { ...body, name: `${body.name}-${who}` });
        expect(res.statusCode, `${provider} ${who}: ${res.body}`).toBe(201);
      }
      const viaToken = await post(t, 'owner', 'token', body);
      expect(viaToken.statusCode).toBe(400);
    }
    expect(await rows(t)).toHaveLength(4);
  });

  it('an internal server on the browser provider needs MCP admin on the dashboard: MCP write (with or without Sandbox) is refused, nothing is stored; MCP admin creates it', async () => {
    const t = await build('browser');
    const body = { name: 'a-browser', sourceType: 'internal', internalConfig: { provider: 'browser', instanceKey: 'b1' } };
    for (const who of ['member', 'sbx'] as const) {
      const res = await post(t, who, 'session', body);
      expect(res.statusCode, `${who}: ${res.body}`).toBe(403);
      expect(json(res)).toEqual(BROWSER_REFUSAL);
    }
    expect(await rows(t)).toHaveLength(0);
    for (const who of ['admin', 'owner'] as const) {
      const res = await post(t, who, 'session', { ...body, name: `${body.name}-${who}` });
      expect(res.statusCode, `${who}: ${res.body}`).toBe(201);
    }
    expect(await rows(t)).toHaveLength(2);
    // the token route cannot create an internal server at all
    expect((await post(t, 'owner', 'token', body)).statusCode).toBe(400);
  });

  it('every other source type and every other edit is unaffected for write access to MCP', async () => {
    const t = await build('other');
    for (const surface of SURFACES) {
      const remote = await post(t, 'member', surface, { name: `remote-${surface}`, sourceType: 'remote', remoteConfig: { url: 'https://mcp.example.com/mcp' } });
      expect(remote.statusCode, `${surface}: ${remote.body}`).toBe(201);
      const openapi = await post(t, 'member', surface, {
        name: `api-${surface}`,
        sourceType: 'openapi',
        openApiSpec: JSON.stringify({ openapi: '3.0.0', info: { title: 'T', version: '1' }, servers: [{ url: 'https://api.example.com' }], paths: { '/x': { get: { operationId: 'getX', responses: { 200: { description: 'ok' } } } } } }),
      });
      expect(openapi.statusCode, `${surface}: ${openapi.body}`).toBe(201);
      const server = await seed(t, `edit-${surface}`, { sourceType: 'stdio', stdioConfig: SUBPROCESS });
      const rename = await patch(t, 'member', surface, server, { name: 'Renamed' });
      expect(rename.statusCode, `${surface}: ${rename.body}`).toBe(200);
    }
  });

  // ── update ───────────────────────────────────────────────────────────────

  it('editing a subprocess server: sending its launch settings needs MCP admin; nothing else about it does', async () => {
    const t = await build('edit-proc');
    for (const surface of SURFACES) {
      const server = await seed(t, `proc-${surface}`, { sourceType: 'stdio', stdioConfig: SUBPROCESS });
      hoisted.stdioDiscover.mockClear();
      const refused = await patch(t, 'member', surface, server, { stdioConfig: { ...SUBPROCESS, args: ['--other'] } });
      expect(refused.statusCode, `${surface}: ${refused.body}`).toBe(403);
      expect(json(refused)).toEqual(refusalOf(surface));
      expect(hoisted.stdioDiscover).not.toHaveBeenCalled();
      expect((await stored(t, server))?.stdioConfig?.args).toBeUndefined();

      const allowed = await patch(t, 'admin', surface, server, { stdioConfig: { ...SUBPROCESS, args: ['--other'] } });
      expect(allowed.statusCode, `${surface}: ${allowed.body}`).toBe(200);
      expect((await stored(t, server))?.stdioConfig?.args).toEqual(['--other']);
    }
  });

  it('editing a sandbox server: changing how it launches needs Sandbox write; re-saving it as it is does not', async () => {
    const t = await build('edit-sbx');
    for (const surface of SURFACES) {
      const server = await seed(t, `sbx-${surface}`, { sourceType: 'stdio', stdioConfig: SANDBOX });
      const resaved = await patch(t, 'member', surface, server, { name: 'Resaved', stdioConfig: SANDBOX });
      expect(resaved.statusCode, `${surface}: ${resaved.body}`).toBe(200);

      const refused = await patch(t, 'member', surface, server, { stdioConfig: { ...SANDBOX, args: ['--write'] } });
      expect(refused.statusCode, `${surface}: ${refused.body}`).toBe(403);
      expect(json(refused)).toEqual(SANDBOX_REFUSAL_STDIO);
      expect((await stored(t, server))?.stdioConfig?.args).toEqual(['--read-only']);

      // switching it to a host process is MCP admin's, not Sandbox write's
      const toProcess = await patch(t, 'sbx', surface, server, { stdioConfig: SUBPROCESS });
      expect(toProcess.statusCode, `${surface}: ${toProcess.body}`).toBe(403);
      expect(json(toProcess)).toEqual(refusalOf(surface));

      const allowed = await patch(t, 'sbx', surface, server, { stdioConfig: { ...SANDBOX, args: ['--write'] } });
      expect(allowed.statusCode, `${surface}: ${allowed.body}`).toBe(200);
      expect((await stored(t, server))?.stdioConfig?.args).toEqual(['--write']);
    }
  });

  it('a stored credential does not make a re-save look like a change of launch: the masked environment comes back unchanged', async () => {
    const t = await build('edit-env');
    const server = await seed(t, 'sbx-env', { sourceType: 'stdio', stdioConfig: { ...SANDBOX, env: { API_KEY: 'a-secret-value' } } });
    for (const surface of SURFACES) {
      const resaved = await patch(t, 'member', surface, server, { name: `Resaved ${surface}`, stdioConfig: { ...SANDBOX, env: { API_KEY: MCP_SECRET_MASK } } });
      expect(resaved.statusCode, `${surface}: ${resaved.body}`).toBe(200);
    }
  });

  it('an internal server on a sandbox provider: pointing it at a sandbox needs Sandbox write on the dashboard; renaming it does not', async () => {
    const t = await build('edit-internal');
    const server = await seed(t, 'on-sandbox', { sourceType: 'internal', internalConfig: { provider: 'sandbox', instanceKey: 'inst-1' } });
    const refused = await patch(t, 'member', 'session', server, { internalConfig: { provider: 'sandbox-instance', instanceKey: 'inst-2' } });
    expect(refused.statusCode, refused.body).toBe(403);
    expect(json(refused)).toEqual(SANDBOX_REFUSAL_INTERNAL);
    expect((await patch(t, 'member', 'session', server, { name: 'Renamed' })).statusCode).toBe(200);
    expect((await patch(t, 'sbx', 'session', server, { internalConfig: { provider: 'sandbox-instance', instanceKey: 'inst-2' } })).statusCode).toBe(200);
  });

  it('switching a server to the browser provider needs MCP admin; a browser server that exists keeps working and is renamed with MCP write', async () => {
    const t = await build('edit-browser');
    const server = await seed(t, 'on-sandbox', { sourceType: 'internal', internalConfig: { provider: 'sandbox', instanceKey: 'inst-1' } });
    const switchTo = { internalConfig: { provider: 'browser', instanceKey: 'b1' } };
    for (const who of ['member', 'sbx'] as const) {
      const refused = await patch(t, who, 'session', server, switchTo);
      expect(refused.statusCode, `${who}: ${refused.body}`).toBe(403);
      expect(json(refused)).toEqual(BROWSER_REFUSAL);
    }
    expect((await stored(t, server))?.metadata).toMatchObject({ internal: { provider: 'sandbox' } });
    expect((await patch(t, 'admin', 'session', server, switchTo)).statusCode).toBe(200);
    expect((await stored(t, server))?.metadata).toMatchObject({ internal: { provider: 'browser' } });
    // it is a browser server now: a rename sends no internal settings, so MCP write is enough; pointing it elsewhere is not
    expect((await patch(t, 'member', 'session', server, { name: 'Renamed browser' })).statusCode).toBe(200);
    const again = await patch(t, 'member', 'session', server, { internalConfig: { provider: 'browser', instanceKey: 'b2' } });
    expect(again.statusCode, again.body).toBe(403);
    expect(json(again)).toEqual(BROWSER_REFUSAL);
  });

  // ── the engine cannot decide ─────────────────────────────────────────────

  it('when the engine cannot decide MCP admin, create and edit answer 503 authorization_unavailable (the token create used to answer 500)', async () => {
    const t = await build('down-proc');
    await customPolicyInForce(t);
    const server = await seed(t, 'down-edit', { sourceType: 'stdio', stdioConfig: SUBPROCESS });
    hoisted.stdioDiscover.mockClear();
    hoisted.engineDown.actions = new Set(['mcp.admin']);
    for (const surface of SURFACES) {
      const created = await post(t, 'owner', surface, { name: `down-${surface}`, sourceType: 'stdio', stdioConfig: SUBPROCESS });
      expect(created.statusCode, `${surface} create: ${created.body}`).toBe(503);
      expect(created.body).toContain('authorization_unavailable');
      const edited = await patch(t, 'owner', surface, server, { stdioConfig: { ...SUBPROCESS, args: ['--other'] } });
      expect(edited.statusCode, `${surface} edit: ${edited.body}`).toBe(503);
      expect(edited.body).toContain('authorization_unavailable');
    }
    expect(hoisted.stdioDiscover).not.toHaveBeenCalled();
    expect(await rows(t)).toHaveLength(1);
    expect((await stored(t, server))?.stdioConfig?.args).toBeUndefined();

    // and once the engine decides again, the same requests go through
    hoisted.engineDown.actions = new Set();
    resetPrincipalCacheForTests();
    expect((await post(t, 'owner', 'token', { name: 'up', sourceType: 'stdio', stdioConfig: SUBPROCESS })).statusCode).toBe(201);
  });

  it('when the engine cannot decide Sandbox access, a sandbox server answers 503 on both surfaces and nothing is stored', async () => {
    const t = await build('down-sbx');
    await customPolicyInForce(t);
    hoisted.engineDown.actions = new Set(['sandbox.read', 'sandbox.write', 'sandbox.admin']);
    for (const surface of SURFACES) {
      const created = await post(t, 'owner', surface, { name: `down-${surface}`, sourceType: 'stdio', stdioConfig: SANDBOX });
      expect(created.statusCode, `${surface}: ${created.body}`).toBe(503);
      expect(created.body).toContain('authorization_unavailable');
    }
    const internal = await post(t, 'owner', 'session', { name: 'down-internal', sourceType: 'internal', internalConfig: { provider: 'sandbox', instanceKey: 'inst-1' } });
    expect(internal.statusCode, internal.body).toBe(503);
    expect(await rows(t)).toHaveLength(0);
    expect(hoisted.discoverToolsForServer).not.toHaveBeenCalled();
  });
});
