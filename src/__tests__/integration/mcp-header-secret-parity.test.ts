/**
 * The header secret of an MCP server in the REAL providers (SQLite and MongoDB; PostgreSQL when PARITY_POSTGRES_URL is
 * set): the document store (`iam_meta`, id `mcp-header-secret:<serverId>`), the compare-and-set, the audit rows, and the
 * cascades of the real `createMcpServer` / `updateMcpServer` / `deleteMcpServer`:
 *  - set (generated, typed), status, verify allow and deny, the raw document has no `undefined` and no `null` and holds ISO strings;
 *  - replace with and without an overlap (time injected), two admins at once (the provider's atomicity decides), revoke;
 *  - two workspaces with the same typed value never meet; a document copied across them does not verify;
 *  - deleting the server removes the secret; clearing the header-authentication setting revokes it, switching it off keeps it;
 *  - hand-seeded documents (`null`, absent, unusable) read as not set or as absent parts;
 *  - an API token typed as the secret (whole or inside a longer value) is refused with `header_secret_is_api_token`, with
 *    or without `acceptWeak`: nothing is written, the secret that is set stays, no audit row is written;
 *  - no value, digest, salt or typed character in any audit row.
 * Discovery is stubbed: nothing opens a socket.
 */
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';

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
import { createMcpServer, deleteMcpServer, updateMcpServer } from '@/lib/services/mcp';
import {
  HeaderSecretError,
  getHeaderSecretStatus,
  headerSecretDocId,
  revokeHeaderSecret,
  setHeaderSecret,
  verifyHeaderSecret,
  type HeaderSecretTarget,
} from '@/lib/services/mcp/headerSecret';
import { describeForEachProvider, parityKindOf } from './db-parity.helper';

const USER = 'user-1';
const NOW = new Date('2026-12-07T10:00:00.000Z');
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
const VALUE = 'Zq!Wr?Xs#Yt$Vu%Pn';
const OTHER = 'Xv4#Lm9$Rt2&Hn7!';
const THIRD = 'Aa1!Bb2@Cc3#Dd4$';
const REMOTE = { url: 'https://mcp.example.com/mcp', transport: 'streamable-http' as const };
const BASE = { protocols: ['streamable-http'] as Array<'streamable-http' | 'sse'>, accessMode: 'token' as const };
const AUTH = (headerName = 'X-API-Key') => ({ enabled: true, headerName });
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DOC_KEYS = ['v', 'tenantId', 'serverId', 'generation', 'digest', 'salt', 'source', 'length', 'setBy', 'setAt'];

/** The paths of every `undefined` and `null` inside a value. */
function holes(value: unknown, at = 'doc'): string[] {
  if (value === undefined || value === null) return [at];
  if (Array.isArray(value)) return value.flatMap((item, i) => holes(item, `${at}[${i}]`));
  if (typeof value === 'object') return Object.entries(value as object).flatMap(([key, item]) => holes(item, `${at}.${key}`));
  return [];
}

/** Every window of `size` characters of `value`. */
const windows = (value: string, size: number) => Array.from({ length: value.length - size + 1 }, (_, i) => value.slice(i, i + size));

type Raw = Record<string, unknown>;

describeForEachProvider('MCP header secret in the providers', (getDb) => {
  let db: DatabaseProvider;
  let dbA: string;
  let dbB: string;
  let tenantA: string;
  let tenantB: string;
  let seq = 0;

  const inTenant = <T>(dbName: string, fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  async function newTenant(label: string): Promise<{ dbName: string; tenantId: string }> {
    const slug = `mcphs-${label}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 7)}`;
    const dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: `MCP HS ${label}`, slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    return { dbName, tenantId: String(tenant._id) };
  }

  beforeEach(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    ({ dbName: dbA, tenantId: tenantA } = await newTenant('a'));
    ({ dbName: dbB, tenantId: tenantB } = await newTenant('b'));
    hoisted.remoteDiscover.mockReset();
    hoisted.remoteDiscover.mockResolvedValue({
      tools: [{ name: 'search', description: 'search', inputSchema: { type: 'object', properties: {} } }],
      instructions: undefined,
    });
  });

  // Audit rows of the cascades are written without waiting: let the last ones land.
  afterAll(() => new Promise((resolve) => setTimeout(resolve, 100)));

  // ── helpers ──────────────────────────────────────────────────────────────

  const refA = (serverId: string) => ({ tenantId: tenantA, serverId });
  const refB = (serverId: string) => ({ tenantId: tenantB, serverId });
  const targetA = (serverId: string, serverKey = 'synthetic'): HeaderSecretTarget => ({ tenantDbName: dbA, tenantId: tenantA, serverId, serverKey, projectId: 'proj-1' });
  const targetB = (serverId: string, serverKey = 'synthetic'): HeaderSecretTarget => ({ tenantDbName: dbB, tenantId: tenantB, serverId, serverKey, projectId: 'proj-1' });
  const opts = (over: Record<string, unknown> = {}) => ({ setBy: USER, audit: { performedBy: USER, ipAddress: '10.0.0.1' }, now: NOW, ...over });

  const setA = (serverId: string, input: { mode: 'generate' } | { mode: 'custom'; value: string }, over: Record<string, unknown> = {}) =>
    inTenant(dbA, () => setHeaderSecret(db, targetA(serverId), input, opts(over)));
  const verifyA = (serverId: string, presented: unknown, now = NOW) => inTenant(dbA, () => verifyHeaderSecret(db, refA(serverId), presented, now));
  const statusA = (serverId: string, now = NOW) => inTenant(dbA, () => getHeaderSecretStatus(db, refA(serverId), now));
  const revokeA = (serverId: string, reason: 'admin' | 'server_deleted' | 'header_auth_cleared' = 'admin') =>
    inTenant(dbA, () => revokeHeaderSecret(db, targetA(serverId), { reason, performedBy: USER, audit: { performedBy: USER }, now: NOW }));

  /** The document exactly as the provider keeps it (raw TEXT on SQLite, the raw document on MongoDB); `undefined` when absent. */
  async function rawDoc(dbName: string, serverId: string): Promise<Raw | undefined> {
    return inTenant(dbName, async () => {
      const kind = parityKindOf(db);
      const id = headerSecretDocId(serverId);
      if (kind === 'sqlite') {
        const raw = (db as unknown as { getTenantDb(): Database.Database }).getTenantDb();
        const exists = raw.prepare(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'iam_meta'`).get();
        if (!exists) return undefined;
        const row = raw.prepare('SELECT data FROM iam_meta WHERE id = ?').get(id) as { data: string } | undefined;
        return row ? (JSON.parse(row.data) as Raw) : undefined;
      }
      if (kind === 'mongodb') {
        const tenantDb = (db as unknown as { getTenantDb(): { collection(name: string): { findOne(filter: object): Promise<{ data?: Raw } | null> } } }).getTenantDb();
        const found = await tenantDb.collection('iam_meta').findOne({ _id: `${dbName}::${id}` });
        return found?.data;
      }
      return (await db.iamDocGet('iam_meta', id))?.data;
    });
  }

  /** Writes a document as it is (a hand-made or legacy value), bypassing the service. */
  async function seedRaw(dbName: string, serverId: string, data: Raw): Promise<void> {
    await inTenant(dbName, async () => {
      const kind = parityKindOf(db);
      const id = headerSecretDocId(serverId);
      if (kind === 'sqlite') {
        await db.iamDocPut('iam_meta', id, {}); // makes the table
        const raw = (db as unknown as { getTenantDb(): Database.Database }).getTenantDb();
        raw.prepare('UPDATE iam_meta SET data = ? WHERE id = ?').run(JSON.stringify(data), id);
        return;
      }
      if (kind === 'mongodb') {
        const tenantDb = (db as unknown as { getTenantDb(): { collection(name: string): { replaceOne(filter: object, doc: object, options: object): Promise<unknown> } } }).getTenantDb();
        await tenantDb.collection('iam_meta').replaceOne({ _id: `${dbName}::${id}` }, { _id: `${dbName}::${id}`, tenant: dbName, id, data, updatedAt: new Date() }, { upsert: true });
        return;
      }
      await db.iamDocPut('iam_meta', id, data);
    });
  }

  const auditRows = (dbName: string, serverKey: string) => inTenant(dbName, () => db.listMcpAuditLogs({ serverKey, limit: 100 }));
  async function waitForRow(dbName: string, serverKey: string, pick: (row: IMcpAuditLog) => boolean): Promise<IMcpAuditLog> {
    let found: IMcpAuditLog | undefined;
    await vi.waitFor(async () => {
      found = (await auditRows(dbName, serverKey)).find(pick);
      expect(found, 'the audit row has not been written yet').toBeDefined();
    }, { timeout: 5000, interval: 25 });
    return found!;
  }

  const createServer = (name: string, exposure?: Record<string, unknown>, dbName = dbA, tenantId = tenantA) =>
    createMcpServer(dbName, tenantId, USER, 'proj-1', {
      name,
      sourceType: 'remote',
      remoteConfig: REMOTE,
      upstreamAuth: { type: 'none' },
      ...(exposure ? { exposure: exposure as never } : {}),
    });
  const idOf = (server: IMcpServer) => String(server._id);
  const updateServer = (server: IMcpServer, input: Record<string, unknown>) => updateMcpServer(dbA, idOf(server), USER, input as never);
  const deleteServer = (server: IMcpServer) => deleteMcpServer(dbA, idOf(server), { performedBy: USER });

  // ── the document ─────────────────────────────────────────────────────────

  it('a typed secret: stored in iam_meta under the server id, with no null or undefined, ISO strings and one key order', async () => {
    const result = await setA('srv-doc-1', { mode: 'custom', value: VALUE });
    expect(result.status).toMatchObject({ set: true, source: 'custom', generation: 1, length: VALUE.length, setBy: USER });
    const doc = (await rawDoc(dbA, 'srv-doc-1'))!;
    expect(doc).toBeDefined();
    expect(Object.keys(doc)).toEqual(DOC_KEYS);
    expect(holes(doc)).toEqual([]);
    expect(doc.setAt).toMatch(ISO);
    expect(doc).toMatchObject({ v: 1, tenantId: tenantA, serverId: 'srv-doc-1', generation: 1, source: 'custom', length: VALUE.length, setBy: USER, setAt: NOW.toISOString() });
    expect(typeof doc.generation).toBe('number');
    expect(doc.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(doc.salt).toMatch(/^[0-9a-f]{32}$/);
    // The value is nowhere in it, nor a piece of it.
    const text = JSON.stringify(doc);
    expect(text).not.toContain(VALUE);
    for (const piece of windows(VALUE, 5)) expect(text).not.toContain(piece);
    // Not in another place of the same store: the one document of that server.
    expect(await rawDoc(dbA, 'srv-doc-2')).toBeUndefined();
  });

  it('a generated secret: returned once, kept as a digest and a 4-character hint', async () => {
    const result = await setA('srv-doc-gen', { mode: 'generate' });
    const value = result.value!;
    expect(value).toMatch(/^cpmcp_[A-Za-z0-9_-]{43}$/);
    const doc = (await rawDoc(dbA, 'srv-doc-gen'))!;
    expect(Object.keys(doc)).toEqual([...DOC_KEYS.slice(0, 8), 'hint', 'setBy', 'setAt']);
    expect(holes(doc)).toEqual([]);
    expect(doc).toMatchObject({ source: 'generated', length: 49, hint: value.slice(-4) });
    const text = JSON.stringify(doc);
    for (const piece of windows(value, 8)) expect(text).not.toContain(piece);
    expect(await verifyA('srv-doc-gen', value)).toEqual({ ok: true, generation: 1, source: 'generated', previous: false });
    expect(await statusA('srv-doc-gen')).toEqual({ set: true, source: 'generated', hint: value.slice(-4), length: 49, generation: 1, setAt: NOW.toISOString(), setBy: USER });
  });

  it('the same value on two servers of one workspace gives two different digests', async () => {
    await setA('srv-same-1', { mode: 'custom', value: VALUE });
    await setA('srv-same-2', { mode: 'custom', value: VALUE });
    const one = (await rawDoc(dbA, 'srv-same-1'))!;
    const two = (await rawDoc(dbA, 'srv-same-2'))!;
    expect(one.digest).not.toBe(two.digest);
    expect(one.salt).not.toBe(two.salt);
    expect(await verifyA('srv-same-1', VALUE)).toMatchObject({ ok: true });
    expect(await verifyA('srv-same-2', VALUE)).toMatchObject({ ok: true });
  });

  // ── verify ───────────────────────────────────────────────────────────────

  it('verify allows the value and denies every other, through the real store', async () => {
    await setA('srv-ver', { mode: 'custom', value: VALUE });
    expect(await verifyA('srv-ver', VALUE)).toEqual({ ok: true, generation: 1, source: 'custom', previous: false });
    for (const wrong of [OTHER, `${VALUE}x`, VALUE.slice(0, -1), VALUE.toLowerCase(), ` ${VALUE}`, '', undefined, 5, 'x'.repeat(300), `cpeer_${'a'.repeat(64)}`]) {
      expect(await verifyA('srv-ver', wrong), String(wrong)).toEqual({ ok: false, reason: 'mismatch' });
    }
    expect(await verifyA('srv-none', VALUE)).toEqual({ ok: false, reason: 'no_secret' });
  });

  it('two workspaces with the same typed value never meet, even for the same server id', async () => {
    await setA('srv-shared', { mode: 'custom', value: VALUE });
    // The other workspace has none yet: the value opens nothing there.
    expect(await inTenant(dbB, () => verifyHeaderSecret(db, refB('srv-shared'), VALUE, NOW))).toEqual({ ok: false, reason: 'no_secret' });
    // It then sets the SAME typed value for the same server id: separate documents, separate digests, no "already taken" signal.
    const second = await inTenant(dbB, () => setHeaderSecret(db, targetB('srv-shared'), { mode: 'custom', value: VALUE }, opts()));
    expect(second.status).toMatchObject({ set: true, generation: 1 });
    const a = (await rawDoc(dbA, 'srv-shared'))!;
    const b = (await rawDoc(dbB, 'srv-shared'))!;
    expect(a.digest).not.toBe(b.digest);
    expect(a.tenantId).toBe(tenantA);
    expect(b.tenantId).toBe(tenantB);
    expect(await verifyA('srv-shared', VALUE)).toMatchObject({ ok: true });
    expect(await inTenant(dbB, () => verifyHeaderSecret(db, refB('srv-shared'), VALUE, NOW))).toMatchObject({ ok: true });
    // Each workspace's secret is its own: replacing one leaves the other alone.
    await inTenant(dbB, () => setHeaderSecret(db, targetB('srv-shared'), { mode: 'custom', value: OTHER }, opts()));
    expect(await verifyA('srv-shared', VALUE)).toMatchObject({ ok: true });
    expect(await verifyA('srv-shared', OTHER)).toEqual({ ok: false, reason: 'mismatch' });
    expect(await inTenant(dbB, () => verifyHeaderSecret(db, refB('srv-shared'), VALUE, NOW))).toEqual({ ok: false, reason: 'mismatch' });
    // Revoking in one leaves the other.
    await revokeA('srv-shared');
    expect(await verifyA('srv-shared', VALUE)).toEqual({ ok: false, reason: 'no_secret' });
    expect(await inTenant(dbB, () => verifyHeaderSecret(db, refB('srv-shared'), OTHER, NOW))).toMatchObject({ ok: true });
  });

  it('a document carried into another workspace does not verify there, with its ids as they were or rewritten', async () => {
    await setA('srv-copy', { mode: 'custom', value: VALUE });
    const doc = (await rawDoc(dbA, 'srv-copy'))!;
    await seedRaw(dbB, 'srv-copy', doc);
    expect(await inTenant(dbB, () => verifyHeaderSecret(db, refB('srv-copy'), VALUE, NOW))).toEqual({ ok: false, reason: 'no_secret' });
    await seedRaw(dbB, 'srv-copy', { ...doc, tenantId: tenantB });
    expect(await inTenant(dbB, () => verifyHeaderSecret(db, refB('srv-copy'), VALUE, NOW))).toEqual({ ok: false, reason: 'mismatch' });
    // And under another server id of the same workspace.
    await seedRaw(dbA, 'srv-copy-2', { ...doc, serverId: 'srv-copy-2' });
    expect(await verifyA('srv-copy-2', VALUE)).toEqual({ ok: false, reason: 'mismatch' });
    expect(await verifyA('srv-copy', VALUE)).toMatchObject({ ok: true });
  });

  // ── replace ──────────────────────────────────────────────────────────────

  it('replace without an overlap: generation 2, the old value stops at once, no overlap in the document', async () => {
    await setA('srv-rep', { mode: 'custom', value: VALUE });
    const result = await setA('srv-rep', { mode: 'custom', value: OTHER }, { now: later(60) });
    expect(result.replaced).toBe(true);
    expect(result.status).toMatchObject({ generation: 2 });
    const doc = (await rawDoc(dbA, 'srv-rep'))!;
    expect(Object.keys(doc)).toEqual(DOC_KEYS);
    expect(doc.generation).toBe(2);
    expect(holes(doc)).toEqual([]);
    expect(await verifyA('srv-rep', OTHER, later(60))).toEqual({ ok: true, generation: 2, source: 'custom', previous: false });
    expect(await verifyA('srv-rep', VALUE, later(60))).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('replace with an overlap: both work until it ends, then only the new one; the document keeps one overlap, ISO, no nulls', async () => {
    const generated = await setA('srv-grace', { mode: 'generate' });
    await setA('srv-grace', { mode: 'custom', value: OTHER }, { graceSeconds: 3600 });
    const doc = (await rawDoc(dbA, 'srv-grace'))!;
    expect(Object.keys(doc)).toEqual([...DOC_KEYS, 'previous']);
    expect(holes(doc)).toEqual([]);
    const previous = doc.previous as Raw;
    expect(Object.keys(previous)).toEqual(['digest', 'salt', 'generation', 'source', 'expiresAt']);
    expect(previous).toMatchObject({ generation: 1, source: 'generated', expiresAt: later(3600).toISOString() });
    expect(previous.expiresAt).toMatch(ISO);
    expect(JSON.stringify(doc)).not.toContain(generated.value!.slice(0, 8));

    expect(await verifyA('srv-grace', generated.value, later(10))).toEqual({ ok: true, generation: 1, source: 'generated', previous: true });
    expect(await verifyA('srv-grace', OTHER, later(10))).toEqual({ ok: true, generation: 2, source: 'custom', previous: false });
    expect((await statusA('srv-grace', later(3599))).previousValidUntil).toBe(later(3600).toISOString());
    expect(await verifyA('srv-grace', generated.value, later(3599))).toMatchObject({ ok: true, previous: true });
    expect(await verifyA('srv-grace', generated.value, later(3600))).toEqual({ ok: false, reason: 'mismatch' });
    expect('previousValidUntil' in (await statusA('srv-grace', later(3600)))).toBe(false);
    expect(await verifyA('srv-grace', OTHER, later(3600))).toMatchObject({ ok: true });

    // A third replace with an overlap keeps only the one before it.
    await setA('srv-grace', { mode: 'custom', value: THIRD }, { graceSeconds: 600, now: later(7200) });
    expect(await verifyA('srv-grace', OTHER, later(7300))).toMatchObject({ ok: true, generation: 2, previous: true });
    expect(await verifyA('srv-grace', generated.value, later(7300))).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('an overlap of more than 24 hours is refused and writes nothing', async () => {
    await setA('srv-grace-bad', { mode: 'custom', value: VALUE });
    const error = await setA('srv-grace-bad', { mode: 'custom', value: OTHER }, { graceSeconds: 86_401 }).then(() => null, (e: unknown) => e as HeaderSecretError);
    expect(error).toMatchObject({ code: 'invalid_header_secret', field: 'graceSeconds' });
    expect((await rawDoc(dbA, 'srv-grace-bad'))!.generation).toBe(1);
    await setA('srv-grace-bad', { mode: 'custom', value: OTHER }, { graceSeconds: 86_400 });
    expect((await rawDoc(dbA, 'srv-grace-bad'))!.generation).toBe(2);
  });

  it('two admins replacing at once: the provider lets exactly one win', async () => {
    await setA('srv-race', { mode: 'custom', value: VALUE });
    const settled = await Promise.allSettled([
      setA('srv-race', { mode: 'custom', value: OTHER }, { setBy: 'admin-a' }),
      setA('srv-race', { mode: 'custom', value: THIRD }, { setBy: 'admin-b' }),
    ]);
    expect(settled.map((s) => s.status).sort()).toEqual(['fulfilled', 'rejected']);
    const lost = (settled.find((s) => s.status === 'rejected') as PromiseRejectedResult).reason as HeaderSecretError;
    expect(lost).toBeInstanceOf(HeaderSecretError);
    expect(lost.code).toBe('header_secret_changed');
    expect((await rawDoc(dbA, 'srv-race'))!.generation).toBe(2);
    const winner = settled.find((s) => s.status === 'fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<typeof setA>>>;
    const winnerValue = winner.value.status.setBy === 'admin-a' ? OTHER : THIRD;
    const loserValue = winnerValue === OTHER ? THIRD : OTHER;
    expect(await verifyA('srv-race', winnerValue)).toMatchObject({ ok: true, generation: 2 });
    expect(await verifyA('srv-race', loserValue)).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('two first sets at once: exactly one is created', async () => {
    const settled = await Promise.allSettled([
      setA('srv-race-new', { mode: 'custom', value: VALUE }, { setBy: 'admin-a' }),
      setA('srv-race-new', { mode: 'custom', value: OTHER }, { setBy: 'admin-b' }),
    ]);
    expect(settled.map((s) => s.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(((settled.find((s) => s.status === 'rejected') as PromiseRejectedResult).reason as HeaderSecretError).code).toBe('header_secret_changed');
    expect((await rawDoc(dbA, 'srv-race-new'))!.generation).toBe(1);
  });

  // ── revoke ───────────────────────────────────────────────────────────────

  it('revoke removes the document at once: nothing verifies, the status is not set, a second revoke is a no-op', async () => {
    await setA('srv-rev', { mode: 'custom', value: VALUE });
    await setA('srv-rev', { mode: 'custom', value: OTHER }, { graceSeconds: 3600 });
    expect(await verifyA('srv-rev', VALUE)).toMatchObject({ ok: true, previous: true });
    expect(await revokeA('srv-rev')).toEqual({ revoked: true });
    expect(await rawDoc(dbA, 'srv-rev')).toBeUndefined();
    expect(await verifyA('srv-rev', OTHER)).toEqual({ ok: false, reason: 'no_secret' });
    expect(await verifyA('srv-rev', VALUE)).toEqual({ ok: false, reason: 'no_secret' });
    expect(await statusA('srv-rev')).toEqual({ set: false });
    expect(await revokeA('srv-rev')).toEqual({ revoked: false });
    // Another server of the workspace is not touched.
    await setA('srv-rev-other', { mode: 'custom', value: VALUE });
    await revokeA('srv-rev');
    expect(await verifyA('srv-rev-other', VALUE)).toMatchObject({ ok: true });
    // A new secret after a revoke is a first set.
    const again = await setA('srv-rev', { mode: 'custom', value: THIRD });
    expect(again).toMatchObject({ replaced: false, status: { generation: 1 } });
    expect(await verifyA('srv-rev', VALUE)).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('revoke before any set (the store may not exist yet) is a quiet no-op', async () => {
    expect(await revokeA('srv-never')).toEqual({ revoked: false });
    expect(await statusA('srv-never')).toEqual({ set: false });
    expect(await verifyA('srv-never', VALUE)).toEqual({ ok: false, reason: 'no_secret' });
  });

  // ── the cascades of the server ───────────────────────────────────────────

  it('deleting the server removes its secret and audits the revoke; another server\'s secret stays', async () => {
    const server = await createServer('HS delete', { ...BASE, headerAuth: AUTH() });
    const keeper = await createServer('HS keeper', { ...BASE, headerAuth: AUTH() });
    await inTenant(dbA, () => setHeaderSecret(db, { ...targetA(idOf(server), server.key) }, { mode: 'custom', value: VALUE }, opts()));
    await inTenant(dbA, () => setHeaderSecret(db, { ...targetA(idOf(keeper), keeper.key) }, { mode: 'custom', value: OTHER }, opts()));
    expect(await rawDoc(dbA, idOf(server))).toBeDefined();

    expect(await deleteServer(server)).toBe(true);
    expect(await rawDoc(dbA, idOf(server))).toBeUndefined();
    expect(await verifyA(idOf(server), VALUE)).toEqual({ ok: false, reason: 'no_secret' });
    expect(await verifyA(idOf(keeper), OTHER)).toMatchObject({ ok: true });

    const revoke = await waitForRow(dbA, server.key, (r) => r.action === 'header_secret_revoke');
    expect(revoke.metadata).toMatchObject({ reason: 'server_deleted' });
    expect(revoke.performedBy).toBe(USER);
    await waitForRow(dbA, server.key, (r) => r.action === 'delete');
  });

  it('deleting a server that never had a secret writes no revoke row', async () => {
    const server = await createServer('HS plain');
    expect(await deleteServer(server)).toBe(true);
    await waitForRow(dbA, server.key, (r) => r.action === 'delete');
    expect((await auditRows(dbA, server.key)).some((r) => r.action === 'header_secret_revoke')).toBe(false);
  });

  it('clearing the header-authentication setting revokes the secret; switching it off, or saving without it, keeps it', async () => {
    const server = await createServer('HS clear', { ...BASE, headerAuth: AUTH() });
    const id = idOf(server);
    await inTenant(dbA, () => setHeaderSecret(db, targetA(id, server.key), { mode: 'custom', value: VALUE }, opts()));

    // Kept: another change, the setting left out (an older client), a rename of the header, switched off.
    await updateServer(server, { name: 'HS clear renamed' });
    await updateServer(server, { exposure: { ...BASE } });
    await updateServer(server, { exposure: { ...BASE, headerAuth: AUTH('Api-Key') } });
    await updateServer(server, { exposure: { ...BASE, headerAuth: { enabled: false } } });
    expect(await verifyA(id, VALUE)).toMatchObject({ ok: true, generation: 1 });
    expect(await rawDoc(dbA, id)).toBeDefined();
    expect((await auditRows(dbA, server.key)).some((r) => r.action === 'header_secret_revoke')).toBe(false);

    // Revoked: the setting cleared.
    await updateServer(server, { exposure: { ...BASE, headerAuth: null } });
    expect(await rawDoc(dbA, id)).toBeUndefined();
    expect(await verifyA(id, VALUE)).toEqual({ ok: false, reason: 'no_secret' });
    const revoke = await waitForRow(dbA, server.key, (r) => r.action === 'header_secret_revoke');
    expect(revoke.metadata).toMatchObject({ reason: 'header_auth_cleared' });
    expect(revoke.changes).toEqual({ headerSecret: { from: { set: true, source: 'custom', generation: 1 }, to: { set: false } } });
  });

  it('turning the setting off with an unusable name (it is then forgotten) also takes the secret', async () => {
    const server = await createServer('HS forget', { ...BASE, headerAuth: AUTH() });
    const id = idOf(server);
    await inTenant(dbA, () => setHeaderSecret(db, targetA(id, server.key), { mode: 'custom', value: VALUE }, opts()));
    await updateServer(server, { exposure: { ...BASE, headerAuth: { enabled: false, headerName: 'bad_name' } } });
    expect(await rawDoc(dbA, id)).toBeUndefined();
  });

  it('a save of the exposure on a server with no setting and no secret changes nothing and writes no revoke row', async () => {
    const server = await createServer('HS none');
    await updateServer(server, { exposure: { ...BASE } });
    await updateServer(server, { description: 'marker' });
    await waitForRow(dbA, server.key, (r) => r.action === 'update' && !!r.changes && 'description' in r.changes);
    expect((await auditRows(dbA, server.key)).some((r) => r.action === 'header_secret_revoke')).toBe(false);
  });

  // ── audit ────────────────────────────────────────────────────────────────

  it('set, replace and revoke are audited by the person, with the facts and nothing that identifies the value', async () => {
    const server = await createServer('HS audit', { ...BASE, headerAuth: AUTH() });
    const id = idOf(server);
    const target = targetA(id, server.key);
    const generated = await inTenant(dbA, () => setHeaderSecret(db, target, { mode: 'generate' }, opts()));
    await inTenant(dbA, () => setHeaderSecret(db, target, { mode: 'custom', value: VALUE }, opts({ graceSeconds: 600, setBy: 'user-2', audit: { performedBy: 'user-2', ipAddress: '10.0.0.2' } })));
    const digests = [(await rawDoc(dbA, id))!.digest as string, ((await rawDoc(dbA, id))!.previous as Raw).digest as string];
    const salts = [(await rawDoc(dbA, id))!.salt as string, ((await rawDoc(dbA, id))!.previous as Raw).salt as string];
    await inTenant(dbA, () => revokeHeaderSecret(db, target, { reason: 'admin', performedBy: 'user-3', audit: { performedBy: 'user-3', userAgent: 'agent/1' } }));

    const rows = (await auditRows(dbA, server.key)).filter((r) => r.action.startsWith('header_secret_')).sort((a, b) => a.action.localeCompare(b.action));
    expect(rows.map((r) => r.action)).toEqual(['header_secret_revoke', 'header_secret_rotate', 'header_secret_set']);
    const byAction = Object.fromEntries(rows.map((r) => [r.action, r]));
    expect(byAction.header_secret_set).toMatchObject({ performedBy: USER, ipAddress: '10.0.0.1', serverId: id, serverKey: server.key, tenantId: tenantA });
    expect(byAction.header_secret_set.changes).toEqual({
      headerSecret: { from: { set: false }, to: { set: true, source: 'generated', generation: 1, length: 49, hint: generated.value!.slice(-4) } },
    });
    expect(byAction.header_secret_rotate.performedBy).toBe('user-2');
    expect(byAction.header_secret_rotate.changes).toEqual({
      headerSecret: {
        from: { set: true, source: 'generated', generation: 1 },
        to: { set: true, source: 'custom', generation: 2, length: VALUE.length, graceSeconds: 600 },
      },
    });
    expect(byAction.header_secret_revoke.performedBy).toBe('user-3');
    expect(byAction.header_secret_revoke.metadata).toMatchObject({ reason: 'admin' });
    expect(byAction.header_secret_revoke.changes).toEqual({ headerSecret: { from: { set: true, source: 'custom', generation: 2 }, to: { set: false } } });

    const text = JSON.stringify(rows);
    expect(text).not.toContain(generated.value!);
    for (const piece of windows(generated.value!, 8)) expect(text).not.toContain(piece);
    for (const piece of windows(VALUE, 5)) expect(text).not.toContain(piece);
    for (const secret of [...digests, ...salts]) expect(text).not.toContain(secret);
    // The server's own audit trail (create, exposure changes) carries nothing of it either.
    const all = JSON.stringify(await auditRows(dbA, server.key));
    for (const secret of [...digests, ...salts, VALUE]) expect(all).not.toContain(secret);
  });

  it('a typed value shows its length and no hint in the audit row; a refused save writes no row', async () => {
    const server = await createServer('HS audit typed', { ...BASE, headerAuth: AUTH() });
    const target = targetA(idOf(server), server.key);
    await inTenant(dbA, () => setHeaderSecret(db, target, { mode: 'custom', value: VALUE }, opts()));
    const row = (await auditRows(dbA, server.key)).find((r) => r.action === 'header_secret_set')!;
    expect(row.changes).toEqual({ headerSecret: { from: { set: false }, to: { set: true, source: 'custom', generation: 1, length: VALUE.length } } });
    await expect(inTenant(dbA, () => setHeaderSecret(db, target, { mode: 'custom', value: 'short' }, opts()))).rejects.toMatchObject({ code: 'invalid_header_secret' });
    expect((await auditRows(dbA, server.key)).filter((r) => r.action.startsWith('header_secret_'))).toHaveLength(1);
  });

  it('an API token as the secret is refused outright (acceptWeak cannot override): no document, no row, and a secret already set stays', async () => {
    const token = `cpeer_${'0123456789abcdef'.repeat(4)}`;
    const server = await createServer('HS api token', { ...BASE, headerAuth: AUTH() });
    const id = idOf(server);
    const target = targetA(id, server.key);
    const attempt = (value: string, over: Record<string, unknown> = {}) =>
      inTenant(dbA, () => setHeaderSecret(db, target, { mode: 'custom', value }, opts(over))).then(() => null, (e: unknown) => e as HeaderSecretError);

    // first set: nothing exists, nothing may appear
    for (const value of [token, `Bearer ${token}`, `x-${token}-y`]) {
      for (const acceptWeak of [true, false, undefined]) {
        const error = await attempt(value, { acceptWeak });
        expect(error, `${value.slice(0, 10)} ${String(acceptWeak)}`).toMatchObject({ code: 'header_secret_is_api_token', field: 'value' });
        expect(error!.warnings).toBeUndefined();
        expect(`${error!.message}${String(error)}`).not.toContain('cpeer_');
      }
    }
    expect(await rawDoc(dbA, id)).toBeUndefined();
    expect(await verifyA(id, token)).toEqual({ ok: false, reason: 'no_secret' });

    // a secret that is set stays as it was: same generation, same value, no overlap, no new row
    await inTenant(dbA, () => setHeaderSecret(db, target, { mode: 'custom', value: VALUE }, opts()));
    const before = JSON.stringify(await rawDoc(dbA, id));
    expect(await attempt(token, { acceptWeak: true, graceSeconds: 60 })).toMatchObject({ code: 'header_secret_is_api_token' });
    expect(JSON.stringify(await rawDoc(dbA, id))).toBe(before);
    expect(await verifyA(id, VALUE)).toMatchObject({ ok: true, generation: 1 });
    expect(await verifyA(id, token)).toEqual({ ok: false, reason: 'mismatch' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await auditRows(dbA, server.key)).filter((r) => r.action.startsWith('header_secret_'))).toHaveLength(1);
    // and the secret generated for a server is never refused for any of this
    const generated = await inTenant(dbA, () => setHeaderSecret(db, target, { mode: 'generate' }, opts({ acceptWeak: true })));
    expect(generated.status).toMatchObject({ set: true, source: 'generated', generation: 2 });
  });

  // ── hand-seeded documents ────────────────────────────────────────────────

  it('`null` where optional parts would be (what MongoDB keeps for an undefined) reads as absent: it verifies, with no hint and no overlap', async () => {
    await setA('srv-seed-null', { mode: 'custom', value: VALUE });
    const doc = (await rawDoc(dbA, 'srv-seed-null'))!;
    await seedRaw(dbA, 'srv-seed-null', { ...doc, hint: null, previous: null });
    expect((await rawDoc(dbA, 'srv-seed-null'))!.previous).toBeNull();
    expect(await verifyA('srv-seed-null', VALUE)).toMatchObject({ ok: true, generation: 1 });
    expect(await statusA('srv-seed-null')).toEqual({ set: true, source: 'custom', length: VALUE.length, generation: 1, setAt: NOW.toISOString(), setBy: USER });
    // A replace over it writes a clean document again: no null left behind.
    await setA('srv-seed-null', { mode: 'custom', value: OTHER });
    expect(holes(await rawDoc(dbA, 'srv-seed-null'))).toEqual([]);
  });

  it('a malformed overlap grants nothing and leaves the current secret working', async () => {
    await setA('srv-seed-prev', { mode: 'custom', value: VALUE });
    await setA('srv-seed-prev', { mode: 'custom', value: OTHER }, { graceSeconds: 600 });
    const doc = (await rawDoc(dbA, 'srv-seed-prev'))!;
    await seedRaw(dbA, 'srv-seed-prev', { ...doc, previous: { ...(doc.previous as Raw), digest: null, expiresAt: null } });
    expect(await verifyA('srv-seed-prev', VALUE, later(10))).toEqual({ ok: false, reason: 'mismatch' });
    expect(await verifyA('srv-seed-prev', OTHER, later(10))).toMatchObject({ ok: true, generation: 2 });
  });

  it.each([
    ['an empty document', {}],
    ['a null digest', { v: 1, digest: null }],
    ['another version', { v: 7 }],
    ['a generation as text', { generation: '1' }],
  ])('%s is not a secret: not set, nothing verifies, and a set replaces it', async (_label, patch) => {
    await setA('srv-seed-bad', { mode: 'custom', value: VALUE });
    const doc = (await rawDoc(dbA, 'srv-seed-bad'))!;
    await seedRaw(dbA, 'srv-seed-bad', Object.keys(patch).length === 0 ? {} : { ...doc, ...patch });
    expect(await statusA('srv-seed-bad')).toEqual({ set: false });
    expect(await verifyA('srv-seed-bad', VALUE)).toEqual({ ok: false, reason: 'no_secret' });
    const result = await setA('srv-seed-bad', { mode: 'custom', value: OTHER });
    expect(result).toMatchObject({ replaced: false, status: { set: true, generation: 1 } });
    expect(await verifyA('srv-seed-bad', OTHER)).toMatchObject({ ok: true });
    expect(holes(await rawDoc(dbA, 'srv-seed-bad'))).toEqual([]);
  });

  it('a revoke removes an unusable document without a row; with no document at all it does nothing', async () => {
    await seedRaw(dbA, 'srv-seed-rev', { v: 1, digest: null });
    expect(await revokeA('srv-seed-rev')).toEqual({ revoked: true });
    expect(await rawDoc(dbA, 'srv-seed-rev')).toBeUndefined();
    expect(await revokeA('srv-seed-rev')).toEqual({ revoked: false });
  });
});
