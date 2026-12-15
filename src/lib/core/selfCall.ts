/**
 * Calls this console makes to its own HTTP routes.
 *
 * A Model Hub provider can point at a route of this same deployment (a model served behind one of its own endpoints).
 * Its stored address is the deployment's public base URL, so every call would leave the process, cross the load
 * balancer with a fresh TLS handshake (the provider fetch keeps no connection) and come back in, possibly on another
 * pod. A route that is meant to be called that way registers its path prefix and the base URLs it is published under;
 * once this process listens, a call to one of those URLs goes to the local listener over loopback, through a
 * keep-alive connection pool, as the same request: the route authenticates and handles it as it would any other.
 *
 * Only an exact registered origin and path prefix qualify (after URL normalisation), so no stored address can reach
 * another route this way. Headers that claim a forwarding hop are dropped: the loopback request is the console's own.
 * Without a listener (a worker process, a test that never listens) nothing is rewritten.
 */

import { Agent } from 'undici';
import { isShuttingDown } from './lifecycle';

export interface SelfServedRoute {
  /** Path prefix of the route, ending in `/` (e.g. `/api/internal/some-proxy/`). */
  prefix: string;
  /** The base URLs a stored address of the route starts with (read on every call: configuration may change). */
  origins: () => readonly string[];
}

const routes: SelfServedRoute[] = [];
let listener: { host: string; port: number } | null = null;
let dispatcher: Agent | null = null;

/** How long an idle loopback connection is kept for the next call. */
const KEEP_ALIVE_MS = 30_000;

/** Headers a client sets to claim a hop it did not make. */
const FORWARDING_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-real-ip'];

export function registerSelfServedRoute(route: SelfServedRoute): void {
  if (!route.prefix.startsWith('/') || !route.prefix.endsWith('/')) {
    throw new Error(`self-served route prefix must start and end with '/': ${route.prefix}`);
  }
  const existing = routes.findIndex((r) => r.prefix === route.prefix);
  if (existing >= 0) routes[existing] = route;
  else routes.push(route);
}

/** The HTTP server of this process listens on `host:port` (called once it does). */
export function markSelfListening(host: string, port: number): void {
  listener = { host: loopbackHost(host), port };
}

/**
 * The local URL to call instead of `url`, or null when `url` is not a self-served route of this process. Null once
 * the process is shutting down: its listener stops taking connections, the public address reaches another one.
 */
export function selfServedUrl(url: string): URL | null {
  if (!listener || routes.length === 0 || isShuttingDown()) return null;
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return null;
  }
  if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.username || target.password) return null;
  const route = routes.find(
    (r) => target.pathname.startsWith(r.prefix) && r.origins().some((origin) => originOf(origin) === target.origin),
  );
  if (!route) return null;
  const local = new URL(`http://${urlHost(listener.host)}:${listener.port}`);
  local.pathname = target.pathname;
  local.search = target.search;
  return local;
}

/** `fetch` of a self-served route over loopback (see `selfServedUrl`), with a shared keep-alive pool. */
export function fetchSelfServed(local: URL, init: RequestInit | undefined): Promise<Response> {
  const headers = new Headers(init?.headers);
  for (const name of FORWARDING_HEADERS) headers.delete(name);
  dispatcher ??= new Agent({ keepAliveTimeout: KEEP_ALIVE_MS, keepAliveMaxTimeout: KEEP_ALIVE_MS });
  return fetch(local, { ...init, headers, redirect: 'manual', dispatcher } as RequestInit);
}

function originOf(base: string): string | null {
  try {
    return new URL(base).origin;
  } catch {
    return null;
  }
}

/** The address to reach a server bound to `host` from this process. */
function loopbackHost(host: string): string {
  const bound = host.trim();
  if (bound === '' || bound === '0.0.0.0' || bound === '::' || bound === '[::]') return '127.0.0.1';
  return bound;
}

function urlHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/** Tests only. */
export async function __resetSelfCallsForTests(): Promise<void> {
  routes.length = 0;
  listener = null;
  const pool = dispatcher;
  dispatcher = null;
  await pool?.close().catch(() => undefined);
}
