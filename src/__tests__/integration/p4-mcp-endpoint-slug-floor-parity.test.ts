/**
 * The custom public path of an MCP server (OWASP MCP01/MCP09), through the real `createMcpServer` /
 * `updateMcpServer` on the REAL providers (SQLite and MongoDB):
 *  - a path that is set or changed needs at least 12 characters (11 refused, 12 accepted), on create and on update;
 *  - a path stored under the earlier floor (8 to 11 characters) still resolves, and its server can be saved again
 *    with it unchanged (the form sends the path back on every save), in whatever spelling slugifies to it;
 *  - the earlier floor stays the lower bound of everything: nothing under 8 characters is ever stored;
 *  - a path another server holds is not taken, short or long;
 *  - a path left blank is generated, 16 random characters.
 * Discovery is stubbed: nothing opens a socket.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

import type { DatabaseProvider, IMcpServer } from '@/lib/database';
import { createMcpServer, updateMcpServer } from '@/lib/services/mcp';
import { resolveEndpointSlug } from '@/lib/services/mcp/keys';
import { describeForEachProvider } from './db-parity.helper';

const USER = 'user-1';
const REMOTE = { url: 'https://mcp.example.com/mcp', transport: 'streamable-http' as const };
const TOO_SHORT = /Custom path must be at least 12 characters/;

describeForEachProvider('MCP custom public path floor in the providers', (getDb) => {
  let db: DatabaseProvider;
  let dbName: string;
  let tenantId: string;
  let seq = 0;

  const inTenant = <T>(fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  beforeEach(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    const slug = `mcpslug-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 7)}`;
    dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'MCP Slug', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    hoisted.remoteDiscover.mockReset();
    hoisted.remoteDiscover.mockResolvedValue({
      tools: [{ name: 'search', description: 'search', inputSchema: { type: 'object', properties: {} } }],
      instructions: undefined,
    });
  });

  const create = (name: string, endpointSlug?: string) => createMcpServer(dbName, tenantId, USER, 'proj-1', {
    name,
    sourceType: 'remote',
    remoteConfig: REMOTE,
    upstreamAuth: { type: 'none' },
    ...(endpointSlug === undefined ? {} : { endpointSlug }),
  });
  const update = (server: IMcpServer, input: Record<string, unknown>) =>
    updateMcpServer(dbName, String(server._id), USER, input as never);
  const reread = (server: IMcpServer) => inTenant(() => db.findMcpServerById(String(server._id))) as Promise<IMcpServer>;

  /** A server as it was saved under the earlier rule: its path is 8 to 11 characters, written past the service. */
  async function legacyServer(name: string, path: string): Promise<IMcpServer> {
    const server = await create(name);
    await inTenant(() => db.updateMcpServer(String(server._id), { endpointSlug: path } as never));
    expect((await reread(server)).endpointSlug).toBe(path);
    return server;
  }

  it('refuses a custom path of 11 characters and accepts one of 12, on create', async () => {
    await expect(create('Eleven', 'abcdefghijk')).rejects.toThrow(TOO_SHORT);
    const twelve = await create('Twelve', 'abcdefghijkl');
    expect(twelve.endpointSlug).toBe('abcdefghijkl');
    expect((await reread(twelve)).endpointSlug).toBe('abcdefghijkl');
    // refused means nothing was stored under it
    expect(await inTenant(() => db.findMcpServerByEndpointSlug('abcdefghijk'))).toBeNull();
  });

  it('counts the characters the path is stored with, after slugifying', async () => {
    // 15 typed characters that slugify to 11
    await expect(create('Spaces', 'ab !@# cdefghij')).rejects.toThrow(TOO_SHORT);
    expect((await create('Dashes', 'ab-cd-ef-gh-ij')).endpointSlug).toBe('ab-cd-ef-gh-ij');
  });

  it('refuses a path under the earlier floor of 8 characters whatever the server holds', async () => {
    const server = await create('Plain');
    for (const path of ['abc', 'abcdefg']) {
      await expect(update(server, { endpointSlug: path })).rejects.toThrow(TOO_SHORT);
    }
    const legacy = await legacyServer('Legacy', 'abcd1234');
    await expect(update(legacy, { endpointSlug: 'abcd123' })).rejects.toThrow(TOO_SHORT);
    expect((await reread(legacy)).endpointSlug).toBe('abcd1234');
    // The route answers 404 for anything under 8 characters, so a hand-made path that short is not kept by a re-save either.
    const tiny = await legacyServer('Tiny', 'abc123');
    await expect(update(tiny, { endpointSlug: 'abc123' })).rejects.toThrow(TOO_SHORT);
  });

  it('refuses a changed path of 11 characters and accepts one of 12, on update', async () => {
    const server = await create('Changing');
    await expect(update(server, { endpointSlug: 'abcdefghijk' })).rejects.toThrow(TOO_SHORT);
    expect((await reread(server)).endpointSlug).toBe(server.endpointSlug);
    await update(server, { endpointSlug: 'abcdefghijkl' });
    expect((await reread(server)).endpointSlug).toBe('abcdefghijkl');
  });

  describe('a path stored under the earlier floor', () => {
    it('still resolves', async () => {
      const server = await legacyServer('Legacy', 'abcd1234');
      const found = await inTenant(() => db.findMcpServerByEndpointSlug('abcd1234'));
      expect(String(found?._id)).toBe(String(server._id));
      const eleven = await legacyServer('Legacy eleven', 'abcdefghijk');
      expect(String((await inTenant(() => db.findMcpServerByEndpointSlug('abcdefghijk')))?._id)).toBe(String(eleven._id));
    });

    it('can be saved again unchanged, in any spelling that slugifies to it', async () => {
      const server = await legacyServer('Legacy', 'abcd1234');
      await update(server, { endpointSlug: 'abcd1234' });
      await update(server, { endpointSlug: 'ABCD1234' });
      await update(server, { endpointSlug: '  abcd1234 ', name: 'Renamed' });
      const saved = await reread(server);
      expect(saved.endpointSlug).toBe('abcd1234');
      expect(saved.name).toBe('Renamed');
    });

    it('is not touched by a save that does not mention it', async () => {
      const server = await legacyServer('Legacy', 'abcd1234');
      await update(server, { name: 'Only the name' });
      expect((await reread(server)).endpointSlug).toBe('abcd1234');
    });

    it('may be replaced only by a path that meets the floor', async () => {
      const server = await legacyServer('Legacy', 'abcd1234');
      await expect(update(server, { endpointSlug: 'abcd5678' })).rejects.toThrow(TOO_SHORT);
      await expect(update(server, { endpointSlug: 'abcd5678901' })).rejects.toThrow(TOO_SHORT);
      expect((await reread(server)).endpointSlug).toBe('abcd1234');
      await update(server, { endpointSlug: 'abcd56789012' });
      expect((await reread(server)).endpointSlug).toBe('abcd56789012');
    });

    it('does not become available to another server, new or existing', async () => {
      const holder = await legacyServer('Legacy', 'abcd1234');
      await expect(create('Newcomer', 'abcd1234')).rejects.toThrow(/already used by another MCP server/);
      const other = await create('Other');
      await expect(update(other, { endpointSlug: 'abcd1234' })).rejects.toThrow(/already used by another MCP server/);
      expect((await reread(other)).endpointSlug).not.toBe('abcd1234');
      expect((await reread(holder)).endpointSlug).toBe('abcd1234');
    });
  });

  it('does not hand a path another server holds to a second one, at the floor or above it', async () => {
    await create('First', 'shared-path-001');
    await expect(create('Second', 'shared-path-001')).rejects.toThrow(/already used by another MCP server/);
    const server = await create('Third');
    await expect(update(server, { endpointSlug: 'shared-path-001' })).rejects.toThrow(/already used by another MCP server/);
  });

  it('generates a random path of 16 characters when none is asked for', async () => {
    const a = await create('Generated A');
    const b = await create('Generated B', '   ');
    expect(a.endpointSlug).toMatch(/^[0-9a-f]{16}$/);
    expect(b.endpointSlug).toMatch(/^[0-9a-f]{16}$/);
    expect(a.endpointSlug).not.toBe(b.endpointSlug);
    expect(await resolveEndpointSlug(dbName, undefined)).toMatch(/^[0-9a-f]{16}$/);
  });
});
