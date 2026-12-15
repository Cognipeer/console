/**
 * The remote MCP client against a local upstream: what a hostile or merely huge tool list may do to discovery, and how
 * long the client remembers that an upstream needs a session.
 *  - paging stops at the first limit (tools or bytes) instead of following up to the page ceiling;
 *  - the same limits apply to the Tools service's discovery, which goes through the same client;
 *  - an upstream known to need a session is remembered for a bounded time and in a bounded number.
 */
import { createServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK = 'false';

import { getConfigSource, setConfigSource } from '@/lib/core/config';
import { DEFINITION_SCAN_WINDOW_CHARS, SCHEMA_OMITTED_KEY, scanToolDefinition } from '@/lib/services/mcp/definitionScan';
import { MAX_TOOL_LIST_PAGES } from '@/lib/services/mcp/discovery';
import {
  ExpiringAddressSet,
  SESSION_UPSTREAMS_MAX,
  SESSION_UPSTREAMS_TTL_MS,
  remoteDiscover,
  remoteListTools,
  remoteRpc,
} from '@/lib/services/mcp/remoteMcpClient';
import { discoverMcpTools } from '@/lib/services/tools/toolService';

interface Rpc {
  id?: number;
  method: string;
  params?: { cursor?: string };
}

interface Seen {
  path: string;
  method: string;
  session?: string;
  cursor?: string;
}

const originalSource = getConfigSource();
const seen: Seen[] = [];
let listPage: (cursor: string | undefined) => { tools: unknown[]; nextCursor?: string } = () => ({ tools: [] });
let server: Server;
let origin = '';

/** The environment's own settings (the guard that lets the client reach loopback among them), with these on top. */
function settings(values: Record<string, string>): void {
  setConfigSource({ name: 'test', get: (key) => (key in values ? values[key] : originalSource.get(key)) });
}

const tool = (name: string, extra: Record<string, unknown> = {}) => ({ name, description: `Does ${name}`, inputSchema: { type: 'object' }, ...extra });

/** An upstream that never stops: every page has `perPage` tools and a fresh cursor. */
function endlessPages(perPage: number, extra: (n: number) => Record<string, unknown> = () => ({})) {
  let counter = 0;
  listPage = (cursor) => {
    const pageNumber = cursor === undefined ? 0 : Number(cursor.slice(1));
    const tools = Array.from({ length: perPage }, () => tool(`tool_${counter}`, extra(counter++)));
    return { tools, nextCursor: `p${pageNumber + 1}` };
  };
}

const listCalls = () => seen.filter((s) => s.method === 'tools/list');

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const rpc = JSON.parse(body) as Rpc;
      const path = req.url ?? '';
      const session = req.headers['mcp-session-id'] as string | undefined;
      seen.push({ path, method: rpc.method, session, cursor: rpc.params?.cursor });
      const reply = (result: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(200, { 'Content-Type': 'application/json', ...headers });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
      };
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (path.startsWith('/session/')) {
        // Like many official remote servers: nothing but `initialize` works without a session.
        if (rpc.method === 'initialize') return reply({ protocolVersion: '2025-03-26', capabilities: {} }, { 'Mcp-Session-Id': 'session-1' });
        if (session !== 'session-1') {
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          res.end('Bad Request: Mcp-Session-Id header is required');
          return;
        }
        return reply({ tools: [] });
      }
      if (rpc.method === 'initialize') return reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} } });
      if (rpc.method === 'tools/list') return reply(listPage(rpc.params?.cursor));
      res.writeHead(400);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  seen.length = 0;
  listPage = () => ({ tools: [] });
});

afterEach(() => {
  setConfigSource(originalSource);
  vi.useRealTimers();
});

describe('a tool list is cut at the first limit, and paging stops there', () => {
  it('stops following pages once MCP_MAX_TOOLS_PER_SERVER tools are kept and one more was seen', async () => {
    settings({ MCP_MAX_TOOLS_PER_SERVER: '5' });
    endlessPages(2);
    const tools = await remoteListTools({ url: `${origin}/mcp` });
    expect(tools.map((t) => t.name)).toEqual(['tool_0', 'tool_1', 'tool_2', 'tool_3', 'tool_4']);
    // Three pages (2 + 2 + the sixth tool), not the page ceiling.
    expect(listCalls().map((s) => s.cursor)).toEqual([undefined, 'p1', 'p2']);
    expect(MAX_TOOL_LIST_PAGES).toBeGreaterThan(3);
  });

  it('follows every page of a list that fits, to its end', async () => {
    settings({ MCP_MAX_TOOLS_PER_SERVER: '5' });
    listPage = (cursor) => cursor === undefined
      ? { tools: [tool('a'), tool('b')], nextCursor: 'next' }
      : { tools: [tool('c'), tool('d'), tool('e')] };
    const tools = await remoteListTools({ url: `${origin}/mcp` });
    expect(tools.map((t) => t.name)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(listCalls()).toHaveLength(2);
  });

  it('says in the discovery result that the list was cut, and nothing when it was not', async () => {
    settings({ MCP_MAX_TOOLS_PER_SERVER: '3' });
    endlessPages(10);
    const cut = await remoteDiscover({ url: `${origin}/mcp` });
    expect(cut.tools).toHaveLength(3);
    expect(cut.discoveryTruncated).toEqual({ reason: 'tools', limit: 3, kept: 3 });

    listPage = () => ({ tools: [tool('a'), tool('b'), tool('c')] });
    const whole = await remoteDiscover({ url: `${origin}/mcp` });
    expect(whole.tools).toHaveLength(3);
    expect(whole).not.toHaveProperty('discoveryTruncated');
  });

  it('stops at MCP_MAX_DISCOVERY_BYTES: the third heavy tool does not fit 64 KiB', async () => {
    settings({ MCP_MAX_DISCOVERY_BYTES: '65536' });
    endlessPages(1, () => ({ description: 'd'.repeat(20_000) }));
    const discovered = await remoteDiscover({ url: `${origin}/mcp` });
    expect(discovered.tools).toHaveLength(3);
    expect(discovered.discoveryTruncated).toEqual({ reason: 'bytes', limit: 65_536, kept: 3 });
    expect(listCalls()).toHaveLength(4);
  });

  it('cuts a description at the scan window and replaces a too-large schema, on what came over the wire', async () => {
    settings({ MCP_MAX_TOOL_SCHEMA_BYTES: '1024' });
    listPage = () => ({
      tools: [
        tool('long', { description: 'd'.repeat(DEFINITION_SCAN_WINDOW_CHARS + 500) }),
        tool('big', { inputSchema: { type: 'object', properties: { p: { type: 'string', description: 'x'.repeat(3_000) } } } }),
        tool('fine'),
      ],
    });
    const [long, big, fine] = await remoteListTools({ url: `${origin}/mcp` });
    expect(long.description).toHaveLength(DEFINITION_SCAN_WINDOW_CHARS);
    expect(big.inputSchema).toHaveProperty(SCHEMA_OMITTED_KEY);
    expect(fine.inputSchema).toEqual({ type: 'object' });
    expect(scanToolDefinition(big).map((f) => `${f.rule}:${f.severity}`)).toEqual(['scan-truncated:high']);
    expect(scanToolDefinition(fine)).toEqual([]);
    expect(scanToolDefinition(long).map((f) => f.rule)).not.toContain('scan-truncated');
  });

  it('applies to the Tools service too: its discovery goes through the same client', async () => {
    settings({ MCP_MAX_TOOLS_PER_SERVER: '3', MCP_MAX_TOOL_SCHEMA_BYTES: '1024' });
    listPage = () => ({
      tools: [
        tool('one'),
        tool('two', { inputSchema: { type: 'object', properties: { p: { type: 'string', description: 'x'.repeat(3_000) } } } }),
        tool('three'),
        tool('four'),
        tool('five'),
      ],
    });
    const actions = await discoverMcpTools(`${origin}/mcp`, 'streamable-http');
    expect(actions.map((a) => a.name)).toEqual(['one', 'two', 'three']);
    expect(actions[1].inputSchema).toHaveProperty(SCHEMA_OMITTED_KEY);
  });
});

describe('an upstream known to need a session', () => {
  it('is remembered, so the next call opens the session first (the cost of not knowing is one refused request)', async () => {
    const url = `${origin}/session/remembered`;
    await remoteRpc({ url }, 'tools/list');
    expect(seen.map((s) => `${s.method}${s.session ? '+session' : ''}`)).toEqual([
      'tools/list', 'initialize', 'notifications/initialized+session', 'tools/list+session',
    ]);
    seen.length = 0;
    await remoteRpc({ url }, 'tools/list');
    expect(seen.map((s) => s.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
  });

  it('is forgotten after an hour, and learned again by the next call', async () => {
    const url = `${origin}/session/expiring`;
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    await remoteRpc({ url }, 'tools/list');
    seen.length = 0;

    vi.setSystemTime(start + SESSION_UPSTREAMS_TTL_MS - 1_000);
    await remoteRpc({ url }, 'tools/list');
    expect(seen[0].method).toBe('initialize');
    seen.length = 0;

    vi.setSystemTime(start + SESSION_UPSTREAMS_TTL_MS + 1_000);
    await remoteRpc({ url }, 'tools/list');
    // Forgotten: the call goes without a session first, is refused, and opens one.
    expect(seen[0]).toMatchObject({ method: 'tools/list', session: undefined });
    seen.length = 0;
    await remoteRpc({ url }, 'tools/list');
    expect(seen[0].method).toBe('initialize');
  });

  it('is remembered for a bounded number of upstreams: the oldest is forgotten when more than the limit are held', async () => {
    expect(SESSION_UPSTREAMS_MAX).toBe(1_000);
    const first = `${origin}/session/bound-0`;
    for (let i = 0; i < SESSION_UPSTREAMS_MAX; i += 1) await remoteRpc({ url: `${origin}/session/bound-${i}` }, 'tools/list');

    // 1,000 held: the first is still known.
    seen.length = 0;
    await remoteRpc({ url: first }, 'tools/list');
    expect(seen[0].method).toBe('initialize');

    // One more address pushes the oldest (the first) out; the others stay.
    await remoteRpc({ url: `${origin}/session/bound-extra` }, 'tools/list');
    for (const stillKnown of ['bound-1', 'bound-999', 'bound-extra']) {
      seen.length = 0;
      await remoteRpc({ url: `${origin}/session/${stillKnown}` }, 'tools/list');
      expect(seen[0].method, stillKnown).toBe('initialize');
    }
    seen.length = 0;
    await remoteRpc({ url: first }, 'tools/list');
    expect(seen[0]).toMatchObject({ method: 'tools/list', session: undefined });
  }, 120_000);
});

describe('ExpiringAddressSet', () => {
  function build(maxEntries: number, ttlMs: number) {
    let now = 1_000;
    const set = new ExpiringAddressSet(maxEntries, ttlMs, () => now);
    return { set, advance: (ms: number) => { now += ms; } };
  }

  it('holds an address until its time is up, and not a moment longer', () => {
    const { set, advance } = build(10, 100);
    set.add('a');
    expect(set.has('a')).toBe(true);
    advance(99);
    expect(set.has('a')).toBe(true);
    advance(1);
    expect(set.has('a')).toBe(false);
    expect(set.size).toBe(0);
  });

  it('never holds more than its maximum, and drops the oldest first', () => {
    const { set } = build(3, 1_000);
    for (const address of ['a', 'b', 'c', 'd']) set.add(address);
    expect(set.size).toBe(3);
    expect([set.has('a'), set.has('b'), set.has('c'), set.has('d')]).toEqual([false, true, true, true]);
    set.add('e');
    expect([set.has('b'), set.has('c'), set.has('d'), set.has('e')]).toEqual([false, true, true, true]);
  });

  it('renews an address that is added again, so it is the newest', () => {
    const { set, advance } = build(3, 100);
    set.add('a');
    set.add('b');
    set.add('c');
    advance(60);
    set.add('a');
    set.add('d');
    // 'b' was the oldest after 'a' was renewed.
    expect([set.has('a'), set.has('b'), set.has('c'), set.has('d')]).toEqual([true, false, true, true]);
    advance(60);
    // 'b' and 'c' ran out their time; 'a' and 'd' were added later.
    expect([set.has('a'), set.has('c'), set.has('d')]).toEqual([true, false, true]);
  });

  it('removes what has run out when something is added, so a quiet set does not fill with dead entries', () => {
    const { set, advance } = build(100, 100);
    for (let i = 0; i < 50; i += 1) set.add(`old-${i}`);
    advance(200);
    set.add('new');
    expect(set.size).toBe(1);
  });

  it('is sized by the constants the client uses: 1,000 upstreams for an hour', () => {
    expect(SESSION_UPSTREAMS_MAX).toBe(1_000);
    expect(SESSION_UPSTREAMS_TTL_MS).toBe(60 * 60 * 1_000);
  });
});
