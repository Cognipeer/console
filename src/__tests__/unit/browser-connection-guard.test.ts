/**
 * The connection guard: the address a name was checked against is the address
 * that is connected to. Local servers on 127.0.0.1 stand in for "public"
 * hosts: the guard under test gets an injected resolver and an injected
 * private-address rule (10.x and 192.0.2.1 are private here, loopback is not),
 * so no real outside host is involved.
 */

import { Agent, createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionGuard, approveHost, isPrivateIpAddress } from '@/lib/services/browser/connectionGuard';

const PUBLIC_ADDRESS = '127.0.0.1';
const isPrivate = (address: string): boolean => address.startsWith('10.') || address === '192.0.2.1';

let answers: Map<string, string[]>;
let resolver: ReturnType<typeof vi.fn<(host: string) => Promise<string[]>>>;
let guard: ConnectionGuard;
let port: number;
let refused: string[];
let servers: Server[];
let rawServers: ReturnType<typeof createTcpServer>[];
let sockets: Set<Socket>;

async function startUpstream(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  server.on('connection', (socket) => sockets.add(socket));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, PUBLIC_ADDRESS, resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

/** An upstream that writes the bytes it is given, for answers Node's own server would not send. */
async function startRawUpstream(onConnection: (socket: Socket) => void): Promise<number> {
  const server = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    onConnection(socket);
  });
  rawServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, PUBLIC_ADDRESS, resolve));
  return (server.address() as AddressInfo).port;
}

interface Reply {
  status: number;
  body: string;
  headers: IncomingHttpHeaders;
}

function viaProxy(url: string, options: { headers?: Record<string, string>; agent?: Agent } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: url,
      agent: options.agent,
      headers: { host: new URL(url).host, ...options.headers },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString(), headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

function rawExchange(socket: Socket, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = '';
    socket.on('error', reject);
    socket.on('data', (chunk) => {
      text += chunk.toString();
      if (text.includes('\r\n\r\n') && (/Content-Length: (\d+)/i.exec(text) ? text.split('\r\n\r\n')[1].length >= Number(/Content-Length: (\d+)/i.exec(text)![1]) : true)) resolve(text);
    });
    socket.write(request);
  });
}

function tunnel(authority: string): Promise<{ status: number; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port });
    sockets.add(socket);
    let buffer = '';
    socket.on('error', reject);
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      if (!buffer.includes('\r\n\r\n')) return;
      socket.removeAllListeners('data');
      resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(buffer)?.[1]), socket });
    });
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
  });
}

async function waitFor(condition: () => boolean, ms = 2000): Promise<void> {
  const until = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

beforeEach(async () => {
  answers = new Map();
  refused = [];
  servers = [];
  rawServers = [];
  sockets = new Set();
  resolver = vi.fn(async (host: string) => {
    const found = answers.get(host);
    if (!found) throw new Error('ENOTFOUND');
    return found;
  });
  guard = new ConnectionGuard({ resolve: resolver, isPrivate, onRefused: (host) => refused.push(host) });
  port = await guard.start();
});

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  await guard.stop();
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
  await Promise.all(rawServers.map((server) => new Promise<void>((resolve) => { server.close(() => resolve()); })));
});

describe('approveHost', () => {
  it('applies one rule: every address of the answer must be public', async () => {
    const resolve = async (host: string): Promise<string[]> => (host === 'mixed.test' ? ['203.0.113.7', '10.0.0.5'] : ['203.0.113.7']);
    expect(await approveHost('ok.test', resolve)).toEqual({ addresses: ['203.0.113.7'] });
    expect(await approveHost('mixed.test', resolve)).toEqual({ refused: 'private address' });
    expect(await approveHost('localhost', resolve)).toEqual({ refused: 'local name' });
    expect(await approveHost('svc.internal', resolve)).toEqual({ refused: 'local name' });
    expect(await approveHost('[::1]', resolve)).toEqual({ refused: 'private address' });
    expect(await approveHost('169.254.169.254', resolve)).toEqual({ refused: 'private address' });
    expect(await approveHost('203.0.113.9', resolve)).toEqual({ addresses: ['203.0.113.9'] });
    expect(await approveHost('gone.test', async () => { throw new Error('ENOTFOUND'); })).toEqual({ refused: 'unresolved' });
    expect(await approveHost('empty.test', async () => [])).toEqual({ refused: 'unresolved' });
    expect(isPrivateIpAddress('100.64.0.1')).toBe(true);
  });
});

describe('ConnectionGuard', () => {
  it('passes plain HTTP to the checked address, without the hop-by-hop headers', async () => {
    let seen: IncomingHttpHeaders = {};
    let remote = '';
    const upstream = await startUpstream((req, res) => {
      seen = req.headers;
      remote = req.socket.remoteAddress ?? '';
      res.writeHead(200, { 'content-type': 'text/plain', 'keep-alive': 'max=99', 'x-seen': 'yes' });
      res.end('hello');
    });
    answers.set('site.test', [PUBLIC_ADDRESS]);

    const reply = await viaProxy(`http://site.test:${upstream.port}/a?b=1`, {
      headers: { 'proxy-connection': 'keep-alive', 'proxy-authorization': 'Basic eDp5', authorization: 'Basic c2l0ZQ==', 'x-custom': 'kept' },
    });
    expect(reply.status).toBe(200);
    expect(reply.body).toBe('hello');
    expect(reply.headers['x-seen']).toBe('yes');
    // The upstream's own Keep-Alive hint is not passed on (the guard's server adds its own).
    expect(reply.headers['keep-alive']).not.toContain('max=99');
    expect(seen['proxy-authorization']).toBeUndefined();
    expect(seen['proxy-connection']).toBeUndefined();
    expect(seen.authorization).toBe('Basic c2l0ZQ==');
    expect(seen['x-custom']).toBe('kept');
    expect(seen.host).toBe(`site.test:${upstream.port}`);
    expect(remote).toContain(PUBLIC_ADDRESS);
    expect(resolver).toHaveBeenCalledTimes(1);
  });

  it('opens a CONNECT tunnel to the checked address', async () => {
    const upstream = await startUpstream((_req, res) => res.end('through the tunnel'));
    answers.set('secure.test', [PUBLIC_ADDRESS]);

    const { status, socket } = await tunnel(`secure.test:${upstream.port}`);
    expect(status).toBe(200);
    const text = await rawExchange(socket, `GET / HTTP/1.1\r\nHost: secure.test\r\nConnection: close\r\n\r\n`);
    expect(text).toContain('through the tunnel');
  });

  it('refuses a private address with 403 and opens no upstream connection', async () => {
    const hits = vi.fn();
    const upstream = await startUpstream((_req, res) => {
      hits();
      res.end('upstream');
    });
    answers.set('internal.test', ['10.1.2.3']);
    answers.set('mixed.test', [PUBLIC_ADDRESS, '10.1.2.3']);

    const plain = await viaProxy(`http://internal.test:${upstream.port}/`);
    expect(plain.status).toBe(403);
    expect(plain.body).toContain('private-network egress is blocked');
    expect((await tunnel(`internal.test:${upstream.port}`)).status).toBe(403);
    expect((await viaProxy(`http://mixed.test:${upstream.port}/`)).status).toBe(403);
    expect((await tunnel(`localhost:${upstream.port}`)).status).toBe(403);
    expect((await tunnel(`10.0.0.9:${upstream.port}`)).status).toBe(403);
    expect((await tunnel(`gone.test:${upstream.port}`)).status).toBe(403);

    expect(hits).not.toHaveBeenCalled();
    expect(refused).toEqual(['internal.test', 'internal.test', 'mixed.test', 'localhost', '10.0.0.9', 'gone.test']);
  });

  it('answers 502 to a status line it cannot pass on, and keeps serving', async () => {
    const uncaught = vi.fn();
    process.on('uncaughtException', uncaught);
    try {
      const healthy = await startUpstream((_req, res) => res.end('alive'));
      answers.set('odd.test', [PUBLIC_ADDRESS]);
      for (const statusLine of ['HTTP/1.1 099 Odd', 'HTTP/1.1 200 O\u0001K', 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x']) {
        const oddPort = await startRawUpstream((socket) => {
          socket.once('data', () => socket.end(`${statusLine}\r\nContent-Length: 2\r\n\r\nhi`));
        });
        expect((await viaProxy(`http://odd.test:${oddPort}/`)).status).toBe(502);
      }
      expect((await viaProxy(`http://odd.test:${healthy.port}/`)).body).toBe('alive');
      expect(uncaught).not.toHaveBeenCalled();
    } finally {
      process.removeListener('uncaughtException', uncaught);
    }
  });

  it('gives a slow reader everything the upstream sent before it closed', async () => {
    const size = 4 * 1024 * 1024 + 1000;
    const upstreamPort = await startRawUpstream((socket) => {
      socket.once('data', () => socket.end(Buffer.alloc(size, 'x')));
    });
    answers.set('big.test', [PUBLIC_ADDRESS]);

    const { status, socket } = await tunnel(`big.test:${upstreamPort}`);
    expect(status).toBe(200);
    let received = 0;
    const ended = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    socket.on('data', (chunk: Buffer) => {
      received += chunk.length;
      socket.pause();
      setTimeout(() => socket.resume(), 10);
    });
    socket.write('go');
    await ended;
    expect(received).toBe(size);
  }, 20_000);

  it('connects to the address it checked and looks a name up once per connection', async () => {
    const remotes: string[] = [];
    const upstream = await startUpstream((req, res) => {
      remotes.push(req.socket.remoteAddress ?? '');
      res.end('public-server');
    });
    // Public when it is checked, private on every later lookup.
    resolver.mockResolvedValueOnce([PUBLIC_ADDRESS]).mockResolvedValue(['10.0.0.5']);

    const first = await viaProxy(`http://rebind.test:${upstream.port}/`);
    expect(first.status).toBe(200);
    expect(first.body).toBe('public-server');
    expect(remotes).toHaveLength(1);
    expect(resolver).toHaveBeenCalledTimes(1);

    const second = await viaProxy(`http://rebind.test:${upstream.port}/`);
    expect(second.status).toBe(403);
    expect(remotes).toHaveLength(1);
    expect(refused).toEqual(['rebind.test']);
  });

  it('checks every request of a kept-alive connection again', async () => {
    const upstream = await startUpstream((_req, res) => res.end('ok'));
    answers.set('a.test', [PUBLIC_ADDRESS]);
    answers.set('b.test', ['10.9.9.9']);
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const first = await viaProxy(`http://a.test:${upstream.port}/`, { agent });
      expect(first.status).toBe(200);
      const second = await viaProxy(`http://b.test:${upstream.port}/`, { agent });
      expect(second.status).toBe(403);
      const third = await viaProxy(`http://a.test:${upstream.port}/`, { agent });
      expect(third.status).toBe(200);
      expect(resolver.mock.calls.map(([host]) => host)).toEqual(['a.test', 'b.test', 'a.test']);
    } finally {
      agent.destroy();
    }
  });

  it('streams the response body as it arrives', async () => {
    const upstream = await startUpstream((_req, res) => {
      res.write('first');
      setTimeout(() => res.end('second'), 400);
    });
    answers.set('slow.test', [PUBLIC_ADDRESS]);

    const firstChunkAt = await new Promise<{ at: number; text: string; end: number }>((resolve, reject) => {
      const started = Date.now();
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        path: `http://slow.test:${upstream.port}/`,
        headers: { host: 'slow.test' },
      }, (res) => {
        let first: { at: number; text: string } | undefined;
        res.on('data', (chunk: Buffer) => {
          first ??= { at: Date.now() - started, text: chunk.toString() };
        });
        res.on('end', () => resolve({ ...first!, end: Date.now() - started }));
      });
      req.on('error', reject);
      req.end();
    });
    expect(firstChunkAt.text).toBe('first');
    expect(firstChunkAt.at).toBeLessThan(300);
    expect(firstChunkAt.end).toBeGreaterThanOrEqual(350);
  });

  it('answers 502 when the upstream cannot be reached or drops, and keeps serving', async () => {
    const closed = await startUpstream((_req, res) => res.end('x'));
    const deadPort = closed.port;
    await new Promise<void>((resolve) => { closed.server.closeAllConnections(); closed.server.close(() => resolve()); });
    const dropping = await startUpstream((req) => req.socket.destroy());
    const healthy = await startUpstream((_req, res) => res.end('alive'));
    answers.set('dead.test', [PUBLIC_ADDRESS]);

    expect((await viaProxy(`http://dead.test:${deadPort}/`)).status).toBe(502);
    expect((await tunnel(`dead.test:${deadPort}`)).status).toBe(502);
    expect((await viaProxy(`http://dead.test:${dropping.port}/`)).status).toBe(502);
    const ok = await viaProxy(`http://dead.test:${healthy.port}/`);
    expect(ok.body).toBe('alive');
  });

  it('closes the upstream connection when the client goes away', async () => {
    let upstreamClosed = false;
    const upstream = await startUpstream((req) => {
      req.socket.on('close', () => { upstreamClosed = true; });
      // never answers
    });
    answers.set('hang.test', [PUBLIC_ADDRESS]);

    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: `http://hang.test:${upstream.port}/`,
      headers: { host: 'hang.test' },
    });
    req.on('error', () => undefined);
    req.end();
    await new Promise((resolve) => setTimeout(resolve, 150));
    req.destroy();
    await waitFor(() => upstreamClosed);

    // A tunnel: either side closing ends the other.
    let tunnelClosed = false;
    const raw = await startUpstream((_req, res) => res.end());
    raw.server.on('connection', (socket) => socket.on('close', () => { tunnelClosed = true; }));
    const { status, socket } = await tunnel(`hang.test:${raw.port}`);
    expect(status).toBe(200);
    socket.destroy();
    await waitFor(() => tunnelClosed);
  });

  it('passes an Upgrade request to the checked address and refuses a private one', async () => {
    const upstream = await startUpstream((_req, res) => res.end());
    let upgradeHeaders: IncomingHttpHeaders = {};
    upstream.server.on('upgrade', (req, socket) => {
      upgradeHeaders = req.headers;
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      socket.on('data', (chunk) => socket.write(chunk));
    });
    answers.set('ws.test', [PUBLIC_ADDRESS]);
    answers.set('wsinternal.test', ['10.0.0.8']);

    const open = (host: string): Promise<{ text: string; socket: Socket }> => new Promise((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port });
      sockets.add(socket);
      let text = '';
      socket.on('error', reject);
      socket.on('data', (chunk) => {
        text += chunk.toString();
        if (text.includes('\r\n\r\n')) resolve({ text, socket });
      });
      socket.write(`GET http://${host}:${upstream.port}/chat HTTP/1.1\r\nHost: ${host}:${upstream.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nProxy-Authorization: Basic eDp5\r\n\r\n`);
    });

    const allowed = await open('ws.test');
    expect(allowed.text).toContain('101 Switching Protocols');
    expect(upgradeHeaders['proxy-authorization']).toBeUndefined();
    expect(upgradeHeaders.upgrade).toBe('websocket');
    expect(await rawExchange(allowed.socket, 'ping\r\n\r\n')).toContain('ping');

    const blocked = await open('wsinternal.test');
    expect(blocked.text).toContain('403');
  });

  it('stops listening and ends open connections when it is stopped', async () => {
    const upstream = await startUpstream((_req, res) => res.end());
    answers.set('site.test', [PUBLIC_ADDRESS]);
    const { socket } = await tunnel(`site.test:${upstream.port}`);
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    await guard.stop();
    await closed;
    await expect(viaProxy('http://site.test:9/')).rejects.toThrow();
  });
});
