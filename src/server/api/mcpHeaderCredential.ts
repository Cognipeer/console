/**
 * Header credential of the MCP protocol routes.
 *
 * A client that cannot send `Authorization: Bearer` (a connector that offers one custom header) may carry its API
 * token in a header the admin named on the MCP server. Tenant, project and the server's setting are known only after
 * the token is verified, so the request is admitted in two steps:
 *
 *  1. `admitMcpHeaderCredential` (the global `onRequest` hook, before anything reads a credential): on a route that
 *     opted in, without an `Authorization` value, it takes the ONE non-reserved header whose whole value has the shape
 *     of an API token, moves the value into `Authorization: Bearer ...`, deletes the original header and remembers its
 *     NAME on the request. From there the request runs the unchanged authentication chain.
 *  2. the route's gate (`withClientApiRequestContext`, option `headerCredentialGate`), right after the token is
 *     verified: the server must have header authentication switched on under exactly that name, the token must be able
 *     to reach that server, and it must be limited to that server and to the MCP service. See `client-mcp.ts`.
 *
 * The secret is never copied: it lives under `authorization` only (redacted everywhere by key name), and only the
 * header NAME is kept for the audit trail and the request log.
 */

import type { IncomingHttpHeaders } from 'node:http';
import type { FastifyRequest } from 'fastify';
import { createLogger } from '@/lib/core/logger';
import { isReservedMcpHeaderName } from '@/lib/services/mcp/headerAuth';
import { API_TOKEN_SHAPE } from '@/lib/services/apiTokens/tokenShape';
import { normalizeServicePermissions, type UserServicePermissions } from '@/lib/security/rbac';

const logger = createLogger('api:mcp-header-auth');

/**
 * The route `config` of a route that accepts the header credential. A fresh object per route (Fastify keeps the
 * object it is given). Admission is decided by this flag, never by the URL.
 */
export function mcpHeaderAuthRouteConfig(): { mcpHeaderAuth: true } {
  return { mcpHeaderAuth: true };
}

/**
 * The answer of a token that can reach the server it was presented for but is broader than the header channel allows:
 * it must be limited to this one MCP server and to the MCP service.
 */
export const MCP_HEADER_TOKEN_NOT_SCOPED_CODE = 'mcp_header_token_not_scoped';
export const MCP_HEADER_TOKEN_NOT_SCOPED_MESSAGE =
  'This server accepts a custom-header credential only from an API token limited to this MCP server and to the MCP service';

/**
 * Whether a token's service permissions are a scope that grants nothing on any service but `mcp`. Read the way the
 * engine reads a token scope: a scope (an object, even `{}`) caps every service it does not name at `none`, an unscoped
 * token (`null` / `undefined`) inherits every permission of its owner, and an entry that is not a known service or
 * level counts for nothing.
 */
export function isMcpOnlyScope(scope: UserServicePermissions | null | undefined): boolean {
  if (scope === null || scope === undefined) return false;
  return Object.entries(normalizeServicePermissions(scope)).every(([service, level]) => service === 'mcp' || level === 'none');
}

/** Why a header credential was refused. Reaches the audit row and one throttled log line, never the caller. */
export type McpHeaderRefusal =
  | 'server_not_found'
  | 'not_enabled'
  | 'name_mismatch'
  /** The token is limited to other servers, or its owner may not use this one: answered like a bad token. */
  | 'server_not_reachable'
  | 'token_not_scoped'
  | 'route_not_gated';

/** What a request carries once its credential came through a header: the NAME only. */
export interface McpHeaderAuthMarker {
  /** Lower-case name of the header the credential arrived in. */
  headerName: string;
  /** Set by the gate when it refused the request. */
  refusal?: McpHeaderRefusal;
}

/** Names go into audit rows and log lines: bounded, whatever a caller sends. */
const LOGGED_NAME_MAX = 64;
const LOGGED_KEY_MAX = 128;

export interface HeaderCredential {
  /** Lower-case header name. */
  name: string;
  token: string;
}

/**
 * The one header of `headers` that carries an API token: a string value (a repeated header is never taken), a name
 * that is not reserved, a whole value (trimmed) of token shape. More than one such header means no credential: the
 * request is never guessed at.
 */
export function findHeaderCredential(headers: IncomingHttpHeaders): HeaderCredential | null {
  let found: HeaderCredential | null = null;
  for (const [rawName, value] of Object.entries(headers)) {
    if (typeof value !== 'string') continue;
    const name = rawName.toLowerCase();
    if (isReservedMcpHeaderName(name)) continue;
    const token = value.trim();
    if (!API_TOKEN_SHAPE.test(token)) continue;
    if (found) return null;
    found = { name, token };
  }
  return found;
}

/**
 * Called first in the global `onRequest` hook of the client API. Acts only on a route flagged with
 * `config.mcpHeaderAuth`, and only when `Authorization` is absent or empty (a request that carries one is exactly what
 * it is today). Mutates `request.headers` IN PLACE: assigning a new object would make Fastify merge the original header
 * back in.
 */
export function admitMcpHeaderCredential(request: FastifyRequest): void {
  const config = request.routeOptions?.config as { mcpHeaderAuth?: unknown } | undefined;
  if (config?.mcpHeaderAuth !== true) return;
  const headers = request.headers;
  if (headers.authorization !== undefined && headers.authorization !== '') return;
  const credential = findHeaderCredential(headers);
  if (!credential) return;
  headers.authorization = `Bearer ${credential.token}`;
  delete headers[credential.name];
  request.mcpHeaderAuth = { headerName: credential.name };
}

// ── refusals ───────────────────────────────────────────────────────────────

const REFUSAL_LOG_INTERVAL_MS = 30_000;
const MAX_TRACKED_REFUSALS = 1_000;
const lastRefusalLoggedAt = new Map<string, number>();

/**
 * Records why a header credential was refused: on the request (the audit row names it) and in ONE warning per
 * tenant, server and reason every 30 seconds. The caller is always answered the same way; the reason stays here.
 */
export function noteMcpHeaderRefusal(
  request: FastifyRequest,
  reason: McpHeaderRefusal,
  context: { tenantId: string; serverKey?: string },
): void {
  const marker = request.mcpHeaderAuth;
  if (marker) marker.refusal = reason;
  const serverKey = (context.serverKey ?? '').slice(0, LOGGED_KEY_MAX);
  const key = `${context.tenantId}|${serverKey}|${reason}`;
  const now = Date.now();
  const last = lastRefusalLoggedAt.get(key);
  if (last !== undefined && now - last < REFUSAL_LOG_INTERVAL_MS) return;
  if (lastRefusalLoggedAt.size >= MAX_TRACKED_REFUSALS) lastRefusalLoggedAt.clear();
  lastRefusalLoggedAt.set(key, now);
  logger.warn('MCP header credential refused', {
    tenantId: context.tenantId,
    serverKey,
    headerName: marker?.headerName.slice(0, LOGGED_NAME_MAX),
    reason,
  });
}

/** For tests: forget which refusals were logged lately. */
export function resetMcpHeaderRefusalThrottleForTests(): void {
  lastRefusalLoggedAt.clear();
}

/** The audit row's metadata for a request that came through the header channel (nothing for any other request). */
export function mcpHeaderAuditMetadata(request: FastifyRequest): Record<string, unknown> {
  const marker = request.mcpHeaderAuth;
  if (!marker) return {};
  return {
    authChannel: 'header',
    authHeader: marker.headerName.slice(0, LOGGED_NAME_MAX),
    ...(marker.refusal ? { authRefusal: marker.refusal } : {}),
  };
}

/** The request log marker of a tool call that came through the header channel (names only), else undefined. */
export function mcpHeaderLogCredential(request: FastifyRequest): { channel: 'header'; header: string } | undefined {
  const marker = request.mcpHeaderAuth;
  return marker ? { channel: 'header', header: marker.headerName.slice(0, LOGGED_NAME_MAX) } : undefined;
}
