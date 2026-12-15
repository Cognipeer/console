/**
 * Runtime invocation context — caller-supplied auth/data that travels with a
 * single external invocation (Responses API, realtime session, A2A message,
 * direct MCP call) into downstream tool / MCP / connected-agent HTTP calls.
 *
 * Security model:
 * - Header passthrough is OPT-IN per target record (`metadata.runtimeHeaders`
 *   on tools and MCP servers, `connection.runtimeHeaders` on connected
 *   agents). Default is deny: with no policy configured, caller headers are
 *   silently dropped for that target.
 * - Hop-by-hop and host-controlling headers are always stripped, regardless
 *   of policy.
 * - Header VALUES must never be logged or persisted. Log surfaces receive
 *   header names only (see `describeRuntimeAuth`).
 * - `userId` / `tokenId` / `source` are stamped by the server from the
 *   authenticated context; values sent by callers are ignored by
 *   `parseRuntimeContext`.
 */

export interface RuntimeConnectionOverride {
  headers?: Record<string, string>;
}

import { getRequestContext, type RequestVia } from '@/lib/core/requestContext';
import { createLogger } from '@/lib/core/logger';
import { decryptObject, encryptObject } from '@/lib/utils/crypto';

const logger = createLogger('runtime-context');

/** Where a flow-started agent turn came from. */
export interface AgentRuntimeFlowRef {
  id: string;
  key: string;
  name: string;
  runId: string;
  nodeKey: string;
}

export interface AgentRuntimeContext {
  /** Headers offered to every outbound target (still subject to per-target policy). */
  headers?: Record<string, string>;
  /**
   * Per-target overrides. Keys are either a bare record key or a
   * kind-prefixed key: `tool:<key>`, `mcp:<key>`, `agent:<key>`.
   * Target-scoped headers win over the global `headers` map.
   */
  connections?: Record<string, RuntimeConnectionOverride>;
  /** Free-form caller metadata: surfaced to logs/traces, and fills the `{{placeholders}}` a prompt declares — see promptVariables.ts. */
  metadata?: Record<string, unknown>;
  /** Stamped by the server from the authenticated caller — not client-writable. */
  userId?: string;
  tokenId?: string;
  source?: 'api' | 'realtime' | 'a2a' | 'mcp' | 'playground' | 'portal' | 'trigger' | 'reminder' | 'subagent' | 'messaging' | 'flow' | 'evaluation' | 'redteam';
  /** Stamped by the server on a run a trigger started: its id and kind (schedule, webhook...). Tagged on the trace. */
  trigger?: { id: string; type: string };
  /**
   * Stamped by the server on a turn a flow step started (never read from a caller): the flow, its run and the
   * step. Tagged on the trace session and the agent run so the turn shows up under the flow everywhere.
   */
  flow?: AgentRuntimeFlowRef;
  /**
   * Stamped by the server, never read from a caller: the call acts for `userId` (the subject) on behalf of an application whose
   * API token is `tokenId` (the actor), a person a trusted issuer vouched for.
   */
  via?: RequestVia;
  /**
   * Stamped by the server, never read from a caller: knowledge bases with access control hand this run only what is open to
   * everyone, whoever it is for — the answer is read by everyone where it is posted (a shared messaging channel).
   */
  kbReader?: 'anonymous';
  /**
   * Stamped by the server, never read from the body: the person's IANA timezone as their device reported it (a portal
   * reads `X-Client-Timezone`). Repeating reminders run on it.
   */
  timezone?: string;
  /**
   * Stamped by the server on a reminder's run, never read from a caller: the portal the reminder was set in, by its
   * person's own turn there (not inside a host page). The wake turn may read the person's device (Cowork) for that
   * portal's conversation when the device allows scheduled runs; the Cowork module checks it again.
   */
  reminderPortalId?: string;
}

/** Per-record passthrough policy (stored on the target record). */
export interface RuntimeHeaderPolicy {
  allow?: boolean;
  /** When set (non-empty), only these header names pass (case-insensitive). */
  allowedNames?: string[];
}

export type RuntimeTargetKind = 'tool' | 'mcp' | 'agent';

/** Headers that never pass through, regardless of policy. */
const HEADER_BLOCKLIST = new Set([
  'host',
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
  'upgrade',
  'te',
  'trailer',
  'keep-alive',
  'expect',
  'accept-encoding',
]);

const MAX_HEADERS = 24;
const MAX_NAME_LENGTH = 128;
const MAX_VALUE_LENGTH = 4096;
const MAX_CONNECTIONS = 32;
const MAX_METADATA_JSON = 8192;

/** Prefix for offering runtime headers via plain HTTP request headers. */
export const RUNTIME_HEADER_HTTP_PREFIX = 'x-cpr-hdr-';

const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9a-zA-Z-]+$/;

function sanitizeHeaderMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string') continue;
    const trimmed = name.trim();
    if (
      !trimmed
      || trimmed.length > MAX_NAME_LENGTH
      || value.length > MAX_VALUE_LENGTH
      || !HEADER_NAME_RE.test(trimmed)
      || HEADER_BLOCKLIST.has(trimmed.toLowerCase())
      // CR/LF in values enables header injection on naive upstreams.
      || /[\r\n]/.test(value)
    ) {
      continue;
    }
    out[trimmed] = value;
    count += 1;
    if (count >= MAX_HEADERS) break;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Validate and sanitize a caller-supplied runtime context (from a request
 * body field or a `session.update` patch). Returns undefined when nothing
 * usable was supplied. Server-stamped fields are intentionally NOT read here.
 */
export function parseRuntimeContext(raw: unknown): AgentRuntimeContext | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  const ctx: AgentRuntimeContext = {};

  const headers = sanitizeHeaderMap(input.headers);
  if (headers) ctx.headers = headers;

  if (input.connections && typeof input.connections === 'object' && !Array.isArray(input.connections)) {
    const connections: Record<string, RuntimeConnectionOverride> = {};
    let count = 0;
    for (const [key, value] of Object.entries(input.connections as Record<string, unknown>)) {
      if (!key || key.length > 200 || !value || typeof value !== 'object') continue;
      const connHeaders = sanitizeHeaderMap((value as Record<string, unknown>).headers);
      if (!connHeaders) continue;
      connections[key] = { headers: connHeaders };
      count += 1;
      if (count >= MAX_CONNECTIONS) break;
    }
    if (Object.keys(connections).length > 0) ctx.connections = connections;
  }

  if (input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)) {
    try {
      const json = JSON.stringify(input.metadata);
      if (json.length <= MAX_METADATA_JSON) {
        ctx.metadata = input.metadata as Record<string, unknown>;
      }
    } catch {
      // Non-serializable metadata is dropped.
    }
  }

  return ctx.headers || ctx.connections || ctx.metadata ? ctx : undefined;
}

/**
 * Collect runtime headers offered as plain HTTP request headers using the
 * `X-Cpr-Hdr-<Name>: <value>` convention (for callers that can only set
 * extra headers, e.g. off-the-shelf OpenAI clients and WS upgrade requests).
 */
export function collectRuntimeHeadersFromHttpHeaders(
  httpHeaders: Record<string, string | string[] | undefined>,
): Record<string, string> | undefined {
  const offered: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(httpHeaders)) {
    const lower = name.toLowerCase();
    if (!lower.startsWith(RUNTIME_HEADER_HTTP_PREFIX)) continue;
    const target = lower.slice(RUNTIME_HEADER_HTTP_PREFIX.length);
    if (!target) continue;
    offered[target] = Array.isArray(value) ? value[0] : value;
  }
  return sanitizeHeaderMap(offered);
}

/** Merge an HTTP-header offering and a body/context offering into one context. */
export function mergeRuntimeContext(
  base: AgentRuntimeContext | undefined,
  headerOffering: Record<string, string> | undefined,
): AgentRuntimeContext | undefined {
  if (!headerOffering) return base;
  return {
    ...(base ?? {}),
    // Body-supplied headers win over the HTTP-header convention.
    headers: { ...headerOffering, ...(base?.headers ?? {}) },
  };
}

/**
 * Build the runtime context for one ingress request: a caller-supplied
 * context value (body `runtime_context`, `_meta`, or session patch) merged
 * with the `X-Cpr-Hdr-*` HTTP-header convention, stamped with the
 * authenticated caller's identity.
 */
export function buildRuntimeContextFromRequest(
  rawContext: unknown,
  httpHeaders: Record<string, string | string[] | undefined>,
  caller: { userId?: string; tokenId?: string; source: NonNullable<AgentRuntimeContext['source']> },
): AgentRuntimeContext | undefined {
  const fromBody = parseRuntimeContext(rawContext);
  const merged = mergeRuntimeContext(fromBody, collectRuntimeHeadersFromHttpHeaders(httpHeaders));
  // An empty `merged` used to return undefined, which threw away the caller
  // stamp along with it: an authenticated request carrying no headers and no
  // runtime_context reached the agent with no `userId` at all. That is a fact
  // about WHO called, not data the caller supplied, and things downstream
  // depend on it — user-scoped memory keys off `userId`, so dropping it
  // silently gave every such call the same unscoped memory.
  //
  // Still undefined when there is genuinely nothing: no context, no headers
  // and an anonymous caller. `source` alone has no consumer that a missing
  // context would mislead, and that case is a documented part of this
  // function's contract.
  if (!merged && !caller.userId && !caller.tokenId) return undefined;
  // `via` is never read from what the caller sent (parseRuntimeContext ignores it): only the request being served knows how it
  // came to act for this person.
  const via = getRequestContext()?.via;
  return {
    ...(merged ?? {}),
    ...(caller.userId ? { userId: caller.userId } : {}),
    ...(caller.tokenId ? { tokenId: caller.tokenId } : {}),
    ...(via && caller.userId ? { via } : {}),
    source: caller.source,
  };
}

/** Read the passthrough policy stored on a record's metadata blob. */
export function runtimeHeaderPolicyFromMetadata(
  metadata: Record<string, unknown> | undefined,
): RuntimeHeaderPolicy | undefined {
  const raw = metadata?.runtimeHeaders;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const policy = raw as Record<string, unknown>;
  return {
    allow: policy.allow === true,
    ...(Array.isArray(policy.allowedNames)
      ? { allowedNames: policy.allowedNames.filter((n): n is string => typeof n === 'string') }
      : {}),
  };
}

const warnedHeaderPolicies = new Set<string>();

/**
 * A server or tool saved before header names were required ("allow" with no
 * list) passes nothing on now. Say so once per target and process, so an
 * operator who relied on it finds the reason.
 */
function warnUnlistedHeaderPolicy(targetKind: 'mcp' | 'tool', targetKey: string): void {
  const tenantId = getRequestContext()?.tenantId;
  const id = `${targetKind}:${tenantId ?? ''}:${targetKey}`;
  if (warnedHeaderPolicies.has(id) || warnedHeaderPolicies.size >= 1000) return;
  warnedHeaderPolicies.add(id);
  if (targetKind === 'mcp') {
    logger.warn('MCP server accepts caller headers but lists no header names, so none are passed on; list them on its Security tab', {
      tenantId,
      serverKey: targetKey,
    });
    return;
  }
  logger.warn('Tool accepts caller headers but lists no header names, so none are passed on; list them in the tool\'s runtime header settings', {
    tenantId,
    toolKey: targetKey,
  });
}

/**
 * Resolve the headers that actually apply to one outbound target: global +
 * target-scoped offering, filtered by the target's opt-in policy. Returns
 * undefined when nothing passes (the common case).
 */
export function resolveRuntimeHeaders(
  ctx: AgentRuntimeContext | undefined,
  targetKind: RuntimeTargetKind,
  targetKey: string,
  policy: RuntimeHeaderPolicy | undefined,
): Record<string, string> | undefined {
  if (!ctx || !policy?.allow) return undefined;

  const scoped = ctx.connections?.[`${targetKind}:${targetKey}`]?.headers
    ?? ctx.connections?.[targetKey]?.headers;
  const offered: Record<string, string> = { ...(ctx.headers ?? {}), ...(scoped ?? {}) };

  const allowedNames = policy.allowedNames?.length
    ? new Set(policy.allowedNames.map((n) => n.toLowerCase()))
    : null;
  // An MCP server and a Tools-service tool forward only the header names they list: "allow" with no names passes
  // nothing. A connected agent's policy (`agent`) keeps its existing behaviour: its settings have no list of names.
  if (!allowedNames && (targetKind === 'mcp' || targetKind === 'tool')) {
    warnUnlistedHeaderPolicy(targetKind, targetKey);
    return undefined;
  }

  const applied: Record<string, string> = {};
  for (const [name, value] of Object.entries(offered)) {
    if (allowedNames && !allowedNames.has(name.toLowerCase())) continue;
    applied[name] = value;
  }
  return Object.keys(applied).length > 0 ? applied : undefined;
}

/**
 * Why a runtime-header policy sent for an MCP server or a Tools-service tool
 * cannot be saved, or `undefined` when it can. Accepting caller headers
 * requires the list of header names to forward.
 */
export function mcpRuntimeHeaderPolicyError(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) return 'runtimeHeaders must be an object or null';
  const { allow, allowedNames } = input as { allow?: unknown; allowedNames?: unknown };
  if (allow !== undefined && typeof allow !== 'boolean') return 'runtimeHeaders.allow must be a boolean';
  if (allowedNames !== undefined
    && (!Array.isArray(allowedNames) || allowedNames.some((name) => typeof name !== 'string'))) {
    return 'runtimeHeaders.allowedNames must be an array of header names';
  }
  const names = ((allowedNames as string[] | undefined) ?? []).map((name) => name.trim()).filter(Boolean);
  if (allow === true && names.length === 0) {
    return 'runtimeHeaders.allowedNames must list at least one header name when caller headers are accepted';
  }
  if (names.length > MAX_HEADERS) return `runtimeHeaders.allowedNames accepts at most ${MAX_HEADERS} names`;
  const invalid = names.find((name) => name.length > MAX_NAME_LENGTH
    || !HEADER_NAME_RE.test(name)
    || HEADER_BLOCKLIST.has(name.toLowerCase()));
  if (invalid) return `"${invalid}" cannot be forwarded as a caller header`;
  return undefined;
}

/** Log-safe description of applied runtime auth: header NAMES only, never values. */
export interface RuntimeAuthLogInfo {
  headerKeys: string[];
  source?: string;
  userId?: string;
}

export function describeRuntimeAuth(
  ctx: AgentRuntimeContext | undefined,
  applied: Record<string, string> | undefined,
): RuntimeAuthLogInfo | undefined {
  if (!applied) return undefined;
  return {
    headerKeys: Object.keys(applied).sort(),
    ...(ctx?.source ? { source: ctx.source } : {}),
    ...(ctx?.userId ? { userId: ctx.userId } : {}),
  };
}

// ── A session's stored context ───────────────────────────────────────────
//
// The context entered when a session is started is kept on the conversation (`metadata.runtimeContext`). Its header
// values are downstream credentials: stored sealed (`sealed`), opened only to run a turn, and never returned to readers.

/** The context as stored: header values and per-target header values sealed, the rest (user, source, metadata) readable. */
export function sealSessionRuntimeContext(ctx: AgentRuntimeContext): AgentRuntimeContext & { sealed?: string } {
  const { headers, connections, ...rest } = ctx;
  if (!headers && !connections) return ctx;
  return { ...rest, sealed: encryptObject({ headers, connections }) };
}

/** The stored context opened again for a turn. A context stored before sealing (plain headers) is passed through. */
export function openSessionRuntimeContext(stored: (AgentRuntimeContext & { sealed?: unknown }) | undefined): AgentRuntimeContext | undefined {
  if (!stored) return undefined;
  const { sealed, ...rest } = stored;
  if (typeof sealed !== 'string' || !sealed) return rest;
  try {
    return { ...rest, ...decryptObject<Pick<AgentRuntimeContext, 'headers' | 'connections'>>(sealed) };
  } catch (error) {
    // An unreadable seal (a rotated key) yields no credentials rather than a failed turn.
    logger.warn('Could not open the sealed runtime context of a session', { error: error instanceof Error ? error.message : String(error) });
    return rest;
  }
}

const MASKED_HEADER_VALUE = '••••••';

/**
 * What readers get of a stored context: the header NAMES (so a page can show which were set) with their values
 * masked, never a value and never the seal. Also covers a context stored before sealing.
 */
export function maskSessionRuntimeContext(stored: unknown): unknown {
  if (!stored || typeof stored !== 'object') return stored;
  const { sealed, headers, connections, ...rest } = stored as Record<string, unknown> & { sealed?: unknown };
  const mask = (map: unknown) => Object.fromEntries(Object.keys((map && typeof map === 'object' ? map : {}) as object).map((key) => [key, MASKED_HEADER_VALUE]));
  let sealedNames: { headers?: unknown; connections?: unknown } = {};
  if (typeof sealed === 'string' && sealed) {
    try { sealedNames = decryptObject(sealed); } catch { sealedNames = {}; }
  }
  const allHeaders = headers ?? sealedNames.headers;
  const allConnections = (connections ?? sealedNames.connections) as Record<string, { headers?: unknown }> | undefined;
  return {
    ...rest,
    ...(allHeaders ? { headers: mask(allHeaders) } : {}),
    ...(allConnections && typeof allConnections === 'object'
      ? { connections: Object.fromEntries(Object.entries(allConnections).map(([key, value]) => [key, { headers: mask(value?.headers) }])) }
      : {}),
  };
}

/** A conversation as readers get it: its stored runtime context masked (see {@link maskSessionRuntimeContext}). */
export function withMaskedRuntimeContext<T extends { metadata?: Record<string, unknown> }>(conversation: T): T {
  const stored = conversation?.metadata?.runtimeContext;
  if (!stored) return conversation;
  return { ...conversation, metadata: { ...conversation.metadata, runtimeContext: maskSessionRuntimeContext(stored) } };
}
