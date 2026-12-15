/**
 * Header authentication of an MCP server in the REAL providers (SQLite and MongoDB; PostgreSQL when
 * PARITY_POSTGRES_URL is set), through the real `createMcpServer` / `updateMcpServer`:
 *  - the setting round-trips on create, an update that does not mention it carries it forward, `null` clears it;
 *  - nothing is ever written as `undefined` or `null` inside `exposure` (MongoDB would keep a `null`, SQLite drops an
 *    `undefined`): the RAW row or document is read back on each provider;
 *  - hand-seeded oddities (a stored `null`, a flag that is not `true`, a reserved name, a record with no `exposure`,
 *    keys in another order) read as off and do not stop an unrelated save;
 *  - the audit trail shows a toggle or a rename (`exposure_change`) and never a phantom change.
 * Discovery is stubbed: nothing opens a socket.
 */
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { ObjectId } from 'mongodb';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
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

vi.mock('@/lib/services/mcp/remoteMcpClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp/remoteMcpClient')>()),
  remoteDiscover: hoisted.remoteDiscover,
}));

import type { DatabaseProvider, IMcpAuditLog, IMcpServer } from '@/lib/database';
import { COLLECTIONS } from '@/lib/database/mongodb/base';
import { TABLES } from '@/lib/database/sqlite/base';
import { McpServerConfigError, createMcpServer, updateMcpServer } from '@/lib/services/mcp';
import { headerAuthAccepts, readHeaderAuth, resolveHeaderAuth } from '@/lib/services/mcp/headerAuth';
import { DEFAULT_MCP_EXPOSURE, resolveExposure } from '@/lib/services/mcp/serverView';
import { describeForEachProvider, parityKindOf } from './db-parity.helper';

const USER = 'user-1';
const REMOTE = { url: 'https://mcp.example.com/mcp', transport: 'streamable-http' as const };
const AUTH = (headerName = 'X-API-Key') => ({ enabled: true, headerName });
const BASE = { protocols: ['streamable-http'] as Array<'streamable-http' | 'sse'>, accessMode: 'token' as const };

/** The paths of every `undefined` and `null` inside a value. */
function holes(value: unknown, at = 'exposure'): string[] {
  if (value === undefined || value === null) return [at];
  if (Array.isArray(value)) return value.flatMap((item, i) => holes(item, `${at}[${i}]`));
  if (typeof value === 'object') return Object.entries(value as object).flatMap(([key, item]) => holes(item, `${at}.${key}`));
  return [];
}

describeForEachProvider('MCP header authentication in the providers', (getDb) => {
  let db: DatabaseProvider;
  let dbName: string;
  let tenantId: string;
  let seq = 0;

  const inTenant = <T>(fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  beforeEach(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    const slug = `mcpha-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 7)}`;
    dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'MCP HA', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    hoisted.remoteDiscover.mockReset();
    hoisted.remoteDiscover.mockResolvedValue({
      tools: [{ name: 'search', description: 'search', inputSchema: { type: 'object', properties: {} } }],
      instructions: undefined,
    });
  });

  // The audit rows are written without waiting (the save does not depend on them): let the last ones land.
  afterAll(() => new Promise((resolve) => setTimeout(resolve, 100)));

  const create = (name: string, exposure?: Record<string, unknown>) => createMcpServer(dbName, tenantId, USER, 'proj-1', {
    name,
    sourceType: 'remote',
    remoteConfig: REMOTE,
    upstreamAuth: { type: 'none' },
    ...(exposure ? { exposure: exposure as never } : {}),
  });
  const update = (server: IMcpServer, input: Record<string, unknown>) => updateMcpServer(dbName, String(server._id), USER, input as never);
  const reread = (server: IMcpServer) => inTenant(() => db.findMcpServerById(String(server._id))) as Promise<IMcpServer>;

  /** The exposure exactly as the provider keeps it: the raw TEXT of the row on SQLite, the raw document on MongoDB. */
  async function rawExposure(server: IMcpServer): Promise<unknown> {
    return inTenant(async () => {
      const kind = parityKindOf(db);
      if (kind === 'sqlite') {
        const raw = (db as unknown as { getTenantDb(): Database.Database }).getTenantDb();
        const row = raw.prepare(`SELECT exposure FROM ${TABLES.mcpServers} WHERE id = ?`).get(String(server._id)) as { exposure: string | null };
        return row.exposure === null ? null : JSON.parse(row.exposure);
      }
      if (kind === 'mongodb') {
        const tenantDb = (db as unknown as { getTenantDb(): { collection(name: string): { findOne(filter: object): Promise<{ exposure?: unknown } | null> } } }).getTenantDb();
        const doc = await tenantDb.collection(COLLECTIONS.mcpServers).findOne({ _id: new ObjectId(String(server._id)) });
        return doc?.exposure;
      }
      return (await db.findMcpServerById(String(server._id)))?.exposure;
    });
  }

  /** Writes `exposure` into the stored record as it is (a hand-made or legacy value), bypassing the service. */
  async function seedRawExposure(server: IMcpServer, exposure: unknown): Promise<void> {
    await inTenant(async () => {
      const kind = parityKindOf(db);
      if (kind === 'sqlite') {
        const raw = (db as unknown as { getTenantDb(): Database.Database }).getTenantDb();
        raw.prepare(`UPDATE ${TABLES.mcpServers} SET exposure = ? WHERE id = ?`).run(exposure === undefined ? null : JSON.stringify(exposure), String(server._id));
        return;
      }
      if (kind === 'mongodb') {
        const tenantDb = (db as unknown as { getTenantDb(): { collection(name: string): { updateOne(filter: object, update: object): Promise<unknown> } } }).getTenantDb();
        await tenantDb.collection(COLLECTIONS.mcpServers).updateOne(
          { _id: new ObjectId(String(server._id)) },
          exposure === undefined ? { $unset: { exposure: '' } } : { $set: { exposure } },
        );
        return;
      }
      await db.updateMcpServer(String(server._id), { exposure } as never);
    });
  }

  const auditRows = (server: IMcpServer) => inTenant(() => db.listMcpAuditLogs({ serverKey: server.key, limit: 50 }));
  async function auditRow(server: IMcpServer, pick: (row: IMcpAuditLog) => boolean): Promise<IMcpAuditLog> {
    let found: IMcpAuditLog | undefined;
    await vi.waitFor(async () => {
      found = (await auditRows(server)).find(pick);
      expect(found, 'the audit row has not been written yet').toBeDefined();
    }, { timeout: 5000, interval: 25 });
    return found!;
  }
  const changesOf = (row: IMcpAuditLog) => (row.changes ?? {}) as Record<string, { from?: Record<string, unknown>; to?: Record<string, unknown> }>;

  // ── storage ────────────────────────────────────────────────────────────────

  it('create stores the setting and reads it back by key; the stored exposure has no undefined or null in it', async () => {
    const created = await create('HA on', { ...BASE, headerAuth: AUTH() });
    const byKey = (await inTenant(() => db.findMcpServerByKey(created.key, 'proj-1')))!;
    expect(byKey.exposure).toEqual({ ...BASE, headerAuth: AUTH() });
    expect(resolveHeaderAuth(byKey.exposure)).toEqual(AUTH());
    expect(headerAuthAccepts(byKey, 'x-api-key')).toBe(true);
    expect(headerAuthAccepts(byKey, 'x-other-key')).toBe(false);
    const raw = await rawExposure(created);
    expect(raw).toEqual({ ...BASE, headerAuth: AUTH() });
    expect(holes(raw)).toEqual([]);
  });

  it('create without it stores no key at all, in either form of "nothing"', async () => {
    const plain = await create('HA plain', { ...BASE });
    const bare = await create('HA bare');
    const switchedOff = await create('HA off', { ...BASE, headerAuth: { enabled: false } });
    const cleared = await create('HA null', { ...BASE, headerAuth: null });
    for (const server of [plain, switchedOff, cleared]) {
      expect(await rawExposure(server)).toEqual(BASE);
      expect(resolveHeaderAuth((await reread(server)).exposure)).toBeNull();
    }
    expect(await rawExposure(bare)).toEqual(DEFAULT_MCP_EXPOSURE);
    for (const server of [plain, bare, switchedOff, cleared]) expect(holes(await rawExposure(server))).toEqual([]);
  });

  it('an update that does not mention it carries it forward, byte for byte', async () => {
    const created = await create('HA carry', { ...BASE, headerAuth: AUTH('Api-Key') });
    await update(created, { exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token' } });
    expect(await rawExposure(created)).toEqual({ protocols: ['streamable-http', 'sse'], accessMode: 'token', headerAuth: AUTH('Api-Key') });
    expect(Object.keys(await rawExposure(created) as object)).toEqual(['protocols', 'accessMode', 'headerAuth']);
    // ... and so does an update without any exposure.
    await update(created, { description: 'text only' });
    expect(await rawExposure(created)).toEqual({ protocols: ['streamable-http', 'sse'], accessMode: 'token', headerAuth: AUTH('Api-Key') });
  });

  it('off remembers the name, on again reuses it, null clears it; nothing stored is ever undefined or null', async () => {
    const created = await create('HA lifecycle', { ...BASE });
    const steps: Array<[string, Record<string, unknown> | null, unknown]> = [
      ['on', AUTH('X-API-Key'), { ...BASE, headerAuth: AUTH('X-API-Key') }],
      ['renamed', AUTH('Api-Key'), { ...BASE, headerAuth: AUTH('Api-Key') }],
      ['off', { enabled: false }, { ...BASE, headerAuth: { enabled: false, headerName: 'Api-Key' } }],
      ['on again', { enabled: true }, { ...BASE, headerAuth: AUTH('Api-Key') }],
      ['cleared', null, BASE],
      ['off, nothing remembered', { enabled: false }, BASE],
    ];
    for (const [label, headerAuth, expected] of steps) {
      await update(created, { exposure: { ...BASE, headerAuth } });
      const raw = await rawExposure(created);
      expect(raw, label).toEqual(expected);
      expect(holes(raw), label).toEqual([]);
      expect(resolveExposure(await reread(created)), label).toEqual(expected);
    }
  });

  it('an unusable name is refused as a configuration error and nothing is stored, discovered or changed', async () => {
    const before = (await inTenant(() => db.listMcpServers({ owned: 'include' }))).length;
    await expect(create('HA bad create', { ...BASE, headerAuth: AUTH('X_Key') })).rejects.toBeInstanceOf(McpServerConfigError);
    await expect(create('HA bad reserved', { ...BASE, headerAuth: AUTH('Cookie') })).rejects.toThrow(/exposure\.headerAuth\.headerName: .*used by HTTP or by the platform/);
    expect(hoisted.remoteDiscover).not.toHaveBeenCalled();
    expect((await inTenant(() => db.listMcpServers({ owned: 'include' }))).length).toBe(before);

    const created = await create('HA bad update', { ...BASE, headerAuth: AUTH() });
    const stamp = (await reread(created)).updatedAt;
    await expect(update(created, { name: 'renamed', exposure: { ...BASE, headerAuth: AUTH('Authorization') } })).rejects.toThrow(/Bearer/);
    const after = await reread(created);
    expect(after.name).toBe('HA bad update');
    expect(after.exposure).toEqual({ ...BASE, headerAuth: AUTH() });
    expect(new Date(after.updatedAt!).getTime()).toBe(new Date(stamp!).getTime());
  });

  // ── what a hand-made or legacy record reads as ─────────────────────────────

  const ODD: Array<[string, unknown]> = [
    ['a stored null (what MongoDB keeps for an undefined)', null],
    ['a string', 'true'],
    ['an array', [AUTH()]],
    ['a flag that is the string "true"', { enabled: 'true', headerName: 'X-API-Key' }],
    ['a flag that is 1', { enabled: 1, headerName: 'X-API-Key' }],
    ['a flag with no name', { enabled: true }],
    ['a name that is reserved now', { enabled: true, headerName: 'x-cognipeer-token' }],
    ['a name with padding', { enabled: true, headerName: ' X-API-Key ' }],
    ['a name with an underscore', { enabled: true, headerName: 'X_API_Key' }],
  ];

  it.each(ODD)('seeded by hand as %s: it reads as off, whichever way it was written', async (_label, headerAuth) => {
    // Written through the provider as a record (the way the service never would) ...
    const viaProvider = await inTenant(() => db.createMcpServer({
      tenantId,
      projectId: 'proj-1',
      key: `seeded-${seq++}`,
      name: 'Seeded',
      sourceType: 'remote',
      remoteConfig: REMOTE,
      tools: [],
      upstreamAuth: { type: 'none' },
      exposure: { ...BASE, headerAuth },
      status: 'active',
      endpointSlug: `slug-${seq++}`,
      totalRequests: 0,
      createdBy: USER,
    } as never));
    // ... and written raw into the stored row or document.
    const raw = await create(`HA raw ${seq++}`, { ...BASE });
    await seedRawExposure(raw, { ...BASE, headerAuth });

    for (const server of [viaProvider, raw]) {
      const read = await reread(server);
      expect(resolveHeaderAuth(read.exposure)).toBeNull();
      expect(headerAuthAccepts(read, 'x-api-key')).toBe(false);
      expect(headerAuthAccepts(read, 'x-cognipeer-token')).toBe(false);
      expect(resolveExposure(read).headerAuth?.enabled ?? false).toBe(false);
      // The views never show an enabled setting for it.
      expect(readHeaderAuth(read.exposure)?.enabled ?? false).toBe(false);
    }
  });

  it.each(ODD)('seeded by hand as %s: a later save that says nothing about it still works and leaves no null behind', async (_label, headerAuth) => {
    const server = await create(`HA save ${seq++}`, { ...BASE });
    await seedRawExposure(server, { ...BASE, headerAuth });
    const saved = await update(server, { exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token' } });
    expect(saved).not.toBeNull();
    const stored = await rawExposure(server);
    expect(holes(stored)).toEqual([]);
    expect(resolveHeaderAuth(stored)).toBeNull();
    expect((stored as { protocols: string[] }).protocols).toEqual(['streamable-http', 'sse']);
    // Only a setting that still has a name is remembered, and then as off.
    const kept = (stored as { headerAuth?: { enabled: boolean } }).headerAuth;
    if (kept) expect(kept.enabled).toBe(false);
  });

  it('a null headerAuth seeded by hand is dropped by a save, not carried, and can then be set normally', async () => {
    const server = await create('HA null seeded', { ...BASE });
    await seedRawExposure(server, { ...BASE, headerAuth: null });
    await update(server, { exposure: { ...BASE } });
    expect(await rawExposure(server)).toEqual(BASE);
    await update(server, { exposure: { ...BASE, headerAuth: AUTH() } });
    expect(await rawExposure(server)).toEqual({ ...BASE, headerAuth: AUTH() });
  });

  it('a legacy record with no exposure reads off and takes the setting like any other', async () => {
    const withNone = await create('HA legacy', { ...BASE });
    await seedRawExposure(withNone, undefined);
    const read = await reread(withNone);
    expect(read.exposure ?? null).toBeNull();
    expect(resolveHeaderAuth(read.exposure)).toBeNull();
    expect(headerAuthAccepts(read, 'x-api-key')).toBe(false);
    expect(resolveExposure(read)).toEqual(DEFAULT_MCP_EXPOSURE);

    await update(withNone, { exposure: { ...BASE, headerAuth: AUTH() } });
    expect(await rawExposure(withNone)).toEqual({ ...BASE, headerAuth: AUTH() });
  });

  it('keys a stored setting holds beyond the flag and the name are neither shown nor audited, and the next save writes the flag and the name only', async () => {
    const created = await create('HA odd keys', { ...BASE, headerAuth: AUTH() });
    const withExtraKey = { ...BASE, headerAuth: { ...AUTH(), leftover: { kept: true }, gone: null } };
    await seedRawExposure(created, withExtraKey);
    expect(resolveExposure(await reread(created)).headerAuth).toEqual(AUTH());

    // An older client's save, a rename of the header, off and on again.
    await update(created, { exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token' } });
    const saved = { protocols: ['streamable-http', 'sse'], accessMode: 'token', headerAuth: AUTH() };
    expect(await rawExposure(created)).toEqual(saved);
    expect(holes(await rawExposure(created))).toEqual([]);
    await update(created, { exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token', headerAuth: AUTH('Api-Key') } });
    expect(await rawExposure(created)).toEqual({ ...saved, headerAuth: AUTH('Api-Key') });
    await update(created, { exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token', headerAuth: { enabled: false } } });
    expect(await rawExposure(created)).toEqual({ ...saved, headerAuth: { enabled: false, headerName: 'Api-Key' } });
    // null clears the setting.
    await update(created, { exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token', headerAuth: null } });
    expect(await rawExposure(created)).toEqual({ protocols: ['streamable-http', 'sse'], accessMode: 'token' });

    // The audit rows show what clients see, nothing more, on both sides of every change.
    const rows = await vi.waitFor(async () => {
      const found = (await auditRows(created)).filter((r) => r.action === 'exposure_change');
      expect(found.length).toBeGreaterThanOrEqual(3);
      return found;
    }, { timeout: 5000, interval: 25 });
    expect(JSON.stringify(rows.map((r) => changesOf(r)))).not.toContain('leftover');
  });

  // ── audit ──────────────────────────────────────────────────────────────────

  it('create is audited with the setting in the exposure it created (a name and a flag, nothing else)', async () => {
    const created = await create('HA audit create', { ...BASE, headerAuth: AUTH() });
    const row = await auditRow(created, (r) => r.action === 'create');
    expect(changesOf(row).exposure.to).toEqual({ ...BASE, headerAuth: AUTH() });
    expect(JSON.stringify(changesOf(row))).not.toMatch(/cpeer_/);
  });

  it('a toggle and a rename are audited as an exposure change with the setting before and after', async () => {
    const created = await create('HA audit toggle', { ...BASE });
    await update(created, { exposure: { ...BASE, headerAuth: AUTH('X-API-Key') } });
    const on = await auditRow(created, (r) => r.action === 'exposure_change' && changesOf(r).exposure?.to?.headerAuth !== undefined);
    expect(Object.keys(changesOf(on))).toEqual(['exposure']);
    expect(changesOf(on).exposure.from).toEqual(BASE);
    expect(changesOf(on).exposure.to).toEqual({ ...BASE, headerAuth: AUTH('X-API-Key') });

    await update(created, { exposure: { ...BASE, headerAuth: AUTH('Api-Key') } });
    const renamed = await auditRow(created, (r) => r.action === 'exposure_change' && (changesOf(r).exposure?.to?.headerAuth as { headerName?: string } | undefined)?.headerName === 'Api-Key');
    expect(changesOf(renamed).exposure.from?.headerAuth).toEqual(AUTH('X-API-Key'));

    await update(created, { exposure: { ...BASE, headerAuth: { enabled: false } } });
    const off = await auditRow(created, (r) => r.action === 'exposure_change' && (changesOf(r).exposure?.to?.headerAuth as { enabled?: boolean } | undefined)?.enabled === false);
    expect(changesOf(off).exposure.from?.headerAuth).toEqual(AUTH('Api-Key'));

    await update(created, { exposure: { ...BASE, headerAuth: null } });
    const cleared = await auditRow(created, (r) => r.action === 'exposure_change' && changesOf(r).exposure?.to !== undefined && !('headerAuth' in (changesOf(r).exposure.to as object)));
    expect(changesOf(cleared).exposure.from?.headerAuth).toEqual({ enabled: false, headerName: 'Api-Key' });
  });

  it('an update that leaves the setting as it is writes no exposure change, so an older client causes no phantom row', async () => {
    const created = await create('HA audit quiet', { ...BASE, headerAuth: AUTH() });
    // An older client: the exposure without the setting, plus another change.
    await update(created, { name: 'HA audit quiet 2', exposure: { ...BASE } });
    const renamed = await auditRow(created, (r) => r.action === 'update');
    expect(Object.keys(changesOf(renamed))).toEqual(['name']);

    // The same exposure alone: nothing changed at all.
    await update(created, { exposure: { ...BASE, headerAuth: AUTH() } });
    await update(created, { description: 'marker' });
    await auditRow(created, (r) => r.action === 'update' && 'description' in changesOf(r));
    const exposureRows = (await auditRows(created)).filter((r) => r.action === 'exposure_change' || 'exposure' in changesOf(r));
    expect(exposureRows.filter((r) => r.action !== 'create')).toEqual([]);
  });

  it('keys stored in another order are not a change when the exposure is saved again', async () => {
    const created = await create('HA audit order', { ...BASE, headerAuth: AUTH() });
    await seedRawExposure(created, { headerAuth: { headerName: 'X-API-Key', enabled: true }, accessMode: 'token', protocols: ['streamable-http'] });
    await update(created, { name: 'HA audit order 2', exposure: { ...BASE, headerAuth: AUTH() } });
    const row = await auditRow(created, (r) => r.action === 'update');
    expect(Object.keys(changesOf(row))).toEqual(['name']);
    // What is stored now has the one order the builder uses.
    expect(Object.keys(await rawExposure(created) as object)).toEqual(['protocols', 'accessMode', 'headerAuth']);
  });

  it('a name change and a setting change in one save are audited as an update that lists both', async () => {
    const created = await create('HA audit both', { ...BASE });
    await update(created, { name: 'HA audit both 2', exposure: { ...BASE, headerAuth: AUTH() } });
    const row = await auditRow(created, (r) => r.action === 'update');
    expect(Object.keys(changesOf(row)).sort()).toEqual(['exposure', 'name']);
  });
});
