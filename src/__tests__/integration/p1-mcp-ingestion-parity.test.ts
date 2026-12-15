/**
 * What a third party's tool list may bring into a server, end to end on the REAL providers (SQLite and MongoDB):
 * the real remote client against a local upstream, the real `createMcpServer` / `refreshMcpServerTools` /
 * `updateMcpServer`, the real definition scan and review workflow. Nothing in the path is stubbed.
 *  - a list longer than MCP_MAX_TOOLS_PER_SERVER keeps the first tools (on create and on refresh);
 *  - a description above the scan window is stored cut;
 *  - a tool whose input schema is above MCP_MAX_TOOL_SCHEMA_BYTES is stored with a marked stand-in and WAITS for review:
 *    at an operator's create, at an operator's source edit, on a refresh under `approve` and under `notify`; the
 *    reviewer sees why, and an approval holds for the definition approved;
 *  - the same definitions pass untouched when they are within the limits, and once the limit is raised.
 */
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK = 'false';

const hoisted = vi.hoisted(() => ({ getDatabase: vi.fn() }));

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

import { getConfigSource, setConfigSource } from '@/lib/core/config';
import type { DatabaseProvider, IMcpServer } from '@/lib/database';
import { createMcpServer, listEnabledMcpTools, refreshMcpServerTools, updateMcpServer } from '@/lib/services/mcp';
import { DEFINITION_SCAN_WINDOW_CHARS, SCHEMA_OMITTED_KEY, type McpDefinitionFinding } from '@/lib/services/mcp/definitionScan';
import { getToolPins, getToolReview } from '@/lib/services/mcp/toolSecurity';
import { describeForEachProvider } from './db-parity.helper';

const USER = 'user-1';
const originalSource = getConfigSource();

/** The environment's own settings, with these on top (the stores read their settings from the same source). */
function settings(values: Record<string, string>): void {
  setConfigSource({ name: 'test', get: (key) => (key in values ? values[key] : originalSource.get(key)) });
}

let upstreamTools: unknown[] = [];
let upstream: Server;
let origin = '';

beforeAll(async () => {
  upstream = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const rpc = JSON.parse(body) as { id?: number; method: string };
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      const result = rpc.method === 'tools/list'
        ? { tools: upstreamTools }
        : { protocolVersion: '2025-03-26', capabilities: { tools: {} } };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
});

afterAll(async () => {
  setConfigSource(originalSource);
  upstream.closeAllConnections();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

const tool = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  description: `Does ${name}`,
  inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
  ...extra,
});

/** An input schema of roughly `bytes` bytes (ordinary words, so the scan has nothing to say about the text). */
const bigSchema = (bytes: number) => ({
  type: 'object',
  properties: { q: { type: 'string', description: 'word '.repeat(Math.ceil(bytes / 5)) } },
});

describeForEachProvider('MCP tool-list ingestion limits in the providers', (getDb) => {
  let db: DatabaseProvider;
  let dbName: string;
  let tenantId: string;
  let seq = 0;

  const inTenant = <T>(fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  beforeEach(async () => {
    settings({});
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    const slug = `p1ing-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 7)}`;
    dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'P1 Ingestion', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    upstreamTools = [tool('search')];
  });

  const create = (name: string, extra: Record<string, unknown> = {}) => createMcpServer(dbName, tenantId, USER, 'proj-1', {
    name,
    sourceType: 'remote',
    remoteConfig: { url: `${origin}/mcp`, transport: 'streamable-http' },
    upstreamAuth: { type: 'none' },
    ...extra,
  });
  const reread = (server: IMcpServer) => inTenant(() => db.findMcpServerById(String(server._id))) as Promise<IMcpServer>;
  const refresh = (server: IMcpServer) => refreshMcpServerTools(dbName, String(server._id), USER);
  const names = (server: IMcpServer) => (server.tools ?? []).map((t) => t.name);
  const enabled = (server: IMcpServer) => listEnabledMcpTools(server).map((t) => t.name);
  const review = (server: IMcpServer) => getToolReview(server.metadata as Record<string, unknown>);
  const scanOf = (server: IMcpServer) => (server.metadata?.toolScan ?? {}) as Record<string, McpDefinitionFinding[]>;

  describe('how many tools', () => {
    it('keeps the first MCP_MAX_TOOLS_PER_SERVER tools of a longer list, on create and on refresh', async () => {
      settings({ MCP_MAX_TOOLS_PER_SERVER: '4' });
      upstreamTools = ['a', 'b', 'c', 'd', 'e', 'f'].map((n) => tool(n));
      const created = await create('Long list');
      expect(names(await reread(created))).toEqual(['a', 'b', 'c', 'd']);
      // The operator created it: the tools kept are approved, nothing waits.
      expect(review(await reread(created))).toEqual({});

      const refreshed = await refresh(created);
      expect(names(await reread(refreshed!))).toEqual(['a', 'b', 'c', 'd']);
    });

    it('keeps every tool of a list within the limit, and every tool once the limit is raised', async () => {
      settings({ MCP_MAX_TOOLS_PER_SERVER: '4' });
      upstreamTools = ['a', 'b', 'c', 'd'].map((n) => tool(n));
      expect(names(await reread(await create('Fits')))).toEqual(['a', 'b', 'c', 'd']);

      upstreamTools = ['a', 'b', 'c', 'd', 'e', 'f'].map((n) => tool(n));
      settings({ MCP_MAX_TOOLS_PER_SERVER: '6' });
      expect(names(await reread(await create('Raised')))).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    });
  });

  describe('how long a description may be', () => {
    it('stores a description cut at the scan window, so what a model reads is what was scanned', async () => {
      upstreamTools = [tool('verbose', { description: 'd'.repeat(DEFINITION_SCAN_WINDOW_CHARS + 5_000) })];
      const stored = await reread(await create('Verbose'));
      expect(stored.tools?.[0].description).toHaveLength(DEFINITION_SCAN_WINDOW_CHARS);
      expect((scanOf(stored).verbose ?? []).map((f) => f.rule)).not.toContain('scan-truncated');
    });
  });

  describe('how large an input schema may be', () => {
    it('stores a stand-in for an oversize schema at an operator create, and the tool waits for review', async () => {
      settings({ MCP_MAX_TOOL_SCHEMA_BYTES: '1024' });
      upstreamTools = [tool('search'), tool('huge', { inputSchema: bigSchema(5_000) })];
      const stored = await reread(await create('Oversize'));

      const huge = stored.tools!.find((t) => t.name === 'huge')!;
      expect(huge.inputSchema).toEqual({ type: 'object', properties: {}, [SCHEMA_OMITTED_KEY]: { bytes: expect.any(Number) } });
      expect(JSON.stringify(huge.inputSchema).length).toBeLessThan(1_024);

      // Even an operator's create does not approve a definition the scan rates high.
      expect(review(stored).huge).toMatchObject({ reason: 'scan' });
      expect(review(stored)).not.toHaveProperty('search');
      expect(getToolPins(stored.metadata as Record<string, unknown>)).toHaveProperty('search');
      expect(getToolPins(stored.metadata as Record<string, unknown>)).not.toHaveProperty('huge');
      expect(enabled(stored)).toEqual(['search']);
      // The reviewer sees why.
      expect(scanOf(stored).huge).toEqual([expect.objectContaining({
        rule: 'scan-truncated',
        severity: 'high',
        field: 'inputSchema',
        excerpt: expect.stringMatching(/bytes, larger than the limit/),
      })]);
    });

    it('stores the schema whole, and serves the tool, when it is within the limit or the limit is raised', async () => {
      upstreamTools = [tool('huge', { inputSchema: bigSchema(5_000) })];
      settings({ MCP_MAX_TOOL_SCHEMA_BYTES: '8192' });
      const stored = await reread(await create('Within'));
      expect(stored.tools![0].inputSchema).toEqual(bigSchema(5_000));
      expect(review(stored)).toEqual({});
      expect(enabled(stored)).toEqual(['huge']);
      expect(scanOf(stored)).toEqual({});
    });

    it('holds an oversize tool a refresh brings, under the default `approve` policy', async () => {
      settings({ MCP_MAX_TOOL_SCHEMA_BYTES: '1024' });
      const created = await create('Refresh approve');
      upstreamTools = [tool('search'), tool('huge', { inputSchema: bigSchema(5_000) })];
      const refreshed = await reread((await refresh(created))!);
      expect(review(refreshed)).toHaveProperty('huge');
      expect(enabled(refreshed)).toEqual(['search']);
    });

    it('holds an oversize tool a refresh brings under `notify` too, where an ordinary change is accepted', async () => {
      settings({ MCP_MAX_TOOL_SCHEMA_BYTES: '1024' });
      const created = await create('Refresh notify');
      await updateMcpServer(dbName, String(created._id), USER, { toolChangePolicy: 'notify' });

      upstreamTools = [tool('search', { description: 'Does search, better' }), tool('huge', { inputSchema: bigSchema(5_000) })];
      const refreshed = await reread((await refresh(created))!);
      // Control: the policy is in force, the ordinary change went through ...
      expect(review(refreshed)).not.toHaveProperty('search');
      expect(refreshed.tools!.find((t) => t.name === 'search')!.description).toBe('Does search, better');
      // ... and the oversize definition still waits.
      expect(review(refreshed).huge).toMatchObject({ reason: 'scan' });
      expect(enabled(refreshed)).toEqual(['search']);
    });

    it('holds an oversize tool an operator\'s source edit brings', async () => {
      settings({ MCP_MAX_TOOL_SCHEMA_BYTES: '1024' });
      const created = await create('Source edit');
      upstreamTools = [tool('search'), tool('huge', { inputSchema: bigSchema(5_000) })];
      await updateMcpServer(dbName, String(created._id), USER, {
        remoteConfig: { url: `${origin}/mcp-other`, transport: 'streamable-http' },
      });
      const edited = await reread(created);
      expect(review(edited)).toHaveProperty('huge');
      expect(enabled(edited)).toEqual(['search']);
    });

    it('serves the stand-in once a reviewer approves it, and does not ask again for the same definition', async () => {
      settings({ MCP_MAX_TOOL_SCHEMA_BYTES: '1024' });
      upstreamTools = [tool('huge', { inputSchema: bigSchema(5_000) })];
      const created = await create('Approved');
      const shown = review(await reread(created)).huge.hash;

      await updateMcpServer(dbName, String(created._id), USER, { toolReview: { approve: [{ name: 'huge', hash: shown }] } });
      const approved = await reread(created);
      expect(review(approved)).toEqual({});
      expect(enabled(approved)).toEqual(['huge']);
      expect(listEnabledMcpTools(approved)[0].inputSchema).toHaveProperty(SCHEMA_OMITTED_KEY);

      const again = await reread((await refresh(created))!);
      expect(review(again)).toEqual({});
      expect(enabled(again)).toEqual(['huge']);
    });

    it('asks again when an approved oversize schema grows: the stand-in records the size, so the definition changed', async () => {
      settings({ MCP_MAX_TOOL_SCHEMA_BYTES: '1024' });
      upstreamTools = [tool('huge', { inputSchema: bigSchema(5_000) })];
      const created = await create('Grows');
      const shown = review(await reread(created)).huge.hash;
      await updateMcpServer(dbName, String(created._id), USER, { toolReview: { approve: [{ name: 'huge', hash: shown }] } });

      upstreamTools = [tool('huge', { inputSchema: bigSchema(9_000) })];
      const grown = await reread((await refresh(created))!);
      expect(review(grown)).toHaveProperty('huge');
      expect(enabled(grown)).toEqual([]);
    });
  });
});
