/**
 * The fenced MCP server write (`updateMcpServer(id, data, { updatedAt })`) on every provider (SQLite, MongoDB and,
 * with PARITY_POSTGRES_URL, PostgreSQL), through the real provider methods: it writes only while the server is as it
 * was read, atomically (two writers that read the same server: one wins), and an unfenced write is unchanged.
 * Used by every write that awaited an upstream on what it read (PR #199 review 3).
 */
import { beforeEach, expect, it, vi } from 'vitest';
import type { IMcpServer } from '@/lib/database';
import { describeForEachProvider } from './db-parity.helper';

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describeForEachProvider('MCP server fenced writes', (getDb) => {
  let tenantId: string;

  beforeEach(async () => {
    const slug = `mcpf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const dbName = `tenant_${slug}`;
    const tenant = await getDb().createTenant({ companyName: 'Acme', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    await getDb().switchToTenant(dbName);
  });

  const newServer = async (): Promise<string> => {
    const suffix = Math.random().toString(36).slice(2, 10);
    const created = await getDb().createMcpServer({
      tenantId,
      projectId: 'proj-1',
      key: `fenced-${suffix}`,
      name: 'Fenced',
      sourceType: 'remote',
      remoteConfig: { url: 'https://mcp.example.test/mcp', transport: 'streamable-http' },
      tools: [],
      upstreamAuth: { type: 'none' },
      exposure: { protocols: ['streamable-http'], accessMode: 'public' },
      status: 'active',
      endpointSlug: `slug-${suffix}`,
      totalRequests: 0,
      createdBy: 'user-1',
    } as Omit<IMcpServer, '_id' | 'createdAt' | 'updatedAt'>);
    return String(created._id);
  };

  it('writes while the server is as it was read, and nothing once it was written since', async () => {
    const db = getDb();
    const id = await newServer();
    const read = (await db.findMcpServerById(id))!;
    expect(read.updatedAt).toBeInstanceOf(Date);
    await tick();

    const first = await db.updateMcpServer(id, { name: 'First' }, { updatedAt: read.updatedAt });
    expect(first?.name).toBe('First');
    expect(new Date(first!.updatedAt!).getTime()).toBeGreaterThan(new Date(read.updatedAt!).getTime());

    // The same read again: the server was written since.
    expect(await db.updateMcpServer(id, { name: 'Stale', tools: [{ name: 'stale', description: '', inputSchema: {} }] }, { updatedAt: read.updatedAt })).toBeNull();
    const after = (await db.findMcpServerById(id))!;
    expect(after.name).toBe('First');
    expect(after.tools).toEqual([]);
    expect(new Date(after.updatedAt!).getTime()).toBe(new Date(first!.updatedAt!).getTime());

    // What is stored now writes.
    await tick();
    expect((await db.updateMcpServer(id, { name: 'Second' }, { updatedAt: after.updatedAt }))?.name).toBe('Second');
  });

  it('two writers that read the same server: exactly one writes', async () => {
    const db = getDb();
    const id = await newServer();
    const read = (await db.findMcpServerById(id))!;
    await tick();
    const results = await Promise.all([
      db.updateMcpServer(id, { name: 'Writer A' }, { updatedAt: read.updatedAt }),
      db.updateMcpServer(id, { name: 'Writer B' }, { updatedAt: read.updatedAt }),
    ]);
    const won = results.filter((result): result is IMcpServer => result !== null);
    expect(won).toHaveLength(1);
    expect((await db.findMcpServerById(id))!.name).toBe(won[0].name);
  });

  it('every write moves updatedAt past the one it replaces, even within one millisecond, so a fence always sees it', async () => {
    const db = getDb();
    const id = await newServer();
    const read = (await db.findMcpServerById(id))!;
    const time = (value: Date | string | undefined) => new Date(value!).getTime();
    // A clock that does not move: every write below lands in the same millisecond as the create.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(read.updatedAt!));
    try {
      const a = (await db.updateMcpServer(id, { name: 'Same ms A' }))!;
      const b = (await db.updateMcpServer(id, { name: 'Same ms B' }))!;
      expect(time(a.updatedAt)).toBeGreaterThan(time(read.updatedAt));
      expect(time(b.updatedAt)).toBeGreaterThan(time(a.updatedAt));
      expect(await db.updateMcpServer(id, { name: 'Stale' }, { updatedAt: read.updatedAt })).toBeNull();
      expect(await db.updateMcpServer(id, { name: 'Stale' }, { updatedAt: a.updatedAt })).toBeNull();
      expect((await db.updateMcpServer(id, { name: 'Current' }, { updatedAt: b.updatedAt }))?.name).toBe('Current');
    } finally {
      vi.useRealTimers();
    }
  });

  it('an unfenced write is unchanged: it writes whatever was written since', async () => {
    const db = getDb();
    const id = await newServer();
    await db.updateMcpServer(id, { name: 'One' });
    await tick();
    expect((await db.updateMcpServer(id, { name: 'Two' }))?.name).toBe('Two');
  });
});
