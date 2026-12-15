/**
 * An MCP server's stored credentials stay with their destination, at the live PATCH routes (dashboard and client
 * API) with the real gates and the real policy engine, on SQLite and MongoDB:
 * - a caller with write but not admin access to MCP who moves the server while it keeps a stored credential is
 *   refused (403 `mcp_admin_required`): nothing is saved and nothing is discovered at the new address;
 * - an MCP admin moves it;
 * - when the engine cannot decide the MCP admin question, the answer is the gate's 503 (`authorization_unavailable`,
 *   decision id, Retry-After), not a 500.
 * Discovery is stubbed: nothing opens a socket.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  tokens: new Map<string, unknown>(),
  engineDown: { value: false },
  remoteDiscover: vi.fn(),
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

// The engine is real; `engineDown` makes it fail to decide the MCP admin question only (the route gates ask write).
vi.mock('@/lib/iam/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/iam/engine')>();
  return {
    ...actual,
    authorize: (input: Parameters<typeof actual.authorize>[0]) => (hoisted.engineDown.value && String(input.action) === 'mcp.admin'
      ? Promise.resolve({ allowed: false, reasons: [], errors: ['the engine is down'], obligations: {}, durationUs: 0, failed: true } as unknown as Awaited<ReturnType<typeof actual.authorize>>)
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
import { sealAuthConfig } from '@/lib/services/mcp/secretVault';
import { clientMcpApiPlugin } from '@/server/api/plugins/client-mcp';
import { mcpApiPlugin } from '@/server/api/plugins/mcp';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import { describeForEachProvider } from '../integration/db-parity.helper';

type Who = 'owner' | 'member';

interface Tenant {
  dbName: string;
  id: string;
  pj1: string;
  users: Record<Who, IUser>;
}

const STORED_URL = 'https://mcp.example.com/mcp';
const OTHER_URL = 'https://other.example.net/mcp';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (res: { body: string }) => parseJsonBody<any>(res.body);

describeForEachProvider('stored MCP credentials at the PATCH routes', (getDb) => {
  let db: DatabaseProvider;
  let app: FastifyInstance;
  let seq = 0;

  const inTenant = <T>(dbName: string, fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  async function build(label: string): Promise<Tenant> {
    const slug = `mcpss-${label}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: `MCP ${label}`, slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    const id = String(row._id);
    return inTenant(dbName, async () => {
      const mk = (name: string, role: 'owner' | 'user', servicePermissions?: Record<string, string>) => db.createUser({
        tenantId: id, email: `${name}@${slug}.example`, name, password: '$2b$10$x', role, licenseId: 'FREE', features: [],
        ...(servicePermissions ? { servicePermissions } : {}),
      } as never);
      const pj1 = String((await db.createProject({ tenantId: id, key: 'pj1', name: 'Project One', createdBy: 'x' }))._id);
      const users: Record<Who, IUser> = {
        owner: await mk('owner', 'owner'),
        member: await mk('member', 'user', { mcp: 'write' }),
      };
      for (const user of Object.values(users)) {
        await db.upsertUserProject({ tenantId: id, userId: String(user._id), projectId: pj1, role: 'member' } as never);
      }
      return { dbName, id, pj1, users };
    });
  }

  const server = (t: Tenant, key: string) => inTenant(t.dbName, () => db.createMcpServer({
    tenantId: t.id,
    projectId: t.pj1,
    key,
    name: key,
    sourceType: 'remote',
    remoteConfig: { url: STORED_URL, transport: 'streamable-http' },
    upstreamAuth: sealAuthConfig({ type: 'token', token: 'stored-token' }),
    exposure: { protocols: ['streamable-http'], accessMode: 'token' },
    status: 'active',
    endpointSlug: `slug-${key}-${seq++}`,
    totalRequests: 0,
    createdBy: 'x',
    tools: [{ name: 'search', description: 'search', inputSchema: { type: 'object', properties: {} } }],
  } as never) as Promise<IMcpServer>);

  const storedUrl = async (t: Tenant, created: IMcpServer) =>
    (await inTenant(t.dbName, () => db.findMcpServerById(String(created._id))))?.remoteConfig?.url;

  const sessionHeaders = (t: Tenant, who: Who) => ({
    'x-tenant-db-name': t.dbName,
    'x-tenant-id': t.id,
    'x-tenant-slug': 'mcpss',
    'x-user-id': String(t.users[who]._id),
    'x-user-role': String(t.users[who].role),
    'x-user-email': String(t.users[who].email),
    'x-license-type': 'FREE',
    cookie: `active_project_id=${t.pj1}`,
  });

  function token(t: Tenant, who: Who): string {
    const tokenId = `tok-${t.dbName}-${who}-${seq++}`;
    hoisted.tokens.set(tokenId, {
      token: tokenId,
      tokenRecord: { _id: tokenId, userId: String(t.users[who]._id), servicePermissions: null, projectId: t.pj1 },
      tenant: { licenseType: 'FREE' },
      tenantId: t.id,
      tenantSlug: 'mcpss',
      tenantDbName: t.dbName,
      projectId: t.pj1,
      user: t.users[who],
    });
    return tokenId;
  }

  const move = { remoteConfig: { url: OTHER_URL, transport: 'streamable-http' } };
  const patchAsUser = (t: Tenant, who: Who, created: IMcpServer) =>
    app.inject({ method: 'PATCH', url: `/api/mcp/${String(created._id)}`, headers: sessionHeaders(t, who), payload: move });
  const patchViaToken = (t: Tenant, who: Who, created: IMcpServer) =>
    app.inject({ method: 'PATCH', url: `/api/client/v1/mcp/${created.key}`, headers: { authorization: `Bearer ${token(t, who)}` }, payload: move });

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
  });

  beforeEach(() => {
    hoisted.engineDown.value = false;
    hoisted.remoteDiscover.mockReset();
    hoisted.remoteDiscover.mockResolvedValue({ tools: [{ name: 'search', description: 'search', inputSchema: { type: 'object', properties: {} } }], instructions: undefined });
    resetPrincipalCacheForTests();
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    resetProjectNarrowingCachesForTests();
  });

  it('write access to MCP without admin cannot move a server that keeps its stored credential; nothing is saved or discovered', async () => {
    const t = await build('member');
    for (const [label, send] of [['session', patchAsUser], ['token', patchViaToken]] as const) {
      const created = await server(t, `member-${label}`);
      const res = await send(t, 'member', created);
      expect(res.statusCode, `${label}: ${res.body}`).toBe(403);
      expect(json(res).code).toBe('mcp_admin_required');
      expect(await storedUrl(t, created)).toBe(STORED_URL);
    }
    expect(hoisted.remoteDiscover).not.toHaveBeenCalled();
  });

  it('an MCP admin moves it', async () => {
    const t = await build('admin');
    for (const [label, send] of [['session', patchAsUser], ['token', patchViaToken]] as const) {
      const created = await server(t, `admin-${label}`);
      const res = await send(t, 'owner', created);
      expect(res.statusCode, `${label}: ${res.body}`).toBe(200);
      expect(await storedUrl(t, created)).toBe(OTHER_URL);
    }
  });

  it('an engine that cannot decide the MCP admin question answers 503 as the gate does, and nothing is saved', async () => {
    const t = await build('down');
    // A custom rule in force (naming somebody else), so the engine is asked.
    const compiled = await compileSpec({
      effect: 'forbid', principals: { users: [String(t.users.member._id)] }, actions: ['webhooks.admin'], resources: { services: ['webhooks'] },
    });
    expect(compiled.errors).toEqual([]);
    await createPolicy(t.dbName, { policyId: 'unrelated', name: 'unrelated', cedar: compiled.cedar, spec: compiled.spec }, 'tester');
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    hoisted.engineDown.value = true;

    for (const [label, send] of [['session', patchAsUser], ['token', patchViaToken]] as const) {
      const created = await server(t, `down-${label}`);
      const res = await send(t, 'owner', created);
      expect(res.statusCode, `${label}: ${res.body}`).toBe(503);
      expect(res.body).toContain('authorization_unavailable');
      expect(res.headers['retry-after'], label).toBeDefined();
      expect(await storedUrl(t, created)).toBe(STORED_URL);
    }
    expect(hoisted.remoteDiscover).not.toHaveBeenCalled();
  });
});
