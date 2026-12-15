/**
 * A composite MCP server reached through its CONNECTOR URL (`/api/public/mcp/connect/:tenantId/:serverId/message`, the
 * server's own header secret), through the whole API (the real global hook, route gates, admission and secret store:
 * `fastifyApiPlugin`), with the REAL `executeMcpTool` and the real policy engine, on SQLite and MongoDB. Only the
 * upstream tool call of the remote members is stubbed.
 *
 * A connector call is made for nobody (no person, no delegation), so a member's access list (`mcp-server.use`) is NOT
 * asked: the composite's own exposure (an admin turned header authentication on and issued the secret) decides who
 * reaches it. A restricted member is therefore reachable through the composite, and an open one is, exactly as before.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  remoteCallTool: vi.fn(),
  /** The provider kind under test: the admission's id-format guard follows the configured provider. */
  providerKind: { value: undefined as string | undefined },
  /** The request-log writes the executed calls started (nobody awaits them: the callers do not). */
  logWrites: [] as Array<Promise<unknown>>,
}));

vi.mock('@/server/bootstrap', () => ({ isApplicationReady: () => true }));

// The configured provider follows the parity provider under test (MongoDB ids are 24 hex characters, SQLite's are not).
vi.mock('@/lib/core/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/config')>();
  let source: unknown;
  let patched: unknown;
  let patchedFor: string | undefined;
  return {
    ...actual,
    getConfig: () => {
      const base = actual.getConfig();
      const kind = hoisted.providerKind.value;
      if (!kind) return base;
      if (source !== base || patchedFor !== kind) {
        source = base;
        patchedFor = kind;
        patched = { ...base, database: { ...base.database, provider: kind } };
      }
      return patched as typeof base;
    },
  };
});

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

// The request log is written after the answer, by nobody's await: keep the write so the file can wait for it before
// the database goes away (a write that lands after the client has closed logs a MongoClientClosedError).
vi.mock('@/lib/services/mcp/requestLog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/mcp/requestLog')>();
  return {
    ...actual,
    logMcpRequest: (...args: Parameters<typeof actual.logMcpRequest>) => {
      const write = actual.logMcpRequest(...args);
      hoisted.logWrites.push(write);
      return write;
    },
  };
});

vi.mock('@/lib/services/mcp/remoteMcpClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp/remoteMcpClient')>()),
  remoteCallTool: hoisted.remoteCallTool,
}));

import type { FastifyInstance } from 'fastify';
import type { DatabaseProvider, IMcpServer } from '@/lib/database';
import { registerTenantSuspensionCheck } from '@/enterprise/tenant-access';
import { drainPendingTasks } from '@/lib/core/asyncTask';
import { resetRateLimitStore } from '@/lib/services/auth/rateLimiter';
import { resetPublicGuardState } from '@/lib/services/mcp/publicGuard';
import { resetConnectorAdmissionForTests } from '@/server/api/mcpConnectorAdmission';
import { fastifyApiPlugin } from '@/server/api/plugin';
import { createFastifyApiTestApp } from '../helpers/fastify-api';
import {
  seedConnectorSecret,
  seedConnectorServer,
  seedConnectorTenant,
  type ConnectorTenant,
} from '../helpers/mcpConnectorFixtures';
import { describeForEachProvider, parityKindOf } from '../integration/db-parity.helper';

const HEADER = 'X-API-Key';
const SECRET = 'cs-composite-connector-secret-Xk9!';
const TOOL_SCHEMA = { type: 'object', properties: { q: { type: 'string' } } };
const call = (name: string, id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { q: 'x' } } });

describeForEachProvider('a composite through its connector URL and the access list of its members', (getDb) => {
  let db: DatabaseProvider;
  let app: FastifyInstance;
  let tenant: ConnectorTenant;
  let seq = 0;

  const inTenant = <T>(fn: () => Promise<T>) => db.runWithTenant!(tenant.dbName, fn);

  /** A remote member (tool `lookup`), restricted to one person who is not the caller or open to everyone. */
  const member = (key: string, restricted: boolean) => seedConnectorServer(db, tenant, key, {
    extra: restricted ? { access: { mode: 'selected', userIds: ['somebody-else'], groupIds: [] } } : {},
  });

  /** A composite of the members, with the connector secret set on it. */
  async function composite(label: string, members: IMcpServer[]) {
    seq += 1;
    const key = `${label}-${seq}`;
    const tools = members.map((m) => ({
      name: `${m.key}_lookup`,
      description: `lookup in ${m.key}`,
      inputSchema: TOOL_SCHEMA,
      origin: { serverId: String(m._id), serverKey: m.key, realName: 'lookup' },
    }));
    const server = await seedConnectorServer(db, tenant, key, {
      headerAuth: { enabled: true, headerName: HEADER },
      compositeOf: members.map((m) => String(m._id)),
      extra: { tools },
    });
    await seedConnectorSecret(db, tenant, server, SECRET);
    return { server, tools: tools.map((t) => t.name) };
  }

  const message = (server: IMcpServer, body: unknown) => app.inject({
    method: 'POST',
    url: `/api/public/mcp/connect/${tenant.id}/${String(server._id)}/message`,
    headers: { 'content-type': 'application/json', [HEADER]: SECRET },
    payload: JSON.stringify(body),
  });

  beforeAll(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    hoisted.providerKind.value = parityKindOf(db);
    tenant = await seedConnectorTenant(db, 'composite-access');
    app = await createFastifyApiTestApp(fastifyApiPlugin);
    await app.ready();
  }, 120_000);

  /** Wait for the request-log rows of the calls so far, and for what they started in the background. */
  async function flushRequestLog(): Promise<void> {
    while (hoisted.logWrites.length) await Promise.allSettled(hoisted.logWrites.splice(0));
    await drainPendingTasks();
  }

  afterEach(flushRequestLog);

  afterAll(async () => {
    await flushRequestLog();
    await app?.close();
  });

  beforeEach(() => {
    hoisted.remoteCallTool.mockReset().mockResolvedValue({ content: [{ type: 'text', text: 'found' }], isError: false });
    resetRateLimitStore();
    resetPublicGuardState();
    resetConnectorAdmissionForTests();
    registerTenantSuspensionCheck(null);
  });

  it('a connector call reaches a member whose access list names somebody else, and the open member too', async () => {
    const restricted = await member('restricted-member', true);
    const open = await member('open-member', false);
    // The restricted member is restricted for real: the list names somebody else, whoever that is.
    expect((await inTenant(() => db.findMcpServerById(String(restricted._id))))?.access).toMatchObject({ mode: 'selected', userIds: ['somebody-else'] });
    const { server, tools } = await composite('conn', [restricted, open]);

    const list = await message(server, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(list.statusCode, list.body).toBe(200);
    expect((JSON.parse(list.body).result.tools as Array<{ name: string }>).map((t) => t.name).sort()).toEqual([...tools].sort());

    for (const [index, name] of tools.entries()) {
      const res = await message(server, call(name, 10 + index));
      expect(res.statusCode, `${name}: ${res.body}`).toBe(200);
      expect(JSON.parse(res.body).result, name).toMatchObject({ isError: false });
    }
    // Both members were called: the connector is not a person, so no member list was asked.
    expect(hoisted.remoteCallTool).toHaveBeenCalledTimes(2);
    expect(hoisted.remoteCallTool.mock.calls.map((c) => c[1])).toEqual(['lookup', 'lookup']);
  });

  it('a composite of members that only a listed person may use is still served to the connector (the composite\'s own exposure decides)', async () => {
    const a = await member('only-a', true);
    const b = await member('only-b', true);
    const { server, tools } = await composite('conn-all-restricted', [a, b]);
    const res = await message(server, call(tools[0]));
    expect(res.statusCode, res.body).toBe(200);
    expect(JSON.parse(res.body).result).toMatchObject({ isError: false });
    expect(hoisted.remoteCallTool).toHaveBeenCalledTimes(1);
  });
});
