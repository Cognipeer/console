/**
 * ConnectionGuard
 *
 * A small forward proxy on 127.0.0.1 that a browser session connects through
 * when the private-network rule is on and no outside proxy is in use. For
 * every connection it resolves the name once, applies the private-network
 * rule to every address that answered and connects to one of those addresses
 * itself, so the address that was checked is the address that is connected
 * to. Without it the browser resolves the name again on its own when it
 * connects, and the two answers can differ.
 *
 * It speaks `CONNECT` (https, wss) and absolute-form plain HTTP, including a
 * kept-alive connection (every request is checked again) and `Upgrade`.
 *
 * Each session has its own guard, which lives as long as the session. It asks
 * for no credential: Playwright has one slot for the proxy's credential and
 * the session's `httpCredentials`, so a proxy credential would replace the
 * login a session was given and be offered to every site that asks for one.
 * What the listener gives a local process is a connection to a public address.
 */

import { lookup } from 'node:dns/promises';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import { connect, isIP, type AddressInfo, type Socket } from 'node:net';
import { pipeline } from 'node:stream';
import { createLogger } from '@/lib/core/logger';

const logger = createLogger('browser:connection-guard');

const CONNECT_TIMEOUT_MS = 15_000;
/**
 * A connection may stay quiet as long as the browser keeps it (a WebSocket, an
 * event stream); TCP keep-alive finds the ones whose other end is gone.
 */
const KEEP_ALIVE_AFTER_MS = 45_000;

export const PRIVATE_NETWORK_REFUSAL = 'Browser private-network egress is blocked';

export function isLocalHostname(host: string): boolean {
  return (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host === 'localhost.localdomain'
    || host.endsWith('.local')
    || host.endsWith('.internal')
  );
}

export function isPrivateIpAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) {
    const parts = ip.split('.').map((part) => Number(part));
    const [a, b] = parts;
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
      return true;
    }

    return (
      a === 0
      || a === 10
      || a === 127
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19))
      || a >= 224
    );
  }

  if (family === 6) {
    const normalized = ip.toLowerCase();
    const firstGroup = Number.parseInt(normalized.split(':')[0] || '0', 16);
    if (normalized.startsWith('::ffff:')) {
      return isPrivateIpAddress(normalized.slice('::ffff:'.length));
    }

    return (
      normalized === '::'
      || normalized === '::1'
      || (Number.isFinite(firstGroup) && (firstGroup & 0xfe00) === 0xfc00)
      || (Number.isFinite(firstGroup) && (firstGroup & 0xffc0) === 0xfe80)
    );
  }

  return true;
}

/** Every address the resolver has for `host`. */
export type AddressResolver = (host: string) => Promise<string[]>;

const resolveAllAddresses: AddressResolver = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((record) => record.address);

type Approval = { addresses: string[] } | { refused: string };

/**
 * Resolve `host` once and apply the private-network rule to the answer: a
 * name with any private address, one that cannot be resolved and a local
 * name are refused; an address literal is checked as it is.
 */
export async function approveHost(
  rawHost: string,
  resolve: AddressResolver = resolveAllAddresses,
  isPrivate: (address: string) => boolean = isPrivateIpAddress,
): Promise<Approval> {
  const host = rawHost.replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '').toLowerCase();
  if (!host) return { refused: 'missing host' };
  if (isLocalHostname(host)) return { refused: 'local name' };
  if (isIP(host)) return isPrivate(host) ? { refused: 'private address' } : { addresses: [host] };

  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    return { refused: 'unresolved' };
  }
  if (addresses.length === 0) return { refused: 'unresolved' };
  if (addresses.some((address) => isPrivate(address))) return { refused: 'private address' };
  return { addresses };
}

const HOP_BY_HOP = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

/** The headers to pass on, without the hop-by-hop ones and the ones the Connection header names. */
function passedHeaders(headers: IncomingHttpHeaders, keepUpgrade = false): OutgoingHttpHeaders {
  const named = String(headers.connection ?? '')
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (keepUpgrade && (lower === 'connection' || lower === 'upgrade')) {
      out[name] = value;
      continue;
    }
    if (HOP_BY_HOP.includes(lower) || named.includes(lower)) continue;
    out[name] = value;
  }
  return out;
}

/** `host:port` of a CONNECT target; an IPv6 literal keeps its brackets. */
function parseAuthority(authority: string): { host: string; port: number } | undefined {
  const match = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(authority);
  if (!match) return undefined;
  const port = Number(match[2]);
  if (port < 1 || port > 65535) return undefined;
  return { host: match[1], port };
}

/** Connect to the first of `addresses` that answers. */
function connectAny(addresses: string[], port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    let index = 0;
    const attempt = (): void => {
      const socket = connect({ host: addresses[index], port });
      socket.setTimeout(CONNECT_TIMEOUT_MS);
      const failed = (err: Error): void => {
        socket.destroy();
        index += 1;
        if (index < addresses.length) attempt();
        else reject(err);
      };
      const onTimeout = (): void => failed(new Error('connection timed out'));
      socket.once('timeout', onTimeout);
      socket.once('error', failed);
      socket.once('connect', () => {
        socket.removeListener('timeout', onTimeout);
        socket.removeListener('error', failed);
        socket.setTimeout(0);
        socket.setKeepAlive(true, KEEP_ALIVE_AFTER_MS);
        resolve(socket);
      });
    };
    attempt();
  });
}

/**
 * Two sockets that end together. An error on either side ends both at once; a
 * side that closed leaves the other the time to write what it still holds, or
 * a slow reader would lose the end of the answer.
 */
function tie(a: Socket, b: Socket): void {
  const end = (): void => {
    a.destroy();
    b.destroy();
  };
  for (const [socket, other] of [[a, b], [b, a]]) {
    socket.on('error', end);
    socket.on('close', () => other.destroySoon());
  }
  a.pipe(b);
  b.pipe(a);
}

export interface ConnectionGuardOptions {
  /** Called with the host of every connection the guard refuses. */
  onRefused?: (host: string) => void;
  resolve?: AddressResolver;
  isPrivate?: (address: string) => boolean;
}

export class ConnectionGuard {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();

  constructor(private readonly options: ConnectionGuardOptions = {}) {}

  /** Start listening; resolves with the port. */
  start(): Promise<number> {
    const server = createServer((req, res) => {
      this.handleRequest(req, res).catch((err: unknown) => this.failResponse(res, err));
    });
    // A TCP server hands these handlers a net.Socket; the declared type is the wider Duplex.
    server.on('connect', (req, duplex, head) => {
      const socket = duplex as Socket;
      this.track(socket);
      this.handleConnect(req, socket, head).catch((err: unknown) => this.failSocket(socket, err));
    });
    server.on('upgrade', (req, duplex, head) => {
      const socket = duplex as Socket;
      this.track(socket);
      this.handleUpgrade(req, socket, head).catch((err: unknown) => this.failSocket(socket, err));
    });
    server.on('connection', (socket) => this.track(socket));
    server.on('clientError', (_err, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      else socket.destroy();
    });
    server.on('error', (err) => logger.warn('Connection guard error', { error: err.message }));
    this.server = server;
    return new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve((server.address() as AddressInfo).port);
      });
    });
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private track(socket: Socket): void {
    if (this.sockets.has(socket)) return;
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    // An error on a socket nobody listens to would otherwise end the process.
    socket.on('error', () => undefined);
  }

  /** The addresses the connection may use; undefined (and reported) when the rule refuses the host. */
  private async approve(host: string): Promise<string[] | undefined> {
    const approval = await approveHost(host, this.options.resolve, this.options.isPrivate);
    if ('addresses' in approval) return approval.addresses;
    logger.warn('Browser connection refused by the guard', { reason: approval.refused, host: host.slice(0, 253) });
    this.options.onRefused?.(host);
    return undefined;
  }

  private async handleConnect(req: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
    const target = parseAuthority(req.url ?? '');
    if (!target) return void socket.end(BAD_REQUEST_RAW);

    const addresses = await this.approve(target.host);
    if (!addresses) return void socket.end(FORBIDDEN_RAW);
    if (socket.destroyed) return;
    const upstream = await connectAny(addresses, target.port);
    this.track(upstream);
    if (socket.destroyed) return void upstream.destroy();
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length > 0) upstream.write(head);
    tie(socket, upstream);
  }

  private async handleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
    const url = parseProxyUrl(req.url);
    if (!url) return void socket.end(BAD_REQUEST_RAW);

    const addresses = await this.approve(url.hostname);
    if (!addresses) return void socket.end(FORBIDDEN_RAW);
    if (socket.destroyed) return;
    const upstream = await connectAny(addresses, Number(url.port) || 80);
    this.track(upstream);
    if (socket.destroyed) return void upstream.destroy();
    const lines = [`${req.method} ${url.pathname}${url.search} HTTP/1.1`];
    for (const [name, value] of Object.entries(passedHeaders(req.headers, true))) {
      for (const one of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${one}`);
    }
    // Node reads header bytes as latin1; write them back the same way.
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`, 'latin1');
    if (head.length > 0) upstream.write(head);
    tie(socket, upstream);
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = parseProxyUrl(req.url);
    if (!url) {
      res.writeHead(400, { 'content-length': 0 });
      return void res.end();
    }

    const addresses = await this.approve(url.hostname);
    if (!addresses) {
      const body = PRIVATE_NETWORK_REFUSAL;
      res.writeHead(403, { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(body) });
      return void res.end(body);
    }

    if (res.destroyed) return;
    const socket = await connectAny(addresses, Number(url.port) || 80);
    this.track(socket);
    if (res.destroyed) return void socket.destroy();
    // The connection serves this one request: it goes when the answer is done or the browser is gone.
    res.once('close', () => socket.destroy());

    const upstream = httpRequest({
      method: req.method,
      path: `${url.pathname}${url.search}`,
      headers: passedHeaders(req.headers),
      // No agent: with `createConnection` and no agent, the request uses the socket
      // that was connected to the checked address and nothing else.
      setHost: false,
      createConnection: () => socket,
    }, (upstreamRes) => {
      try {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, passedHeaders(upstreamRes.headers));
      } catch (err) {
        // A site can answer with a status line Node reads but does not write
        // (status 099, a control character). Thrown here it would be an
        // uncaught exception, which ends the process.
        upstream.destroy();
        this.failResponse(res, err);
        return;
      }
      pipeline(upstreamRes, res, () => undefined);
    });
    upstream.on('error', (err) => this.failResponse(res, err));
    // Node ends some answers without an error, such as a 101 nobody asked for.
    upstream.once('close', () => {
      if (!res.headersSent) this.failResponse(res, new Error('upstream closed without an answer'));
    });
    pipeline(req, upstream, () => undefined);
  }

  private failResponse(res: ServerResponse, err: unknown): void {
    logger.debug('Connection guard request failed', { error: err instanceof Error ? err.message : String(err) });
    if (res.headersSent || res.destroyed) {
      res.destroy();
      return;
    }
    // The reason is given: without it Node keeps the one a failed `writeHead` was called with.
    res.writeHead(502, 'Bad Gateway', { 'content-length': 0, connection: 'close' });
    res.end();
  }

  private failSocket(socket: Socket, err: unknown): void {
    logger.debug('Connection guard tunnel failed', { error: err instanceof Error ? err.message : String(err) });
    if (socket.writable && !socket.destroyed) socket.end(BAD_GATEWAY_RAW);
    else socket.destroy();
  }
}

/** An absolute-form `http://` request target; anything else is not one a proxy serves. */
function parseProxyUrl(raw: string | undefined): URL | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' ? url : undefined;
  } catch {
    return undefined;
  }
}

const BAD_REQUEST_RAW = 'HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
const FORBIDDEN_RAW = 'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
const BAD_GATEWAY_RAW = 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
