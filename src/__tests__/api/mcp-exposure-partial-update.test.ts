/**
 * What an update does with the parts of `exposure` it does not mention, at the live routes: the dashboard
 * (`/api/mcp`, session) and the client API (`/api/client/v1/mcp`, API token), real gates, real policy engine,
 * SQLite and MongoDB. Discovery is stubbed: nothing opens a socket.
 *
 * - a field the body leaves out (or sends as `null`) keeps the stored value: a public server stays public when only
 *   the header setting or the protocols are sent, and a server keeps its protocols when only the access mode is sent;
 * - a field that is sent behaves as it always did: an explicit `token` changes a public server, an access mode that
 *   is neither `public` nor `token` is `token`, protocols with no valid entry are both;
 * - `exposure: {}`, `exposure: null` and no `exposure` change nothing;
 * - a create has no stored value to keep: the defaults (both protocols, API token) fill what the body leaves out;
 * - who may do it is unchanged: a read-only user is refused and nothing is saved, and publishing a server still
 *   needs admin access even when the body names nothing but the access mode;
 * - a stored value that is `null` (what MongoDB keeps for an undefined) counts as not there, the way the views
 *   read it, and no `null` is written back.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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
import type { DatabaseProvider, IUser } from '@/lib/database';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetProjectNarrowingCachesForTests } from '@/lib/iam/projectNarrowing';
import { clientMcpApiPlugin } from '@/server/api/plugins/client-mcp';
import { mcpApiPlugin } from '@/server/api/plugins/mcp';
import { DEFAULT_MCP_EXPOSURE } from '@/lib/services/mcp/serverView';
import { normalizeExposure } from '@/lib/services/mcp/serverValidation';
import { parseExposure, publishesPublicly } from '@/server/api/plugins/mcp-shared';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import { describeForEachProvider } from '../integration/db-parity.helper';

type Who = 'owner' | 'member' | 'viewer';
type Channel = 'session' | 'token';
type Protocols = Array<'streamable-http' | 'sse'>;

interface Tenant {
  dbName: string;
  id: string;
  pj1: string;
  users: Record<Who, IUser>;
}

const REMOTE = { url: 'https://mcp.example.com/mcp', transport: 'streamable-http' };
const BOTH: Protocols = ['streamable-http', 'sse'];
const DEFAULTS = { protocols: BOTH, accessMode: 'token' };
const AUTH = (headerName = 'X-API-Key') => ({ enabled: true, headerName });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (res: { body: string }) => parseJsonBody<any>(res.body);

/** The paths of every `undefined` and `null` inside a value (MongoDB would keep a `null`). */
function holes(value: unknown, at = 'exposure'): string[] {
  if (value === undefined || value === null) return [at];
  if (Array.isArray(value)) return value.flatMap((item, i) => holes(item, `${at}[${i}]`));
  if (typeof value === 'object') return Object.entries(value as object).flatMap(([key, item]) => holes(item, `${at}.${key}`));
  return [];
}

describeForEachProvider('MCP exposure: an update keeps what it does not mention', (getDb) => {
  let db: DatabaseProvider;
  let app: FastifyInstance;
  let seq = 0;

  const inTenant = <T>(dbName: string, fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  async function build(label: string): Promise<Tenant> {
    const slug = `mcpex-${label}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 6)}`;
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
    'x-tenant-slug': 'mcpex',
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
      tenantSlug: 'mcpex',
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

  /** A server created (by the owner, who may publish) with the given exposure, as the view returns it. */
  async function created(channel: Channel, t: Tenant, name: string, exposure?: unknown): Promise<{ id: string; key: string; exposure: Record<string, unknown> }> {
    const res = await create(channel, t, 'owner', name, exposure);
    expect(res.statusCode, `${channel} create: ${res.body}`).toBe(201);
    return json(res).server;
  }

  /** Writes `exposure` into the stored record as given (a hand edit, or what MongoDB keeps for an undefined). */
  const seed = (t: Tenant, server: { id: string }, exposure: unknown) =>
    inTenant(t.dbName, () => db.updateMcpServer(server.id, { exposure } as never));

  const serverName = (label: string) => `EX ${label} ${seq++}`;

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

    it(label('a public server stays public, with its protocols, when the body sends only the header setting'), async () => {
      const t = await build('hdr-only');
      const server = await created(channel, t, serverName('hdr'), { protocols: ['sse'], accessMode: 'public' });
      const res = await update(channel, t, 'owner', server, { exposure: { headerAuth: AUTH() } });
      expect(res.statusCode, res.body).toBe(200);
      expect(json(res).server.exposure).toEqual({ protocols: ['sse'], accessMode: 'public', headerAuth: AUTH() });
      expect(await storedExposure(t, server)).toEqual({ protocols: ['sse'], accessMode: 'public', headerAuth: AUTH() });
      expect(holes(await storedExposure(t, server))).toEqual([]);
      const view = await read(channel, t, 'owner', server);
      expect(json(view).server.exposure.accessMode).toBe('public');
    });

    it(label('a public server stays public when the body sends only the protocols, and takes the new protocols'), async () => {
      const t = await build('proto-only');
      const server = await created(channel, t, serverName('proto'), { protocols: BOTH, accessMode: 'public', headerAuth: AUTH() });
      const res = await update(channel, t, 'owner', server, { exposure: { protocols: ['sse'] } });
      expect(res.statusCode, res.body).toBe(200);
      expect(json(res).server.exposure).toEqual({ protocols: ['sse'], accessMode: 'public', headerAuth: AUTH() });
      expect(await storedExposure(t, server)).toEqual({ protocols: ['sse'], accessMode: 'public', headerAuth: AUTH() });
    });

    it(label('a server keeps its protocols when the body sends only the access mode, in both directions'), async () => {
      const t = await build('mode-only');
      const server = await created(channel, t, serverName('mode'), { protocols: ['sse'], accessMode: 'token' });
      const publish = await update(channel, t, 'owner', server, { exposure: { accessMode: 'public' } });
      expect(publish.statusCode, publish.body).toBe(200);
      expect(json(publish).server.exposure).toEqual({ protocols: ['sse'], accessMode: 'public' });
      const back = await update(channel, t, 'owner', server, { exposure: { accessMode: 'token' } });
      expect(back.statusCode, back.body).toBe(200);
      expect(json(back).server.exposure).toEqual({ protocols: ['sse'], accessMode: 'token' });
      expect(await storedExposure(t, server)).toEqual({ protocols: ['sse'], accessMode: 'token' });
    });

    it(label('an explicit access mode of token does change a public server, and the header setting stays'), async () => {
      const t = await build('explicit-token');
      const server = await created(channel, t, serverName('explicit'), { protocols: ['streamable-http'], accessMode: 'public', headerAuth: AUTH() });
      const res = await update(channel, t, 'owner', server, { exposure: { accessMode: 'token' } });
      expect(res.statusCode, res.body).toBe(200);
      expect(json(res).server.exposure).toEqual({ protocols: ['streamable-http'], accessMode: 'token', headerAuth: AUTH() });
    });

    it.each<[string, unknown]>([
      ['a word that is not a mode', 'open'],
      ['an empty string', ''],
      ['a number', 5],
      ['a boolean', true],
      ['an object', { mode: 'public' }],
      ['"Public" in another case', 'Public'],
    ])('%s: a sent access mode that is neither public nor token becomes token (fail closed), protocols kept', async (_problem, accessMode) => {
      const t = await build('garbage-mode');
      const server = await created(channel, t, serverName('garbage'), { protocols: ['sse'], accessMode: 'public' });
      const res = await update(channel, t, 'owner', server, { exposure: { accessMode } });
      expect(res.statusCode, res.body).toBe(200);
      expect(json(res).server.exposure).toEqual({ protocols: ['sse'], accessMode: 'token' });
      expect(await storedExposure(t, server)).toEqual({ protocols: ['sse'], accessMode: 'token' });
    });

    it.each<[string, unknown]>([
      ['an empty list', []],
      ['only unknown entries', ['grpc', 'websocket']],
      ['a string instead of a list', 'sse'],
      ['a number', 3],
    ])('%s: sent protocols with no valid entry become both, the access mode is kept', async (_problem, protocols) => {
      const t = await build('garbage-proto');
      const server = await created(channel, t, serverName('garbage-proto'), { protocols: ['sse'], accessMode: 'public' });
      const res = await update(channel, t, 'owner', server, { exposure: { protocols } });
      expect(res.statusCode, res.body).toBe(200);
      expect(json(res).server.exposure).toEqual({ protocols: BOTH, accessMode: 'public' });
    });

    it(label('sent protocols keep their valid entries only'), async () => {
      const t = await build('mixed-proto');
      const server = await created(channel, t, serverName('mixed'), { protocols: BOTH, accessMode: 'public' });
      const res = await update(channel, t, 'owner', server, { exposure: { protocols: ['grpc', 'sse'] } });
      expect(json(res).server.exposure).toEqual({ protocols: ['sse'], accessMode: 'public' });
    });

    it(label('exposure: {} and exposure: null change nothing, and neither does a body without exposure'), async () => {
      const t = await build('nothing');
      const server = await created(channel, t, serverName('nothing'), { protocols: ['sse'], accessMode: 'public', headerAuth: AUTH('Api-Key') });
      const before = await storedExposure(t, server);
      for (const exposure of [{}, null, { protocols: null, accessMode: null }]) {
        const res = await update(channel, t, 'owner', server, { description: 'same exposure', exposure });
        expect(res.statusCode, `${JSON.stringify(exposure)}: ${res.body}`).toBe(200);
        expect(json(res).server.exposure).toEqual(before);
        expect(await storedExposure(t, server)).toEqual(before);
      }
      const bare = await update(channel, t, 'owner', server, { description: 'no exposure at all' });
      expect(bare.statusCode, bare.body).toBe(200);
      expect(await storedExposure(t, server)).toEqual(before);
    });

    it(label('a create has nothing stored to keep: what the body leaves out takes the default'), async () => {
      const t = await build('create');
      const none = await created(channel, t, serverName('none'));
      const empty = await created(channel, t, serverName('empty'), {});
      const headerOnly = await created(channel, t, serverName('hdr'), { headerAuth: AUTH() });
      const nulls = await created(channel, t, serverName('nulls'), { protocols: null, accessMode: null });
      for (const server of [none, empty, nulls]) {
        expect(server.exposure).toEqual(DEFAULTS);
        expect(await storedExposure(t, server)).toEqual(DEFAULTS);
      }
      expect(headerOnly.exposure).toEqual({ ...DEFAULTS, headerAuth: AUTH() });

      const modeOnly = await created(channel, t, serverName('mode'), { accessMode: 'public' });
      expect(modeOnly.exposure).toEqual({ protocols: BOTH, accessMode: 'public' });
      const protocolsOnly = await created(channel, t, serverName('protocols'), { protocols: ['sse'] });
      expect(protocolsOnly.exposure).toEqual({ protocols: ['sse'], accessMode: 'token' });
      const garbageMode = await created(channel, t, serverName('garbage'), { protocols: ['sse'], accessMode: 'open' });
      expect(garbageMode.exposure).toEqual({ protocols: ['sse'], accessMode: 'token' });
      const noProtocols = await created(channel, t, serverName('no-protocols'), { protocols: [], accessMode: 'public' });
      expect(noProtocols.exposure).toEqual({ protocols: BOTH, accessMode: 'public' });
    });

    it(label('who may do it is unchanged: a read-only user is refused (403) and nothing is saved'), async () => {
      const t = await build('read-only');
      const server = await created(channel, t, serverName('read-only'), { protocols: ['sse'], accessMode: 'public', headerAuth: AUTH() });
      const before = await storedExposure(t, server);
      for (const exposure of [{ headerAuth: AUTH('Other-Key') }, { protocols: ['streamable-http'] }, { accessMode: 'token' }, {}, { accessMode: null }]) {
        const res = await update(channel, t, 'viewer', server, { exposure });
        expect(res.statusCode, `${JSON.stringify(exposure)}: ${res.body}`).toBe(403);
        expect(await storedExposure(t, server)).toEqual(before);
      }
    });

    it(label('who may do it is unchanged: write access edits a public server but may not publish a token one'), async () => {
      const t = await build('write');
      const open = await created(channel, t, serverName('open'), { protocols: ['sse'], accessMode: 'public' });
      // Not publishing anything: allowed, and the server stays public.
      const header = await update(channel, t, 'member', open, { exposure: { headerAuth: AUTH() } });
      expect(header.statusCode, header.body).toBe(200);
      expect(json(header).server.exposure).toEqual({ protocols: ['sse'], accessMode: 'public', headerAuth: AUTH() });
      const empty = await update(channel, t, 'member', open, { exposure: {} });
      expect(empty.statusCode, empty.body).toBe(200);
      expect((await storedExposure(t, open)).accessMode).toBe('public');

      // Publishing a token server needs admin, whatever else the body says or leaves out.
      const closed = await created(channel, t, serverName('closed'), { protocols: ['sse'], accessMode: 'token' });
      const before = await storedExposure(t, closed);
      const publish = await update(channel, t, 'member', closed, { exposure: { accessMode: 'public' } });
      expect(publish.statusCode, publish.body).toBe(403);
      expect(await storedExposure(t, closed)).toEqual(before);
      // A body that names neither the access mode nor anything that publishes leaves the server token-protected.
      for (const exposure of [{ protocols: BOTH }, { headerAuth: AUTH() }, {}]) {
        const res = await update(channel, t, 'member', closed, { exposure });
        expect(res.statusCode, `${JSON.stringify(exposure)}: ${res.body}`).toBe(200);
        expect(json(res).server.exposure.accessMode).toBe('token');
      }
    });

    it(label('a stored null counts as not there: it is read, and replaced, by the effective value, and no null is written'), async () => {
      const t = await build('stored-null');

      // One field null: the other is kept, the null one is the default.
      const noMode = await created(channel, t, serverName('no-mode'), { protocols: ['sse'], accessMode: 'public' });
      await seed(t, noMode, { protocols: ['sse'], accessMode: null });
      expect(json(await read(channel, t, 'owner', noMode)).server.exposure).toEqual({ protocols: ['sse'], accessMode: 'token' });
      const header = await update(channel, t, 'owner', noMode, { exposure: { headerAuth: AUTH() } });
      expect(header.statusCode, header.body).toBe(200);
      expect(json(header).server.exposure).toEqual({ protocols: ['sse'], accessMode: 'token', headerAuth: AUTH() });
      expect(holes(await storedExposure(t, noMode))).toEqual([]);

      // No protocols: the server reads as the default exposure everywhere, and a save keeps what is shown. The
      // stored `public` of a record that reads as token-protected is not revived.
      const noProtocols = await created(channel, t, serverName('no-protocols'), { protocols: ['sse'], accessMode: 'public' });
      await seed(t, noProtocols, { protocols: null, accessMode: 'public' });
      expect(json(await read(channel, t, 'owner', noProtocols)).server.exposure).toEqual(DEFAULTS);
      const keep = await update(channel, t, 'member', noProtocols, { exposure: { headerAuth: AUTH() } });
      expect(keep.statusCode, keep.body).toBe(200);
      expect(json(keep).server.exposure).toEqual({ ...DEFAULTS, headerAuth: AUTH() });
      expect(holes(await storedExposure(t, noProtocols))).toEqual([]);

      // Both null.
      const bothNull = await created(channel, t, serverName('both-null'), { protocols: ['sse'], accessMode: 'public' });
      await seed(t, bothNull, { protocols: null, accessMode: null });
      const empty = await update(channel, t, 'owner', bothNull, { exposure: {} });
      expect(empty.statusCode, empty.body).toBe(200);
      expect(await storedExposure(t, bothNull)).toEqual(DEFAULTS);

      // A stored null does not stop a field that is sent from being applied.
      const sentMode = await created(channel, t, serverName('sent-mode'), { protocols: ['sse'], accessMode: 'token' });
      await seed(t, sentMode, { protocols: null, accessMode: null });
      const publish = await update(channel, t, 'owner', sentMode, { exposure: { accessMode: 'public' } });
      expect(publish.statusCode, publish.body).toBe(200);
      expect(json(publish).server.exposure).toEqual({ protocols: BOTH, accessMode: 'public' });
      expect(holes(await storedExposure(t, sentMode))).toEqual([]);
    });
  }
});

describe('parseExposure and publishesPublicly with a body that names part of the exposure', () => {
  it('leaves a field that is not there (or is null) out of the result, and reads a field that is there as before', () => {
    expect(parseExposure({})).toEqual({});
    expect(Object.keys(parseExposure({ protocols: null, accessMode: null })!)).toEqual([]);
    expect(parseExposure({ accessMode: 'public' })).toEqual({ accessMode: 'public' });
    expect(parseExposure({ protocols: ['sse'] })).toEqual({ protocols: ['sse'] });
    expect(parseExposure({ accessMode: 'open', protocols: [] })).toEqual({ accessMode: 'token', protocols: [] });
    expect(parseExposure({ protocols: 'sse', accessMode: 1 })).toEqual({ protocols: [], accessMode: 'token' });
    expect(parseExposure({ protocols: ['grpc', 'sse', 'streamable-http'] })).toEqual({ protocols: ['sse', 'streamable-http'] });
    expect(parseExposure({ headerAuth: { enabled: true, headerName: 'X-API-Key' } })).toEqual({ headerAuth: { enabled: true, headerName: 'X-API-Key' } });
    expect(parseExposure(null)).toBeUndefined();
    expect(parseExposure('public')).toBeUndefined();
  });

  it('a body that does not name the access mode neither publishes nor unpublishes', () => {
    const published = { exposure: { accessMode: 'public' }, endpointSlug: 'crm' } as never;
    const tokenOnly = { exposure: { accessMode: 'token' }, endpointSlug: 'crm' } as never;
    for (const exposure of [{}, { protocols: ['sse'] }, { headerAuth: { enabled: true, headerName: 'X-API-Key' } }, { accessMode: null }]) {
      expect(publishesPublicly({ exposure }, tokenOnly), JSON.stringify(exposure)).toBe(false);
      expect(publishesPublicly({ exposure }, published), JSON.stringify(exposure)).toBe(false);
      expect(publishesPublicly({ exposure })).toBe(false);
    }
    // A public server whose slug moves is still a publication, whatever the exposure body names.
    expect(publishesPublicly({ exposure: { protocols: ['sse'] }, endpointSlug: 'crm-2' }, published)).toBe(true);
    expect(publishesPublicly({ exposure: { accessMode: 'public' } }, tokenOnly)).toBe(true);
    expect(publishesPublicly({ exposure: { accessMode: 'public' } })).toBe(true);
    expect(publishesPublicly({ exposure: { accessMode: 'open' } }, published)).toBe(false);
  });
});

describe('normalizeExposure with an input that names part of the exposure', () => {
  const open = { exposure: { protocols: ['sse'], accessMode: 'public' } } as never;

  it('an update takes what the input does not say (left out or null) from the stored server', () => {
    expect(normalizeExposure({}, open)).toEqual({ protocols: ['sse'], accessMode: 'public' });
    expect(normalizeExposure({ protocols: null, accessMode: null } as never, open)).toEqual({ protocols: ['sse'], accessMode: 'public' });
    expect(normalizeExposure({ accessMode: 'token' }, open)).toEqual({ protocols: ['sse'], accessMode: 'token' });
    expect(normalizeExposure({ protocols: ['streamable-http'] }, open)).toEqual({ protocols: ['streamable-http'], accessMode: 'public' });
    // The result never shares its list with the stored server.
    expect(normalizeExposure({}, open).protocols).not.toBe((open as { exposure: { protocols: unknown } }).exposure.protocols);
  });

  it('what the input does say is applied as before: another access mode is token, no valid protocol is both', () => {
    expect(normalizeExposure({ accessMode: 'open' as never }, open)).toEqual({ protocols: ['sse'], accessMode: 'token' });
    expect(normalizeExposure({ accessMode: 5 as never }, open)).toEqual({ protocols: ['sse'], accessMode: 'token' });
    expect(normalizeExposure({ protocols: [] }, open)).toEqual({ protocols: BOTH, accessMode: 'public' });
    expect(normalizeExposure({ protocols: ['grpc'] as never }, open)).toEqual({ protocols: BOTH, accessMode: 'public' });
    expect(normalizeExposure({ protocols: 'sse' as never }, open)).toEqual({ protocols: BOTH, accessMode: 'public' });
  });

  it('a create has nothing to keep: the defaults fill what is left out, and the shared default is never handed out', () => {
    expect(normalizeExposure(undefined)).toBe(DEFAULT_MCP_EXPOSURE);
    expect(normalizeExposure({})).toEqual(DEFAULTS);
    expect(normalizeExposure({ accessMode: 'public' })).toEqual({ protocols: BOTH, accessMode: 'public' });
    expect(normalizeExposure({ protocols: ['sse'] })).toEqual({ protocols: ['sse'], accessMode: 'token' });
    expect(normalizeExposure({}).protocols).not.toBe(DEFAULT_MCP_EXPOSURE.protocols);
  });

  it('a stored value that is missing or null reads as the views read it', () => {
    expect(normalizeExposure({}, { exposure: { protocols: ['sse'], accessMode: null } } as never)).toEqual({ protocols: ['sse'], accessMode: 'token' });
    expect(normalizeExposure({}, { exposure: { protocols: null, accessMode: 'public' } } as never)).toEqual(DEFAULTS);
    expect(normalizeExposure({}, { exposure: undefined } as never)).toEqual(DEFAULTS);
    expect(normalizeExposure({ protocols: ['sse'] }, { exposure: null } as never)).toEqual({ protocols: ['sse'], accessMode: 'token' });
  });
});
