/**
 * The audit rows of configuration changes are written and awaited (`logMcpAuditDurable`), on the REAL providers
 * (SQLite and MongoDB) through the REAL `createMcpServer` / `updateMcpServer` / `refreshMcpServerTools` /
 * `deleteMcpServer`. Discovery is stubbed: nothing opens a socket or starts a process.
 *
 *  - the row is there when the call returns (no waiting for it), and was written AFTER the change was stored;
 *  - a write that fails once is tried again and lands once; a write that fails every time is logged as one stable event
 *    (`mcp.audit.write_failed`, with the action, the server key and who acted, and none of the row's content) and the
 *    change is kept: the request still succeeds;
 *  - every row carries the request trail (`requestId`, the level the gate asked, `peerAddress`) next to the actor, which a
 *    caller cannot set; a row written outside a request has none of them.
 */
import { afterAll, beforeEach, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  remoteDiscover: vi.fn(),
  discoverToolsForServer: vi.fn(),
  logged: [] as Array<{ level: string; scope: string; message: string; meta: Record<string, unknown> | undefined }>,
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

vi.mock('@/lib/services/mcp/serverDiscovery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp/serverDiscovery')>()),
  discoverToolsForServer: hoisted.discoverToolsForServer,
}));

// The log is recorded as well as written: what an operator would alert on is what is asserted.
vi.mock('@/lib/core/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/logger')>();
  return {
    ...actual,
    createLogger: (scope: string) => {
      const real = actual.createLogger(scope);
      return new Proxy(real, {
        get(target, property, receiver) {
          if (property === 'error' || property === 'warn') {
            return (message: string, meta?: Record<string, unknown>) => {
              hoisted.logged.push({ level: String(property), scope, message, meta });
              return (target as unknown as Record<string, (...args: unknown[]) => unknown>)[property as string](message, meta);
            };
          }
          return Reflect.get(target, property, receiver);
        },
      });
    },
  };
});

import type { DatabaseProvider, IMcpAuditLog, IMcpServer } from '@/lib/database';
import { runWithRequestContext } from '@/lib/core/requestContext';
import {
  createMcpServer,
  deleteMcpServer,
  logMcpAudit,
  refreshMcpServerTools,
  updateMcpServer,
} from '@/lib/services/mcp';
import { logMcpAuditDurable, MCP_AUDIT_WRITE_FAILED_EVENT } from '@/lib/services/mcp/requestLog';
import { ALL_MCP_OPTIONS } from '../helpers/mcp-capabilities';
import { describeForEachProvider } from './db-parity.helper';

const USER = 'user-1';
const PROJECT = 'proj-1';
const TOOL = { name: 'search', description: 'search', inputSchema: { type: 'object' as const, properties: {} } };
const REMOTE = { url: 'https://mcp.example.com/mcp', transport: 'streamable-http' as const };
const NO_WAIT = { retryDelaysMs: [0, 0] };

type CreateInput = Parameters<typeof createMcpServer>[4];
type UpdateInput = Parameters<typeof updateMcpServer>[3];

afterAll(async () => {
  // The guardrail evaluation log of a created server is written on the side: let it land before the database goes.
  await new Promise((resolve) => setTimeout(resolve, 100));
});

describeForEachProvider('P12: durable MCP audit rows', (getDb) => {
  let db: DatabaseProvider;
  let dbName: string;
  let tenantId: string;
  let seq = 0;

  beforeEach(async () => {
    vi.restoreAllMocks();
    hoisted.logged.length = 0;
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    const slug = `p12audit-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 7)}`;
    dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'P12 Audit', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    hoisted.remoteDiscover.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
    hoisted.discoverToolsForServer.mockReset().mockResolvedValue({ tools: [TOOL], instructions: undefined });
  });

  const inTenant = <T>(fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);
  const create = (extra: Partial<CreateInput> = {}) => createMcpServer(
    dbName, tenantId, USER, PROJECT,
    { name: 'Audited', sourceType: 'remote', remoteConfig: REMOTE, upstreamAuth: { type: 'none' }, guardrail: { mode: 'off' }, ...extra } as CreateInput,
    undefined,
    ALL_MCP_OPTIONS,
  );
  const update = (server: IMcpServer, input: Partial<UpdateInput>) =>
    updateMcpServer(dbName, String(server._id), USER, input as UpdateInput, undefined, { ...ALL_MCP_OPTIONS, canMoveStoredSecrets: async () => true });
  const rows = (serverKey: string): Promise<IMcpAuditLog[]> => inTenant(() => db.listMcpAuditLogs({ serverKey, limit: 200 }));
  const failedEvents = () => hoisted.logged.filter((entry) => entry.message === MCP_AUDIT_WRITE_FAILED_EVENT);

  /** Makes every audit write fail (and counts them); `failures` limits how many fail before the real write is used again. */
  function failAuditWrites(failures = Infinity) {
    const real = db.createMcpAuditLog.bind(db);
    let failed = 0;
    return vi.spyOn(db, 'createMcpAuditLog').mockImplementation(async (row) => {
      if (failed < failures) {
        failed += 1;
        throw new Error('write refused by the test');
      }
      return real(row);
    });
  }

  const entry = (serverKey: string, extra: Partial<Omit<IMcpAuditLog, '_id' | 'createdAt'>> = {}) => ({
    tenantId,
    projectId: PROJECT,
    serverKey,
    action: 'update' as const,
    performedBy: USER,
    ...extra,
  });

  // ── the writer ───────────────────────────────────────────────────────────

  it('a write that fails once is tried again: the row lands exactly once, and the retry is logged as a warning', async () => {
    const spy = failAuditWrites(1);
    await expect(logMcpAuditDurable(dbName, entry('retried'), NO_WAIT)).resolves.toBe(true);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await rows('retried')).toHaveLength(1);
    expect(failedEvents()).toHaveLength(0);
    expect(hoisted.logged.find((l) => l.meta?.event === 'mcp.audit.write_retried')).toMatchObject({ level: 'warn', meta: { action: 'update', serverKey: 'retried', attempts: 2 } });
  });

  it('a write that fails every time is tried three times, logged as one stable event with no row content, and never throws', async () => {
    const spy = failAuditWrites();
    const secret = 'sk-live-must-not-be-logged';
    const result = await logMcpAuditDurable(dbName, entry('lost', {
      changes: { upstreamAuth: { from: secret, to: secret } },
      metadata: { note: secret },
    }), NO_WAIT);

    expect(result).toBe(false);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(await rows('lost')).toHaveLength(0);
    const events = failedEvents();
    expect(events).toHaveLength(1);
    expect(events[0].level).toBe('error');
    expect(events[0].meta).toMatchObject({
      event: 'mcp.audit.write_failed',
      tenantId,
      projectId: PROJECT,
      serverKey: 'lost',
      action: 'update',
      performedBy: USER,
      attempts: 3,
      errorName: 'Error',
      errorMessage: 'write refused by the test',
    });
    // Nothing of the row is in the event.
    expect(JSON.stringify(events[0])).not.toContain(secret);
    expect(MCP_AUDIT_WRITE_FAILED_EVENT).toBe('mcp.audit.write_failed');
  });

  it('keeps the old best-effort writer for rows nobody awaits: it logs and swallows', async () => {
    failAuditWrites();
    await expect(logMcpAudit(dbName, entry('best-effort', { action: 'playground_execute' }))).resolves.toBeUndefined();
    expect(hoisted.logged.some((l) => l.message === 'Failed to write MCP audit log')).toBe(true);
    expect(failedEvents()).toHaveLength(0);
  });

  // ── the service: awaited, after the change, and the change survives a lost row ─────────

  it('the rows of create, update, refresh, review and delete are there when each call returns, in that order', async () => {
    const server = await create();
    expect((await rows(server.key)).map((row) => row.action)).toEqual(['create']);

    await update(server, { description: 'one' });
    expect((await rows(server.key)).map((row) => row.action).sort()).toEqual(['create', 'update']);

    hoisted.discoverToolsForServer.mockResolvedValue({ tools: [{ ...TOOL, description: 'search, changed' }], instructions: undefined });
    await refreshMcpServerTools(dbName, String(server._id), USER);
    const stored = await inTenant(() => db.findMcpServerById(String(server._id)));
    const pending = (stored?.metadata as { toolReview?: Record<string, { hash: string }> }).toolReview?.search;
    expect((await rows(server.key)).map((row) => row.action).sort()).toEqual(['create', 'tools_refresh', 'update']);

    await update(server, { toolReview: { approve: [{ name: 'search', hash: pending!.hash }] } });
    expect((await rows(server.key)).map((row) => row.action).sort()).toEqual(['create', 'tools_refresh', 'tools_review', 'update', 'update']);

    await expect(deleteMcpServer(dbName, String(server._id))).resolves.toBe(true);
    expect((await rows(server.key)).map((row) => row.action)).toContain('delete');
  });

  it('writes each row after the change is stored', async () => {
    const real = db.createMcpAuditLog.bind(db);
    const seen: Array<{ action: string; description?: string; gone: boolean }> = [];
    vi.spyOn(db, 'createMcpAuditLog').mockImplementation(async (row) => {
      const current = row.serverId ? await db.findMcpServerById(row.serverId) : null;
      seen.push({ action: row.action, description: current?.description, gone: current === null });
      return real(row);
    });

    const server = await create({ description: 'before' });
    await update(server, { description: 'after' });
    await deleteMcpServer(dbName, String(server._id));

    expect(seen).toEqual([
      { action: 'create', description: 'before', gone: false },
      { action: 'update', description: 'after', gone: false },
      { action: 'delete', description: undefined, gone: true },
    ]);
  });

  for (const operation of ['create', 'update', 'tools_refresh', 'delete'] as const) {
    it(`a lost row does not undo or fail a ${operation}: the change is kept and one event names it`, async () => {
      const server = await create();
      hoisted.logged.length = 0;
      failAuditWrites();
      // Waits between tries are real here (the services pass none): keep them short by running one operation per test.

      if (operation === 'create') {
        const second = await create({ name: 'Second' });
        expect(await inTenant(() => db.findMcpServerById(String(second._id)))).toBeTruthy();
      } else if (operation === 'update') {
        const updated = await update(server, { description: 'kept' });
        expect(updated?.description).toBe('kept');
        expect((await inTenant(() => db.findMcpServerById(String(server._id))))?.description).toBe('kept');
      } else if (operation === 'tools_refresh') {
        hoisted.discoverToolsForServer.mockResolvedValue({ tools: [TOOL, { ...TOOL, name: 'second' }], instructions: undefined });
        const refreshed = await refreshMcpServerTools(dbName, String(server._id), USER);
        expect(refreshed?.tools).toHaveLength(2);
      } else {
        await expect(deleteMcpServer(dbName, String(server._id))).resolves.toBe(true);
        expect(await inTenant(() => db.findMcpServerById(String(server._id)))).toBeNull();
      }

      const events = failedEvents();
      expect(events).toHaveLength(1);
      expect(events[0].meta).toMatchObject({ action: operation, tenantId, attempts: 3 });
    });
  }

  // ── the request trail ────────────────────────────────────────────────────

  it('a change made in a request carries its id, the level its gate asked and the peer address next to the actor', async () => {
    const server = await runWithRequestContext(
      { tenantId, userId: USER, requestId: 'req-42', apiTokenId: 'token-9', actorType: 'api_token', clientIp: '10.1.2.3', source: 'api' },
      async () => {
        const created = await create();
        await update(created, { description: 'traced' });
        return created;
      },
    );
    const written = await rows(server.key);
    expect(written.map((row) => row.action).sort()).toEqual(['create', 'update']);
    for (const row of written) {
      expect(row.metadata, `the ${row.action} row`).toEqual({
        apiTokenId: 'token-9',
        actorType: 'api_token',
        requestId: 'req-42',
        gate: 'mcp.write',
        peerAddress: '10.1.2.3',
      });
    }
  });

  it('the level is the one the route asked: setting or rotating a connector secret is admin, a refusal row names none', async () => {
    await runWithRequestContext({ tenantId, userId: USER, requestId: 'req-7', actorType: 'user', clientIp: '10.1.2.3' }, async () => {
      for (const action of ['header_secret_set', 'header_secret_rotate', 'header_secret_revoke', 'header_secret_denied'] as const) {
        await logMcpAuditDurable(dbName, entry('levels', { action }), NO_WAIT);
      }
    });
    const byAction = Object.fromEntries((await rows('levels')).map((row) => [row.action, row.metadata ?? {}]));
    expect(byAction.header_secret_set).toMatchObject({ gate: 'mcp.admin', requestId: 'req-7' });
    expect(byAction.header_secret_rotate).toMatchObject({ gate: 'mcp.admin' });
    expect(byAction.header_secret_revoke).toMatchObject({ gate: 'mcp.write' });
    expect(byAction.header_secret_denied).toMatchObject({ requestId: 'req-7', peerAddress: '10.1.2.3' });
    expect(byAction.header_secret_denied).not.toHaveProperty('gate');
  });

  it('a caller cannot set the trail: what the request says wins over metadata in the entry', async () => {
    await runWithRequestContext({ tenantId, userId: USER, requestId: 'req-real', actorType: 'user', clientIp: '10.9.9.9' }, async () => {
      await logMcpAuditDurable(dbName, entry('forged', {
        metadata: { requestId: 'req-forged', gate: 'mcp.admin', peerAddress: '1.1.1.1', actorType: 'system', keep: 'me' },
        ipAddress: '203.0.113.5',
      }), NO_WAIT);
    });
    const [row] = await rows('forged');
    expect(row.metadata).toEqual({ requestId: 'req-real', gate: 'mcp.write', peerAddress: '10.9.9.9', actorType: 'user', keep: 'me' });
    // The forwarded address a caller can choose stays where it was; the peer is a separate key.
    expect(row.ipAddress).toBe('203.0.113.5');
  });

  it('keeps the peer address bounded and clean, and leaves every trail key out where it is not known', async () => {
    await runWithRequestContext({ tenantId, userId: USER, requestId: 'req-long', clientIp: `${'9'.repeat(100)}\nforged-line` }, async () => {
      await logMcpAuditDurable(dbName, entry('long'), NO_WAIT);
    });
    const [long] = await rows('long');
    expect((long.metadata as { peerAddress: string }).peerAddress).toHaveLength(64);
    expect((long.metadata as { peerAddress: string }).peerAddress).not.toContain('\n');

    await logMcpAuditDurable(dbName, entry('outside'), NO_WAIT);
    const [outside] = await rows('outside');
    expect(outside.metadata ?? {}).toEqual({});
  });
});
