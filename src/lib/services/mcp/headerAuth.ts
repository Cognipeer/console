/**
 * Header authentication of a hosted MCP server: the admin names ONE request header per server, and a client that
 * cannot send `Authorization: Bearer` (a connector that offers a custom header only) carries its API token there.
 *
 * This file is the single definition of what a usable header name is and of how the stored setting is read. The
 * dashboard, the client API, the service, the request gate and the screens all import it, so it is pure: no server
 * imports, nothing but types. Import it by path (`@/lib/services/mcp/headerAuth`), never through the
 * `@/lib/services/mcp` barrel, which pulls in server code.
 *
 * The setting lives in `exposure.headerAuth` of the server record: a flag and a NAME. No secret is stored there; the
 * credential is an API token (kept only as a hash) or the server's own header secret, which lives in its own record
 * (`headerSecret.ts`).
 */

import type { IMcpHeaderAuthConfig } from '@/lib/database/provider/types';

/** The longest header name accepted. */
export const MCP_HEADER_NAME_MAX_LENGTH = 64;

/** A name a screen may suggest. It passes the validation below. */
export const MCP_HEADER_NAME_EXAMPLE = 'X-API-Key';

/**
 * Letters, digits and hyphens, starting and ending with a letter or digit. Narrower than the RFC 7230 token set on
 * purpose: no underscore (common reverse proxies drop such headers, and CGI-style servers fold `_` and `-`
 * together, so `X_Key` and `X-Key` would collide), and none of the rarely used punctuation.
 */
const HEADER_NAME_PATTERN = /^[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?$/;

// ── Reserved names ─────────────────────────────────────────────────────────

/**
 * Names that cannot carry the API token, grouped by why. Exact names are lower case; a prefix covers a family.
 *  - credentials and cookies: the credential channels of HTTP itself;
 *  - HTTP semantics: framing, content negotiation, caching and routing headers that clients and proxies set;
 *  - proxy and infrastructure: headers an ingress, load balancer or CDN sets or logs, and tracing headers;
 *  - platform: headers this application reads or injects (so a custom name can never shadow one);
 *  - MCP clients: headers MCP clients send themselves.
 */
const RESERVED_EXACT: Record<string, readonly string[]> = {
  credentials: ['authorization', 'proxy-authorization', 'proxy-authenticate', 'www-authenticate', 'cookie', 'cookie2', 'set-cookie'],
  http: [
    'host', 'origin', 'referer', 'referrer', 'user-agent', 'connection', 'keep-alive', 'upgrade', 'te', 'trailer',
    'transfer-encoding', 'expect', 'via', 'forwarded', 'date', 'from', 'range', 'vary', 'allow', 'location', 'link',
    'prefer', 'pragma', 'dnt', 'max-forwards', 'retry-after', 'idempotency-key', 'accept',
  ],
  proxy: [
    'x-real-ip', 'x-client-ip', 'x-cluster-client-ip', 'true-client-ip', 'x-original-url', 'x-rewrite-url',
    'x-http-method', 'x-http-method-override', 'x-method-override', 'x-requested-with', 'x-csrf-token',
    'x-xsrf-token', 'x-request-id', 'x-correlation-id', 'x-trace-id', 'traceparent', 'tracestate', 'baggage',
  ],
  platform: ['x-features', 'x-license-type', 'x-decision-id'],
  'mcp client': ['mcp-session-id', 'mcp-protocol-version', 'last-event-id'],
};

const RESERVED_PREFIXES: Record<string, readonly string[]> = {
  http: ['content-', 'accept-', 'if-', 'sec-', 'access-control-'],
  proxy: ['x-forwarded-', 'x-envoy-', 'x-amzn-', 'x-amz-', 'x-ms-', 'cf-'],
  platform: [
    'x-tenant-', 'x-user-', 'x-cpr-', 'x-mcp-', 'x-middleware-', 'x-nextjs-', 'x-portal-', 'x-sandbox-',
    'x-claude-code-', 'x-cognipeer-', 'webhook-',
  ],
  'mcp client': ['anthropic-'],
};

const RESERVED_EXACT_CLASS = new Map<string, string>(
  Object.entries(RESERVED_EXACT).flatMap(([reason, names]) => names.map((name) => [name, reason] as const)),
);
const RESERVED_PREFIX_CLASS: ReadonlyArray<readonly [string, string]> = Object.entries(RESERVED_PREFIXES)
  .flatMap(([reason, prefixes]) => prefixes.map((prefix) => [prefix, reason] as const));

/** Every reserved exact name (lower case), for tests and tooling. */
export const MCP_RESERVED_HEADER_NAMES: readonly string[] = [...RESERVED_EXACT_CLASS.keys()];
/** Every reserved prefix (lower case), for tests and tooling. */
export const MCP_RESERVED_HEADER_PREFIXES: readonly string[] = RESERVED_PREFIX_CLASS.map(([prefix]) => prefix);

/** Why `name` is reserved (case-insensitive: "credentials", "http", "proxy", "platform", "mcp client"), or null. */
export function reservedHeaderReason(name: string): string | null {
  const lower = name.toLowerCase();
  const exact = RESERVED_EXACT_CLASS.get(lower);
  if (exact) return exact;
  for (const [prefix, reason] of RESERVED_PREFIX_CLASS) {
    if (lower.startsWith(prefix)) return reason;
  }
  return null;
}

/** True when `name` can never carry the API token (case-insensitive). */
export function isReservedMcpHeaderName(name: string): boolean {
  return reservedHeaderReason(name) !== null;
}

// ── Validation ─────────────────────────────────────────────────────────────

export type McpHeaderNameProblemKind = 'required' | 'format' | 'authorization' | 'reserved';

/**
 * What is wrong with `name` as a header name, or null. The name is trimmed first (the stored value is the trimmed
 * one). Screens map the kind to their own translated text.
 */
export function mcpHeaderNameProblemKind(name: unknown): McpHeaderNameProblemKind | null {
  const value = typeof name === 'string' ? name.trim() : '';
  if (!value) return 'required';
  if (value.length > MCP_HEADER_NAME_MAX_LENGTH || !HEADER_NAME_PATTERN.test(value)) return 'format';
  if (value.toLowerCase() === 'authorization') return 'authorization';
  if (isReservedMcpHeaderName(value)) return 'reserved';
  return null;
}

/** The message for a problem kind (English, for API errors). */
export function mcpHeaderNameProblemMessage(kind: McpHeaderNameProblemKind, name?: unknown): string {
  switch (kind) {
    case 'required':
      return 'a header name is required';
    case 'format':
      return `use letters, digits and hyphens only (no underscore), 1 to ${MCP_HEADER_NAME_MAX_LENGTH} characters, starting and ending with a letter or digit`;
    case 'authorization':
      return '"Authorization" already works with "Bearer <token>"; choose a custom header name';
    case 'reserved':
      return `"${typeof name === 'string' ? name.trim() : ''}" is used by HTTP or by the platform; choose another name`;
  }
}

/** A message when `name` cannot be the header name, else null. */
export function mcpHeaderNameProblem(name: unknown): string | null {
  const kind = mcpHeaderNameProblemKind(name);
  return kind ? mcpHeaderNameProblemMessage(kind, name) : null;
}

// ── Reading the stored setting (fail closed) ───────────────────────────────

/**
 * The part of the setting that API clients are shown: the allow-list. Anything else a stored setting holds stays on
 * the server; add a field here only when it is meant for the screens.
 */
export function publicHeaderAuth(config: IMcpHeaderAuthConfig | undefined): IMcpHeaderAuthConfig | undefined {
  return config ? { enabled: config.enabled, headerName: config.headerName } : undefined;
}

/**
 * The setting as stored on `exposure`, read strictly. `undefined` when nothing usable is stored: no object, a
 * `null` (what a MongoDB write of `undefined` leaves), a non-object, or no name. Otherwise the remembered name
 * (a screen shows it again when the setting is switched back on) and `enabled`, which is true only when the stored
 * flag is exactly `true` AND the stored name passes the current validation (a name reserved since it was saved
 * reads as off). Only those two keys are read: anything else a stored setting holds is ignored.
 */
export function readHeaderAuth(exposure: unknown): IMcpHeaderAuthConfig | undefined {
  if (!exposure || typeof exposure !== 'object') return undefined;
  const raw = (exposure as { headerAuth?: unknown }).headerAuth;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const { enabled, headerName } = raw as { enabled?: unknown; headerName?: unknown };
  if (typeof headerName !== 'string') return undefined;
  const name = headerName.trim();
  if (!name || name.length > MCP_HEADER_NAME_MAX_LENGTH) return undefined;
  return {
    enabled: enabled === true && headerName === name && mcpHeaderNameProblemKind(name) === null,
    headerName: name,
  };
}

/** The setting when it is ON (strict), else null. */
export function resolveHeaderAuth(exposure: unknown): IMcpHeaderAuthConfig | null {
  const config = readHeaderAuth(exposure);
  return config?.enabled ? config : null;
}

/**
 * Does `server` accept a credential in the header named `presentedName`? True only when header authentication is
 * ON for the server and the stored name equals the presented one, case-insensitively (Node lower-cases incoming
 * names; the stored name is kept as the admin typed it).
 */
export function headerAuthAccepts(server: { exposure?: unknown } | null | undefined, presentedName: unknown): boolean {
  if (typeof presentedName !== 'string' || presentedName === '') return false;
  const config = resolveHeaderAuth(server?.exposure);
  return config !== null && config.headerName.toLowerCase() === presentedName.toLowerCase();
}
