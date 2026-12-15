/**
 * `discoverToolsForServer`: whichever upstream a server's tools come from (a remote server, a stdio package run as a
 * subprocess or in a sandbox), what it listed is held to the limits on tools, bytes and schema size before anything
 * reads or stores it. The upstream clients are the boundary here (they are stubbed); the limits are the real ones.
 * Sources Console builds itself (an OpenAPI spec, an internal provider) are not upstream tool lists and are left alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  remoteDiscover: vi.fn(),
  stdioDiscover: vi.fn(),
  listTools: vi.fn(),
}));

vi.mock('@/lib/services/mcp/remoteMcpClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp/remoteMcpClient')>()),
  remoteDiscover: hoisted.remoteDiscover,
}));
vi.mock('@/lib/services/mcp/stdioRunner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp/stdioRunner')>()),
  stdioDiscover: hoisted.stdioDiscover,
}));
vi.mock('@/lib/services/mcp/sandboxHost', () => ({
  resolveSandboxRunner: vi.fn(async () => ({ runner: { listTools: hoisted.listTools }, ref: {}, runnerConfig: {} })),
  ensureSandboxInstance: vi.fn(async () => undefined),
}));

import { getConfigSource, setConfigSource } from '@/lib/core/config';
import type { IMcpServer, IMcpTool } from '@/lib/database';
import { SCHEMA_OMITTED_KEY } from '@/lib/services/mcp/definitionScan';
import { discoverToolsForServer } from '@/lib/services/mcp/serverDiscovery';

const originalSource = getConfigSource();

function settings(values: Record<string, string>): void {
  setConfigSource({ name: 'test', get: (key) => (key in values ? values[key] : originalSource.get(key)) });
}

const tool = (name: string, schemaBytes = 0): IMcpTool => ({
  name,
  description: `Does ${name}`,
  inputSchema: schemaBytes
    ? { type: 'object', properties: { q: { type: 'string', description: 'x'.repeat(schemaBytes) } } }
    : { type: 'object', properties: {} },
});

/** Six tools, the second with a 5,000-byte schema. */
const sixTools = (): IMcpTool[] => ['a', 'b', 'c', 'd', 'e', 'f'].map((n) => tool(n, n === 'b' ? 5_000 : 0));

const server = (fields: Partial<IMcpServer>): IMcpServer => ({
  _id: 'server-1',
  tenantId: 'tenant-1',
  key: 'srv',
  name: 'srv',
  ...fields,
} as unknown as IMcpServer);

const stdio = server({
  sourceType: 'stdio',
  stdioConfig: { runtime: 'npx', packageName: 'pkg@1.0.0', executionMode: 'subprocess' } as IMcpServer['stdioConfig'],
});
const sandboxed = server({
  sourceType: 'stdio',
  stdioConfig: { runtime: 'npx', packageName: 'pkg@1.0.0', executionMode: 'sandbox' } as IMcpServer['stdioConfig'],
});
const remote = server({ sourceType: 'remote', remoteConfig: { url: 'https://mcp.example.com/mcp', transport: 'streamable-http' } });

beforeEach(() => {
  settings({ MCP_MAX_TOOLS_PER_SERVER: '4', MCP_MAX_TOOL_SCHEMA_BYTES: '1024' });
  hoisted.remoteDiscover.mockReset();
  hoisted.stdioDiscover.mockReset();
  hoisted.listTools.mockReset();
});

afterEach(() => {
  setConfigSource(originalSource);
});

describe.each([
  { label: 'a stdio package run as a subprocess', subject: stdio, upstreamLists: () => hoisted.stdioDiscover.mockResolvedValue({ tools: sixTools(), instructions: 'Hi' }) },
  { label: 'a stdio package run in a sandbox', subject: sandboxed, upstreamLists: () => hoisted.listTools.mockResolvedValue(sixTools()) },
])('the tools of $label', ({ subject, upstreamLists }) => {
  it('are cut to the first MCP_MAX_TOOLS_PER_SERVER and the cut is noted', async () => {
    upstreamLists();
    const discovered = await discoverToolsForServer(subject);
    expect(discovered.tools.map((t) => t.name)).toEqual(['a', 'b', 'c', 'd']);
    expect(discovered.discoveryTruncated).toEqual({ reason: 'tools', limit: 4, kept: 4 });
  });

  it('have an oversize schema replaced by the marked stand-in', async () => {
    upstreamLists();
    const discovered = await discoverToolsForServer(subject);
    expect(discovered.tools[1].inputSchema).toEqual({ type: 'object', properties: {}, [SCHEMA_OMITTED_KEY]: { bytes: expect.any(Number) } });
    expect(discovered.tools[0]).toEqual(tool('a'));
  });

  it('pass untouched, with no note, when they are within the limits', async () => {
    settings({});
    upstreamLists();
    const discovered = await discoverToolsForServer(subject);
    expect(discovered.tools).toHaveLength(6);
    expect(discovered.tools[1].inputSchema).toEqual(tool('b', 5_000).inputSchema);
    expect(discovered).not.toHaveProperty('discoveryTruncated');
  });
});

describe('the instructions a source reports', () => {
  it('ride along unchanged with the capped tools', async () => {
    hoisted.stdioDiscover.mockResolvedValue({ tools: sixTools(), instructions: 'Call search first.' });
    expect((await discoverToolsForServer(stdio)).instructions).toBe('Call search first.');
  });
});

describe('the tools of a remote server', () => {
  it('keep the note its client made about a list it cut, and are not cut again', async () => {
    const note = { reason: 'bytes', limit: 65_536, kept: 3 };
    hoisted.remoteDiscover.mockResolvedValue({
      tools: [tool('a'), tool('b'), tool('c')],
      instructions: null,
      discoveryTruncated: note,
    });
    const discovered = await discoverToolsForServer(remote);
    expect(discovered.tools.map((t) => t.name)).toEqual(['a', 'b', 'c']);
    expect(discovered.discoveryTruncated).toEqual(note);
  });

  it('keep the first reason when both the client and this check cut the list', async () => {
    const note = { reason: 'bytes', limit: 65_536, kept: 6 };
    hoisted.remoteDiscover.mockResolvedValue({ tools: sixTools(), instructions: null, discoveryTruncated: note });
    const discovered = await discoverToolsForServer(remote);
    // The tools are cut to the four this check allows, and the note stays the one the client made.
    expect(discovered.tools).toHaveLength(4);
    expect(discovered.discoveryTruncated).toEqual(note);
  });

  it('are held to the limits here too, whatever the client returned', async () => {
    hoisted.remoteDiscover.mockResolvedValue({ tools: sixTools(), instructions: undefined });
    const discovered = await discoverToolsForServer(remote);
    expect(discovered.tools.map((t) => t.name)).toEqual(['a', 'b', 'c', 'd']);
    expect(discovered.tools[1].inputSchema).toHaveProperty(SCHEMA_OMITTED_KEY);
    expect(discovered.discoveryTruncated).toMatchObject({ reason: 'tools', limit: 4 });
  });
});

describe('sources Console builds itself', () => {
  it('are not cut: an OpenAPI spec of more operations than the limit keeps every one', async () => {
    const paths = Object.fromEntries(
      Array.from({ length: 6 }, (_, i) => [`/items/${i}`, { get: { operationId: `get_item_${i}`, summary: `Item ${i}` } }]),
    );
    const spec = JSON.stringify({ openapi: '3.0.0', info: { title: 'Items', version: '1' }, servers: [{ url: 'https://api.example.com' }], paths });
    const discovered = await discoverToolsForServer(server({ sourceType: 'openapi', openApiSpec: spec }));
    expect(discovered.tools).toHaveLength(6);
    expect(discovered).not.toHaveProperty('discoveryTruncated');
  });
});
