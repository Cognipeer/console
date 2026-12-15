/**
 * The "connect your account" e-mail is claimed in the tenant database: one claim a day per (server, person), decided
 * by the database, so two nodes (two module instances with a cache of their own) send one e-mail, a parallel pair has
 * one winner, and the day after the person is told again. Runs on every parity provider that is available.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DatabaseProvider, IMcpServer } from '@/lib/database';
import type { ConsoleIdentityCaller } from '@/lib/iam/consoleIdentity';
import { describeForEachProvider } from './db-parity.helper';

const h = vi.hoisted(() => ({
  db: undefined as unknown as DatabaseProvider,
  mails: [] as Array<{ to: string; template: string }>,
  failSend: false,
}));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: async () => h.db,
    runWithTenantScope: async (tenantDbName: string, fn: (db: DatabaseProvider) => unknown) => {
      await h.db.switchToTenant(tenantDbName);
      return fn(h.db);
    },
  };
});
vi.mock('@/lib/email/mailer', () => ({
  sendEmail: vi.fn(async (to: string, template: string) => {
    if (h.failSend) throw new Error('smtp down');
    h.mails.push({ to, template });
    return true;
  }),
}));

type Owner = typeof import('@/lib/services/mcp/oauth/owner');

/** A node: its own copy of the module, so its own in-memory cache. */
async function newNode(): Promise<Owner> {
  vi.resetModules();
  return import('@/lib/services/mcp/oauth/owner');
}

const policy = { defaultConnectionMode: 'user', tenantFallback: false, unattendedRuns: 'deny', personChannels: 'own', notifyRefused: true, authorizeTimeoutSeconds: 900 } as never;
const identity = { source: 'trigger', userId: 'user-1', agentKey: 'helper' } as ConsoleIdentityCaller;
const flush = async (ms = 80) => { await new Promise((resolve) => setTimeout(resolve, ms)); };

describeForEachProvider('MCP OAuth connect e-mail claim', (getDb) => {
  let server: IMcpServer;
  let required: unknown;

  beforeEach(async () => {
    h.mails.length = 0;
    h.failSend = false;
    h.db = getDb();
    const slug = `mcpn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const dbName = `tenant_${slug}`;
    const tenant = await h.db.createTenant({ companyName: 'Acme', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    const tenantId = String(tenant._id);
    await h.db.switchToTenant(dbName);
    const user = await h.db.createUser({ email: 'person@example.com', name: 'Person', tenantId, password: '$2b$10$x', role: 'user', licenseId: 'FREE', features: [] });
    (identity as { userId: string }).userId = String(user._id);
    server = { _id: 'server-1', tenantId, key: 'crm', name: 'CRM' } as IMcpServer;
    const { McpOAuthRequiredError } = await import('@/lib/services/mcp/errors');
    required = new McpOAuthRequiredError({ serverId: 'server-1', serverKey: 'crm', serverName: 'CRM', ownerType: 'user', reason: 'unattended' });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const note = (node: Owner, over: Partial<IMcpServer> = {}) =>
    node.noteMcpOAuthRequired({ ...server, ...over } as IMcpServer, identity, required as never, policy);

  it('two notes in a row on one node send one e-mail', async () => {
    const node = await newNode();
    note(node);
    note(node);
    await flush();
    expect(h.mails).toHaveLength(1);
  });

  it('three nodes at once, one e-mail: the cache of each is empty, the claim decides', async () => {
    const [a, b, c] = [await newNode(), await newNode(), await newNode()];
    note(a);
    note(b);
    note(c);
    await flush(200);
    expect(h.mails).toHaveLength(1);
    // The same node later on, and a node that started after: still the one e-mail of the day.
    note(a);
    note(await newNode());
    await flush();
    expect(h.mails).toHaveLength(1);
  });

  it('another server is another claim', async () => {
    const node = await newNode();
    note(node);
    note(node, { _id: 'server-2', key: 'erp' } as Partial<IMcpServer>);
    await flush(200);
    expect(h.mails).toHaveLength(2);
  });

  it('after 24 hours the person is told again', async () => {
    note(await newNode());
    await flush();
    expect(h.mails).toHaveLength(1);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000 + 1_000);
    const later = await newNode();
    note(later);
    await flush();
    expect(h.mails).toHaveLength(2);
    // Not before the next day is over.
    note(await newNode());
    await flush();
    expect(h.mails).toHaveLength(2);
  });

  it('a claim whose e-mail failed to go out is not asked for again before the day is over (as before)', async () => {
    h.failSend = true;
    note(await newNode());
    await flush();
    expect(h.mails).toHaveLength(0);
    h.failSend = false;
    note(await newNode());
    await flush();
    expect(h.mails).toHaveLength(0);
  });
});
