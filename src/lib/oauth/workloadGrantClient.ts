/**
 * The client half of Console as a workload identity provider: a call to an MCP server (or a connected agent) whose
 * upstream auth is `workload_grant` carries an access token its authorization server issued for a workload
 * authorization grant Console signed (lib/iam/workloadGrantIssuer.ts). No client registration, no stored secret.
 *
 *   1. the authorization server: the one the connection names. It is chosen when the connection is SAVED
 *      (`pinWorkloadGrantConnection`): the one an administrator typed, else the first `authorization_servers` entry of
 *      the upstream's protected resource metadata (RFC 9728), whose `resource` must be the upstream (RFC 9728 3.3) -
 *      and stored. A call never asks the upstream again: an upstream that later names another authorization server
 *      cannot make Console fetch a token there and hand it over;
 *   2. its RFC 8414 metadata: the token endpoint, and the server must accept the JWT bearer grant (when it lists
 *      what it accepts) - a server that does not list the WAG grant profile is still tried (it is optional);
 *   3. a grant for that server (`aud`: its issuer identifier), for the agent making the call;
 *   4. `POST <token endpoint>` grant_type=jwt-bearer, assertion, resource (RFC 8707: the protected resource, always
 *      the upstream itself or a parent of it on the same origin), scope;
 *   5. the access token is kept per agent, resource and scope until shortly before it ends (no refresh token: a new
 *      grant is signed), and one exchange runs at a time for each of them on this node.
 *
 * Every request goes through `safeFetch` (the outbound network policy, the SSRF guard), bounded in size and time. A
 * refusal says what the authorization server answered (its `error` and, bounded, its `error_description`): that is
 * what the workspace administrator needs to register Console's issuer there.
 */

import { createLogger } from '@/lib/core/logger';
import type { IWorkloadGrantConnectionConfig } from '@/lib/database';
import { mintWorkloadGrant, workloadGrantIssuer } from '@/lib/iam/workloadGrantIssuer';
import { JWT_BEARER_GRANT_TYPE } from '@/lib/iam/workloadGrant';
import { safeFetch, type OutboundGuardOptions } from '@/lib/security/outboundFetch';
import { readBounded } from '@/lib/utils/boundedBody';
import {
  fetchAuthorizationServerMetadata,
  fetchProtectedResourceMetadata,
  isOAuthUrl,
} from './metadata';

const logger = createLogger('oauth:workload-grant');

const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const DISCOVERY_CACHE_MS = 10 * 60 * 1000;
const DISCOVERY_FAILURE_CACHE_MS = 30 * 1000;
/** An access token is renewed this long before it ends. */
const RENEW_MARGIN_SECONDS = 30;
/** Kept at most this long, whatever the server says. */
const MAX_CACHE_SECONDS = 60 * 60;
/** Assumed when the server does not say how long the token lives. */
const DEFAULT_EXPIRES_IN_SECONDS = 300;
const MAX_CACHED = 5_000;
const MAX_DESCRIPTION_LENGTH = 300;

/** The per-connection settings of a `workload_grant` upstream; every field is optional. */
export type WorkloadGrantConnectionConfig = IWorkloadGrantConnectionConfig;

export class WorkloadGrantExchangeError extends Error {
  readonly code: 'discovery_failed' | 'exchange_refused' | 'exchange_failed' | 'invalid_config';
  constructor(code: WorkloadGrantExchangeError['code'], message: string) {
    super(`Workload grant: ${message}`);
    this.name = 'WorkloadGrantExchangeError';
    this.code = code;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasQuery = (value: string): boolean => {
  try {
    return Boolean(new URL(value).search) || value.includes('?');
  } catch {
    return false;
  }
};
const bounded = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim().replace(/\s+/g, ' ').slice(0, MAX_DESCRIPTION_LENGTH) : undefined;

/** Validate the settings a screen or an API call gives (the stored shape). */
export function parseWorkloadGrantConnectionConfig(raw: unknown): { ok: true; config: WorkloadGrantConnectionConfig } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, config: {} };
  if (!isRecord(raw)) return { ok: false, message: 'workloadGrant must be an object' };
  const allowed = new Set(['authorizationServer', 'resource', 'scope', 'audTenant']);
  const unknown = Object.keys(raw).find((key) => !allowed.has(key));
  if (unknown) return { ok: false, message: `Unknown workloadGrant setting "${unknown}"` };
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
  const config: WorkloadGrantConnectionConfig = {};
  const authorizationServer = text(raw.authorizationServer);
  if (authorizationServer) {
    if (!isOAuthUrl(authorizationServer) || authorizationServer.length > 2048 || hasQuery(authorizationServer)) {
      return { ok: false, message: 'The authorization server must be an absolute http(s) URL without a query' };
    }
    config.authorizationServer = authorizationServer;
  }
  const resource = text(raw.resource);
  if (resource) {
    // RFC 8707 2: a resource indicator has no fragment and SHOULD have no query.
    if (!isOAuthUrl(resource) || resource.length > 2048 || hasQuery(resource)) {
      return { ok: false, message: 'The resource must be an absolute http(s) URL without a query' };
    }
    config.resource = resource;
  }
  const scope = text(raw.scope);
  if (scope) {
    if (scope.length > 1024 || !/^[\x21\x23-\x5B\x5D-\x7E]+( [\x21\x23-\x5B\x5D-\x7E]+)*$/.test(scope)) {
      return { ok: false, message: 'The scope must be space-separated words of printable characters' };
    }
    config.scope = scope;
  }
  const audTenant = text(raw.audTenant);
  if (audTenant) {
    if (audTenant.length > 256) return { ok: false, message: 'aud_tenant must be at most 256 characters' };
    config.audTenant = audTenant;
  }
  return { ok: true, config };
}

// ── discovery ────────────────────────────────────────────────────────────

interface ResolvedServer {
  issuer: string;
  tokenEndpoint: string;
}

const discoveryCache = new Map<string, { value: ResolvedServer | null; error?: string; expiresAt: number }>();

function trim<T>(map: Map<string, T>): void {
  if (map.size < MAX_CACHED) return;
  const oldest = map.keys().next().value as string | undefined;
  if (oldest !== undefined) map.delete(oldest);
}

const withoutTrailingSlash = (path: string): string => path.replace(/\/+$/, '');

/**
 * Whether `resource` (an RFC 8707 resource indicator) stands for `upstreamUrl`: the same origin, and the upstream's
 * path is the resource's path or below it at a segment boundary. A token Console fetches is only ever asked for the
 * server it is sent to, never for another service of the same authorization server.
 */
export function workloadResourceCovers(resource: string, upstreamUrl: string): boolean {
  let r: URL;
  let u: URL;
  try {
    r = new URL(resource);
    u = new URL(upstreamUrl);
  } catch {
    return false;
  }
  if (r.origin !== u.origin || r.search || r.hash || r.username || r.password) return false;
  const base = withoutTrailingSlash(r.pathname);
  const path = withoutTrailingSlash(u.pathname);
  return base === '' || path === base || path.startsWith(`${base}/`);
}

/** The resource a call to `upstreamUrl` asks for; throws when the connection's own resource is for another server. */
function resourceFor(upstreamUrl: string, config: WorkloadGrantConnectionConfig): string {
  if (!config.resource) return upstreamUrl;
  if (!workloadResourceCovers(config.resource, upstreamUrl)) {
    throw new WorkloadGrantExchangeError(
      'invalid_config',
      `the resource ${config.resource} is not the server's address (${upstreamUrl}) or a parent of it on the same host; correct the resource on the connection`,
    );
  }
  return config.resource;
}

/**
 * The connection's settings as they are stored: the authorization server chosen once, now. An administrator's choice is
 * kept; otherwise it is the first one the upstream's protected resource metadata names (RFC 9728), whose `resource`
 * must be the upstream itself (RFC 9728 3.3) - it is stored as the resource too. Throws `WorkloadGrantExchangeError`
 * (`invalid_config` / `discovery_failed`) with a message for the person saving.
 */
export async function pinWorkloadGrantConnection(
  upstreamUrl: string,
  config: WorkloadGrantConnectionConfig | undefined,
  options: { guard?: OutboundGuardOptions } = {},
): Promise<WorkloadGrantConnectionConfig> {
  const next: WorkloadGrantConnectionConfig = { ...(config ?? {}) };
  if (!isOAuthUrl(upstreamUrl)) throw new WorkloadGrantExchangeError('invalid_config', 'the server address must be an absolute http(s) URL');
  resourceFor(upstreamUrl, next);
  if (next.authorizationServer) return next;
  const prm = await fetchProtectedResourceMetadata(upstreamUrl, undefined, { ...(options.guard ? { guard: options.guard } : {}) });
  if (!prm) {
    throw new WorkloadGrantExchangeError(
      'discovery_failed',
      'the server publishes no protected resource metadata (RFC 9728), so its authorization server cannot be found: enter it on the connection',
    );
  }
  if (prm.resource !== undefined) {
    if (!workloadResourceCovers(prm.resource, upstreamUrl)) {
      throw new WorkloadGrantExchangeError(
        'discovery_failed',
        `the server's protected resource metadata is for another resource (${prm.resource.slice(0, 200)}), not for ${upstreamUrl}; enter its authorization server and resource on the connection if that is intended`,
      );
    }
    if (!next.resource) next.resource = prm.resource;
  }
  next.authorizationServer = prm.authorizationServers[0]!;
  return next;
}

async function resolveServer(config: WorkloadGrantConnectionConfig, guard: OutboundGuardOptions | undefined): Promise<ResolvedServer> {
  const issuer = config.authorizationServer;
  if (!issuer) {
    // Chosen when the connection is saved (pinWorkloadGrantConnection); never asked of the upstream at call time.
    throw new WorkloadGrantExchangeError(
      'invalid_config',
      'the connection names no authorization server: open its settings and save them again, so Console finds it and remembers it',
    );
  }
  const hit = discoveryCache.get(issuer);
  if (hit && hit.expiresAt > Date.now()) {
    if (hit.value) return hit.value;
    throw new WorkloadGrantExchangeError('discovery_failed', hit.error ?? 'the authorization server could not be found');
  }
  try {
    const metadata = await fetchAuthorizationServerMetadata(issuer, { ...(guard ? { guard } : {}) });
    if (!metadata) throw new WorkloadGrantExchangeError('discovery_failed', `the metadata of the authorization server ${issuer} could not be read`);
    if (metadata.grantTypesSupported && !metadata.grantTypesSupported.includes(JWT_BEARER_GRANT_TYPE)) {
      throw new WorkloadGrantExchangeError('discovery_failed', `the authorization server ${issuer} does not accept JWT bearer grants, so it cannot take a workload authorization grant`);
    }
    const value: ResolvedServer = { issuer: metadata.issuer, tokenEndpoint: metadata.tokenEndpoint };
    trim(discoveryCache);
    discoveryCache.set(issuer, { value, expiresAt: Date.now() + DISCOVERY_CACHE_MS });
    return value;
  } catch (error) {
    const message = error instanceof WorkloadGrantExchangeError ? error.message.replace(/^Workload grant: /, '') : 'the authorization server could not be found';
    trim(discoveryCache);
    discoveryCache.set(issuer, { value: null, error: message, expiresAt: Date.now() + DISCOVERY_FAILURE_CACHE_MS });
    throw error instanceof WorkloadGrantExchangeError ? error : new WorkloadGrantExchangeError('discovery_failed', message);
  }
}

// ── exchange ─────────────────────────────────────────────────────────────

interface CachedToken {
  accessToken: string;
  /** ms */
  renewAt: number;
}

const tokenCache = new Map<string, CachedToken>();
const inFlight = new Map<string, Promise<CachedToken>>();

/** EXPORTED FOR TESTS. */
export function resetWorkloadGrantClientForTests(): void {
  discoveryCache.clear();
  tokenCache.clear();
  inFlight.clear();
}

/** Forget the access token of one connection (an upstream refused it): the next call exchanges a new grant. */
export function forgetWorkloadAccessToken(accessToken: string): void {
  for (const [key, entry] of tokenCache) {
    if (entry.accessToken === accessToken) tokenCache.delete(key);
  }
}

async function exchange(input: {
  server: ResolvedServer;
  assertion: string;
  resource: string;
  scope?: string;
  guard?: OutboundGuardOptions;
}): Promise<CachedToken> {
  const body = new URLSearchParams({ grant_type: JWT_BEARER_GRANT_TYPE, assertion: input.assertion, resource: input.resource });
  if (input.scope) body.set('scope', input.scope);
  let response: Response;
  try {
    response = await safeFetch(
      input.server.tokenEndpoint,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': 'Cognipeer-Console' },
        body: body.toString(),
      },
      // A token endpoint does not redirect a grant elsewhere (the grant would follow it).
      { ...(input.guard ?? {}), timeoutMs: TIMEOUT_MS, followRedirects: false },
    );
  } catch (error) {
    logger.warn('Workload grant exchange could not reach the token endpoint', { tokenEndpoint: input.server.tokenEndpoint, error: error instanceof Error ? error.message : String(error) });
    throw new WorkloadGrantExchangeError('exchange_failed', `the token endpoint ${input.server.tokenEndpoint} could not be reached`);
  }
  let json: unknown = null;
  try {
    json = JSON.parse((await readBounded(response, MAX_RESPONSE_BYTES, TIMEOUT_MS)).toString('utf8'));
  } catch {
    json = null;
  }
  if (!response.ok) {
    const error = isRecord(json) ? bounded(json.error) : undefined;
    const description = isRecord(json) ? bounded(json.error_description) : undefined;
    throw new WorkloadGrantExchangeError(
      'exchange_refused',
      `the authorization server refused the grant (HTTP ${response.status}${error ? `, ${error}` : ''})${description ? `: ${description}` : ''}`,
    );
  }
  if (!isRecord(json) || typeof json.access_token !== 'string' || !json.access_token) {
    throw new WorkloadGrantExchangeError('exchange_failed', 'the authorization server answered without an access token');
  }
  const tokenType = typeof json.token_type === 'string' ? json.token_type : 'Bearer';
  if (tokenType.toLowerCase() !== 'bearer') {
    throw new WorkloadGrantExchangeError('exchange_failed', `the authorization server issued a ${bounded(tokenType)} token; only bearer tokens can be sent`);
  }
  const expiresIn = typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) && json.expires_in > 0
    ? json.expires_in
    : DEFAULT_EXPIRES_IN_SECONDS;
  const keepSeconds = Math.min(MAX_CACHE_SECONDS, Math.max(0, expiresIn - RENEW_MARGIN_SECONDS));
  return { accessToken: json.access_token, renewAt: Date.now() + keepSeconds * 1000 };
}

export interface WorkloadAccessTokenInput {
  tenantId: string;
  tenantDbName?: string;
  /** The upstream the call goes to: the remote MCP endpoint, an OpenAPI server's base URL, a connected agent's URL. */
  upstreamUrl: string;
  /** The agent making the call; absent: the workspace's own Console workload. */
  agentKey?: string;
  projectId?: string;
  config?: WorkloadGrantConnectionConfig;
  /** The outbound guard of the call (a person's own server: `forceBlock`). */
  guard?: OutboundGuardOptions;
}

/**
 * The access token for a call to `upstreamUrl` by `agentKey` (or the Console workload): a cached one, or a new one
 * exchanged for a fresh grant. Throws `WorkloadGrantExchangeError` (or `WorkloadGrantIssueError`), so a server set up
 * for workload grants never receives a call without a token.
 */
export async function workloadAccessToken(input: WorkloadAccessTokenInput): Promise<string> {
  const config = input.config ?? {};
  const resource = resourceFor(input.upstreamUrl, config);
  const server = await resolveServer(config, input.guard);
  const key = [input.tenantId, server.issuer, resource, input.agentKey ?? '', input.projectId ?? '', config.scope ?? '', config.audTenant ?? ''].join('\u0000');
  const hit = tokenCache.get(key);
  if (hit && hit.renewAt > Date.now()) return hit.accessToken;
  let pending = inFlight.get(key);
  if (!pending) {
    pending = (async () => {
      const grant = await mintWorkloadGrant({
        tenantId: input.tenantId,
        ...(input.tenantDbName ? { tenantDbName: input.tenantDbName } : {}),
        audience: server.issuer,
        ...(input.agentKey ? { agentKey: input.agentKey } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(config.scope ? { scope: config.scope } : {}),
        ...(config.audTenant ? { audTenant: config.audTenant } : {}),
      });
      const token = await exchange({
        server,
        assertion: grant.assertion,
        resource,
        ...(config.scope ? { scope: config.scope } : {}),
        ...(input.guard ? { guard: input.guard } : {}),
      });
      if (token.renewAt > Date.now()) {
        trim(tokenCache);
        tokenCache.set(key, token);
      }
      return token;
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
  }
  return (await pending).accessToken;
}

/** What an administrator gives the team that runs the authorization server: Console's issuer for this workspace. */
export function workloadGrantIssuerInfo(tenantId: string): { issuer: string; jwksUri: string; discoveryUri: string; algorithm: 'ES256' } {
  const issuer = workloadGrantIssuer(tenantId);
  return {
    issuer,
    jwksUri: `${issuer}/.well-known/jwks.json`,
    discoveryUri: `${issuer}/.well-known/openid-configuration`,
    algorithm: 'ES256',
  };
}
