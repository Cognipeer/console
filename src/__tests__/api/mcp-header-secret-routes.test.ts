/**
 * The dashboard routes of a server's connector secret, with the real route gates and policy engine over a REAL
 * provider (SQLite and MongoDB), the real secret store and the real audit writer:
 *
 *   POST   /api/mcp/:id/header-secret   set or replace (MCP admin)
 *   DELETE /api/mcp/:id/header-secret   revoke (MCP write)
 *   GET    /api/mcp/:id                 carries `headerSecret`, the status and never the secret
 *
 * - a generated value is in the answer of the call that made it, once, with `Cache-Control: no-store`; a typed value
 *   is never in any answer; neither is in a read, a log line or an audit row (a negative control proves the scan);
 * - a typed value the policy refuses is a 400 that names the field and never repeats the value; a weak typed value
 *   (low variety, built from the server's or workspace's name, a common value or pattern) is a 400 `weak_header_secret`
 *   with the warning codes unless the body confirms it with `acceptWeak: true` (a real boolean), and a confirmed one
 *   leaves only `weakAccepted: true` in the audit row; a generated secret is never refused for this;
 * - an API token typed as the secret (whole, or inside a longer value) is a hard 400 `header_secret_is_api_token` that
 *   `acceptWeak` cannot override: nothing is stored, audited or echoed, a secret already set stays, and a generated
 *   secret is never refused for it;
 * - a replace advances the generation, and with an overlap the old value keeps working until it ends;
 * - header authentication off, a public server, and a browser or composite-with-browser server are 409; an agent's
 *   own server, another workspace's server and another project's server are 404;
 * - who may do what: set needs MCP admin, revoke needs write, a viewer may do neither, and a refused call changes nothing.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/core/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/logger')>()),
  createLogger: () => hoisted.log,
  logger: hoisted.log,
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
import type { DatabaseProvider, IMcpAuditLog, IUser } from '@/lib/database';
import { drainPendingTasks } from '@/lib/core/asyncTask';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetProjectNarrowingCachesForTests } from '@/lib/iam/projectNarrowing';
import { createApiTokenSecret } from '@/lib/services/apiTokens/tokenHashing';
import { getHeaderSecretStatus, verifyHeaderSecret } from '@/lib/services/mcp/headerSecret';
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

type Who = 'owner' | 'admin' | 'member' | 'viewer';

interface Tenant extends ConnectorTenant {
  /** A second project of the workspace, which no user has as the active one. */
  otherProjectId: string;
  users: Record<Who, IUser>;
}

const AUTH = { enabled: true, headerName: 'X-API-Key' };
const GENERATED = /^cpmcp_[A-Za-z0-9_-]{43}$/;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (res: { body: string }) => parseJsonBody<any>(res.body);

/** Every value a test typed or was given: none may turn up where a secret does not belong. */
const issued = new Set<string>();
const leaks = (text: string) => [...issued].filter((secret) => text.includes(secret));

function dump(value: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(value, (_key, item) => {
    if (item instanceof Error) return { name: item.name, message: item.message };
    if (typeof item === 'object' && item !== null) {
      if (seen.has(item)) return '[circular]';
      seen.add(item);
    }
    return item;
  }) ?? '';
}

describeForEachProvider('MCP connector secret: dashboard routes', (getDb) => {
  let db: DatabaseProvider;
  let app: FastifyInstance;
  let seq = 0;
  let tenantA: Tenant;
  let tenantB: Tenant;
  const transcript: unknown[] = [];

  const inTenant = <T>(dbName: string, fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  async function build(label: string): Promise<Tenant> {
    const slug = `mcphs-${label}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: `HS ${label}`, slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    const id = String(row._id);
    return inTenant(dbName, async () => {
      const mk = (name: string, role: 'owner' | 'user', servicePermissions?: Record<string, string>) => db.createUser({
        tenantId: id, email: `${name}@${slug}.example`, name, password: '$2b$10$x', role, licenseId: 'FREE', features: [],
        ...(servicePermissions ? { servicePermissions } : {}),
      } as never);
      const pj1 = String((await db.createProject({ tenantId: id, key: 'pj1', name: 'Project One', createdBy: 'x' }))._id);
      const pj2 = String((await db.createProject({ tenantId: id, key: 'pj2', name: 'Project Two', createdBy: 'x' }))._id);
      const users: Record<Who, IUser> = {
        owner: await mk('owner', 'owner'),
        admin: await mk('admin', 'user', { mcp: 'admin' }),
        member: await mk('member', 'user', { mcp: 'write' }),
        viewer: await mk('viewer', 'user', { mcp: 'read' }),
      };
      for (const user of Object.values(users)) {
        await db.upsertUserProject({ tenantId: id, userId: String(user._id), projectId: pj1, role: 'member' } as never);
      }
      return { dbName, id, projectId: pj1, otherProjectId: pj2, users };
    });
  }

  const sessionHeaders = (t: Tenant, who: Who) => ({
    'x-tenant-db-name': t.dbName,
    'x-tenant-id': t.id,
    'x-tenant-slug': 'mcphs',
    'x-user-id': String(t.users[who]._id),
    'x-user-role': String(t.users[who].role),
    'x-user-email': String(t.users[who].email),
    'x-license-type': 'FREE',
    cookie: `active_project_id=${t.projectId}`,
  });

  async function request(method: 'GET' | 'POST' | 'DELETE', t: Tenant, who: Who, serverId: string, body?: unknown, raw?: string) {
    const res = await app.inject({
      method,
      url: `/api/mcp/${serverId}${method === 'GET' ? '' : '/header-secret'}`,
      headers: { ...sessionHeaders(t, who), ...(body !== undefined || raw !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(raw !== undefined ? { payload: raw } : body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    transcript.push({ status: res.statusCode, headers: res.headers, body: res.body });
    return res;
  }
  const set = (t: Tenant, who: Who, serverId: string, body?: unknown, raw?: string) => request('POST', t, who, serverId, body, raw);
  const revoke = (t: Tenant, who: Who, serverId: string) => request('DELETE', t, who, serverId);
  const detail = (t: Tenant, who: Who, serverId: string) => request('GET', t, who, serverId);

  async function server(label: string, options: ConnectorServerOptions & { tenant?: Tenant; project?: 'other' } = {}) {
    seq += 1;
    const { tenant = tenantA, project, ...rest } = options;
    const home: ConnectorTenant = project === 'other' ? { ...tenant, projectId: tenant.otherProjectId } : tenant;
    const created = await seedConnectorServer(db, home, `${label}-${seq}`, { headerAuth: AUTH, ...rest });
    return { tenant: home, row: created, id: String(created._id), target: connectorTarget(home, created) };
  }

  const statusOf = (s: { tenant: ConnectorTenant; target: ReturnType<typeof connectorTarget> }) =>
    inTenant(s.tenant.dbName, () => getHeaderSecretStatus(db, s.target));
  const verify = (s: { tenant: ConnectorTenant; target: ReturnType<typeof connectorTarget> }, value: string) =>
    inTenant(s.tenant.dbName, () => verifyHeaderSecret(db, s.target, value));

  async function auditRows(s: { tenant: ConnectorTenant; row: { key: string } }, action?: string, expected = 0): Promise<IMcpAuditLog[]> {
    let rows: IMcpAuditLog[] = [];
    for (let i = 0; i < 100; i += 1) {
      await drainPendingTasks();
      rows = await inTenant(s.tenant.dbName, () => db.listMcpAuditLogs({
        projectId: s.tenant.projectId, serverKey: s.row.key, ...(action ? { action } : {}), limit: 50,
      }));
      if (rows.length >= expected) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return rows;
  }

  beforeAll(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    tenantA = await build('a');
    tenantB = await build('b');
    app = await createFastifyApiTestApp(async (instance) => {
      await instance.register(mcpApiPlugin);
    }, { rawJsonBody: true });
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    await drainPendingTasks();
    await app?.close();
  });

  beforeEach(() => {
    for (const fn of Object.values(hoisted.log)) fn.mockClear();
    transcript.length = 0;
    resetPrincipalCacheForTests();
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    resetProjectNarrowingCachesForTests();
  });

  afterEach(() => {
    // The generated value is in the answer that made it (and in nothing else); what a test typed is in no answer at all.
    const everything = dump({ log: Object.values(hoisted.log).map((fn) => fn.mock.calls) });
    expect(leaks(everything), 'a secret is in a log line').toEqual([]);
  });

  // ── generate ─────────────────────────────────────────────────────────────

  it('generates a secret: shown once, with no-store, and in no read afterwards', async () => {
    const s = await server('gen');
    const res = await set(tenantA, 'admin', s.id, { mode: 'generate' });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = json(res);
    expect(body.value).toMatch(GENERATED);
    issued.add(body.value);
    expect(body.headerSecret).toMatchObject({ set: true, source: 'generated', generation: 1, length: body.value.length, hint: body.value.slice(-4), setBy: String(tenantA.users.admin._id) });
    expect(Object.keys(body.headerSecret).sort()).toEqual(['generation', 'hint', 'length', 'set', 'setAt', 'setBy', 'source']);
    expect(Object.keys(body).sort()).toEqual(['headerSecret', 'value']);

    // negative control: the scan finds the value where it is, so its silence elsewhere means something
    expect(leaks(res.body)).toEqual([body.value]);

    const read = await detail(tenantA, 'owner', s.id);
    expect(read.statusCode).toBe(200);
    expect(json(read).headerSecret).toEqual(body.headerSecret);
    expect(leaks(read.body)).toEqual([]);
    for (const forbidden of ['digest', 'salt', 'hash']) expect(read.body.toLowerCase()).not.toContain(forbidden);

    // the stored value verifies, nothing else does
    expect(await verify(s, body.value)).toMatchObject({ ok: true, generation: 1, source: 'generated' });
    expect(await verify(s, `${body.value}x`)).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('replaces a secret: generation 2, a different value, the old one stops at once', async () => {
    const s = await server('replace');
    const first = json(await set(tenantA, 'admin', s.id, { mode: 'generate' }));
    issued.add(first.value);
    const res = await set(tenantA, 'admin', s.id, { mode: 'generate' });
    expect(res.statusCode, res.body).toBe(200);
    const second = json(res);
    issued.add(second.value);
    expect(second.value).not.toBe(first.value);
    expect(second.headerSecret).toMatchObject({ generation: 2, source: 'generated' });
    expect(await verify(s, first.value)).toEqual({ ok: false, reason: 'mismatch' });
    expect(await verify(s, second.value)).toMatchObject({ ok: true, generation: 2 });
  });

  it('replaces with an overlap: the old value works until it ends, and the status says when', async () => {
    const s = await server('overlap');
    const first = json(await set(tenantA, 'admin', s.id, { mode: 'generate' }));
    issued.add(first.value);
    const res = await set(tenantA, 'admin', s.id, { mode: 'generate', graceSeconds: 3600 });
    expect(res.statusCode, res.body).toBe(200);
    const second = json(res);
    issued.add(second.value);
    expect(await verify(s, first.value)).toMatchObject({ ok: true, generation: 1, previous: true });
    expect(await verify(s, second.value)).toMatchObject({ ok: true, generation: 2 });
    const until = Date.parse(second.headerSecret.previousValidUntil);
    expect(until).toBeGreaterThan(Date.now() + 3500_000);
    expect(until).toBeLessThanOrEqual(Date.now() + 3600_000 + 5_000);
    expect(json(await detail(tenantA, 'owner', s.id)).headerSecret.previousValidUntil).toBe(second.headerSecret.previousValidUntil);
  });

  // ── custom ───────────────────────────────────────────────────────────────

  it('takes a typed secret and never gives it back', async () => {
    const s = await server('custom');
    const value = 'Typed-secret-0042!';
    issued.add(value);
    const res = await set(tenantA, 'admin', s.id, { mode: 'custom', value });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(Object.keys(json(res)).sort()).toEqual(['headerSecret']);
    expect(json(res).headerSecret).toMatchObject({ set: true, source: 'custom', generation: 1, length: value.length });
    expect(json(res).headerSecret.hint).toBeUndefined();
    expect(leaks(res.body)).toEqual([]);
    expect(leaks((await detail(tenantA, 'owner', s.id)).body)).toEqual([]);
    expect(await verify(s, value)).toMatchObject({ ok: true, source: 'custom' });
  });

  it('refuses a weak typed value with its warning codes unless it is confirmed, and stores nothing', async () => {
    const s = await server('weak');
    const cases: Array<[string, string, string[]]> = [
      ['low variety and a pattern', 'aaaaaaaaaaaaaaaa', ['low_variety', 'common']],
      ['a common value', 'password12345', ['common']],
      // the server's key, and the workspace's slug the screen cannot know: both found by the server
      ['the server key', `Kq7!${s.row.key}!w2Zx`, ['context']],
      ['the workspace slug', 'Kq7!mcphs!w2Zx9', ['context']],
    ];
    for (const [label, value, codes] of cases) {
      issued.add(value);
      for (const body of [{ mode: 'custom', value }, { mode: 'custom', value, acceptWeak: false }]) {
        const res = await set(tenantA, 'admin', s.id, body);
        expect(res.statusCode, `${label}: ${res.body}`).toBe(400);
        expect(json(res), label).toEqual({ error: expect.any(String), code: 'weak_header_secret', warnings: codes });
        expect(leaks(res.body), label).toEqual([]);
      }
    }
    expect((await statusOf(s)).set).toBe(false);
    expect(await auditRows(s)).toEqual([]);
  });

  it('a confirmed weak value is saved with its warnings; the audit row says only that a weak value was accepted', async () => {
    const s = await server('weak-ok');
    const value = 'aaaaaaaaaaaaaaaa';
    issued.add(value);
    const res = await set(tenantA, 'admin', s.id, { mode: 'custom', value, acceptWeak: true });
    expect(res.statusCode, res.body).toBe(201);
    expect(json(res).warnings).toEqual(['low_variety', 'common']);
    expect(leaks(res.body)).toEqual([]);
    expect(await verify(s, value)).toMatchObject({ ok: true });

    const rows = await auditRows(s, 'header_secret_set', 1);
    expect(rows).toHaveLength(1);
    expect(rows[0].changes).toEqual({ headerSecret: { from: { set: false }, to: { set: true, source: 'custom', generation: 1, length: value.length, weakAccepted: true } } });
    const text = dump(rows);
    for (let i = 0; i + 4 <= value.length; i += 1) expect(text).not.toContain(value.slice(i, i + 4));
    expect(text).not.toMatch(/low_variety|common|warning/i);

    // a replace by a weak value needs the confirmation again, and its row says so
    const again = await set(tenantA, 'admin', s.id, { mode: 'custom', value: 'password12345' });
    expect(again.statusCode, again.body).toBe(400);
    expect(await verify(s, value)).toMatchObject({ ok: true, generation: 1 });
    const replaced = await set(tenantA, 'admin', s.id, { mode: 'custom', value: 'password12345', acceptWeak: true });
    expect(replaced.statusCode, replaced.body).toBe(200);
    const rotates = await auditRows(s, 'header_secret_rotate', 1);
    expect(rotates[0].changes).toMatchObject({ headerSecret: { to: { generation: 2, weakAccepted: true } } });
  });

  it('a strong typed value is saved with or without the flag, and its row has no `weakAccepted`', async () => {
    const s = await server('strong-flag');
    const typed = 'Typed-strong-secret-7!';
    issued.add(typed);
    const first = await set(tenantA, 'admin', s.id, { mode: 'custom', value: typed, acceptWeak: true });
    expect(first.statusCode, first.body).toBe(201);
    expect(json(first).warnings).toBeUndefined();
    const second = await set(tenantA, 'admin', s.id, { mode: 'custom', value: 'Typed-strong-secret-8!' });
    issued.add('Typed-strong-secret-8!');
    expect(second.statusCode, second.body).toBe(200);
    expect(dump(await auditRows(s, undefined, 2))).not.toContain('weakAccepted');
  });

  it('a generated secret is never refused for weakness, whatever acceptWeak says', async () => {
    const s = await server('gen-flag');
    for (const acceptWeak of [false, true]) {
      const res = await set(tenantA, 'admin', s.id, { mode: 'generate', acceptWeak });
      expect(res.statusCode, res.body).toBeLessThan(300);
      issued.add(json(res).value);
      expect(json(res).warnings).toBeUndefined();
    }
    expect(dump(await auditRows(s, undefined, 2))).not.toContain('weakAccepted');
  });

  it('acceptWeak must be a real boolean: anything else is a 400 on that field, nothing is stored', async () => {
    const s = await server('flag-type');
    const weak = 'aaaaaaaaaaaaaaaa';
    issued.add(weak);
    for (const acceptWeak of ['true', 'yes', 1, 0, null, [], [true], {}]) {
      for (const body of [{ mode: 'custom', value: weak, acceptWeak }, { mode: 'generate', acceptWeak }]) {
        const res = await set(tenantA, 'admin', s.id, body);
        expect(res.statusCode, `${JSON.stringify(acceptWeak)}: ${res.body}`).toBe(400);
        expect(json(res)).toMatchObject({ code: 'invalid_header_secret', field: 'acceptWeak' });
      }
    }
    expect((await statusOf(s)).set).toBe(false);
  });

  it('the weak check follows the server\'s state checks: a server that cannot take a secret answers 409, not a weak refusal', async () => {
    const off = await server('weak-off', { headerAuth: { enabled: false, headerName: 'X-API-Key' } });
    const res = await set(tenantA, 'admin', off.id, { mode: 'custom', value: 'aaaaaaaaaaaaaaaa' });
    expect(res.statusCode, res.body).toBe(409);
    expect(json(res)).toMatchObject({ code: 'header_auth_required' });
    // and who may not set a secret at all never learns about its strength
    expect((await set(tenantA, 'viewer', off.id, { mode: 'custom', value: 'aaaaaaaaaaaaaaaa' })).statusCode).toBe(403);
  });

  it('refuses a typed value outside the policy with a 400 that names the field and never repeats the value', async () => {
    const s = await server('policy');
    const cases: Array<[string, unknown]> = [
      ['short', 'tiny'],
      ['long', 'a1'.repeat(129)],
      ['charset', 'sécret-with-accent!'],
      ['line break', 'secret-with-line\nbreak-1'],
      ['edges', ' padded-secret-value '],
      ['not a string', 123456789012],
      ['missing', undefined],
      ['null', null],
    ];
    for (const [label, value] of cases) {
      if (typeof value === 'string') issued.add(value);
      const res = await set(tenantA, 'admin', s.id, { mode: 'custom', ...(value === undefined ? {} : { value }) });
      expect(res.statusCode, `${label}: ${res.body}`).toBe(400);
      expect(json(res), label).toMatchObject({ code: 'invalid_header_secret', field: 'value' });
      expect(typeof json(res).error, label).toBe('string');
      expect(leaks(res.body), label).toEqual([]);
    }
    expect((await statusOf(s)).set).toBe(false);
  });

  it('refuses an API token as the secret (whole or inside a longer value) with its own code; acceptWeak cannot override it', async () => {
    const s = await server('api-token');
    const token = createApiTokenSecret();
    issued.add(token);
    const cases: Array<[string, string]> = [
      ['the token', token],
      ['a Bearer prefix', `Bearer ${token}`],
      ['text around it', `my-${token}-x`],
    ];
    for (const [label, value] of cases) {
      issued.add(value);
      for (const extra of [{}, { acceptWeak: false }, { acceptWeak: true }]) {
        const res = await set(tenantA, 'admin', s.id, { mode: 'custom', value, ...extra });
        expect(res.statusCode, `${label} ${JSON.stringify(extra)}: ${res.body}`).toBe(400);
        expect(json(res), label).toEqual({ error: expect.any(String), code: 'header_secret_is_api_token', field: 'value' });
        // a fixed sentence: neither the value nor its prefix is repeated
        expect(leaks(res.body), label).toEqual([]);
        expect(res.body, label).not.toContain('cpeer_');
      }
    }
    // nothing stored, nothing audited, nothing logged as a fault, and the token does not open the connector
    expect((await statusOf(s)).set).toBe(false);
    expect(await verify(s, token)).toMatchObject({ ok: false });
    expect(await auditRows(s)).toEqual([]);
    expect(hoisted.log.error.mock.calls).toEqual([]);
  });

  it('an API token as the secret does not replace the secret that is set, and a generated secret is still made', async () => {
    const s = await server('api-token-keep');
    const typed = 'Typed-keep-secret-5!';
    issued.add(typed);
    expect((await set(tenantA, 'admin', s.id, { mode: 'custom', value: typed })).statusCode).toBe(201);
    const token = createApiTokenSecret();
    issued.add(token);
    const refused = await set(tenantA, 'admin', s.id, { mode: 'custom', value: token, acceptWeak: true, graceSeconds: 60 });
    expect(refused.statusCode, refused.body).toBe(400);
    expect(json(refused)).toMatchObject({ code: 'header_secret_is_api_token' });
    // still generation 1 and still the typed value; the token opens nothing
    expect(await statusOf(s)).toMatchObject({ set: true, generation: 1, source: 'custom' });
    expect(await verify(s, typed)).toMatchObject({ ok: true, generation: 1 });
    expect(await verify(s, token)).toEqual({ ok: false, reason: 'mismatch' });
    expect((await auditRows(s, 'header_secret_rotate')).length).toBe(0);
    // `generate` is not affected by anything about tokens
    const generated = await set(tenantA, 'admin', s.id, { mode: 'generate', acceptWeak: true });
    expect(generated.statusCode, generated.body).toBe(200);
    issued.add(json(generated).value);
    expect(json(generated).value).toMatch(GENERATED);
  });

  it('refuses a body that does not say what to do', async () => {
    const s = await server('body');
    const cases: Array<[string, unknown, string | undefined, string]> = [
      ['no body', undefined, undefined, 'mode'],
      ['not json', undefined, '{"mode":', 'mode'],
      ['an array', [], undefined, 'mode'],
      ['a string', 'generate', undefined, 'mode'],
      ['no mode', {}, undefined, 'mode'],
      ['an unknown mode', { mode: 'random' }, undefined, 'mode'],
      ['a mode in capitals', { mode: 'GENERATE' }, undefined, 'mode'],
      ['a negative overlap', { mode: 'generate', graceSeconds: -1 }, undefined, 'graceSeconds'],
      ['a fractional overlap', { mode: 'generate', graceSeconds: 1.5 }, undefined, 'graceSeconds'],
      ['an overlap over a day', { mode: 'generate', graceSeconds: 86_401 }, undefined, 'graceSeconds'],
      ['an overlap that is text', { mode: 'generate', graceSeconds: '60' }, undefined, 'graceSeconds'],
      ['a confirmation that is text', { mode: 'generate', acceptWeak: 'true' }, undefined, 'acceptWeak'],
      ['a confirmation that is a number', { mode: 'custom', value: 'Typed-strong-secret-7!', acceptWeak: 1 }, undefined, 'acceptWeak'],
    ];
    for (const [label, body, raw, field] of cases) {
      const res = await set(tenantA, 'admin', s.id, body, raw);
      expect(res.statusCode, `${label}: ${res.body}`).toBe(400);
      expect(json(res), label).toMatchObject({ code: 'invalid_header_secret', field });
    }
    expect((await statusOf(s)).set).toBe(false);
  });

  it('a bad body is refused before the server is looked at, but only after the caller may act', async () => {
    const res = await set(tenantA, 'admin', 'no-such-server', { mode: 'nonsense' });
    expect(res.statusCode).toBe(404);
    expect((await set(tenantA, 'viewer', 'no-such-server', { mode: 'nonsense' })).statusCode).toBe(403);
  });

  it('the body is checked before the server\'s state: a bad value or overlap is a 400 even where a secret could not be set', async () => {
    const off = await server('order-off', { headerAuth: { enabled: false, headerName: 'X-API-Key' } });
    const pub = await server('order-public', { accessMode: 'public' });
    for (const s of [off, pub]) {
      const badValue = await set(tenantA, 'admin', s.id, { mode: 'custom', value: 'short' });
      expect(badValue.statusCode, badValue.body).toBe(400);
      expect(json(badValue)).toMatchObject({ code: 'invalid_header_secret', field: 'value' });
      const badGrace = await set(tenantA, 'admin', s.id, { mode: 'generate', graceSeconds: 86_401 });
      expect(badGrace.statusCode, badGrace.body).toBe(400);
      expect(json(badGrace)).toMatchObject({ code: 'invalid_header_secret', field: 'graceSeconds' });
      // an API token is refused as a value before the state is read, too
      const badToken = await set(tenantA, 'admin', s.id, { mode: 'custom', value: createApiTokenSecret() });
      expect(badToken.statusCode, badToken.body).toBe(400);
      expect(json(badToken)).toMatchObject({ code: 'header_secret_is_api_token', field: 'value' });
      // and the same body, valid, reaches the state check
      expect((await set(tenantA, 'admin', s.id, { mode: 'generate' })).statusCode).toBe(409);
    }
  });

  // ── what the server must be ──────────────────────────────────────────────

  it('header authentication must be on', async () => {
    const off = await server('auth-off', { headerAuth: { enabled: false, headerName: 'X-API-Key' } });
    const none = await server('auth-none', { headerAuth: undefined });
    for (const s of [off, none]) {
      const res = await set(tenantA, 'admin', s.id, { mode: 'generate' });
      expect(res.statusCode, res.body).toBe(409);
      expect(json(res)).toMatchObject({ code: 'header_auth_required' });
      expect((await statusOf(s)).set).toBe(false);
    }
  });

  it('a public server, a browser server and a composite with a browser member are not available', async () => {
    const pub = await server('public', { accessMode: 'public' });
    const browser = await server('browser', { browser: true });
    const member = await server('member', { browser: true });
    const composite = await server('composite', { compositeOf: [member.id] });
    for (const s of [pub, browser, composite]) {
      const res = await set(tenantA, 'admin', s.id, { mode: 'generate' });
      expect(res.statusCode, res.body).toBe(409);
      expect(json(res)).toMatchObject({ code: 'header_secret_unsupported' });
      expect((await statusOf(s)).set).toBe(false);
    }
  });

  it('an agent\'s own server, another workspace\'s server and another project\'s server are not found', async () => {
    const agent = await server('agent', { owner: { kind: 'agent', agentId: 'agent-1' } });
    const elsewhere = await server('b-server', { tenant: tenantB });
    const otherProject = await server('pj2', { project: 'other' });
    for (const [label, s] of [['agent', agent], ['other workspace', elsewhere], ['other project', otherProject]] as const) {
      for (const who of ['owner', 'admin'] as const) {
        const res = await set(tenantA, who, s.id, { mode: 'generate' });
        expect(res.statusCode, `${label} set: ${res.body}`).toBe(404);
        expect(res.body, label).toBe(JSON.stringify({ error: 'MCP server not found' }));
      }
      const res = await revoke(tenantA, 'owner', s.id);
      expect(res.statusCode, `${label} revoke: ${res.body}`).toBe(404);
      expect(res.body, label).toBe(JSON.stringify({ error: 'MCP server not found' }));
      expect((await statusOf(s)).set, label).toBe(false);
    }
    // the other workspace's own owner is not blocked by this: it is that workspace's server
    expect((await set(tenantB, 'admin', elsewhere.id, { mode: 'generate' })).statusCode).toBe(201);
    // an id that does not exist at all answers the same
    const unknown = await set(tenantA, 'admin', '0123456789abcdef01234567', { mode: 'generate' });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.body).toBe(JSON.stringify({ error: 'MCP server not found' }));
  });

  it('the workspace\'s secret cannot be read or revoked from another workspace', async () => {
    const s = await server('cross');
    const made = json(await set(tenantA, 'admin', s.id, { mode: 'generate' }));
    issued.add(made.value);
    expect((await detail(tenantB, 'owner', s.id)).statusCode).toBe(404);
    expect((await revoke(tenantB, 'owner', s.id)).statusCode).toBe(404);
    expect((await set(tenantB, 'owner', s.id, { mode: 'generate' })).statusCode).toBe(404);
    expect(await verify(s, made.value)).toMatchObject({ ok: true, generation: 1 });
  });

  // ── who may ──────────────────────────────────────────────────────────────

  it('setting needs MCP admin: a member with write and a viewer are refused and nothing changes', async () => {
    const s = await server('rbac-set');
    for (const who of ['viewer', 'member'] as const) {
      const res = await set(tenantA, who, s.id, { mode: 'generate' });
      expect(res.statusCode, `${who}: ${res.body}`).toBe(403);
      expect(json(res).value).toBeUndefined();
    }
    expect((await statusOf(s)).set).toBe(false);
    expect((await set(tenantA, 'admin', s.id, { mode: 'generate' })).statusCode).toBe(201);
    const rbacOwner = await server('rbac-set-owner');
    expect((await set(tenantA, 'owner', rbacOwner.id, { mode: 'generate' })).statusCode).toBe(201);
  });

  it('replacing needs MCP admin too, and a refused replace leaves the secret as it was', async () => {
    const s = await server('rbac-replace');
    const made = json(await set(tenantA, 'admin', s.id, { mode: 'generate' }));
    issued.add(made.value);
    for (const who of ['viewer', 'member'] as const) {
      expect((await set(tenantA, who, s.id, { mode: 'custom', value: 'a-typed-secret-77' })).statusCode, who).toBe(403);
    }
    expect(await verify(s, made.value)).toMatchObject({ ok: true, generation: 1 });
    expect((await statusOf(s)).generation).toBe(1);
  });

  it('revoking needs MCP write: a viewer is refused and nothing changes, a member may', async () => {
    const s = await server('rbac-revoke');
    const made = json(await set(tenantA, 'admin', s.id, { mode: 'generate' }));
    issued.add(made.value);
    const refused = await revoke(tenantA, 'viewer', s.id);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(await verify(s, made.value)).toMatchObject({ ok: true });
    const done = await revoke(tenantA, 'member', s.id);
    expect(done.statusCode, done.body).toBe(200);
    expect(json(done)).toEqual({ success: true, revoked: true });
    expect(await verify(s, made.value)).toEqual({ ok: false, reason: 'no_secret' });
  });

  it('a viewer reads the status and never more than the status', async () => {
    const s = await server('rbac-read');
    const made = json(await set(tenantA, 'admin', s.id, { mode: 'generate' }));
    issued.add(made.value);
    const res = await detail(tenantA, 'viewer', s.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(json(res).headerSecret).toMatchObject({ set: true, generation: 1 });
    expect(leaks(res.body)).toEqual([]);
  });

  // ── revoke ───────────────────────────────────────────────────────────────

  it('revokes a secret, and revoking again (or with none) is a quiet no', async () => {
    const s = await server('revoke');
    const none = await revoke(tenantA, 'owner', s.id);
    expect(none.statusCode).toBe(200);
    expect(json(none)).toEqual({ success: true, revoked: false });
    const made = json(await set(tenantA, 'admin', s.id, { mode: 'generate' }));
    issued.add(made.value);
    const res = await revoke(tenantA, 'owner', s.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(json(res)).toEqual({ success: true, revoked: true });
    expect(await statusOf(s)).toEqual({ set: false });
    expect(json(await detail(tenantA, 'owner', s.id)).headerSecret).toEqual({ set: false });
    expect(json(await revoke(tenantA, 'owner', s.id))).toEqual({ success: true, revoked: false });
  });

  it('a revoke also ends the overlap, and a secret set again starts at generation 1', async () => {
    const s = await server('revoke-overlap');
    const first = json(await set(tenantA, 'admin', s.id, { mode: 'generate' }));
    issued.add(first.value);
    const second = json(await set(tenantA, 'admin', s.id, { mode: 'generate', graceSeconds: 600 }));
    issued.add(second.value);
    expect(await verify(s, first.value)).toMatchObject({ ok: true, previous: true });
    await revoke(tenantA, 'owner', s.id);
    expect(await verify(s, first.value)).toEqual({ ok: false, reason: 'no_secret' });
    expect(await verify(s, second.value)).toEqual({ ok: false, reason: 'no_secret' });
    const again = json(await set(tenantA, 'admin', s.id, { mode: 'custom', value: second.value }));
    expect(again.headerSecret).toMatchObject({ generation: 1 });
  });

  it('a revoke is allowed on a server whose header authentication was switched off meanwhile', async () => {
    const s = await server('revoke-after-off');
    const made = json(await set(tenantA, 'admin', s.id, { mode: 'generate' }));
    issued.add(made.value);
    await inTenant(tenantA.dbName, () => db.updateMcpServer(s.id, { exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token', headerAuth: { enabled: false, headerName: 'X-API-Key' } } } as never));
    expect(json(await revoke(tenantA, 'owner', s.id))).toEqual({ success: true, revoked: true });
    expect((await statusOf(s)).set).toBe(false);
  });

  // ── the detail read ──────────────────────────────────────────────────────

  it('the detail of a server without a secret says so, and the server view carries no secret field', async () => {
    const s = await server('detail');
    const res = await detail(tenantA, 'owner', s.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(json(res).headerSecret).toEqual({ set: false });
    expect(json(res).server.exposure.headerAuth).toEqual(AUTH);
    expect(JSON.stringify(json(res).server)).not.toMatch(/secret|digest/i);
  });

  // ── audit ────────────────────────────────────────────────────────────────

  it('every change leaves one audit row for the person who made it, with no value in it', async () => {
    const s = await server('audit');
    const typed = 'Typed-audit-secret-1!';
    issued.add(typed);
    const first = json(await set(tenantA, 'admin', s.id, { mode: 'custom', value: typed }));
    expect(first.headerSecret.generation).toBe(1);
    const next = json(await set(tenantA, 'owner', s.id, { mode: 'generate', graceSeconds: 120 }));
    issued.add(next.value);
    await revoke(tenantA, 'member', s.id);

    const sets = await auditRows(s, 'header_secret_set', 1);
    const rotates = await auditRows(s, 'header_secret_rotate', 1);
    const revokes = await auditRows(s, 'header_secret_revoke', 1);
    expect([sets.length, rotates.length, revokes.length]).toEqual([1, 1, 1]);
    expect(sets[0].performedBy).toBe(String(tenantA.users.admin._id));
    expect(rotates[0].performedBy).toBe(String(tenantA.users.owner._id));
    expect(revokes[0].performedBy).toBe(String(tenantA.users.member._id));
    expect(sets[0].changes).toMatchObject({ headerSecret: { from: { set: false }, to: { set: true, source: 'custom', generation: 1, length: typed.length } } });
    expect(rotates[0].changes).toMatchObject({ headerSecret: { to: { generation: 2, source: 'generated', graceSeconds: 120 } } });
    expect(revokes[0].metadata).toMatchObject({ reason: 'admin' });
    const all = [...sets, ...rotates, ...revokes];
    expect(leaks(dump(all))).toEqual([]);
    expect(dump(all)).not.toMatch(/digest|salt/i);
  });

  it('a refused call writes no audit row and a failed one is not logged as a fault', async () => {
    const s = await server('audit-refused');
    await set(tenantA, 'viewer', s.id, { mode: 'generate' });
    await set(tenantA, 'admin', s.id, { mode: 'custom', value: 'short' });
    await revoke(tenantA, 'viewer', s.id);
    await drainPendingTasks();
    const rows = await inTenant(tenantA.dbName, () => db.listMcpAuditLogs({ projectId: tenantA.projectId, serverKey: s.row.key, limit: 20 }));
    expect(rows.filter((row) => row.action.startsWith('header_secret'))).toEqual([]);
    expect(hoisted.log.error.mock.calls).toEqual([]);
  });

  it('the secret set here is the one the connector admission verifies', async () => {
    const s = await server('same-store');
    const typed = 'Typed-shared-secret-9!';
    issued.add(typed);
    await seedConnectorSecret(db, tenantA, s.row, typed);
    const res = await set(tenantA, 'admin', s.id, { mode: 'custom', value: 'Another-typed-secret-1!' });
    issued.add('Another-typed-secret-1!');
    expect(res.statusCode).toBe(200);
    expect(await verify(s, typed)).toEqual({ ok: false, reason: 'mismatch' });
    expect(await verify(s, 'Another-typed-secret-1!')).toMatchObject({ ok: true, generation: 2 });
  });
});
