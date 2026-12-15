/**
 * Remote MCP client — speaks JSON-RPC over HTTP (streamable HTTP transport)
 * to an upstream MCP server, through the shared SSRF-guarded fetch.
 *
 * Calls are stateless first: one POST per JSON-RPC call. A streamable HTTP
 * server that requires a session gets one opened for the call (see `rpcCall`).
 * Servers that require the legacy HTTP+SSE session dance are not supported
 * for proxying; 'sse' transport still attempts plain POSTs (many servers
 * accept both), and fails with a clear error otherwise.
 */

import { readResponseText, ResponseTooLargeError, safeFetch } from '@/lib/security/outboundFetch';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import { McpUpstreamError } from './errors';
import { sanitizeExecutionError } from './executionError';
import { upstreamErrorMessage } from './upstreamError';
import {
  createDiscoveryBudget,
  MAX_TOOL_LIST_PAGES,
  readInitializeInstructions,
  readToolListPage,
  type McpDiscovery,
  type McpDiscoveryTruncation,
} from './discovery';
import { contentHasMedia, mcpResultToToolOutput } from '@/lib/services/tools/toolOutput';
import type { IMcpAuthConfig, IMcpTool } from '@/lib/database';

const logger = createLogger('mcp-remote-client');

const JSONRPC_VERSION = '2.0';
const MCP_PROTOCOL_VERSION = '2025-03-26';

/**
 * Credentials that change over time (an OAuth access token): asked for before each call, and renewed once when the
 * upstream answers 401 (the token may have ended early, been revoked, or — Salesforce W-18029118 — be refused right
 * after a renewal). See lib/services/mcp/oauth/resolver.ts.
 */
export interface RemoteAuthProvider {
  /** The headers for the next call (`Authorization: Bearer ...`). May throw `McpOAuthRequiredError`. */
  headers(): Promise<Record<string, string>>;
  /** The upstream refused `rejected` with 401: headers to retry with once, or null to give up with the 401. */
  renewAfterUnauthorized(rejected: Record<string, string>): Promise<Record<string, string> | null>;
}

export interface RemoteMcpTarget {
  url: string;
  transport?: 'streamable-http' | 'sse';
  auth?: IMcpAuthConfig;
  /** Caller-supplied, policy-filtered runtime headers; merged after static auth. */
  extraHeaders?: Record<string, string>;
  /** Aborts the HTTP requests of a call (an agent turn's signal). */
  signal?: AbortSignal;
  /** Renewable credentials (OAuth). Their headers win over `extraHeaders`. */
  authProvider?: RemoteAuthProvider;
  /** Set by `rpcCall` from `authProvider` for one attempt. */
  authHeaders?: Record<string, string>;
  /**
   * Refuse private-network targets whatever the deployment's egress switches say (`OutboundGuardOptions.forceBlock`):
   * a server a person added in a portal names an address nobody in the workspace vetted. Such a server is also not
   * followed through a redirect: it answers at the address that was checked against the administrator's host list.
   */
  forceBlock?: boolean;
}

/** The outbound options of one call to `target` (see `forceBlock`). */
function guardOptionsOf(target: { forceBlock?: boolean }): { forceBlock?: true; followRedirects?: false } {
  return target.forceBlock ? { forceBlock: true, followRedirects: false } : {};
}

export function buildUpstreamAuthHeaders(auth: IMcpAuthConfig | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!auth) return headers;
  if (auth.type === 'token' && auth.token) {
    headers['Authorization'] = `Bearer ${auth.token}`;
  } else if (auth.type === 'header' && auth.headerName && auth.headerValue) {
    headers[auth.headerName] = auth.headerValue;
  } else if (auth.type === 'basic' && auth.username && auth.password) {
    const encoded = Buffer.from(`${auth.username}:${auth.password}`).toString('base64');
    headers['Authorization'] = `Basic ${encoded}`;
  }
  return headers;
}

/**
 * Run one upstream call under the configured total-time and response-size
 * limits. `signal` covers headers and body together; a call that exceeds
 * either limit fails as an upstream error with a neutral message.
 */
export async function withUpstreamLimits<T>(
  run: (limits: { signal: AbortSignal; maxBytes: number }) => Promise<T>,
): Promise<T> {
  const { maxResponseBytes: maxBytes, timeoutMs } = getConfig().mcp.upstream;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Upstream did not answer within ${timeoutMs} ms`));
  }, timeoutMs);
  try {
    return await run({ signal: controller.signal, maxBytes });
  } catch (error) {
    if (timedOut) {
      throw new McpUpstreamError(`Upstream did not answer within ${timeoutMs} ms`, 504);
    }
    if (error instanceof ResponseTooLargeError) {
      throw new McpUpstreamError(error.message, 502);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

let rpcId = 0;

interface JsonRpcMessage {
  id?: string | number | null;
  method?: string;
  result?: unknown;
  error?: { code?: number; message?: string };
}

/** The message in `data` (one JSON-RPC message or a batch) that answers request `id`, if any. */
function findResponse(data: string, id: number): JsonRpcMessage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return undefined;
  }
  const messages = (Array.isArray(parsed) ? parsed : [parsed]) as JsonRpcMessage[];
  return messages.find((m) => m
    && typeof m === 'object'
    // Some servers echo numeric ids back as strings.
    && (m.id === id || m.id === String(id))
    && (m.result !== undefined || m.error !== undefined));
}

/** The `data:` payload of one SSE event block (multi-line data joins with newlines). */
function sseEventData(block: string): string {
  return block
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(line.startsWith('data: ') ? 6 : 5))
    .join('\n');
}

/**
 * Streamable HTTP may answer with an SSE stream that carries notifications
 * (progress, log messages) or server requests BEFORE the response — read
 * events until the one answering `id` arrives, then stop: a server that keeps
 * the stream open afterwards is not waited for.
 */
async function readSseResponse(
  response: Response,
  id: number,
  limits: { signal: AbortSignal; maxBytes: number },
): Promise<JsonRpcMessage> {
  if (!response.body) throw new Error('MCP server returned an empty SSE response');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let received = 0;
  const onAbort = () => { reader.cancel().catch(() => { /* already closed */ }); };
  limits.signal.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (limits.signal.aborted) throw limits.signal.reason ?? new Error('Aborted');
      if (value) {
        received += value.byteLength;
        if (received > limits.maxBytes) throw new ResponseTooLargeError(limits.maxBytes);
      }
      if (value) buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, '\n');
      if (done) buffer += '\n\n';
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const match = findResponse(sseEventData(block), id);
        if (match) return match;
        boundary = buffer.indexOf('\n\n');
      }
      if (done) break;
    }
  } finally {
    limits.signal.removeEventListener('abort', onAbort);
    reader.cancel().catch(() => { /* already closed */ });
  }
  throw new Error('MCP server closed the SSE stream without answering the request');
}

const SESSION_HEADER = 'Mcp-Session-Id';

type UpstreamLimits = { signal: AbortSignal; maxBytes: number };

function requestHeaders(target: RemoteMcpTarget, sessionId?: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    // Streamable HTTP servers may respond with JSON or an SSE stream.
    Accept: 'application/json, text/event-stream',
    ...buildUpstreamAuthHeaders(target.auth),
    ...withoutNames(target.extraHeaders, target.authHeaders),
    ...(target.authHeaders ?? {}),
    ...(sessionId ? { [SESSION_HEADER]: sessionId } : {}),
  };
}

/** `headers` without any name (in any case) that `over` sets: an OAuth `Authorization` is not doubled by a runtime one. */
function withoutNames(headers: Record<string, string> | undefined, over: Record<string, string> | undefined): Record<string, string> {
  if (!headers || !over) return headers ?? {};
  const replaced = new Set(Object.keys(over).map((name) => name.toLowerCase()));
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !replaced.has(name.toLowerCase())));
}

/** Headers that must not follow a redirect to another origin: everything but the two content headers. */
function sensitiveHeaderNames(headers: Record<string, string>): string[] {
  return Object.keys(headers).filter((name) => name !== 'Content-Type' && name !== 'Accept');
}

/** The call's limits, with the caller's signal (an agent turn's) aborting it too. */
function callLimits(target: RemoteMcpTarget, limits: UpstreamLimits): UpstreamLimits {
  return target.signal ? { signal: AbortSignal.any([limits.signal, target.signal]), maxBytes: limits.maxBytes } : limits;
}

/** One POST: a JSON-RPC request, its JSON or SSE answer, and the session id the server sent, if any. */
async function exchange(
  target: RemoteMcpTarget,
  method: string,
  params: Record<string, unknown> | undefined,
  upstreamLimits: UpstreamLimits,
  sessionId?: string,
): Promise<{ result: unknown; sessionId?: string }> {
  const id = ++rpcId;
  const headers = requestHeaders(target, sessionId);
  const limits = callLimits(target, upstreamLimits);

  const response = await safeFetch(target.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: JSONRPC_VERSION,
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    }),
    signal: limits.signal,
  }, {
    keepAbortLinked: true,
    // Credentials injected for this upstream do not follow a redirect to
    // another origin.
    sensitiveHeaders: sensitiveHeaderNames(headers),
    ...guardOptionsOf(target),
  });

  if (!response.ok) {
    const errText = await readResponseText(response, {
      maxBytes: Math.min(limits.maxBytes, 64 * 1024),
      signal: limits.signal,
    }).catch(() => 'Unknown error');
    // The upstream's text follows a start of Console's own (the status), so it cannot pass for a Console outcome.
    throw new McpUpstreamError(`MCP server responded with ${response.status}: ${errText.slice(0, 500)}`, response.status);
  }

  const contentType = response.headers.get('content-type') ?? '';
  const payload: JsonRpcMessage = contentType.includes('text/event-stream')
    ? await readSseResponse(response, id, limits)
    : JSON.parse(await readResponseText(response, limits)) as JsonRpcMessage;

  if (payload.error) {
    // The JSON-RPC error is the upstream's own text: `Upstream error: <message> (code <n>)`.
    const { code, message } = payload.error;
    const text = typeof message === 'string' && message.trim() !== '' ? message : 'unknown error';
    throw new Error(upstreamErrorMessage(typeof code === 'number' ? `${text} (code ${code})` : text));
  }
  return { result: payload.result, sessionId: response.headers.get(SESSION_HEADER) ?? undefined };
}

const CLIENT_INFO = { name: 'cognipeer-mcp-gateway', version: '1.0.0' };

/** `initialize`, then `notifications/initialized`. Undefined when the server hands out no session id. */
async function openSession(target: RemoteMcpTarget, upstreamLimits: UpstreamLimits): Promise<string | undefined> {
  const { sessionId } = await exchange(target, 'initialize', {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: CLIENT_INFO,
  }, upstreamLimits);
  if (!sessionId) return undefined;
  const headers = requestHeaders(target, sessionId);
  const limits = callLimits(target, upstreamLimits);
  const response = await safeFetch(target.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: JSONRPC_VERSION, method: 'notifications/initialized' }),
    signal: limits.signal,
  }, { keepAbortLinked: true, sensitiveHeaders: sensitiveHeaderNames(headers), ...guardOptionsOf(target) });
  // 202 with no body; nothing in it matters.
  await readResponseText(response, { maxBytes: Math.min(limits.maxBytes, 64 * 1024), signal: limits.signal }).catch(() => '');
  return sessionId;
}

/** How many upstream addresses are remembered as ones that need a session, and for how long. */
export const SESSION_UPSTREAMS_MAX = 1_000;
export const SESSION_UPSTREAMS_TTL_MS = 60 * 60 * 1000;

/**
 * A set of addresses that forgets: an address is kept for `ttlMs`, and when more than `maxEntries` are held the
 * oldest go first. Forgetting one costs a single extra request (the call is refused without a session, then
 * retried inside one), so the set never needs to be complete, only bounded.
 */
export class ExpiringAddressSet {
  /** Address -> time it expires. Insertion order is expiry order: the lifetime is the same for every address. */
  private readonly expiresAt = new Map<string, number>();

  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  has(address: string): boolean {
    const expires = this.expiresAt.get(address);
    if (expires === undefined) return false;
    if (expires <= this.now()) {
      this.expiresAt.delete(address);
      return false;
    }
    return true;
  }

  add(address: string): void {
    // Re-adding an address renews it: it goes to the back of the line.
    this.expiresAt.delete(address);
    this.expiresAt.set(address, this.now() + this.ttlMs);
    const now = this.now();
    for (const [held, expires] of this.expiresAt) {
      if (expires > now && this.expiresAt.size <= this.maxEntries) break;
      this.expiresAt.delete(held);
    }
  }

  get size(): number {
    return this.expiresAt.size;
  }
}

/** Upstreams that refused a call without a session and handed one out on `initialize`. */
const sessionUpstreams = new ExpiringAddressSet(SESSION_UPSTREAMS_MAX, SESSION_UPSTREAMS_TTL_MS);

/**
 * One JSON-RPC call, under one time and size budget (a session it opens
 * included). A server that requires a session answers a call without one with
 * 400 or 404 (streamable HTTP); the call then opens a session and is sent once
 * more inside it, and later calls to that upstream open the session first. A
 * session is not reused across calls.
 */
async function rpcCall(
  target: RemoteMcpTarget,
  method: string,
  params?: Record<string, unknown>,
): Promise<unknown> {
  const provider = target.authProvider;
  if (!provider) return withUpstreamLimits((limits) => rpcCallBounded(target, method, params, limits));
  const attempt = (authHeaders: Record<string, string>) =>
    withUpstreamLimits((limits) => rpcCallBounded({ ...target, authHeaders }, method, params, limits));
  const first = await provider.headers();
  try {
    return await attempt(first);
  } catch (error) {
    if (!(error instanceof McpUpstreamError && error.status === 401)) throw scrubbed(error, first);
    // Renewed once and sent once more; a second 401 is the answer.
    const renewed = await provider.renewAfterUnauthorized(first);
    if (!renewed) throw scrubbed(error, first);
    try {
      return await attempt(renewed);
    } catch (retryError) {
      throw scrubbed(retryError, { ...first, ...renewed });
    }
  }
}

/** The error of a call made with `authHeaders`, the credential values cut out of its text (an upstream may echo them). */
function scrubbed(error: unknown, authHeaders: Record<string, string>): Error {
  const values = Object.values(authHeaders).flatMap((value) => {
    const bearer = /^Bearer\s+(.+)$/i.exec(value)?.[1];
    return bearer ? [value, bearer] : [value];
  });
  return sanitizeExecutionError(error, values);
}

async function rpcCallBounded(
  target: RemoteMcpTarget,
  method: string,
  params: Record<string, unknown> | undefined,
  limits: UpstreamLimits,
): Promise<unknown> {
  if (method !== 'initialize' && sessionUpstreams.has(target.url)) {
    return (await exchange(target, method, params, limits, await openSession(target, limits))).result;
  }
  try {
    return (await exchange(target, method, params, limits)).result;
  } catch (error) {
    const sessionRefusal = error instanceof McpUpstreamError && (error.status === 400 || error.status === 404);
    if (method === 'initialize' || !sessionRefusal) throw error;
    const sessionId = await openSession(target, limits).catch(() => undefined);
    if (!sessionId) throw error;
    sessionUpstreams.add(target.url);
    return (await exchange(target, method, params, limits, sessionId)).result;
  }
}

/** A JSON-RPC call whose result the caller reads itself (Tools keeps its own `tools/call` result rules). */
export function remoteRpc(
  target: RemoteMcpTarget,
  method: string,
  params?: Record<string, unknown>,
): Promise<unknown> {
  return rpcCall(target, method, params);
}

/**
 * Every page of a remote server's tool list, held to the limits on tools and bytes (discovery.ts): paging stops at
 * the first limit reached, and `truncation` says which one.
 */
async function listRemoteTools(target: RemoteMcpTarget): Promise<{ tools: IMcpTool[]; truncation?: McpDiscoveryTruncation }> {
  const budget = createDiscoveryBudget();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
    const result = await rpcCall(target, 'tools/list', cursor === undefined ? {} : { cursor });
    const read = readToolListPage(result);
    budget.add(read.tools);
    if (budget.truncation || read.nextCursor === undefined || seenCursors.has(read.nextCursor)) break;
    seenCursors.add(read.nextCursor);
    cursor = read.nextCursor;
  }
  const { truncation } = budget;
  // The address is not logged: it may carry a credential.
  if (truncation) logger.warn('Remote MCP tool list cut short', { ...truncation });
  return { tools: budget.tools, ...(truncation ? { truncation } : {}) };
}

/** List tools on a remote MCP server, following `nextCursor` across pages. */
export async function remoteListTools(target: RemoteMcpTarget): Promise<IMcpTool[]> {
  return (await listRemoteTools(target)).tools;
}

/**
 * Discover a remote server: its tools, and the `instructions` its
 * `initialize` result carries. Stateless upstreams answer tools/list without
 * the handshake, so a failed `initialize` leaves the instructions unknown
 * instead of failing discovery.
 */
export async function remoteDiscover(target: RemoteMcpTarget): Promise<McpDiscovery> {
  let instructions: string | null | undefined;
  try {
    instructions = readInitializeInstructions(await rpcCall(target, 'initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    }));
  } catch {
    instructions = undefined;
  }
  const { tools, truncation } = await listRemoteTools(target);
  return { tools, instructions, ...(truncation ? { discoveryTruncated: truncation } : {}) };
}

/** Call a tool on a remote MCP server and unwrap the content payload. */
export async function remoteCallTool(
  target: RemoteMcpTarget,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const result = (await rpcCall(target, 'tools/call', {
    name: toolName,
    arguments: args,
  })) as {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
    structuredContent?: unknown;
  } | undefined;

  if (result?.isError) {
    const text = (result.content ?? [])
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('\n');
    // The text of a failed result is the upstream's own: it never starts the message (`upstreamError.ts`).
    throw new Error(text ? upstreamErrorMessage(text) : 'MCP tool call failed');
  }

  // Images/audio/resources survive as a ToolOutput; text-only results keep the legacy unwrap.
  if (contentHasMedia(result?.content)) return mcpResultToToolOutput(result);

  if (result?.structuredContent !== undefined) return result.structuredContent;

  const content = result?.content;
  if (Array.isArray(content)) {
    const textParts = content.filter((c) => c.type === 'text');
    if (textParts.length === 1) {
      // Return parsed JSON when the single text part is JSON, else raw text.
      const text = textParts[0].text ?? '';
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
    return textParts.map((c) => c.text).join('\n');
  }
  return result;
}
