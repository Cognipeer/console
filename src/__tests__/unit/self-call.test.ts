/**
 * Calls this console makes to its own routes (selfCall.ts): a call to a registered route at one of its published
 * base URLs goes to this process's listener over loopback, kept alive, through the provider fetch too; anything else
 * is left alone.
 */

import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ safeFetch: vi.fn(), shuttingDown: false }));
vi.mock('@/lib/security/outboundFetch', () => ({ safeFetch: hoisted.safeFetch }));
vi.mock('@/lib/core/lifecycle', () => ({ isShuttingDown: () => hoisted.shuttingDown }));
vi.mock('@/lib/services/providers/runtimeGuard', () => ({
  observeProviderTarget: vi.fn(),
  providerRuntimeGuardObserves: () => false,
  providerRuntimeGuardOptions: async () => ({}),
}));

import {
  __resetSelfCallsForTests,
  fetchSelfServed,
  markSelfListening,
  registerSelfServedRoute,
  selfServedUrl,
} from '@/lib/core/selfCall';
import { createGuardedFetch } from '@/lib/providers/contracts/guardedFetch';

const PUBLIC = 'https://console.example.test';
const PREFIX = '/api/internal/thing/';

/** The local listener: records each request and the connection it came on. */
const local = {
  server: null as Server | null,
  port: 0,
  requests: [] as Array<{ url: string; headers: IncomingHttpHeaders; socket: number }>,
  sockets: 0,
};

beforeAll(async () => {
  local.server = createServer((req, res) => {
    const socket = (req.socket as unknown as { __n?: number }).__n ?? ((req.socket as unknown as { __n?: number }).__n = ++local.sockets);
    local.requests.push({ url: req.url ?? '', headers: req.headers, socket });
    req.resume();
    req.on('end', () => {
      if (req.url?.includes('stream')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: one\n\n');
        setTimeout(() => res.end('data: two\n\n'), 20);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url: req.url }));
    });
  });
  await new Promise<void>((resolve) => local.server!.listen(0, '127.0.0.1', resolve));
  local.port = (local.server!.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => local.server!.close(() => resolve()));
});

afterEach(async () => {
  await __resetSelfCallsForTests();
  local.requests.length = 0;
  hoisted.safeFetch.mockReset();
  hoisted.shuttingDown = false;
});

function listening() {
  registerSelfServedRoute({ prefix: PREFIX, origins: () => [PUBLIC, `http://localhost:${local.port}`] });
  markSelfListening('0.0.0.0', local.port);
}

describe('which calls stay in the process', () => {
  it('nothing before this process listens, or without a registered route', () => {
    registerSelfServedRoute({ prefix: PREFIX, origins: () => [PUBLIC] });
    expect(selfServedUrl(`${PUBLIC}${PREFIX}x/v1/chat`)).toBeNull();
    void __resetSelfCallsForTests();
    markSelfListening('0.0.0.0', local.port);
    expect(selfServedUrl(`${PUBLIC}${PREFIX}x/v1/chat`)).toBeNull();
  });

  it('a registered route at one of its base URLs goes to the local listener, path and query kept', () => {
    listening();
    expect(selfServedUrl(`${PUBLIC}${PREFIX}pool-a/v1/chat/completions?x=1`)?.href).toBe(
      `http://127.0.0.1:${local.port}${PREFIX}pool-a/v1/chat/completions?x=1`,
    );
    expect(selfServedUrl(`http://localhost:${local.port}${PREFIX}p/v1/models`)?.pathname).toBe(`${PREFIX}p/v1/models`);
  });

  it('another origin, another path, a path that climbs out of the prefix, credentials in the URL: left alone', () => {
    listening();
    for (const url of [
      `https://evil.example.test${PREFIX}x/v1/chat`,
      `http://console.example.test${PREFIX}x/v1/chat`, // another scheme is another origin
      `${PUBLIC}/api/admin/users`,
      `${PUBLIC}${PREFIX}../../admin/users`,
      `${PUBLIC}${PREFIX}%2e%2e/%2e%2e/admin`,
      `https://user:pass@console.example.test${PREFIX}x/v1/chat`,
      'not a url',
    ]) {
      expect(selfServedUrl(url), url).toBeNull();
    }
  });

  it('a server bound to one address is reached on it (an IPv6 one in brackets)', () => {
    registerSelfServedRoute({ prefix: PREFIX, origins: () => [PUBLIC] });
    markSelfListening('10.1.2.3', 8080);
    expect(selfServedUrl(`${PUBLIC}${PREFIX}x`)?.host).toBe('10.1.2.3:8080');
    markSelfListening('fd00::5', 8080);
    expect(selfServedUrl(`${PUBLIC}${PREFIX}x`)?.host).toBe('[fd00::5]:8080');
  });

  it('a prefix must be a whole path segment', () => {
    expect(() => registerSelfServedRoute({ prefix: '/api/internal/thing', origins: () => [] })).toThrow();
  });
});

describe('the loopback call', () => {
  it('keeps connections for the next calls, sends the request as it is, drops forwarding headers', async () => {
    listening();
    for (let i = 0; i < 6; i += 1) {
      const response = await fetchSelfServed(selfServedUrl(`${PUBLIC}${PREFIX}p/v1/chat?i=${i}`)!, {
        method: 'POST',
        headers: { authorization: 'Bearer cgt_x', 'content-type': 'application/json', 'x-forwarded-for': '6.6.6.6', forwarded: 'for=6.6.6.6', 'x-real-ip': '6.6.6.6' },
        body: JSON.stringify({ i }),
      });
      expect(await response.json()).toEqual({ ok: true, url: `${PREFIX}p/v1/chat?i=${i}` });
    }
    // Six calls, not six connections (one per call without keep-alive). undici may open a second one while the
    // first is being handed back to its pool between two back-to-back calls.
    expect(new Set(local.requests.map((r) => r.socket)).size).toBeLessThanOrEqual(2);
    for (const { headers } of local.requests) {
      expect(headers.authorization).toBe('Bearer cgt_x');
      expect(headers['x-forwarded-for'] ?? headers.forwarded ?? headers['x-real-ip']).toBeUndefined();
    }
  });

  it('streams: the first event arrives before the response ends', async () => {
    listening();
    const response = await fetchSelfServed(selfServedUrl(`${PUBLIC}${PREFIX}p/v1/stream`)!, { method: 'GET' });
    const reader = response.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toBe('data: one\n\n');
    await reader.cancel();
  });
});

describe('the provider fetch', () => {
  it('a self-served route skips the outbound guard (the target is this console) and reaches the listener', async () => {
    listening();
    hoisted.safeFetch.mockRejectedValue(new Error('must not leave the process'));
    const onDispatch = vi.fn();
    const response = await createGuardedFetch({ onDispatch })(`${PUBLIC}${PREFIX}p/v1/models`, { method: 'GET' });
    expect(response.status).toBe(200);
    expect(onDispatch).toHaveBeenCalledTimes(1);
    expect(hoisted.safeFetch).not.toHaveBeenCalled();
  });

  it('once the process is shutting down, calls go out the public way (another process answers)', async () => {
    listening();
    hoisted.shuttingDown = true;
    expect(selfServedUrl(`${PUBLIC}${PREFIX}p/v1/models`)).toBeNull();
    hoisted.safeFetch.mockResolvedValue(new Response('{}', { status: 200 }));
    await createGuardedFetch()(`${PUBLIC}${PREFIX}p/v1/models`, { method: 'GET' });
    expect(hoisted.safeFetch).toHaveBeenCalledWith(`${PUBLIC}${PREFIX}p/v1/models`, expect.anything(), expect.anything());
    expect(local.requests).toEqual([]);
  });

  it('a listener that refuses the connection (closing) sends the call the public way, its dispatch reported once', async () => {
    // A port nothing listens on any more.
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    registerSelfServedRoute({ prefix: PREFIX, origins: () => [PUBLIC] });
    markSelfListening('127.0.0.1', port);

    hoisted.safeFetch.mockResolvedValue(new Response('{"from":"public"}', { status: 200 }));
    const onDispatch = vi.fn();
    const response = await createGuardedFetch({ onDispatch })(`${PUBLIC}${PREFIX}p/v1/chat`, { method: 'POST', body: '{"a":1}' });
    expect(await response.json()).toEqual({ from: 'public' });
    expect(hoisted.safeFetch).toHaveBeenCalledWith(`${PUBLIC}${PREFIX}p/v1/chat`, expect.objectContaining({ body: '{"a":1}' }), expect.not.objectContaining({ onDispatch: expect.anything() }));
    expect(onDispatch).toHaveBeenCalledTimes(1);

    // A body that cannot be sent twice is not: the refusal is the answer.
    hoisted.safeFetch.mockClear();
    const stream = new ReadableStream({ start: (c) => { c.enqueue(new TextEncoder().encode('{}')); c.close(); } });
    await expect(createGuardedFetch()(`${PUBLIC}${PREFIX}p/v1/chat`, { method: 'POST', body: stream, duplex: 'half' } as RequestInit)).rejects.toThrow();
    expect(hoisted.safeFetch).not.toHaveBeenCalled();
  });

  it('any other address still goes through the outbound guard', async () => {
    listening();
    hoisted.safeFetch.mockResolvedValue(new Response('{}', { status: 200 }));
    await createGuardedFetch()('https://api.other.example.test/v1/models', { method: 'GET' });
    expect(hoisted.safeFetch).toHaveBeenCalledTimes(1);
    expect(local.requests).toEqual([]);
  });
});
