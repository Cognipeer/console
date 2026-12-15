/**
 * SSRF guard for outbound HTTP requests to tenant-supplied URLs.
 *
 * Services that fetch URLs configured by tenant users (tools, MCP servers,
 * custom rerankers, connected agents, inference pollers) must go through
 * `safeFetch` (or at minimum `assertPublicUrl`) instead of calling `fetch`
 * directly. The guard:
 *
 *  - allows only http/https URLs,
 *  - resolves hostnames via DNS and rejects anything that maps to loopback,
 *    private, link-local, CGNAT, or cloud-metadata address space,
 *  - pins the connection to the addresses it validated, and refuses the request
 *    when that connection-time lookup fails or answers with nothing (it is never
 *    sent unpinned),
 *  - re-validates every redirect hop (a public host redirecting to a private
 *    one is the classic bypass),
 *  - enforces a timeout via AbortController.
 *
 * Behaviour is controlled by `config.outboundHttp`:
 *  - `OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK` (default `true`)
 *  - `OUTBOUND_HTTP_ALLOWED_HOSTS` — exact hostnames or `.suffix` entries
 *    exempted from the block (for self-hosted deployments that legitimately
 *    call in-network services)
 *  - `OUTBOUND_HTTP_DEFAULT_TIMEOUT_MS` (default 30s)
 *
 * Clients that connect through their own http(s) agent (the storage SDKs) cannot use `safeFetch`: they
 * run `assertPublicUrl` on their endpoint and give the agent `createGuardedLookup`, which applies the same
 * policy to the address the socket is about to dial (`privateNetworkBlockApplies` says whether it does).
 *
 * A caller may carry `privateNetworks` in its options: the private networks opened for one organization (see
 * `providerPrivateNetworks`). A private address inside them passes the check; nothing else changes. Every
 * decision is made per call from the addresses a name resolves to, and only the addresses are cached, so a
 * verdict made for one organization is never served to another.
 */

import { isIP, type LookupFunction } from 'node:net';
import { lookup } from 'node:dns/promises';
import type { SecureContext } from 'node:tls';
import { Agent, buildConnector } from 'undici';

import { getConfig } from '@/lib/core/config';

const HOST_CACHE_TTL_MS = 30_000;
const MAX_REDIRECTS = 5;

interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** What a name resolved to. The verdict is not kept: it depends on the networks the caller has opened. */
const hostAddressCache = new Map<string, { addresses: ResolvedAddress[]; expiresAt: number }>();

/**
 * A target the guard refuses (a private address, a protocol other than http(s), a URL that does not parse). The
 * same target is refused again by the next attempt, so the error declares itself not retryable: `withResilience`
 * and the file circuit breaker read `retryable` instead of guessing from the message.
 */
export class OutboundNetworkError extends Error {
  readonly retryable: boolean = false;

  constructor(message: string) {
    super(message);
    this.name = 'OutboundNetworkError';
  }
}

/**
 * The host could not be resolved (a resolver outage, NXDOMAIN). Still refused —
 * the guard fails closed — but it says nothing about the ADDRESS, so a caller
 * that retries (webhook delivery) can tell it from a rejected private target.
 * Unlike a refused address it may well succeed later: it is retryable, and counts
 * as an outage.
 */
export class OutboundDnsError extends OutboundNetworkError {
  readonly code = 'dns_lookup_failed';
  readonly retryable = true;
}

/**
 * A target refused because its address is private, loopback or link-local, or because its name always means this
 * machine. A subclass so a caller that answers a person (the provider endpoint guard) can tell it from the other
 * refusals; the message and `name` are the ones every refusal of this kind has always had.
 */
export class OutboundPrivateTargetError extends OutboundNetworkError {
  constructor(host: string) {
    super(`Refusing outbound request to private/loopback host: ${host}`);
  }
}

export function isPrivateIpAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) {
    const parts = ip.split('.').map((part) => Number(part));
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
      return true;
    }
    const [a, b, c, d] = parts;
    return (
      a === 0
      || a === 10
      || a === 127
      || (a === 100 && b >= 64 && b <= 127) // CGNAT
      || (a === 169 && b === 254) // link-local + cloud metadata
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 0 && c === 0) // 192.0.0.0/24 IETF protocol assignments (a legacy cloud metadata address sits here)
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19)) // benchmarking
      || (a === 168 && b === 63 && c === 129 && d === 16) // Azure's host virtual IP (WireServer), a public address that answers for the host
      || a >= 224 // multicast + reserved
    );
  }

  if (family === 6) {
    const groups = expandIpv6(ip);
    if (!groups) return true;
    const zero = (from: number, to: number): boolean => groups.slice(from, to).every((g) => g === 0);
    const embeddedV4 = (hi: number, lo: number): string =>
      `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;

    // ::ffff:a.b.c.d — IPv4-mapped, in BOTH spellings (`::ffff:7f00:1` is the
    // hex form of `::ffff:127.0.0.1`; the old prefix check only understood the
    // dotted one). The verdict is the embedded address's.
    if (zero(0, 5) && groups[5] === 0xffff) return isPrivateIpAddress(embeddedV4(groups[6], groups[7]));
    // ::ffff:0:a.b.c.d — IPv4-translated (SIIT): the same embedded address, one group further left.
    if (zero(0, 4) && groups[4] === 0xffff && groups[5] === 0) return isPrivateIpAddress(embeddedV4(groups[6], groups[7]));
    // :: and ::1, plus the deprecated IPv4-compatible `::a.b.c.d`.
    if (zero(0, 6)) {
      if (groups[6] === 0 && groups[7] <= 1) return true;
      return isPrivateIpAddress(embeddedV4(groups[6], groups[7]));
    }
    // 64:ff9b::/96 — NAT64. The last 32 bits are an IPv4 address reached
    // through a translator, so it is that address that decides.
    if (groups[0] === 0x64 && groups[1] === 0xff9b && zero(2, 6)) {
      return isPrivateIpAddress(embeddedV4(groups[6], groups[7]));
    }
    // 64:ff9b:1::/48 — local-use NAT64 (RFC 8215). Where the IPv4 address sits depends on the prefix length
    // the translator uses, and the range is for a site's own network: all of it is internal.
    if (groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 1) return true;
    // 2002::/16 — 6to4. Bits 16..47 carry the IPv4 relay/host address.
    if (groups[0] === 0x2002) return isPrivateIpAddress(embeddedV4(groups[1], groups[2]));
    // 2001::/32 — Teredo, a deprecated tunnel that embeds a server and an obfuscated client IPv4 address. No
    // service a console is pointed at lives behind one, so the range is refused rather than decoded.
    if (groups[0] === 0x2001 && groups[1] === 0) return true;

    const first = groups[0];
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated, still routed internally)
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast — as the IPv4 side blocks 224+
    return false;
  }

  // Not a literal IP — caller should DNS-resolve instead.
  return true;
}

/**
 * The eight 16-bit groups of an IPv6 literal, or null when it cannot be read.
 * `isIP` has already accepted the string, so this is parsing, not validation:
 * brackets and a zone id are dropped, `::` is expanded, and an embedded dotted
 * IPv4 tail (`::ffff:10.0.0.1`, `64:ff9b::10.0.0.1`) becomes its two groups so
 * every special prefix below is tested on numbers rather than on spellings.
 */
function expandIpv6(ip: string): number[] | null {
  let s = ip.replace(/^\[|\]$/g, '').toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);

  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const parts = tail.split('.').map((part) => Number(part));
    if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
      return null;
    }
    const hi = ((parts[0] << 8) | parts[1]).toString(16);
    const lo = ((parts[2] << 8) | parts[3]).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;

  const groups = [...head, ...new Array<string>(missing).fill('0'), ...rest].map((g) => parseInt(g, 16));
  if (groups.length !== 8 || groups.some((g) => !Number.isFinite(g) || g < 0 || g > 0xffff)) return null;
  return groups;
}

/** Names that always mean this machine. */
function isLoopbackName(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost') || host === 'localhost.localdomain';
}

/** Names under the suffixes reserved for private use: mDNS (`.local`) and `.internal`. */
function isPrivateUseName(host: string): boolean {
  return host.endsWith('.local') || host.endsWith('.internal');
}

/**
 * Names refused without asking DNS wherever the private-network block applies: the ones that always mean this
 * machine, and the private-use suffixes. A caller that has opened networks gets the private-use names resolved
 * instead, and decided by the addresses they answer with, since customers name hosts of their own networks that way.
 */
function isRefusedName(host: string, options: OutboundGuardOptions | undefined): boolean {
  if (isLoopbackName(host)) return true;
  return isPrivateUseName(host) && options?.privateNetworks?.hasRanges !== true;
}

/**
 * Whether the block refuses `address` (an IP literal) for this caller: a private address is refused unless the
 * networks the caller has opened permit it. A public address is not this guard's concern.
 */
export function guardRefusesAddress(address: string, options?: OutboundGuardOptions, host?: string): boolean {
  if (!isPrivateIpAddress(address)) return false;
  return options?.privateNetworks?.permits(address, host) !== true;
}

/**
 * Exact-hostname or `.suffix` match against `OUTBOUND_HTTP_ALLOWED_HOSTS`.
 * Exported so save-time validators (e.g. the AI App Gateway upstream URL
 * schema) can accept exactly the hosts the runtime guard will accept.
 */
export function isAllowlistedHost(host: string, allowedHosts: string[]): boolean {
  const h = host.toLowerCase();
  return allowedHosts.some((entry) => {
    const e = entry.toLowerCase();
    if (!e) return false;
    if (e.startsWith('.')) return h === e.slice(1) || h.endsWith(e);
    return h === e;
  });
}

/**
 * Resolves a hostname and reports the verdict for this caller together with the addresses it was based on.
 * The addresses are cached for the guard's usual TTL; the verdict is not, because it depends on the networks the
 * caller has opened (`options.privateNetworks`) and a cached verdict could be served to a different caller.
 * `assertPublicUrl` always does its own connection-time `dns.lookup()` for the pin (see `resolvePinnedAddresses`)
 * rather than trust this cache for that: a stale-but-still-public cache entry is fine for the policy question "is
 * this host allowed at all", but pinning specifically exists to close the gap between "resolved" and "connected",
 * which a cache up to 30s old would reopen.
 */
async function resolveForGuard(
  host: string,
  options: OutboundGuardOptions | undefined,
): Promise<{ refused: boolean; addresses: ResolvedAddress[]; lookupFailed?: boolean }> {
  const bare = host.replace(/^\[|\]$/g, '');
  if (isRefusedName(bare, options)) return { refused: true, addresses: [] };
  const literalFamily = isIP(bare);
  if (literalFamily) {
    return {
      refused: guardRefusesAddress(bare, options, bare),
      addresses: [{ address: bare, family: literalFamily as 4 | 6 }],
    };
  }

  let addresses: ResolvedAddress[];
  const cached = hostAddressCache.get(bare);
  if (cached && cached.expiresAt > Date.now()) {
    addresses = cached.addresses;
  } else {
    try {
      const records = await lookup(bare, { all: true, verbatim: true });
      addresses = records.map((r) => ({ address: r.address, family: r.family as 4 | 6 }));
    } catch {
      // No answer to remember: a failed lookup is not evidence of a private address, so it is neither cached nor
      // reported as one.
      return { refused: true, addresses: [], lookupFailed: true };
    }
    hostAddressCache.set(bare, { addresses, expiresAt: Date.now() + HOST_CACHE_TTL_MS });
  }
  return {
    refused: addresses.length === 0 || addresses.some((record) => guardRefusesAddress(record.address, options, bare)),
    addresses,
  };
}

/**
 * Connection-time resolution used to pin the socket `fetch` opens to the
 * exact address the SSRF guard just validated. Deliberately NOT the cached
 * lookup above: this runs immediately before the connection it protects, so
 * an attacker controlling DNS cannot answer differently between "checked"
 * and "connected" — there is no gap left to rebind into.
 *
 * Returns `[]` only for a literal address (nothing to pin: the destination
 * already is the address). For a NAME it returns at least one address or it
 * throws `OutboundDnsError`: a lookup that fails or answers with nothing must
 * never end in a request that is sent unpinned, because `fetch` would then
 * resolve the name a third time and could be answered differently. The guard
 * fails closed. The message is generic (no resolver text). A resolved private
 * address is left to the caller, which re-runs the guard on the answer.
 */
async function resolvePinnedAddresses(host: string): Promise<ResolvedAddress[]> {
  const bare = host.replace(/^\[|\]$/g, '');
  if (isIP(bare)) return []; // nothing to pin -- the destination already is the address
  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookup(bare, { all: true, verbatim: true });
  } catch {
    throw new OutboundDnsError(`Could not resolve host: ${host}`);
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new OutboundDnsError(`Could not resolve host: ${host}`);
  }
  return records.map((record) => ({ address: record.address, family: record.family as 4 | 6 }));
}

/**
 * The TLS trust of one target, for a request whose destination has settings of its own (a storage service or an
 * identity provider behind a private CA). `fetch` knows only Node's default roots.
 */
export interface SafeFetchTls {
  /**
   * The trust for this target: a context the CALLER builds once (`tls.createSecureContext({ ca })`). Parsing the
   * roots for every request would cost milliseconds each time.
   */
  secureContext?: SecureContext;
  /**
   * `false` skips certificate verification for this target. The caller decides, on any deployment (the storage
   * providers pass it for a provider whose own "Skip TLS verification" setting is the boolean `true`); this module only
   * does as it is told. It does not touch the address policy: the guard options of the same call (`forceBlock`,
   * `privateNetworks`) are applied on every hop either way.
   */
  rejectUnauthorized?: false;
}

/**
 * An undici dispatcher whose connector resolves ONLY to `pinned`, regardless
 * of what DNS says for the hostname in the request URL, and that trusts what
 * `tls` says when the target has trust settings of its own. Built fresh per
 * fetch call (never shared/cached) so it can never be reused for an
 * unrelated request.
 *
 * ALL validated addresses are handed to the connector, not just the first:
 * every one of them was checked as public a moment ago, and pinning to a
 * single record would silently drop the dual-stack failover a normal
 * `fetch` has — a host whose first DNS answer is an AAAA record this
 * container cannot route would go from "works" to "always fails".
 *
 * The URL's hostname still decides the TLS server name and the name the
 * certificate is checked against: pinning an address never weakens verification.
 *
 * Keep-alive is turned down to the minimum because this dispatcher serves
 * exactly ONE request and is then dropped: undici's default would hold the
 * socket open for another request that, by construction, never comes — one
 * leaked file descriptor per outbound call, which a crawl run reaches the
 * process FD limit with.
 *
 * Exported for the tests of the connector contract, which a mocked `fetch` never reaches.
 */
export function outboundDispatcher(pinned: ResolvedAddress[], tlsOptions?: SafeFetchTls): Agent {
  return new Agent({
    connect: buildConnector({
      ...(tlsOptions?.secureContext ? { secureContext: tlsOptions.secureContext } : {}),
      ...(tlsOptions?.rejectUnauthorized === false ? { rejectUnauthorized: false } : {}),
      ...(pinned.length > 0
        ? {
          lookup: (_hostname, _options, callback) => {
            callback(null, pinned.map(({ address, family }) => ({ address, family })));
          },
        }
        : {}),
    }),
    keepAliveTimeout: 1,
    keepAliveMaxTimeout: 1,
  });
}

/**
 * Close a per-request dispatcher once nothing will read from it again.
 * `destroy()` (not `close()`) because a redirect hop's response body is
 * deliberately abandoned unread — `close()` waits for in-flight requests to
 * drain, which for an unread body means waiting forever.
 */
function discardDispatcher(dispatcher: Agent | undefined): void {
  if (!dispatcher) return;
  void dispatcher.destroy().catch(() => {
    /* the socket is going away regardless; nothing to recover here */
  });
}

export interface OutboundGuardOptions {
  /** Skip the private-network check entirely (trusted, operator-configured targets). */
  allowPrivate?: boolean;
  /**
   * Run the private-network check REGARDLESS of `OUTBOUND_HTTP_BLOCK_PRIVATE_
   * NETWORK`, `OUTBOUND_HTTP_ALLOWED_HOSTS` and `allowPrivate`.
   *
   * The deployment switches answer "may THIS PROCESS reach in-network
   * services" — a self-hosted console whose rerankers live on 10.x turns the
   * block off. A tenant's `denyPrivateNetworks` tool policy answers a different
   * question — "may this TOOL reach them" — and must not be disarmed by an
   * operator's egress allowance without anyone seeing it. Policy checks pass
   * this; transport calls do not.
   */
  forceBlock?: boolean;
  /**
   * The private networks opened for the caller (an organization's own, see `providerPrivateNetworks`). A private
   * address inside them passes the check; absent, every private address is refused as before. It never turns the
   * check off: public targets are decided as always, and the addresses the allowance refuses stay refused.
   */
  privateNetworks?: PrivateNetworkAllowance;
}

/** What the networks opened for one caller permit; built by `providerPrivateNetworks`. */
export interface PrivateNetworkAllowance {
  /** At least one range is open. Names under `.local` and `.internal` are then resolved instead of refused. */
  readonly hasRanges: boolean;
  /**
   * Whether the private address `address` (an IP literal) lies inside an opened network and is not one that is never
   * opened. `host` is the name the address was resolved from, or the literal itself when the target is an address.
   */
  permits(address: string, host?: string): boolean;
}

/**
 * Whether the private-network block is in force for `hostname` under `options`: the question
 * `assertPublicUrl` answers before it resolves anything, for callers that need the answer without a URL
 * to check (deciding whether a storage client's connections get a guarded lookup). `forceBlock` always
 * blocks; otherwise the block applies unless the deployment switch is off, the caller allows private
 * targets, or the host is on `OUTBOUND_HTTP_ALLOWED_HOSTS`. Pass the host as `URL.hostname` spells it.
 */
export function privateNetworkBlockApplies(hostname: string, options?: OutboundGuardOptions): boolean {
  if (options?.forceBlock) return true;
  const { blockPrivateNetwork, allowedHosts } = getConfig().outboundHttp;
  if (!blockPrivateNetwork || options?.allowPrivate) return false;
  return !isAllowlistedHost(hostname, allowedHosts);
}

/**
 * Throws `OutboundNetworkError` when the URL is not a public http(s) target.
 * DNS-resolves hostnames, so names pointing at private IPs are also rejected.
 */
export async function assertPublicUrl(rawUrl: string, options?: OutboundGuardOptions): Promise<URL> {
  return (await checkPublicUrl(rawUrl, options)).url;
}

/**
 * Same validation as `assertPublicUrl`, plus the address that validation
 * decided was public — used by `safeFetch` to pin the actual connection to
 * it. Kept separate from `assertPublicUrl` so callers that only need the
 * policy check (e.g. the tool-access guardrail) are unaffected.
 */
async function checkPublicUrl(
  rawUrl: string,
  options?: OutboundGuardOptions,
): Promise<{ url: URL; pinned: ResolvedAddress[] }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    // The value is not echoed: it is whatever was typed into a URL field, and that is often a URL with a
    // password or a signature in it. Callers put this message in API responses and logs.
    throw new OutboundNetworkError('Invalid URL');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new OutboundNetworkError(`Unsupported protocol for outbound request: ${url.protocol}`);
  }

  if (!privateNetworkBlockApplies(url.hostname, options)) return { url, pinned: [] };

  const { refused, lookupFailed } = await resolveForGuard(url.hostname, options);
  if (lookupFailed) throw new OutboundDnsError(`Could not resolve host: ${url.hostname}`);
  if (refused) throw new OutboundPrivateTargetError(url.hostname);

  // Fresh, connection-time resolution for the pin (see resolvePinnedAddresses)
  // -- re-checked for privacy in case DNS answers differently on this second
  // lookup than it did a moment ago on the cached/policy one above. EVERY
  // returned address must be public: handing the connector a list where only
  // the first was checked would let a second, private record be the one it
  // actually connects to.
  const pinned = await resolvePinnedAddresses(url.hostname);
  if (pinned.some((record) => guardRefusesAddress(record.address, options, url.hostname))) {
    throw new OutboundPrivateTargetError(url.hostname);
  }
  return { url, pinned };
}

/**
 * A `lookup` for `http.Agent` / `https.Agent` (anything that takes a `net` lookup option) that applies
 * the private-network policy when the socket connects. It resolves the name itself and, where the policy
 * applies to that host (`privateNetworkBlockApplies`), refuses the connection if ANY answer is private;
 * the addresses it returns are the ones the socket dials. That closes the gap an `assertPublicUrl` call
 * leaves between "validated" and "connected": a name that answered with a public address a moment ago
 * and answers with a loopback one now still cannot get through. The same local-name rule as
 * `assertPublicUrl` (`localhost`, `*.local`, `*.internal`, ...) is applied without asking DNS. A private address
 * passes only where the caller's opened networks (`options.privateNetworks`) permit it.
 *
 * Node calls `lookup` for host NAMES only: a literal IP in the URL is connected to directly. A caller
 * that builds an agent for an endpoint therefore also runs `assertPublicUrl` on that endpoint.
 *
 * Both callback shapes are answered: `{ all: true }` (Node races address families by default) takes the
 * array, otherwise one address and its family. A name that does not resolve passes the resolver's own
 * error through (ENOTFOUND, EAI_AGAIN) so "unreachable" stays distinguishable from "refused".
 */
export function createGuardedLookup(options?: OutboundGuardOptions): LookupFunction {
  return (hostname, lookupOptions, callback) => {
    const blocking = privateNetworkBlockApplies(hostname, options);
    const refuse = (): void => callback(new OutboundPrivateTargetError(hostname), []);
    if (blocking && isRefusedName(hostname.toLowerCase(), options)) {
      // Like every other answer, never inside the call that asked.
      process.nextTick(refuse);
      return;
    }

    lookup(hostname, { verbatim: true, ...lookupOptions, all: true }).then(
      (records) => {
        if (records.length === 0) {
          callback(
            Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND', syscall: 'getaddrinfo', hostname }),
            [],
          );
        } else if (blocking && records.some((record) => guardRefusesAddress(record.address, options, hostname))) {
          refuse();
        } else if (lookupOptions.all) {
          callback(null, records);
        } else {
          callback(null, records[0].address, records[0].family);
        }
      },
      (error: NodeJS.ErrnoException) => callback(error, []),
    );
  };
}

export interface SafeFetchOptions extends OutboundGuardOptions {
  /** Abort the request after this many ms (default `OUTBOUND_HTTP_DEFAULT_TIMEOUT_MS`). */
  timeoutMs?: number;
  /**
   * The TLS trust of the target (see `SafeFetchTls`). The request then goes through a dispatcher of its own, pinned or not.
   * Without it, `fetch` trusts Node's default roots and a literal-IP or allow-listed target is fetched plainly.
   */
  tls?: SafeFetchTls;
  /**
   * `false` hands a 3xx back to the caller as it is instead of following it
   * (default `true`). For callers that treat "the target moved" as an answer.
   */
  followRedirects?: boolean;
  /**
   * Keep forwarding the caller's `init.signal` to the response BODY after the
   * headers arrive (default: detached, so a long-lived signal does not collect a
   * listener per call). Streaming callers need it: the timeout only bounds the
   * time to headers, and a pending `reader.read()` on a silent upstream is ended
   * by the fetch signal alone.
   */
  keepAbortLinked?: boolean;

  /**
   * Header names (case-insensitive) that carry a credential the caller injected
   * — a configured API-key header, a passthrough runtime header — and must not
   * follow a redirect to ANOTHER origin. They are dropped on top of the headers
   * that are always dropped; a same-origin redirect keeps them.
   */
  sensitiveHeaders?: readonly string[];

  /**
   * Called right before a request is handed to `fetch`, once its target has been validated and pinned, and only while
   * the request's signal is live. It is not called when the call ends earlier: a refused target, a failed lookup, or a
   * cancel or timeout during those checks. Each redirect hop that is fetched calls it again.
   */
  onDispatch?: () => void;
}

/**
 * Headers that must not follow a redirect to ANOTHER origin. Native `fetch`
 * with `redirect: 'follow'` strips `Authorization` on a cross-origin hop for
 * exactly this reason; the manual loop below has to do it itself, and it also
 * covers the request signature the guardrail webhook family sets
 * (`x-cognipeer-signature`, an HMAC over the body) — a signed body re-sent to
 * a collector is a replayable, provably-genuine copy of the tenant's content.
 */
const CROSS_ORIGIN_STRIPPED_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie']);

function isStrippedOnCrossOrigin(name: string, extra: ReadonlySet<string>): boolean {
  const lower = name.toLowerCase();
  return CROSS_ORIGIN_STRIPPED_HEADERS.has(lower)
    || lower.startsWith('x-cognipeer-signature')
    || extra.has(lower);
}

/** `init.headers` in any of its three shapes, minus the credentials above. */
function stripCrossOriginHeaders(
  headers: HeadersInit | undefined,
  extra: ReadonlySet<string>,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  new Headers(headers).forEach((value, name) => {
    if (!isStrippedOnCrossOrigin(name, extra)) out[name] = value;
  });
  return out;
}

/** A response body grew past the byte cap given to `readResponseText`. */
export class ResponseTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`Upstream response exceeded ${maxBytes} bytes`);
    this.name = 'ResponseTooLargeError';
  }
}

/**
 * Read a response body as UTF-8 text, stopping at `maxBytes`: the reader is
 * cancelled and `ResponseTooLargeError` thrown as soon as the cap is crossed,
 * so an oversized body is never fully buffered. Aborting `signal` cancels the
 * read and rejects with the signal's reason.
 */
export async function readResponseText(
  response: Response,
  options: { maxBytes: number; signal?: AbortSignal },
): Promise<string> {
  const { maxBytes, signal } = options;
  if (!response.body) return '';
  if (signal?.aborted) {
    await response.body.cancel().catch(() => { /* already closed */ });
    throw signal.reason ?? new Error('Aborted');
  }
  const reader = response.body.getReader();
  const onAbort = () => { reader.cancel(signal?.reason).catch(() => { /* already closed */ }); };
  signal?.addEventListener('abort', onAbort, { once: true });
  const decoder = new TextDecoder();
  let text = '';
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal?.aborted) throw signal.reason ?? new Error('Aborted');
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) throw new ResponseTooLargeError(maxBytes);
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } catch (error) {
    reader.cancel().catch(() => { /* already closed */ });
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

/** `readResponseText` for bytes: the body as a Buffer, refused (`ResponseTooLargeError`) past `maxBytes`. */
export async function readResponseBytes(response: Response, options: { maxBytes: number }): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > options.maxBytes) throw new ResponseTooLargeError(options.maxBytes);
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } catch (error) {
    reader.cancel().catch(() => { /* already closed */ });
    throw error;
  }
}

/**
 * `fetch` with SSRF protection and a timeout. Redirects are followed manually
 * (up to 5 hops) so each hop is re-validated against the private-network
 * guard, and a hop that changes origin drops the credential headers.
 */
export async function safeFetch(
  rawUrl: string,
  init?: RequestInit,
  options?: SafeFetchOptions,
): Promise<Response> {
  const timeoutMs = options?.timeoutMs ?? getConfig().outboundHttp.defaultTimeoutMs;
  const extraSensitiveHeaders: ReadonlySet<string> = new Set(
    (options?.sensitiveHeaders ?? [])
      .filter((name): name is string => typeof name === 'string' && name.trim() !== '')
      .map((name) => name.trim().toLowerCase()),
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const externalSignal = init?.signal;
  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort(externalSignal.reason);
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  // The dispatcher belonging to the response this function ultimately
  // RETURNS must outlive the call: the caller has not read the body yet.
  // Every other one (each redirect hop, and any hop that threw) is finished
  // the moment we stop using it, and is destroyed below.
  let liveDispatcher: Agent | undefined;
  // A response is on its way to the caller (not a failure, not a redirect hop).
  let delivered = false;

  try {
    let currentUrl = rawUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const { url, pinned } = await checkPublicUrl(currentUrl, options);
      // Pins the socket to the exact addresses just validated instead of
      // letting undici re-resolve DNS itself at connect time -- otherwise
      // an attacker controlling DNS for this host can answer differently
      // between the check above and the connection below (TOCTOU / DNS
      // rebinding). Absent (plain fetch) when there was nothing to pin:
      // a literal-IP URL, or the private-network guard was bypassed
      // (allowlisted host / allowPrivate / blocking disabled).
      const dispatcher = pinned.length > 0 || options?.tls ? outboundDispatcher(pinned, options?.tls) : undefined;
      discardDispatcher(liveDispatcher); // previous hop's, now unread
      liveDispatcher = dispatcher;

      if (options?.onDispatch && !controller.signal.aborted) options.onDispatch();
      let response: Response;
      try {
        response = await fetch(url, {
          ...init,
          signal: controller.signal,
          redirect: 'manual',
          ...(dispatcher ? { dispatcher } : {}),
        } as RequestInit);
      } catch (error) {
        discardDispatcher(dispatcher);
        liveDispatcher = undefined;
        throw error;
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location || options?.followRedirects === false) {
          // Returned to the caller as-is: its body is theirs to read, so the
          // dispatcher stays alive with it.
          liveDispatcher = undefined;
          delivered = true;
          return response;
        }
        if (hop === MAX_REDIRECTS) {
          throw new OutboundNetworkError(`Too many redirects fetching ${rawUrl}`);
        }
        const nextUrl = new URL(location, url);
        if (nextUrl.origin !== url.origin) {
          // Cross-origin: the bearer token, cookies and the body signature
          // were meant for the host the tenant configured, not for wherever
          // it points next.
          init = { ...init, headers: stripCrossOriginHeaders(init?.headers, extraSensitiveHeaders) };
        }
        currentUrl = nextUrl.toString();
        // Per fetch semantics, drop the body when a redirect downgrades to GET.
        if (response.status === 303 && init?.method && init.method !== 'GET' && init.method !== 'HEAD') {
          init = { ...init, method: 'GET', body: undefined };
        }
        continue;
      }

      liveDispatcher = undefined; // handed to the caller together with the body
      delivered = true;
      return response;
    }
    throw new OutboundNetworkError(`Too many redirects fetching ${rawUrl}`);
  } finally {
    clearTimeout(timer);
    if (!(delivered && options?.keepAbortLinked)) {
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
    // Anything still held here belongs to a hop nobody will read (the redirect
    // cap threw, or the loop fell through) -- releasing it is what keeps a
    // redirect chain from leaking one socket per hop.
    discardDispatcher(liveDispatcher);
  }
}
