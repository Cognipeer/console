/**
 * What the MCP server page is told about the guardrail that checks the server's calls (`guardrailStatus` of
 * `GET /api/mcp/:id`), with the REAL routes, the real guardrail lookup and real rows on SQLite and MongoDB.
 *
 * The cause this guards: the guardrail list a screen loads (`GET /api/guardrails`) is the project's own, so it never holds
 * a tenant-wide guardrail such as the default result check a new server is bound to, although the guardrail exists and
 * checks the calls. The page used to read that list and call the binding "missing". The server's own lookup (project
 * first, then tenant-wide, like the hook and the monitor) is the truth:
 *  - the tenant-wide default result check is not in the project's list but resolves for the server's page;
 *  - a guardrail of the server's own project resolves; a key nothing holds, or only another project holds, does not;
 *  - a server with no guardrail is not bound; a reader gets the same status as a writer.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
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

import type { FastifyInstance } from 'fastify';
import type { DatabaseProvider, IMcpServer, IUser } from '@/lib/database';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetProjectNarrowingCachesForTests } from '@/lib/iam/projectNarrowing';
import { DEFAULT_MCP_RESULT_CHECK_KEY, ensureDefaultResultCheck } from '@/lib/services/mcp/defaultResultCheck';
import { guardrailsApiPlugin } from '@/server/api/plugins/guardrails';
import { mcpApiPlugin } from '@/server/api/plugins/mcp';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import { describeForEachProvider } from '../integration/db-parity.helper';

interface Tenant {
  id: string;
  dbName: string;
  projectId: string;
  otherProjectId: string;
  owner: IUser;
  reader: IUser;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (res: { body: string }) => parseJsonBody<any>(res.body);

describeForEachProvider('the guardrail status the MCP server page reads', (getDb) => {
  let db: DatabaseProvider;
  let app: FastifyInstance;
  let seq = 0;

  const inTenant = <T>(dbName: string, fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  async function build(label: string): Promise<Tenant> {
    const slug = `p15gs-${label}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: `P15 ${label}`, slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    const id = String(row._id);
    return inTenant(dbName, async () => {
      const mk = (name: string, role: 'owner' | 'user', servicePermissions?: Record<string, string>) => db.createUser({
        tenantId: id, email: `${name}@${slug}.example`, name, password: '$2b$10$x', role, licenseId: 'FREE', features: [],
        ...(servicePermissions ? { servicePermissions } : {}),
      } as never) as Promise<IUser>;
      const projectId = String((await db.createProject({ tenantId: id, key: 'pj1', name: 'Project One', createdBy: 'x' }))._id);
      const otherProjectId = String((await db.createProject({ tenantId: id, key: 'pj2', name: 'Project Two', createdBy: 'x' }))._id);
      const owner = await mk('owner', 'owner');
      const reader = await mk('reader', 'user', { mcp: 'read', guardrails: 'read' });
      for (const user of [owner, reader]) {
        await db.upsertUserProject({ tenantId: id, userId: String(user._id), projectId, role: 'member' } as never);
      }
      return { id, dbName, projectId, otherProjectId, owner, reader };
    });
  }

  const headers = (t: Tenant, who: 'owner' | 'reader') => ({
    'x-tenant-db-name': t.dbName,
    'x-tenant-id': t.id,
    'x-tenant-slug': 'p15gs',
    'x-user-id': String(t[who]._id),
    'x-user-role': String(t[who].role),
    'x-user-email': String(t[who].email),
    'x-license-type': 'FREE',
    cookie: `active_project_id=${t.projectId}`,
  });

  async function server(t: Tenant, key: string, guardrail: Record<string, unknown>): Promise<IMcpServer> {
    return inTenant(t.dbName, () => db.createMcpServer({
      tenantId: t.id,
      projectId: t.projectId,
      key,
      name: `Server ${key}`,
      sourceType: 'openapi',
      tools: [],
      upstreamAuth: { type: 'none' },
      status: 'active',
      exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token' },
      endpointSlug: `slug-${key}-${seq++}-${Math.random().toString(36).slice(2, 7)}`,
      createdBy: 'seed',
      guardrail,
    } as never));
  }

  /** A guardrail row of a project, or tenant-wide when `projectId` is undefined. */
  function guardrail(t: Tenant, key: string, projectId: string | undefined) {
    return inTenant(t.dbName, () => db.createGuardrail({
      tenantId: t.id,
      projectId,
      key,
      name: `Guardrail ${key}`,
      type: 'preset',
      target: 'output',
      action: 'flag',
      enabled: true,
      createdBy: 'seed',
    }));
  }

  const detail = (t: Tenant, who: 'owner' | 'reader', s: IMcpServer) => app.inject({
    method: 'GET', url: `/api/mcp/${String(s._id)}`, headers: headers(t, who),
  });
  const statusOf = async (t: Tenant, s: IMcpServer, who: 'owner' | 'reader' = 'owner') => {
    const res = await detail(t, who, s);
    expect(res.statusCode, res.body).toBe(200);
    return json(res).guardrailStatus;
  };
  const listedKeys = async (t: Tenant, who: 'owner' | 'reader' = 'owner'): Promise<string[]> => {
    const res = await app.inject({ method: 'GET', url: '/api/guardrails', headers: headers(t, who) });
    expect(res.statusCode, res.body).toBe(200);
    return (json(res).guardrails as Array<{ key: string }>).map((g) => g.key);
  };

  const DEFAULT_BINDING = { mode: 'monitor', guardrailKey: DEFAULT_MCP_RESULT_CHECK_KEY };

  beforeAll(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    app = await createFastifyApiTestApp(async (instance) => {
      await instance.register(mcpApiPlugin);
      await instance.register(guardrailsApiPlugin);
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  beforeEach(() => {
    resetPrincipalCacheForTests();
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    resetProjectNarrowingCachesForTests();
  });

  it('the tenant-wide default result check is not in the project\'s guardrail list, yet it resolves for the server page', async () => {
    const t = await build('default-exists');
    // The real preparation a new server runs: one tenant-wide row, in monitor mode.
    expect(await ensureDefaultResultCheck(t.dbName, t.id)).toEqual(DEFAULT_BINDING);
    const bound = await server(t, 'bound-default', DEFAULT_BINDING);

    // The cause: the picker's list is project-scoped and does not hold the tenant-wide row ...
    expect(await listedKeys(t)).not.toContain(DEFAULT_MCP_RESULT_CHECK_KEY);
    // ... and the server's own lookup finds it.
    expect(await statusOf(t, bound)).toEqual({ bound: true, mode: 'monitor', key: DEFAULT_MCP_RESULT_CHECK_KEY, resolved: true });
  });

  it('a default result check that is gone does not resolve: this is the case "Guardrail missing" is for', async () => {
    const t = await build('default-gone');
    const bound = await server(t, 'bound-default', DEFAULT_BINDING);
    expect(await statusOf(t, bound)).toEqual({ bound: true, mode: 'monitor', key: DEFAULT_MCP_RESULT_CHECK_KEY, resolved: false });
  });

  it('a guardrail of the server\'s own project resolves and is in the list; a key nothing holds does not resolve', async () => {
    const t = await build('own');
    await guardrail(t, 'mine', t.projectId);
    const mine = await server(t, 'with-mine', { mode: 'enforce', guardrailKey: 'mine' });
    const stale = await server(t, 'with-stale', { mode: 'enforce', guardrailKey: 'deleted-long-ago' });
    expect(await listedKeys(t)).toContain('mine');
    expect(await statusOf(t, mine)).toEqual({ bound: true, mode: 'enforce', key: 'mine', resolved: true });
    expect(await statusOf(t, stale)).toEqual({ bound: true, mode: 'enforce', key: 'deleted-long-ago', resolved: false });
  });

  it('a guardrail that only ANOTHER project holds does not resolve for this server', async () => {
    const t = await build('other-project');
    await guardrail(t, 'elsewhere', t.otherProjectId);
    const s = await server(t, 'with-elsewhere', { mode: 'enforce', guardrailKey: 'elsewhere' });
    expect(await statusOf(t, s)).toEqual({ bound: true, mode: 'enforce', key: 'elsewhere', resolved: false });
  });

  it('a server with no guardrail is not bound', async () => {
    const t = await build('unbound');
    const s = await server(t, 'plain', { mode: 'off' });
    expect(await statusOf(t, s)).toEqual({ bound: false, mode: 'off', resolved: false });
  });

  it('a reader gets the same status as the owner', async () => {
    const t = await build('reader');
    await ensureDefaultResultCheck(t.dbName, t.id);
    const bound = await server(t, 'bound-default', DEFAULT_BINDING);
    const expected = { bound: true, mode: 'monitor', key: DEFAULT_MCP_RESULT_CHECK_KEY, resolved: true };
    expect(await statusOf(t, bound, 'reader')).toEqual(expected);
    expect(await statusOf(t, bound, 'owner')).toEqual(expected);
  });
});
