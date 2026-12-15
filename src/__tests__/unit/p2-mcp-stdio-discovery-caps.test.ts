/**
 * What a stdio server's tool list may bring in (OWASP MCP: unbounded discovery). `stdioDiscover` holds the list to
 * `MCP_MAX_TOOLS_PER_SERVER` tools and `MCP_MAX_DISCOVERY_BYTES` bytes as the pages arrive: once a limit is reached no
 * further page is asked for, the tools kept are the first ones the server listed, and `discoveryTruncated` says why
 * and how many were kept. serverCrud calls `stdioDiscover` directly (create, source edit), so the limit has to hold here,
 * not only in the generic discovery step after it. The child is started by a mocked `spawn` and pages its list.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as config from '@/lib/core/config';
import type { IMcpStdioConfig } from '@/lib/database';
import { FakeStdioChild } from '../helpers/fake-stdio-server';

const hoisted = vi.hoisted(() => ({ spawn: vi.fn(), warn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: hoisted.spawn }));

vi.mock('@/lib/core/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/logger')>();
  return {
    ...actual,
    createLogger: (scope: string) => {
      const real = actual.createLogger(scope);
      if (scope !== 'mcp-stdio-runner') return real;
      return new Proxy(real, { get: (target, prop) => (prop === 'warn' ? hoisted.warn : Reflect.get(target, prop)) });
    },
  };
});

import { stdioDiscover, stdioListTools } from '@/lib/services/mcp/stdioRunner';

const CONFIG: IMcpStdioConfig = { runtime: 'npx', packageName: '@acme/mcp-server@1.2.3', executionMode: 'subprocess' };

function useSettings(values: Record<string, string> = {}) {
  config.setConfigSource({
    name: 'test',
    get: (key) => ({ DEPLOYMENT_MODE: 'onprem', MCP_STDIO_ENABLED: 'true', MCP_STDIO_ISOLATE_HOME: 'false', ...values } as Record<string, string>)[key],
  });
}

type ToolSpec = Record<string, unknown>;
const tool = (name: string, description = `Does ${name}`): ToolSpec => ({ name, description, inputSchema: { type: 'object', properties: {} } });
const toolsNamed = (prefix: string, count: number, description?: string) =>
  Array.from({ length: count }, (_, i) => tool(`${prefix}${i + 1}`, description));

/** A stdio server whose `tools/list` answers one page per cursor (`p1`, `p2`, ...); `cursors` records what was asked for. */
function pagedServer(pages: ToolSpec[][]) {
  const cursors: Array<string | undefined> = [];
  const spawn = () => {
    const child = new FakeStdioChild();
    let buffered = '';
    child.stdin.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      let at = buffered.indexOf('\n');
      while (at !== -1) {
        const line = buffered.slice(0, at).trim();
        buffered = buffered.slice(at + 1);
        at = buffered.indexOf('\n');
        if (!line) continue;
        const request = JSON.parse(line) as { id?: number; method?: string; params?: { cursor?: string } };
        if (request.id === undefined) continue;
        if (request.method === 'initialize') {
          child.stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: request.id,
            result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'paged', version: '1.0.0' }, instructions: 'Use me.' },
          })}\n`);
          continue;
        }
        const cursor = request.params?.cursor;
        cursors.push(cursor);
        const index = cursor ? Number(cursor.slice(1)) : 0;
        child.stdout.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: request.id,
          result: { tools: pages[index] ?? [], ...(index + 1 < pages.length ? { nextCursor: `p${index + 1}` } : {}) },
        })}\n`);
      }
    });
    return child;
  };
  return { spawn, cursors };
}

const cutWarnings = () => hoisted.warn.mock.calls.filter(([message]) => String(message).includes('listed more tools'));

beforeEach(() => {
  useSettings();
  hoisted.warn.mockClear();
  hoisted.spawn.mockReset();
});

afterEach(() => {
  config.setConfigSource({ name: 'test', get: () => undefined });
});

describe('a stdio tool list within the limits', () => {
  it('is returned whole, every page followed, with no truncation note and no warning', async () => {
    useSettings({ MCP_MAX_TOOLS_PER_SERVER: '5' });
    const server = pagedServer([toolsNamed('a', 3), toolsNamed('b', 2)]);
    hoisted.spawn.mockImplementation(server.spawn);

    const discovered = await stdioDiscover(CONFIG);

    expect(discovered.tools.map((t) => t.name)).toEqual(['a1', 'a2', 'a3', 'b1', 'b2']);
    expect(discovered.discoveryTruncated).toBeUndefined();
    expect(discovered.instructions).toBe('Use me.');
    expect(server.cursors).toEqual([undefined, 'p1']);
    expect(cutWarnings()).toHaveLength(0);
  });
});

describe('a stdio tool list with more tools than MCP_MAX_TOOLS_PER_SERVER', () => {
  it('keeps the first tools it listed, says so, and stops asking for pages', async () => {
    useSettings({ MCP_MAX_TOOLS_PER_SERVER: '5' });
    // Twelve tools over four pages: the limit is reached on the second page, the third and fourth are never requested.
    const server = pagedServer([toolsNamed('a', 3), toolsNamed('b', 3), toolsNamed('c', 3), toolsNamed('d', 3)]);
    hoisted.spawn.mockImplementation(server.spawn);

    const discovered = await stdioDiscover(CONFIG);

    expect(discovered.tools.map((t) => t.name)).toEqual(['a1', 'a2', 'a3', 'b1', 'b2']);
    expect(discovered.discoveryTruncated).toEqual({ reason: 'tools', limit: 5, kept: 5 });
    expect(server.cursors).toEqual([undefined, 'p1']);
  });

  it('logs one warning with counts only, never the names of the tools it dropped', async () => {
    useSettings({ MCP_MAX_TOOLS_PER_SERVER: '2' });
    hoisted.spawn.mockImplementation(pagedServer([toolsNamed('secretname', 6)]).spawn);

    await stdioDiscover(CONFIG, { tenantId: 't1' });

    expect(cutWarnings()).toHaveLength(1);
    const [, meta] = cutWarnings()[0] as [string, Record<string, unknown>];
    expect(meta).toMatchObject({ package: CONFIG.packageName, runtime: 'npx', tenantId: 't1', reason: 'tools', limit: 2, kept: 2 });
    expect(JSON.stringify(hoisted.warn.mock.calls)).not.toContain('secretname');
  });

  it('applies to a plain list of tools as well (stdioListTools)', async () => {
    useSettings({ MCP_MAX_TOOLS_PER_SERVER: '3' });
    hoisted.spawn.mockImplementation(pagedServer([toolsNamed('t', 10)]).spawn);
    expect((await stdioListTools(CONFIG)).map((t) => t.name)).toEqual(['t1', 't2', 't3']);
  });

  it('does not cut a list that has exactly as many tools as the limit', async () => {
    useSettings({ MCP_MAX_TOOLS_PER_SERVER: '4' });
    const server = pagedServer([toolsNamed('a', 2), toolsNamed('b', 2)]);
    hoisted.spawn.mockImplementation(server.spawn);

    const discovered = await stdioDiscover(CONFIG);

    expect(discovered.tools).toHaveLength(4);
    expect(discovered.discoveryTruncated).toBeUndefined();
    expect(server.cursors).toEqual([undefined, 'p1']);
    expect(cutWarnings()).toHaveLength(0);
  });
});

describe('a stdio tool list larger than MCP_MAX_DISCOVERY_BYTES', () => {
  it('keeps the tools that fit, says so, and stops asking for pages', async () => {
    // 64 KiB is the smallest limit the setting accepts; a description is cut at 20,000 characters, so each tool is
    // about 20 KB and the fourth does not fit.
    useSettings({ MCP_MAX_DISCOVERY_BYTES: '65536' });
    const heavy = 'x'.repeat(20_000);
    const server = pagedServer([toolsNamed('a', 2, heavy), toolsNamed('b', 2, heavy), toolsNamed('c', 2, heavy)]);
    hoisted.spawn.mockImplementation(server.spawn);

    const discovered = await stdioDiscover(CONFIG);

    expect(discovered.tools.map((t) => t.name)).toEqual(['a1', 'a2', 'b1']);
    expect(discovered.discoveryTruncated).toEqual({ reason: 'bytes', limit: 65_536, kept: 3 });
    expect(server.cursors).toEqual([undefined, 'p1']);
    expect(cutWarnings()).toHaveLength(1);
  });
});
