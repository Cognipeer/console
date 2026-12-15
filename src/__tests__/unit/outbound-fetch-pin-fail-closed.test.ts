/**
 * The outbound guard pins the connection to the addresses it validated. When that connection-time lookup cannot be
 * made (the resolver throws, or answers with nothing), or the pin cannot be set up, the request is REFUSED: it is
 * never sent unpinned, because the HTTP client would then resolve the name once more and could be answered
 * differently (OWASP MCP Top 10, MCP05).
 *
 * DNS is scripted per host (policy lookup first, connection-time lookup second; a host without a script does not
 * resolve) and `fetch` is a spy, so "no request left the process" is an assertion on the spy. Every case uses its
 * own host name: the guard keeps the policy answer of a name for 30 seconds.
 *
 * Deny cases: the first hop, a redirect hop, a TLS-trust call, a forced block, the policy-only check, a pin that
 * cannot be set up, and the callers that carry the MCP gateway's traffic (remote MCP server, OpenAPI tool, OAuth
 * discovery). Allow cases: a normal public destination is still pinned and fetched; a literal address, a disabled
 * guard, an allow-listed host and `allowPrivate` behave as before. No persistence is involved.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getConfigSource, setConfigSource, type ConfigSource } from '@/lib/core/config';

type Answer = { address: string; family: 4 | 6 };
type Step = 'fail' | 'undefined' | Answer[];

const dns = vi.hoisted(() => ({
  script: new Map<string, Step[]>(),
  calls: [] as string[],
}));
const pinSetup = vi.hoisted(() => ({ failing: false }));

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (host: string) => {
    dns.calls.push(host);
    const step = dns.script.get(host)?.shift();
    if (step === undefined) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    if (step === 'fail') throw Object.assign(new Error(`getaddrinfo SERVFAIL ${host} resolver-detail`), { code: 'ESERVFAIL' });
    if (step === 'undefined') return undefined;
    return step;
  }),
}));

// A dispatcher is the pin: a test can make its construction fail, everything else is the real thing.
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  class TestAgent extends actual.Agent {
    constructor(...args: ConstructorParameters<typeof actual.Agent>) {
      if (pinSetup.failing) throw new Error('pin setup failed');
      super(...args);
    }
  }
  return { ...actual, Agent: TestAgent };
});

import {
  assertPublicUrl,
  createGuardedLookup,
  OutboundDnsError,
  OutboundNetworkError,
  safeFetch,
} from '@/lib/security/outboundFetch';
import { remoteCallTool, remoteDiscover, remoteListTools } from '@/lib/services/mcp/remoteMcpClient';
import { executeOpenApiTool } from '@/lib/services/mcp/mcpService';
import { discoverMcpOAuth } from '@/lib/services/mcp/oauth/discovery';
import type { IMcpServer } from '@/lib/database';

const PUBLIC: Answer[] = [{ address: '93.184.216.34', family: 4 }];
const PUBLIC_TWO: Answer[] = [{ address: '93.184.216.34', family: 4 }, { address: '203.0.113.9', family: 4 }];
const LOOPBACK: Answer[] = [{ address: '127.0.0.1', family: 4 }];

/** What the resolver answers for `host`, one step per lookup: the policy lookup, then the connection-time one. */
function resolves(host: string, ...steps: Step[]): void {
  dns.script.set(host, steps);
}
const lookupsOf = (host: string): number => dns.calls.filter((called) => called === host).length;

type FetchInit = RequestInit & { dispatcher?: unknown };
const dispatcherOf = (spy: ReturnType<typeof vi.fn>, call: number) =>
  (spy.mock.calls[call] as unknown as [URL, FetchInit?])[1]?.dispatcher;

const originalSource = getConfigSource();
function config(overrides: Record<string, string> = {}): void {
  setConfigSource({ get: (key: string) => overrides[key] ?? process.env[key] } as ConfigSource);
}

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  dns.script.clear();
  dns.calls.length = 0;
  pinSetup.failing = false;
  config();
  fetchSpy = vi.fn(async () => new Response('ok', { status: 200 }));
  vi.stubGlobal('fetch', fetchSpy);
});
afterEach(() => {
  setConfigSource(originalSource);
  vi.unstubAllGlobals();
});

describe('safeFetch refuses when the connection-time lookup cannot pin the destination', () => {
  it('refuses when the lookup throws, with the generic DNS refusal, and sends nothing', async () => {
    resolves('pin-throws.example.com', PUBLIC, 'fail');

    const error = await safeFetch('https://pin-throws.example.com/api').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OutboundDnsError);
    expect(error).toBeInstanceOf(OutboundNetworkError);
    expect((error as OutboundDnsError).code).toBe('dns_lookup_failed');
    expect((error as Error).message).toBe('Could not resolve host: pin-throws.example.com');
    expect((error as Error).message).not.toMatch(/resolver-detail|SERVFAIL/);
    expect(lookupsOf('pin-throws.example.com')).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses when the lookup answers with no address, and sends nothing', async () => {
    resolves('pin-empty.example.com', PUBLIC, []);

    await expect(safeFetch('https://pin-empty.example.com/api')).rejects.toBeInstanceOf(OutboundDnsError);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses when the lookup answers with something that is not a list of addresses', async () => {
    resolves('pin-undefined.example.com', PUBLIC, 'undefined');

    await expect(safeFetch('https://pin-undefined.example.com/api')).rejects.toBeInstanceOf(OutboundDnsError);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('does not let a cached policy answer stand in for the failed connection-time lookup', async () => {
    resolves('pin-cached.example.com', PUBLIC, PUBLIC, 'fail');

    await expect(safeFetch('https://pin-cached.example.com/api')).resolves.toBeInstanceOf(Response);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // The second call finds the policy answer in the guard's cache and asks the resolver only for the pin.
    await expect(safeFetch('https://pin-cached.example.com/api')).rejects.toBeInstanceOf(OutboundDnsError);
    expect(lookupsOf('pin-cached.example.com')).toBe(3);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('refuses the same way when the call carries a TLS trust of its own (it would otherwise get an unpinned dispatcher)', async () => {
    resolves('pin-tls.example.com', PUBLIC, 'fail');

    await expect(safeFetch('https://pin-tls.example.com/api', undefined, { tls: { rejectUnauthorized: false } }))
      .rejects.toBeInstanceOf(OutboundDnsError);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses a forced block even where the deployment switch is off', async () => {
    config({ OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK: 'false' });
    resolves('pin-forced.example.com', PUBLIC, 'fail');

    await expect(safeFetch('https://pin-forced.example.com/api', undefined, { forceBlock: true }))
      .rejects.toBeInstanceOf(OutboundDnsError);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses a name that resolves only to IPv6 records when the pin lookup fails', async () => {
    resolves('pin-v6.example.com', [{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }], 'fail');

    await expect(safeFetch('https://pin-v6.example.com/api')).rejects.toBeInstanceOf(OutboundDnsError);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses a redirect hop whose connection-time lookup fails: only the first hop was sent', async () => {
    resolves('hop-one.example.com', PUBLIC, PUBLIC);
    resolves('hop-two.example.com', PUBLIC, 'fail');
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://hop-two.example.com/next' } }));

    await expect(safeFetch('https://hop-one.example.com/start')).rejects.toBeInstanceOf(OutboundDnsError);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String((fetchSpy.mock.calls[0] as unknown as [URL])[0])).toBe('https://hop-one.example.com/start');
  });

  it('refuses a redirect hop whose connection-time lookup answers with nothing', async () => {
    resolves('hop-empty-one.example.com', PUBLIC, PUBLIC);
    resolves('hop-empty-two.example.com', PUBLIC, []);
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: 'https://hop-empty-two.example.com/' } }));

    await expect(safeFetch('https://hop-empty-one.example.com/')).rejects.toBeInstanceOf(OutboundDnsError);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('refuses when the pin cannot be set up (the dispatcher fails to build), and sends nothing', async () => {
    resolves('pin-setup.example.com', PUBLIC, PUBLIC);
    pinSetup.failing = true;

    await expect(safeFetch('https://pin-setup.example.com/api')).rejects.toThrow('pin setup failed');

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps a failed pin from being remembered: the next call, with a working resolver, is pinned and sent', async () => {
    resolves('pin-recovers.example.com', PUBLIC, 'fail', PUBLIC);

    await expect(safeFetch('https://pin-recovers.example.com/api')).rejects.toBeInstanceOf(OutboundDnsError);
    expect(fetchSpy).not.toHaveBeenCalled();

    await expect(safeFetch('https://pin-recovers.example.com/api')).resolves.toBeInstanceOf(Response);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(dispatcherOf(fetchSpy, 0)).toBeDefined();
  });
});

describe('assertPublicUrl (the policy-only check) refuses the same way', () => {
  it('refuses when the connection-time lookup throws or answers with nothing', async () => {
    resolves('assert-throws.example.com', PUBLIC, 'fail');
    resolves('assert-empty.example.com', PUBLIC, []);

    await expect(assertPublicUrl('https://assert-throws.example.com/')).rejects.toBeInstanceOf(OutboundDnsError);
    await expect(assertPublicUrl('https://assert-empty.example.com/')).rejects.toBeInstanceOf(OutboundDnsError);
  });

  it('refuses a person-added address (forced block) the same way, as an outbound refusal the caller can answer', async () => {
    resolves('assert-person.example.com', PUBLIC, 'fail');

    const error = await assertPublicUrl('https://assert-person.example.com/mcp', { forceBlock: true }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OutboundNetworkError);
    expect(error).toBeInstanceOf(OutboundDnsError);
  });

  it('accepts a public destination whose two lookups both answer', async () => {
    resolves('assert-ok.example.com', PUBLIC, PUBLIC);

    await expect(assertPublicUrl('https://assert-ok.example.com/')).resolves.toBeInstanceOf(URL);
  });
});

describe('createGuardedLookup (the socket-level guard) also refuses to dial without an answer', () => {
  const run = (host: string): Promise<{ error: NodeJS.ErrnoException | null; address: unknown }> =>
    new Promise((resolve) => {
      createGuardedLookup()(host, {}, (error, address) => resolve({ error, address }));
    });

  it('passes a failed lookup through as an error with no address', async () => {
    resolves('socket-throws.example.com', 'fail');

    const { error, address } = await run('socket-throws.example.com');

    expect(error).toBeTruthy();
    expect(address === undefined || (Array.isArray(address) && address.length === 0)).toBe(true);
  });

  it('answers ENOTFOUND for an empty answer', async () => {
    resolves('socket-empty.example.com', []);

    const { error } = await run('socket-empty.example.com');

    expect(error?.code).toBe('ENOTFOUND');
  });
});

describe('the callers that carry the gateway traffic send nothing when the pin cannot be made', () => {
  const openApiServer = (base: string) => ({
    upstreamBaseUrl: base,
    tools: [{ name: 't', httpPath: '/x', httpMethod: 'GET', inputSchema: { type: 'object', properties: {} } }],
  }) as unknown as IMcpServer;

  it('remote MCP server: list, discover and call are refused', async () => {
    for (const [host, call] of [
      ['caller-list.example.com', (url: string) => remoteListTools({ url })],
      ['caller-discover.example.com', (url: string) => remoteDiscover({ url })],
      ['caller-call.example.com', (url: string) => remoteCallTool({ url }, 'echo', {})],
    ] as const) {
      resolves(host, PUBLIC, 'fail');
      await expect(call(`https://${host}/mcp`), host).rejects.toBeInstanceOf(OutboundDnsError);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('remote MCP server a person added for themselves (forced block): refused', async () => {
    resolves('caller-person.example.com', PUBLIC, []);

    await expect(remoteListTools({ url: 'https://caller-person.example.com/mcp', forceBlock: true }))
      .rejects.toBeInstanceOf(OutboundDnsError);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('OpenAPI tool: the call is refused', async () => {
    resolves('caller-openapi.example.com', PUBLIC, 'fail');

    await expect(executeOpenApiTool(openApiServer('https://caller-openapi.example.com'), 't', {}))
      .rejects.toBeInstanceOf(OutboundDnsError);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('OAuth discovery: no request leaves for the server', async () => {
    resolves('caller-oauth.example.com', PUBLIC, 'fail');

    await expect(discoverMcpOAuth('https://caller-oauth.example.com/mcp')).rejects.toThrow();

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('allow: a normal public remote MCP server and OpenAPI tool are still pinned and called', async () => {
    resolves('caller-ok-mcp.example.com', PUBLIC, PUBLIC);
    resolves('caller-ok-api.example.com', PUBLIC, PUBLIC);
    fetchSpy
      .mockResolvedValueOnce(new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'ok' }] } }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ answer: 42 }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    await expect(remoteCallTool({ url: 'https://caller-ok-mcp.example.com/mcp' }, 'echo', {})).resolves.toBeTruthy();
    await expect(executeOpenApiTool(openApiServer('https://caller-ok-api.example.com'), 't', {})).resolves.toEqual({ answer: 42 });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(dispatcherOf(fetchSpy, 0)).toBeDefined();
    expect(dispatcherOf(fetchSpy, 1)).toBeDefined();
  });
});

describe('what the change leaves as it was', () => {
  it('pins a normal public destination and sends it', async () => {
    resolves('allow-public.example.com', PUBLIC, PUBLIC);

    const response = await safeFetch('https://allow-public.example.com/api');

    expect(response.status).toBe(200);
    expect(lookupsOf('allow-public.example.com')).toBe(2);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(dispatcherOf(fetchSpy, 0)).toBeDefined();
  });

  it('pins a destination that answers with several public addresses', async () => {
    resolves('allow-many.example.com', PUBLIC, PUBLIC_TWO);

    await expect(safeFetch('https://allow-many.example.com/api')).resolves.toBeInstanceOf(Response);

    expect(dispatcherOf(fetchSpy, 0)).toBeDefined();
  });

  it('follows a public redirect with a fresh pin on each hop', async () => {
    resolves('allow-hop-one.example.com', PUBLIC, PUBLIC);
    resolves('allow-hop-two.example.com', PUBLIC, PUBLIC);
    fetchSpy
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://allow-hop-two.example.com/moved' } }))
      .mockResolvedValueOnce(new Response('moved-ok', { status: 200 }));

    const response = await safeFetch('https://allow-hop-one.example.com/old');

    expect(await response.text()).toBe('moved-ok');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(dispatcherOf(fetchSpy, 0)).toBeDefined();
    expect(dispatcherOf(fetchSpy, 1)).toBeDefined();
    expect(dispatcherOf(fetchSpy, 1)).not.toBe(dispatcherOf(fetchSpy, 0));
  });

  it('a private destination is still the plain refusal, not a DNS error', async () => {
    resolves('allow-private.example.com', [{ address: '10.1.2.3', family: 4 }]);

    const error = await safeFetch('https://allow-private.example.com/api').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OutboundNetworkError);
    expect(error).not.toBeInstanceOf(OutboundDnsError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a connection-time answer that turned private is still refused as a private target', async () => {
    resolves('allow-rebind.example.com', PUBLIC, LOOPBACK);

    const error = await safeFetch('https://allow-rebind.example.com/api').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OutboundNetworkError);
    expect(error).not.toBeInstanceOf(OutboundDnsError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('sends a literal public address without a lookup and without a pin (nothing to pin)', async () => {
    await expect(safeFetch('https://93.184.216.34/api')).resolves.toBeInstanceOf(Response);

    expect(dns.calls).toEqual([]);
    expect(dispatcherOf(fetchSpy, 0)).toBeUndefined();
  });

  it('does not look anything up where the guard is switched off, and sends the request as before', async () => {
    config({ OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK: 'false' });

    await expect(safeFetch('https://guard-off.example.com/api')).resolves.toBeInstanceOf(Response);

    expect(dns.calls).toEqual([]);
    expect(dispatcherOf(fetchSpy, 0)).toBeUndefined();
  });

  it('does not look anything up for an allow-listed host or for allowPrivate', async () => {
    config({ OUTBOUND_HTTP_ALLOWED_HOSTS: 'listed.example.com' });

    await expect(safeFetch('https://listed.example.com/api')).resolves.toBeInstanceOf(Response);
    await expect(safeFetch('https://trusted-target.example.com/api', undefined, { allowPrivate: true })).resolves.toBeInstanceOf(Response);

    expect(dns.calls).toEqual([]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(dispatcherOf(fetchSpy, 0)).toBeUndefined();
    expect(dispatcherOf(fetchSpy, 1)).toBeUndefined();
  });

  it('gives a literal address with a TLS trust its dispatcher, as before', async () => {
    await expect(safeFetch('https://93.184.216.34/api', undefined, { tls: { rejectUnauthorized: false } })).resolves.toBeInstanceOf(Response);

    expect(dispatcherOf(fetchSpy, 0)).toBeDefined();
  });
});

/**
 * One real connection: a name the (scripted) resolver points at a server on this machine, reachable only because the
 * caller opened that network. The request goes through the real `fetch` and the real pinned dispatcher, so what is
 * proven is that the pin the guard now insists on is one the HTTP client actually dials.
 */
describe('a pinned request reaches its destination', () => {
  let server: Server;
  let port = 0;
  let hits = 0;
  let hostHeader: string | undefined;

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits += 1;
      hostHeader = req.headers.host;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('pinned-ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const opened = { hasRanges: true, permits: (address: string) => address === '127.0.0.1' };

  it('dials the pinned address, whatever the URL name would resolve to, and keeps the name in the Host header', async () => {
    vi.unstubAllGlobals();
    hits = 0;
    resolves('live-pin.example.com', LOOPBACK, LOOPBACK);

    const response = await safeFetch(`http://live-pin.example.com:${port}/`, undefined, { privateNetworks: opened });

    expect(await response.text()).toBe('pinned-ok');
    expect(hits).toBe(1);
    expect(hostHeader).toBe(`live-pin.example.com:${port}`);
  });

  it('opens no connection when the pin cannot be made', async () => {
    vi.unstubAllGlobals();
    hits = 0;
    resolves('live-nopin.example.com', LOOPBACK, 'fail');

    await expect(safeFetch(`http://live-nopin.example.com:${port}/`, undefined, { privateNetworks: opened }))
      .rejects.toBeInstanceOf(OutboundDnsError);

    expect(hits).toBe(0);
  });
});
