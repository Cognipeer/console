/**
 * Header authentication of an MCP server, as it is saved and shown at the live routes: the dashboard
 * (`/api/mcp`, session) and the client API (`/api/client/v1/mcp`, API token), real gates, real policy engine,
 * SQLite and MongoDB. Discovery is stubbed: nothing opens a socket.
 *
 * - create and update take `exposure.headerAuth`; a name that cannot be used, or a malformed value, is a 400 that
 *   names the problem, and nothing is created, discovered or changed;
 * - an `exposure` body that says nothing about it (an older client) keeps the stored setting; `null` clears it;
 * - the views show the flag and the name, never a token, and nothing about a server that never had it;
 * - who may change it is the same `mcp` write that edits the server: allowed with write, refused with read only.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  tokens: new Map<string, unknown>(),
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

import type { FastifyInstance } from 'fastify';
import type { DatabaseProvider, IMcpServer, IUser } from '@/lib/database';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetProjectNarrowingCachesForTests } from '@/lib/iam/projectNarrowing';
import { clientMcpApiPlugin } from '@/server/api/plugins/client-mcp';
import { mcpApiPlugin } from '@/server/api/plugins/mcp';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import { describeForEachProvider } from '../integration/db-parity.helper';

type Who = 'owner' | 'member' | 'viewer';
type Channel = 'session' | 'token';

interface Tenant {
  dbName: string;
  id: string;
  pj1: string;
  users: Record<Who, IUser>;
}

const REMOTE = { url: 'https://mcp.example.com/mcp', transport: 'streamable-http' };
const BASE_EXPOSURE = { protocols: ['streamable-http'], accessMode: 'token' };
const AUTH = (headerName = 'X-API-Key') => ({ enabled: true, headerName });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (res: { body: string }) => parseJsonBody<any>(res.body);

describeForEachProvider('MCP header authentication at the create and update routes', (getDb) => {
  let db: DatabaseProvider;
  let app: FastifyInstance;
  let seq = 0;

  const inTenant = <T>(dbName: string, fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  async function build(label: string): Promise<Tenant> {
    const slug = `mcpha-${label}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 6)}`;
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
        viewer: await mk('viewer', 'user', { mcp: 'read' }),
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
    'x-tenant-slug': 'mcpha',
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
      tenantSlug: 'mcpha',
      tenantDbName: t.dbName,
      projectId: t.pj1,
      user: t.users[who],
    });
    return tokenId;
  }

  /** The create / update / read calls of both surfaces. A server is named by its id (session) or its key (token). */
  const create = (channel: Channel, t: Tenant, who: Who, name: string, exposure?: unknown) => app.inject({
    method: 'POST',
    url: channel === 'session' ? '/api/mcp' : '/api/client/v1/mcp',
    headers: channel === 'session' ? sessionHeaders(t, who) : { authorization: `Bearer ${token(t, who)}` },
    payload: { name, sourceType: 'remote', remoteConfig: REMOTE, upstreamAuth: { type: 'none' }, ...(exposure !== undefined ? { exposure } : {}) },
  });
  const update = (channel: Channel, t: Tenant, who: Who, server: { id: string; key: string }, body: Record<string, unknown>) => app.inject({
    method: 'PATCH',
    url: channel === 'session' ? `/api/mcp/${server.id}` : `/api/client/v1/mcp/${server.key}`,
    headers: channel === 'session' ? sessionHeaders(t, who) : { authorization: `Bearer ${token(t, who)}` },
    payload: body,
  });
  const read = (channel: Channel, t: Tenant, who: Who, server: { id: string; key: string }) => app.inject({
    method: 'GET',
    url: channel === 'session' ? `/api/mcp/${server.id}` : `/api/client/v1/mcp/${server.key}/execute`,
    headers: channel === 'session' ? sessionHeaders(t, who) : { authorization: `Bearer ${token(t, who)}` },
  });

  const storedExposure = async (t: Tenant, server: { id: string }) =>
    (await inTenant(t.dbName, () => db.findMcpServerById(server.id)))?.exposure as unknown as Record<string, unknown>;

  /** A server created with the given exposure, as the view returns it. */
  async function created(channel: Channel, t: Tenant, name: string, exposure?: unknown): Promise<{ id: string; key: string; exposure: Record<string, unknown> }> {
    const res = await create(channel, t, 'owner', name, exposure);
    expect(res.statusCode, `${channel} create: ${res.body}`).toBe(201);
    return json(res).server;
  }

  const serverName = (label: string) => `HA ${label} ${seq++}`;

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
    // The audit rows are written without waiting: let the last ones land before the database goes.
    await new Promise((resolve) => setTimeout(resolve, 100));
    await app?.close();
  });

  beforeEach(() => {
    hoisted.remoteDiscover.mockReset();
    hoisted.remoteDiscover.mockResolvedValue({
      tools: [{ name: 'search', description: 'search', inputSchema: { type: 'object', properties: {} } }],
      instructions: undefined,
    });
    resetPrincipalCacheForTests();
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    resetProjectNarrowingCachesForTests();
  });

  for (const channel of ['session', 'token'] as const) {
    describeChannel(channel);
  }

  function describeChannel(channel: Channel) {
    const label = (text: string) => `${channel}: ${text}`;

    it(label('create without the setting leaves it off, and the view says nothing about it'), async () => {
      const t = await build('off');
      const server = await created(channel, t, serverName('plain'), BASE_EXPOSURE);
      expect(server.exposure).toEqual(BASE_EXPOSURE);
      expect(Object.keys(server.exposure)).not.toContain('headerAuth');
      // A body with no exposure at all: the default exposure, still nothing about it.
      const bare = await created(channel, t, serverName('bare'));
      expect(bare.exposure).toEqual({ protocols: ['streamable-http', 'sse'], accessMode: 'token' });
      const raw = await storedExposure(t, server);
      expect(Object.keys(raw)).toEqual(['protocols', 'accessMode']);
    });

    it(label('create with the setting stores the flag and the name as typed, and both views show them'), async () => {
      const t = await build('on');
      const server = await created(channel, t, serverName('on'), { ...BASE_EXPOSURE, headerAuth: AUTH('  X-Api-Key ') });
      expect(server.exposure).toEqual({ ...BASE_EXPOSURE, headerAuth: { enabled: true, headerName: 'X-Api-Key' } });
      expect(await storedExposure(t, server)).toEqual({ ...BASE_EXPOSURE, headerAuth: { enabled: true, headerName: 'X-Api-Key' } });
      for (const who of ['owner', 'viewer'] as const) {
        const view = await read(channel, t, who, server);
        expect(view.statusCode, view.body).toBe(200);
        expect(json(view).server.exposure.headerAuth).toEqual({ enabled: true, headerName: 'X-Api-Key' });
      }
    });

    it(label('create with the setting switched off keeps only the remembered name'), async () => {
      const t = await build('create-off');
      const withName = await created(channel, t, serverName('off-name'), { ...BASE_EXPOSURE, headerAuth: { enabled: false, headerName: 'Api-Key' } });
      expect(withName.exposure.headerAuth).toEqual({ enabled: false, headerName: 'Api-Key' });
      const noName = await created(channel, t, serverName('off-bare'), { ...BASE_EXPOSURE, headerAuth: { enabled: false } });
      expect(Object.keys(noName.exposure)).not.toContain('headerAuth');
      const cleared = await created(channel, t, serverName('null'), { ...BASE_EXPOSURE, headerAuth: null });
      expect(Object.keys(cleared.exposure)).not.toContain('headerAuth');
      for (const server of [withName, noName, cleared]) {
        for (const value of Object.values(await storedExposure(t, server))) expect(value).not.toBeNull();
      }
    });

    it.each<[string, unknown, RegExp]>([
      ['an underscore', AUTH('X_API_Key'), /letters, digits and hyphens/],
      ['a reserved name', AUTH('X-Forwarded-For'), /used by HTTP or by the platform/],
      ['a platform name', AUTH('x-cognipeer-token'), /used by HTTP or by the platform/],
      ['Authorization', AUTH('Authorization'), /Bearer/],
      ['more than 64 characters', AUTH('a'.repeat(65)), /1 to 64 characters/],
      ['no name', { enabled: true }, /required/],
      ['a blank name', AUTH('   '), /required/],
    ])('%s: create is refused with a 400 that names the problem, before anything is discovered or stored', async (problem, headerAuth, message) => {
      const t = await build('bad-create');
      const before = (await inTenant(t.dbName, () => db.listMcpServers({ owned: 'include' }))).length;
      const res = await create(channel, t, 'owner', serverName('bad'), { ...BASE_EXPOSURE, headerAuth });
      expect(res.statusCode, `${problem}: ${res.body}`).toBe(400);
      expect(json(res).error).toMatch(/^exposure\.headerAuth\.headerName: /);
      expect(json(res).error).toMatch(message);
      expect(hoisted.remoteDiscover).not.toHaveBeenCalled();
      expect((await inTenant(t.dbName, () => db.listMcpServers({ owned: 'include' }))).length).toBe(before);
    });

    it.each<[string, unknown]>([
      ['a string', 'yes'],
      ['an array', [{ enabled: true, headerName: 'X-API-Key' }]],
      ['a number', 1],
      ['a flag that is not a boolean', { enabled: 'true', headerName: 'X-API-Key' }],
      ['a missing flag', { headerName: 'X-API-Key' }],
      ['a name that is not a string', { enabled: true, headerName: 5 }],
      ['a null name', { enabled: true, headerName: null }],
    ])('%s: a malformed setting is a 400 at create and at update, and nothing is saved', async (_problem, headerAuth) => {
      const t = await build('malformed');
      const res = await create(channel, t, 'owner', serverName('malformed'), { ...BASE_EXPOSURE, headerAuth });
      expect(res.statusCode, res.body).toBe(400);
      expect(json(res).error).toMatch(/^exposure\.headerAuth/);

      const server = await created(channel, t, serverName('stays'), { ...BASE_EXPOSURE, headerAuth: AUTH() });
      const patch = await update(channel, t, 'owner', server, { exposure: { ...BASE_EXPOSURE, headerAuth } });
      expect(patch.statusCode, patch.body).toBe(400);
      expect(await storedExposure(t, server)).toEqual({ ...BASE_EXPOSURE, headerAuth: AUTH() });
    });

    it(label('update switches it on, renames it, switches it off, and on again with the remembered name'), async () => {
      const t = await build('toggle');
      const server = await created(channel, t, serverName('toggle'), BASE_EXPOSURE);

      const on = await update(channel, t, 'owner', server, { exposure: { ...BASE_EXPOSURE, headerAuth: AUTH('X-API-Key') } });
      expect(on.statusCode, on.body).toBe(200);
      expect(json(on).server.exposure).toEqual({ ...BASE_EXPOSURE, headerAuth: AUTH('X-API-Key') });

      const renamed = await update(channel, t, 'owner', server, { exposure: { ...BASE_EXPOSURE, headerAuth: AUTH('Api-Key') } });
      expect(json(renamed).server.exposure.headerAuth).toEqual(AUTH('Api-Key'));

      const off = await update(channel, t, 'owner', server, { exposure: { ...BASE_EXPOSURE, headerAuth: { enabled: false } } });
      expect(off.statusCode, off.body).toBe(200);
      expect(json(off).server.exposure.headerAuth).toEqual({ enabled: false, headerName: 'Api-Key' });
      expect(await storedExposure(t, server)).toEqual({ ...BASE_EXPOSURE, headerAuth: { enabled: false, headerName: 'Api-Key' } });

      const again = await update(channel, t, 'owner', server, { exposure: { ...BASE_EXPOSURE, headerAuth: { enabled: true } } });
      expect(json(again).server.exposure.headerAuth).toEqual(AUTH('Api-Key'));
    });

    it(label('an exposure body without it (an older client) keeps the stored setting; so does a body without exposure'), async () => {
      const t = await build('carry');
      const server = await created(channel, t, serverName('carry'), { ...BASE_EXPOSURE, headerAuth: AUTH() });

      const legacy = await update(channel, t, 'owner', server, { exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token' } });
      expect(legacy.statusCode, legacy.body).toBe(200);
      expect(json(legacy).server.exposure).toEqual({ protocols: ['streamable-http', 'sse'], accessMode: 'token', headerAuth: AUTH() });
      expect(await storedExposure(t, server)).toEqual({ protocols: ['streamable-http', 'sse'], accessMode: 'token', headerAuth: AUTH() });

      const rename = await update(channel, t, 'owner', server, { description: 'only the description changes' });
      expect(rename.statusCode, rename.body).toBe(200);
      expect(json(rename).server.exposure.headerAuth).toEqual(AUTH());
      expect((await storedExposure(t, server)).headerAuth).toEqual(AUTH());
    });

    it(label('null clears it, the remembered name included'), async () => {
      const t = await build('clear');
      const server = await created(channel, t, serverName('clear'), { ...BASE_EXPOSURE, headerAuth: AUTH() });
      const res = await update(channel, t, 'owner', server, { exposure: { ...BASE_EXPOSURE, headerAuth: null } });
      expect(res.statusCode, res.body).toBe(200);
      expect(json(res).server.exposure).toEqual(BASE_EXPOSURE);
      expect(await storedExposure(t, server)).toEqual(BASE_EXPOSURE);
      expect(Object.keys(await storedExposure(t, server))).toEqual(['protocols', 'accessMode']);
    });

    it(label('an update that names an unusable name is a 400 and leaves the stored setting as it was'), async () => {
      const t = await build('bad-update');
      const server = await created(channel, t, serverName('bad-update'), { ...BASE_EXPOSURE, headerAuth: AUTH() });
      for (const headerAuth of [AUTH('X_Key'), AUTH('Cookie'), AUTH('mcp-session-id'), { enabled: true, headerName: '' }]) {
        const res = await update(channel, t, 'owner', server, { name: 'renamed too', exposure: { ...BASE_EXPOSURE, headerAuth } });
        expect(res.statusCode, res.body).toBe(400);
        expect(json(res).error).toMatch(/^exposure\.headerAuth\.headerName: /);
      }
      const after = await inTenant(t.dbName, () => db.findMcpServerById(server.id)) as IMcpServer;
      expect(after.exposure).toEqual({ ...BASE_EXPOSURE, headerAuth: AUTH() });
      expect(after.name).not.toBe('renamed too');
    });

    it(label('the views never carry a token, and a stored token-shaped name is not a secret anyone can add'), async () => {
      const t = await build('no-secret');
      const server = await created(channel, t, serverName('no-secret'), { ...BASE_EXPOSURE, headerAuth: AUTH() });
      const view = await read(channel, t, 'owner', server);
      expect(view.body).not.toMatch(/cpeer_/);
      expect(Object.keys(json(view).server.exposure.headerAuth).sort()).toEqual(['enabled', 'headerName']);
      // A token-shaped string cannot be saved as the name (the hyphen-and-letters rule refuses the underscore).
      const sneaky = await update(channel, t, 'owner', server, { exposure: { ...BASE_EXPOSURE, headerAuth: AUTH(`cpeer_${'a'.repeat(64)}`) } });
      expect(sneaky.statusCode, sneaky.body).toBe(400);
      expect(sneaky.body).not.toMatch(/cpeer_a/);
    });

    it(label('other keys a stored setting holds are not shown to clients, and the next save writes the flag and the name only'), async () => {
      const t = await build('odd-keys');
      const server = await created(channel, t, serverName('odd-keys'), { ...BASE_EXPOSURE, headerAuth: AUTH() });
      // Written straight through the provider, as a hand edit or a newer record would have it.
      const withExtraKey = { ...BASE_EXPOSURE, headerAuth: { ...AUTH(), leftover: { kept: true } } };
      await inTenant(t.dbName, () => db.updateMcpServer(server.id, { exposure: withExtraKey } as never));

      const view = await read(channel, t, 'owner', server);
      expect(json(view).server.exposure.headerAuth).toEqual(AUTH());
      expect(view.body).not.toContain('leftover');

      const legacy = await update(channel, t, 'owner', server, { exposure: { ...BASE_EXPOSURE } });
      expect(legacy.statusCode, legacy.body).toBe(200);
      expect(legacy.body).not.toContain('leftover');
      expect(await storedExposure(t, server)).toEqual({ ...BASE_EXPOSURE, headerAuth: AUTH() });
    });

    it(label('it is stored for a public server too, orthogonal to the access mode'), async () => {
      const t = await build('public');
      const server = await created(channel, t, serverName('public'), { protocols: ['streamable-http'], accessMode: 'public', headerAuth: AUTH() });
      expect(server.exposure).toEqual({ protocols: ['streamable-http'], accessMode: 'public', headerAuth: AUTH() });
      const back = await update(channel, t, 'owner', server, { exposure: { protocols: ['streamable-http'], accessMode: 'token' } });
      expect(json(back).server.exposure).toEqual({ protocols: ['streamable-http'], accessMode: 'token', headerAuth: AUTH() });
    });

    it(label('who may change it: write access to MCP may, read access may not (nothing saved)'), async () => {
      const t = await build('who');
      const server = await created(channel, t, serverName('who'), BASE_EXPOSURE);

      // Allow: a member with write access, at create and at update.
      const memberCreate = await create(channel, t, 'member', serverName('member'), { ...BASE_EXPOSURE, headerAuth: AUTH() });
      expect(memberCreate.statusCode, memberCreate.body).toBe(201);
      expect(json(memberCreate).server.exposure.headerAuth).toEqual(AUTH());
      const memberUpdate = await update(channel, t, 'member', server, { exposure: { ...BASE_EXPOSURE, headerAuth: AUTH('Api-Key') } });
      expect(memberUpdate.statusCode, memberUpdate.body).toBe(200);
      expect((await storedExposure(t, server)).headerAuth).toEqual(AUTH('Api-Key'));

      // Deny: a read-only user cannot create with it, switch it on, or clear it.
      const countBefore = (await inTenant(t.dbName, () => db.listMcpServers({ owned: 'include' }))).length;
      const viewerCreate = await create(channel, t, 'viewer', serverName('viewer'), { ...BASE_EXPOSURE, headerAuth: AUTH() });
      expect(viewerCreate.statusCode, viewerCreate.body).toBe(403);
      expect((await inTenant(t.dbName, () => db.listMcpServers({ owned: 'include' }))).length).toBe(countBefore);
      for (const headerAuth of [AUTH('Other-Key'), null]) {
        const viewerUpdate = await update(channel, t, 'viewer', server, { exposure: { ...BASE_EXPOSURE, headerAuth } });
        expect(viewerUpdate.statusCode, viewerUpdate.body).toBe(403);
      }
      expect((await storedExposure(t, server)).headerAuth).toEqual(AUTH('Api-Key'));
    });

    it(label('a read-only user still sees the setting (the views are not gated by it)'), async () => {
      const t = await build('viewer-read');
      const server = await created(channel, t, serverName('viewer-read'), { ...BASE_EXPOSURE, headerAuth: AUTH() });
      const view = await read(channel, t, 'viewer', server);
      expect(view.statusCode, view.body).toBe(200);
      expect(json(view).server.exposure.headerAuth).toEqual(AUTH());
    });
  }
});
