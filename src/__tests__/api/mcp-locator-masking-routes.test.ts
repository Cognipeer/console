/**
 * What the MCP routes show of a server's LOCATORS (the remote URL, the OpenAPI base URL and server addresses, the stdio
 * launch arguments, which can carry a credential) and of the connector secret's status, by what the caller may do:
 * with the REAL policy engine, the real `createMcpServer` / `updateMcpServer`, people and servers stored in the tenant
 * database, on SQLite and MongoDB (only the upstream discovery is stubbed: nothing opens a socket).
 *
 *  - a caller who may only READ MCP sees the URL, the base URL, the OpenAPI document's server addresses and the launch
 *    arguments masked, and the connector secret's status without its length and without who set it; a caller who may
 *    WRITE (MCP write, MCP admin, the workspace owner) sees what is stored;
 *  - the dashboard (`GET /api/mcp`, `GET /api/mcp/:id`) and the token surface (`GET /api/client/v1/mcp/:key/execute`)
 *    split the same way, and a token is capped by its own scope: a write-level owner's read-only token sees it masked;
 *  - the places a workload grant is exchanged (`upstreamAuth.workloadGrant.authorizationServer` and `.resource`, where the
 *    resource is a path prefix of the server's own address and can carry the same path token) are addresses too: masked
 *    for a reader on the list, the detail and the token surface, as stored for a caller who may write;
 *  - the answers of the write routes (create, update) show what the caller just wrote, as stored;
 *  - a masked value is a display value: sent back in a create or an update it is refused (400 `masked_locator`, the
 *    field named) and nothing is stored, on both surfaces; a writer's own full values round-trip as before;
 *  - when the engine cannot decide whether the caller may write, a read answers 503 and shows nothing in full.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  tokens: new Map<string, unknown>(),
  engineDown: { actions: new Set<string>() },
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

// The engine is real; `engineDown` makes it fail to decide the listed actions only.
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
import { compileSpec } from '@/lib/iam/policySpec';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetProjectNarrowingCachesForTests } from '@/lib/iam/projectNarrowing';
import { createPolicy } from '@/lib/iam/store';
import { LOCATOR_MASK } from '@/lib/services/mcp/locatorSecrets';
import { MCP_SECRET_MASK } from '@/lib/services/mcp/secretVault';
import { clientMcpApiPlugin } from '@/server/api/plugins/client-mcp';
import { mcpApiPlugin } from '@/server/api/plugins/mcp';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import { seedConnectorSecret, type ConnectorTenant } from '../helpers/mcpConnectorFixtures';
import { describeForEachProvider } from '../integration/db-parity.helper';

/** owner: workspace owner. admin: MCP admin. writer: MCP write. reader: MCP read. */
type Who = 'owner' | 'admin' | 'writer' | 'reader';
const WRITERS: Who[] = ['owner', 'admin', 'writer'];

interface Tenant extends ConnectorTenant {
  users: Record<Who, IUser>;
  remote: IMcpServer;
  openapi: IMcpServer;
  stdio: IMcpServer;
  /** A remote server whose workload grant settings carry a path token. */
  grant: IMcpServer;
}

/** Every credential the seeded servers hold: none may reach a reader, in any form. */
const SECRET = {
  remotePassword: 'RMTPASSWORD1',
  remoteToken: 'RMTTOKEN2',
  baseKey: 'BASEKEY3',
  specPassword: 'SPECPASSWORD4',
  arg: 'ARGSECRET5',
  grantPath: 'k3Qz9Vw2Lm8Xt5Rb7Hn4',
  grantServerPath: 'Yb6Nc4Td9Fg2Hj8Ks3Lp',
};
const ALL_SECRETS = Object.values(SECRET);

const REMOTE_URL = `https://user:${SECRET.remotePassword}@mcp.example.test:8443/v1/mcp?token=${SECRET.remoteToken}&mode=sse`;
const BASE_URL = `https://api.example.test/v1?key=${SECRET.baseKey}&region=eu`;
const SPEC = JSON.stringify({
  openapi: '3.0.0',
  info: { title: 'T', version: '1' },
  servers: [{ url: `https://svc:${SECRET.specPassword}@api.example.test/v1` }],
  paths: { '/x': { get: { operationId: 'getX', responses: { 200: { description: 'ok' } } } } },
});
const ARGS = [`--api-key=${SECRET.arg}`, '--port=3000'];
const GRANT_URL = `https://grant.example.test/v1/mcp/${SECRET.grantPath}`;
const GRANT_SETTINGS = {
  authorizationServer: `https://auth.example.test/realm/${SECRET.grantServerPath}`,
  resource: GRANT_URL,
  scope: 'orders.read',
  audTenant: 'acme',
};
const MASKED_GRANT_SETTINGS = {
  authorizationServer: `https://auth.example.test/realm/${LOCATOR_MASK}`,
  resource: `https://grant.example.test/v1/mcp/${LOCATOR_MASK}`,
  scope: 'orders.read',
  audTenant: 'acme',
};
const TYPED_SECRET = 'k3Qz9Vw2Lm8Xt5Rb7Hn4';
const TOOL = { name: 'search', description: 'search', inputSchema: { type: 'object' as const, properties: {} } };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (res: { body: string }) => parseJsonBody<any>(res.body);
const contains = (text: string, secrets: string[] = ALL_SECRETS) => secrets.filter((secret) => text.includes(secret));

describeForEachProvider('MCP locator masking at the dashboard and token routes', (getDb) => {
  let db: DatabaseProvider;
  let app: FastifyInstance;
  let seq = 0;

  const inTenant = <T>(dbName: string, fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  async function build(label: string): Promise<Tenant> {
    const slug = `mcplm-${label}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: `MCP ${label}`, slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    const id = String(row._id);
    const built = await inTenant(dbName, async () => {
      const mk = (name: string, role: 'owner' | 'user', servicePermissions?: Record<string, string>) => db.createUser({
        tenantId: id, email: `${name}@${slug}.example`, name, password: '$2b$10$x', role, licenseId: 'FREE', features: [],
        ...(servicePermissions ? { servicePermissions } : {}),
      } as never) as Promise<IUser>;
      const projectId = String((await db.createProject({ tenantId: id, key: 'pj1', name: 'Project One', createdBy: 'x' }))._id);
      const users: Record<Who, IUser> = {
        owner: await mk('owner', 'owner'),
        admin: await mk('admin', 'user', { mcp: 'admin' }),
        writer: await mk('writer', 'user', { mcp: 'write' }),
        reader: await mk('reader', 'user', { mcp: 'read' }),
      };
      for (const user of Object.values(users)) {
        await db.upsertUserProject({ tenantId: id, userId: String(user._id), projectId, role: 'member' } as never);
      }
      const seed = (key: string, fields: Record<string, unknown>) => db.createMcpServer({
        tenantId: id,
        projectId,
        key,
        name: `Server ${key}`,
        status: 'active',
        upstreamAuth: { type: 'none' },
        exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token' },
        endpointSlug: `slug-${slug}-${key}`.slice(0, 60),
        totalRequests: 0,
        createdBy: 'seed',
        tools: [TOOL],
        ...fields,
      } as never);
      const remote = await seed('remote', { sourceType: 'remote', remoteConfig: { url: REMOTE_URL, transport: 'streamable-http' } });
      const openapi = await seed('openapi', { sourceType: 'openapi', openApiSpec: SPEC, upstreamBaseUrl: BASE_URL });
      const stdio = await seed('stdio', {
        sourceType: 'stdio',
        stdioConfig: { runtime: 'npx', packageName: '@acme/mcp@1.0.0', args: ARGS, executionMode: 'subprocess' },
      });
      const grant = await seed('grant', {
        sourceType: 'remote',
        remoteConfig: { url: GRANT_URL, transport: 'streamable-http' },
        upstreamAuth: { type: 'workload_grant', workloadGrant: { ...GRANT_SETTINGS } },
      });
      return { id, dbName, projectId, users, remote, openapi, stdio, grant };
    });
    // The remote server has a connector secret of its own, typed by an administrator.
    await seedConnectorSecret(db, built, built.remote, TYPED_SECRET);
    return built;
  }

  const sessionHeaders = (t: Tenant, who: Who) => ({
    'x-tenant-db-name': t.dbName,
    'x-tenant-id': t.id,
    'x-tenant-slug': 'mcplm',
    'x-user-id': String(t.users[who]._id),
    'x-user-role': String(t.users[who].role),
    'x-user-email': String(t.users[who].email),
    'x-license-type': 'FREE',
    cookie: `active_project_id=${t.projectId}`,
  });

  /** A token of the person; `scope` caps what the token may do whatever the person may. */
  function bearer(t: Tenant, who: Who, scope: Record<string, string> | null = null): string {
    const tokenId = `tok-${t.dbName}-${who}-${seq++}`;
    hoisted.tokens.set(tokenId, {
      token: tokenId,
      tokenRecord: { _id: tokenId, userId: String(t.users[who]._id), servicePermissions: scope, projectId: t.projectId },
      tenant: { licenseType: 'FREE' },
      tenantId: t.id,
      tenantSlug: 'mcplm',
      tenantDbName: t.dbName,
      projectId: t.projectId,
      user: t.users[who],
    });
    return tokenId;
  }

  const list = (t: Tenant, who: Who) => app.inject({ method: 'GET', url: '/api/mcp', headers: sessionHeaders(t, who) });
  const detail = (t: Tenant, who: Who, server: IMcpServer) => app.inject({
    method: 'GET', url: `/api/mcp/${String(server._id)}`, headers: sessionHeaders(t, who),
  });
  const tokenView = (t: Tenant, who: Who, server: IMcpServer, scope: Record<string, string> | null = null) => app.inject({
    method: 'GET', url: `/api/client/v1/mcp/${server.key}/execute`, headers: { authorization: `Bearer ${bearer(t, who, scope)}` },
  });
  const create = (t: Tenant, who: Who, body: Record<string, unknown>) => app.inject({
    method: 'POST', url: '/api/mcp', headers: sessionHeaders(t, who), payload: { upstreamAuth: { type: 'none' }, ...body },
  });
  const update = (t: Tenant, who: Who, server: IMcpServer, body: Record<string, unknown>) => app.inject({
    method: 'PATCH', url: `/api/mcp/${String(server._id)}`, headers: sessionHeaders(t, who), payload: body,
  });
  const tokenCreate = (t: Tenant, who: Who, body: Record<string, unknown>) => app.inject({
    method: 'POST', url: '/api/client/v1/mcp', headers: { authorization: `Bearer ${bearer(t, who)}` }, payload: { upstreamAuth: { type: 'none' }, ...body },
  });
  const tokenUpdate = (t: Tenant, who: Who, server: IMcpServer, body: Record<string, unknown>) => app.inject({
    method: 'PATCH', url: `/api/client/v1/mcp/${server.key}`, headers: { authorization: `Bearer ${bearer(t, who)}` }, payload: body,
  });

  const stored = (t: Tenant, server: IMcpServer) => inTenant(t.dbName, () => db.findMcpServerById(String(server._id)));
  const rows = (t: Tenant) => inTenant(t.dbName, () => db.listMcpServers({ projectId: t.projectId }));
  const viewOf = (res: { body: string }, key: string) => (json(res).servers as Array<Record<string, any>>).find((s) => s.key === key)!; // eslint-disable-line @typescript-eslint/no-explicit-any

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
    hoisted.remoteDiscover.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
    hoisted.stdioDiscover.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
    hoisted.discoverToolsForServer.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
    resetPrincipalCacheForTests();
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    resetProjectNarrowingCachesForTests();
  });

  // ── the dashboard list ───────────────────────────────────────────────────

  it('list: a reader sees every URL and argument masked, with nothing of any credential in the answer', async () => {
    const t = await build('list-reader');
    const res = await list(t, 'reader');
    expect(res.statusCode, res.body).toBe(200);
    expect(contains(res.body)).toEqual([]);
    expect(viewOf(res, 'remote').remoteConfig).toEqual({
      url: `https://user:${LOCATOR_MASK}@mcp.example.test:8443/v1/mcp?token=${LOCATOR_MASK}&mode=sse`,
      transport: 'streamable-http',
    });
    expect(viewOf(res, 'openapi').upstreamBaseUrl).toBe(`https://api.example.test/v1?key=${LOCATOR_MASK}&region=eu`);
    expect(viewOf(res, 'stdio').stdioConfig.args).toEqual([`--api-key=${LOCATOR_MASK}`, '--port=3000']);
    // The rest of the view is the same: a reader still sees what the server is and does.
    expect(viewOf(res, 'stdio').stdioConfig).toMatchObject({ runtime: 'npx', packageName: '@acme/mcp@1.0.0', executionMode: 'subprocess' });
  });

  it('list: the workspace owner, an MCP administrator and a writer see what is stored', async () => {
    const t = await build('list-writers');
    for (const who of WRITERS) {
      const res = await list(t, who);
      expect(res.statusCode, `${who}: ${res.body}`).toBe(200);
      expect(viewOf(res, 'remote').remoteConfig.url, who).toBe(REMOTE_URL);
      expect(viewOf(res, 'openapi').upstreamBaseUrl, who).toBe(BASE_URL);
      expect(viewOf(res, 'stdio').stdioConfig.args, who).toEqual(ARGS);
    }
  });

  // ── the dashboard detail ─────────────────────────────────────────────────

  it('detail: a reader sees the URL, the base URL, the OpenAPI document and the arguments masked', async () => {
    const t = await build('detail-reader');
    const remote = await detail(t, 'reader', t.remote);
    expect(remote.statusCode, remote.body).toBe(200);
    expect(json(remote).server.remoteConfig.url).toBe(`https://user:${LOCATOR_MASK}@mcp.example.test:8443/v1/mcp?token=${LOCATOR_MASK}&mode=sse`);
    expect(contains(remote.body)).toEqual([]);

    const openapi = await detail(t, 'reader', t.openapi);
    expect(openapi.statusCode, openapi.body).toBe(200);
    const view = json(openapi).server;
    expect(view.upstreamBaseUrl).toBe(`https://api.example.test/v1?key=${LOCATOR_MASK}&region=eu`);
    // The document keeps its shape; the address inside it is masked.
    expect(JSON.parse(view.openApiSpec).servers[0].url).toBe(`https://svc:${LOCATOR_MASK}@api.example.test/v1`);
    expect(JSON.parse(view.openApiSpec).paths['/x'].get.operationId).toBe('getX');
    expect(contains(openapi.body)).toEqual([]);

    const stdio = await detail(t, 'reader', t.stdio);
    expect(stdio.statusCode, stdio.body).toBe(200);
    expect(json(stdio).server.stdioConfig.args).toEqual([`--api-key=${LOCATOR_MASK}`, '--port=3000']);
    expect(contains(stdio.body)).toEqual([]);
  });

  it('detail: the owner, an MCP administrator and a writer see what is stored', async () => {
    const t = await build('detail-writers');
    for (const who of WRITERS) {
      expect(json(await detail(t, who, t.remote)).server.remoteConfig.url, who).toBe(REMOTE_URL);
      const openapi = json(await detail(t, who, t.openapi)).server;
      expect(openapi.upstreamBaseUrl, who).toBe(BASE_URL);
      expect(openapi.openApiSpec, who).toBe(SPEC);
      expect(json(await detail(t, who, t.stdio)).server.stdioConfig.args, who).toEqual(ARGS);
    }
  });

  it('detail: a reader sees that a connector secret is set, not its length and not who set it; a writer sees both', async () => {
    const t = await build('detail-secret');
    const reader = json(await detail(t, 'reader', t.remote)).headerSecret;
    expect(reader).toMatchObject({ set: true, source: 'custom', generation: 1 });
    expect(typeof reader.setAt).toBe('string');
    expect(reader).not.toHaveProperty('length');
    expect(reader).not.toHaveProperty('setBy');
    expect(Object.keys(reader).sort()).toEqual(['generation', 'set', 'setAt', 'source']);

    for (const who of WRITERS) {
      const status = json(await detail(t, who, t.remote)).headerSecret;
      expect(status, who).toMatchObject({ set: true, source: 'custom', generation: 1, length: TYPED_SECRET.length, setBy: 'seed-admin' });
    }
    // A server without a secret says so to everyone, the same way.
    expect(json(await detail(t, 'reader', t.stdio)).headerSecret).toEqual({ set: false });
    expect(json(await detail(t, 'writer', t.stdio)).headerSecret).toEqual({ set: false });
  });

  // ── where a workload grant is exchanged ──────────────────────────────────

  it('workload grant: a reader sees the authorization server and the resource masked on the list and the detail, the other settings as they are', async () => {
    const t = await build('grant-reader');
    const detailRes = await detail(t, 'reader', t.grant);
    expect(detailRes.statusCode, detailRes.body).toBe(200);
    const view = json(detailRes).server;
    expect(view.upstreamAuth).toEqual({ type: 'workload_grant', workloadGrant: MASKED_GRANT_SETTINGS });
    expect(view.remoteConfig.url).toBe(`https://grant.example.test/v1/mcp/${LOCATOR_MASK}`);
    expect(contains(detailRes.body)).toEqual([]);

    const listRes = await list(t, 'reader');
    expect(listRes.statusCode, listRes.body).toBe(200);
    expect(viewOf(listRes, 'grant').upstreamAuth).toEqual({ type: 'workload_grant', workloadGrant: MASKED_GRANT_SETTINGS });
    expect(contains(listRes.body)).toEqual([]);
  });

  it('workload grant: the owner, an MCP administrator and a writer see the settings as stored, on the list and the detail', async () => {
    const t = await build('grant-writers');
    for (const who of WRITERS) {
      expect(json(await detail(t, who, t.grant)).server.upstreamAuth, who).toEqual({ type: 'workload_grant', workloadGrant: GRANT_SETTINGS });
      expect(viewOf(await list(t, who), 'grant').upstreamAuth, who).toEqual({ type: 'workload_grant', workloadGrant: GRANT_SETTINGS });
    }
  });

  it('workload grant: a clean authorization server and resource are shown to a reader exactly as stored, and a grant with none says so', async () => {
    const t = await build('grant-clean');
    const clean = { authorizationServer: 'https://auth.example.test/', resource: 'https://grant.example.test/v1/mcp', scope: 'a b' };
    await inTenant(t.dbName, () => db.updateMcpServer(String(t.grant._id), { upstreamAuth: { type: 'workload_grant', workloadGrant: clean } } as never));
    expect(json(await detail(t, 'reader', t.grant)).server.upstreamAuth).toEqual({ type: 'workload_grant', workloadGrant: clean });
    await inTenant(t.dbName, () => db.updateMcpServer(String(t.grant._id), { upstreamAuth: { type: 'workload_grant' } } as never));
    expect(json(await detail(t, 'reader', t.grant)).server.upstreamAuth).toEqual({ type: 'workload_grant' });
  });

  // ── the token surface ────────────────────────────────────────────────────

  it('workload grant, token: a token whose owner may only read sees the settings masked; one that may write sees them as stored', async () => {
    const t = await build('grant-token');
    const reader = await tokenView(t, 'reader', t.grant);
    expect(reader.statusCode, reader.body).toBe(200);
    expect(json(reader).server.upstreamAuth).toEqual({ type: 'workload_grant', workloadGrant: MASKED_GRANT_SETTINGS });
    expect(contains(reader.body)).toEqual([]);
    const capped = await tokenView(t, 'owner', t.grant, { mcp: 'read' });
    expect(json(capped).server.upstreamAuth).toEqual({ type: 'workload_grant', workloadGrant: MASKED_GRANT_SETTINGS });
    for (const who of WRITERS) {
      expect(json(await tokenView(t, who, t.grant)).server.upstreamAuth, who).toEqual({ type: 'workload_grant', workloadGrant: GRANT_SETTINGS });
    }
  });

  it('token: a token whose owner may only read sees the locators masked; a writer, an administrator and the owner see what is stored', async () => {
    const t = await build('token-view');
    const reader = await tokenView(t, 'reader', t.remote);
    expect(reader.statusCode, reader.body).toBe(200);
    expect(json(reader).server.remoteConfig.url).toBe(`https://user:${LOCATOR_MASK}@mcp.example.test:8443/v1/mcp?token=${LOCATOR_MASK}&mode=sse`);
    expect(contains(reader.body)).toEqual([]);
    expect(json(await tokenView(t, 'reader', t.stdio)).server.stdioConfig.args).toEqual([`--api-key=${LOCATOR_MASK}`, '--port=3000']);
    expect(json(await tokenView(t, 'reader', t.openapi)).server.upstreamBaseUrl).toBe(`https://api.example.test/v1?key=${LOCATOR_MASK}&region=eu`);

    for (const who of WRITERS) {
      const res = await tokenView(t, who, t.remote);
      expect(res.statusCode, `${who}: ${res.body}`).toBe(200);
      expect(json(res).server.remoteConfig.url, who).toBe(REMOTE_URL);
      expect(json(await tokenView(t, who, t.stdio)).server.stdioConfig.args, who).toEqual(ARGS);
      expect(json(await tokenView(t, who, t.openapi)).server.upstreamBaseUrl, who).toBe(BASE_URL);
    }
  });

  it('token: the token\'s own scope caps it: a write-level owner\'s read-only token sees the locators masked', async () => {
    const t = await build('token-scope');
    const capped = await tokenView(t, 'writer', t.remote, { mcp: 'read' });
    expect(capped.statusCode, capped.body).toBe(200);
    expect(contains(capped.body)).toEqual([]);
    expect(json(capped).server.remoteConfig.url).toContain(LOCATOR_MASK);
    const owner = await tokenView(t, 'owner', t.remote, { mcp: 'read' });
    expect(contains(owner.body)).toEqual([]);
    // The same people with an unrestricted token see what is stored.
    expect(json(await tokenView(t, 'writer', t.remote)).server.remoteConfig.url).toBe(REMOTE_URL);
  });

  // ── the answers of the write routes ──────────────────────────────────────

  it('create: the answer shows what the caller just wrote, as stored, on both surfaces', async () => {
    const t = await build('create');
    const url = `https://mcp.example.test/new?token=${SECRET.remoteToken}`;
    const dash = await create(t, 'writer', { name: 'dash-made', sourceType: 'remote', remoteConfig: { url } });
    expect(dash.statusCode, dash.body).toBe(201);
    expect(json(dash).server.remoteConfig.url).toBe(url);
    const tok = await tokenCreate(t, 'writer', { name: 'token-made', sourceType: 'remote', remoteConfig: { url } });
    expect(tok.statusCode, tok.body).toBe(201);
    expect(json(tok).server.remoteConfig.url).toBe(url);
    expect((await rows(t)).filter((row) => row.remoteConfig?.url === url)).toHaveLength(2);
  });

  it('update: the answer shows what is stored, and a writer\'s own full values go back and forth unchanged', async () => {
    const t = await build('update');
    const url = `https://mcp.example.test/moved?token=${SECRET.remoteToken}`;
    const moved = await update(t, 'writer', t.remote, { remoteConfig: { url, transport: 'sse' } });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(json(moved).server.remoteConfig).toEqual({ url, transport: 'sse' });
    expect((await stored(t, t.remote))?.remoteConfig?.url).toBe(url);

    // The detail a writer reads is what the edit form sends back (the environment stays masked, as before).
    const view = json(await detail(t, 'admin', t.stdio)).server;
    expect(view.stdioConfig.args).toEqual(ARGS);
    const sent = await update(t, 'admin', t.stdio, { stdioConfig: { ...view.stdioConfig, args: ['--api-key=ROTATED6', '--port=3001'] } });
    expect(sent.statusCode, sent.body).toBe(200);
    expect(json(sent).server.stdioConfig.args).toEqual(['--api-key=ROTATED6', '--port=3001']);
    expect((await stored(t, t.stdio))?.stdioConfig?.args).toEqual(['--api-key=ROTATED6', '--port=3001']);

    const viaToken = await tokenUpdate(t, 'writer', t.remote, { remoteConfig: { url: REMOTE_URL, transport: 'streamable-http' } });
    expect(viaToken.statusCode, viaToken.body).toBe(200);
    expect(json(viaToken).server.remoteConfig.url).toBe(REMOTE_URL);
  });

  // ── a masked value is not accepted back ──────────────────────────────────

  it('update: what a reader was shown is refused when it is sent back as the value, the field is named and nothing is stored', async () => {
    const t = await build('refuse');
    const seen = await detail(t, 'reader', t.remote);
    const maskedRemote = json(seen).server.remoteConfig;
    const maskedBase = json(await detail(t, 'reader', t.openapi)).server;
    const maskedArgs = json(await detail(t, 'reader', t.stdio)).server.stdioConfig;

    const attempts: Array<[string, IMcpServer, Record<string, unknown>, string]> = [
      ['remote url', t.remote, { remoteConfig: maskedRemote }, 'remoteConfig.url'],
      ['base url', t.openapi, { upstreamBaseUrl: maskedBase.upstreamBaseUrl }, 'upstreamBaseUrl'],
      ['openapi document', t.openapi, { openApiSpec: maskedBase.openApiSpec }, 'openApiSpec'],
      ['launch arguments', t.stdio, { stdioConfig: maskedArgs }, 'stdioConfig.args'],
    ];
    for (const who of WRITERS) {
      for (const [label, server, body, field] of attempts) {
        const before = await stored(t, server);
        const res = await update(t, who, server, body);
        expect(res.statusCode, `${who} ${label}: ${res.body}`).toBe(400);
        expect(json(res), `${who} ${label}`).toMatchObject({ code: 'masked_locator', field });
        expect(json(res).error).toContain('mask placeholder');
        expect(await stored(t, server), `${who} ${label}`).toEqual(before);
      }
    }
    const before = await stored(t, t.remote);
    // The same through the token surface.
    for (const [label, server, body, field] of attempts) {
      const res = await tokenUpdate(t, 'writer', server, body);
      expect(res.statusCode, `token ${label}: ${res.body}`).toBe(400);
      expect(json(res), `token ${label}`).toMatchObject({ code: 'masked_locator', field });
    }
    expect(await stored(t, t.remote)).toEqual(before);
    expect(hoisted.remoteDiscover).not.toHaveBeenCalled();
    expect(hoisted.stdioDiscover).not.toHaveBeenCalled();
  });

  it('update: a placeholder hidden in one argument of the list, or one part of an address, is found', async () => {
    const t = await build('refuse-parts');
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ stdioConfig: { runtime: 'npx', packageName: '@acme/mcp@1.0.0', args: ['--port=3000', `--token=${LOCATOR_MASK}`] } }, 'stdioConfig.args'],
      [{ remoteConfig: { url: `https://mcp.example.test/v1?token=${LOCATOR_MASK}` } }, 'remoteConfig.url'],
      [{ upstreamBaseUrl: `https://u:${LOCATOR_MASK}@api.example.test/v1` }, 'upstreamBaseUrl'],
    ];
    for (const [body, field] of cases) {
      const res = await update(t, 'admin', t.remote, body);
      expect(res.statusCode, res.body).toBe(400);
      expect(json(res)).toMatchObject({ code: 'masked_locator', field });
    }
  });

  it('update: an environment that stays masked is not a masked locator: the edit form\'s own round trip is accepted', async () => {
    const t = await build('env-mask');
    const res = await update(t, 'admin', t.stdio, {
      stdioConfig: { runtime: 'npx', packageName: '@acme/mcp@1.0.0', args: ARGS, env: { API_TOKEN: MCP_SECRET_MASK }, executionMode: 'subprocess' },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(json(res).server.stdioConfig.args).toEqual(ARGS);
    expect((await stored(t, t.stdio))?.stdioConfig?.args).toEqual(ARGS);
  });

  it('create: a masked address or argument list is refused on both surfaces and nothing is created', async () => {
    const t = await build('refuse-create');
    const bodies: Array<[Record<string, unknown>, string]> = [
      [{ name: 'a', sourceType: 'remote', remoteConfig: { url: `https://mcp.example.test/v1?token=${LOCATOR_MASK}` } }, 'remoteConfig.url'],
      [{ name: 'b', sourceType: 'stdio', stdioConfig: { runtime: 'npx', packageName: '@acme/mcp@1.0.0', args: [`--api-key=${LOCATOR_MASK}`] } }, 'stdioConfig.args'],
      [{ name: 'c', sourceType: 'openapi', openApiSpec: JSON.stringify({ openapi: '3.0.0', servers: [{ url: `https://x:${LOCATOR_MASK}@api.example.test` }], paths: {} }) }, 'openApiSpec'],
    ];
    const before = (await rows(t)).length;
    for (const [body, field] of bodies) {
      const dash = await create(t, 'admin', body);
      expect(dash.statusCode, dash.body).toBe(400);
      expect(json(dash)).toMatchObject({ code: 'masked_locator', field });
      const tok = await tokenCreate(t, 'admin', body);
      expect(tok.statusCode, tok.body).toBe(400);
      expect(json(tok)).toMatchObject({ code: 'masked_locator', field });
    }
    expect(await rows(t)).toHaveLength(before);
  });

  // ── an engine that cannot decide ─────────────────────────────────────────

  it('a read answers 503 and shows nothing in full when the engine cannot decide whether the caller may write; once it can, the same read goes through', async () => {
    const t = await build('down');
    await customPolicyInForce(t);
    hoisted.engineDown.actions = new Set(['mcp.write']);
    for (const who of ['reader', 'writer'] as Who[]) {
      for (const res of [await list(t, who), await detail(t, who, t.remote), await tokenView(t, who, t.remote)]) {
        expect(res.statusCode, `${who}: ${res.body}`).toBe(503);
        expect(res.body).toContain('authorization_unavailable');
        expect(contains(res.body, [...ALL_SECRETS, REMOTE_URL])).toEqual([]);
      }
    }
    hoisted.engineDown.actions = new Set();
    resetPrincipalCacheForTests();
    expect(json(await detail(t, 'writer', t.remote)).server.remoteConfig.url).toBe(REMOTE_URL);
    expect(contains((await detail(t, 'reader', t.remote)).body)).toEqual([]);
  });

  it('with a custom rule in force the answer is still decided by the engine: a rule that denies write to a writer masks what it shows', async () => {
    const t = await build('deny-rule');
    const compiled = await compileSpec({
      effect: 'forbid', principals: { users: [String(t.users.writer._id)] }, actions: ['mcp.write'], resources: { services: ['mcp'] },
    });
    expect(compiled.errors).toEqual([]);
    await createPolicy(t.dbName, { policyId: 'no-write', name: 'no-write', cedar: compiled.cedar, spec: compiled.spec }, 'tester');
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    resetPrincipalCacheForTests();
    const res = await detail(t, 'writer', t.remote);
    expect(res.statusCode, res.body).toBe(200);
    expect(contains(res.body)).toEqual([]);
    expect(json(res).headerSecret).not.toHaveProperty('length');
    // Someone the rule does not name still sees what is stored.
    expect(json(await detail(t, 'admin', t.remote)).server.remoteConfig.url).toBe(REMOTE_URL);
  });
});
