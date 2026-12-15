/**
 * Console as an authorization server for workload authorization grants (WAG, draft-carleton-workload-authz-grant;
 * the MCP "Workload Identity Federation" extension): an agent of a platform an administrator trusts exchanges the
 * short-lived grant its platform signed for it for a Console access token, and calls the client API with it - the
 * MCP gateway, the agents, A2A - as the API token the trust is set on (`workloadTrust.ts`).
 *
 * One authorization server per workspace, so a grant (`aud`) and every access token (`iss`) belong to one workspace:
 *
 *   issuer          ${APP_URL}/api/public/oauth/<tenantId>
 *   token endpoint  <issuer>/token                        POST, form-encoded, no client authentication
 *   metadata        <issuer>/.well-known/oauth-authorization-server (and openid-configuration),
 *                   /.well-known/oauth-authorization-server/api/public/oauth/<tenantId> (RFC 8414 path insertion)
 *
 * The client API URLs carry no workspace, so an MCP client that discovers its authorization server by itself (RFC
 * 9728) is given the workspace-qualified form of the same URL: `/api/t/<tenantId>/client/v1/...` serves exactly what
 * `/api/client/v1/...` serves (`tenantQualifiedUrl.ts`), answers a call without a token with a `WWW-Authenticate`
 * that names its protected resource metadata, and refuses a token of any other workspace.
 *
 * The token request (RFC 7523 + WAG):
 *   grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer, assertion=<WAG>, resource=<a client API URL> (RFC 8707,
 *   optional: without it the token is good for the whole client API), scope (optional).
 *
 * What is checked, in this order (each refusal is `invalid_grant` unless said otherwise):
 *   1. the grant's `typ` header is `oauth-wag+jwt`;
 *   2. exactly one switched-on trust of the workspace matches its issuer (exact), its `tenant` / `aud_tenant` pins and
 *      its subject list - an assertion matches at most one registration (none, or several: refused). Only then does
 *      the request count against the trust's rate limit (`deps.admit`), so requests naming an issuer nobody trusts
 *      cannot use up a workspace's budget;
 *   3. the signature, with the keys of THAT issuer only (its discovery document's `jwks_uri`, a key set URL or a PEM;
 *      never a key or key URL the grant names), an algorithm the trust allows (ES256 / RS256; never `none` or HMAC);
 *   4. `aud` is this server's issuer (or its token endpoint) and nothing else; `exp`, `nbf`, `iat` within the clock
 *      skew; `exp - iat` at most the trust's longest grant life; `iss`, `sub`, `jti` present;
 *   5. the API token behind the trust still exists, has not expired and does not demand a person's token;
 *   6. `resource` is a client API URL of this workspace (`invalid_target` otherwise);
 *   7. the requested scope is within the trust's scopes (`invalid_scope` otherwise);
 *   8. the grant has not been accepted before (`jti`, across the cluster while the grant can still be used).
 *
 * Until the signature is verified the caller is unknown, so every refusal of steps 2-3 says the same thing: it never
 * tells which issuers, tenants or agents a workspace trusts. The precise reason is kept for the audit row (`reason`).
 *
 * The access token is a JWT (RFC 9068 `at+jwt`) only Console reads: HS256 under a key derived from JWT_SECRET for
 * this purpose alone (a session token is not one, and one is not a session token). It names the workspace, the API
 * token, the grant's issuer and subject and its audience; it lives the trust's access token lifetime (never past the
 * API token's own expiry) and is not refreshed: the agent presents a new grant. The client API checks it on every
 * call (`verifyWorkloadAccessToken`, which also holds the call to the resource and scope the token was granted for) and
 * then treats the call as the API token's, with the trust read again: the token carries the trust's revision, so a
 * trust changed in any way (narrowed, keys or pins replaced, switched off) or removed, or a token revoked, stops the
 * agent at once (other nodes: within 10 seconds).
 */

import { randomUUID } from 'node:crypto';
import { SignJWT, decodeJwt, decodeProtectedHeader, errors as joseErrors, jwtVerify } from 'jose';
import { getConfig } from '@/lib/core/config';
import { getCache } from '@/lib/core/cache';
import { createLogger } from '@/lib/core/logger';
import { fetchIssuerJwksUri } from '@/lib/oauth/metadata';
import type { IApiToken } from '@/lib/database';
import {
  IdentityAssertionError,
  verifyIdentityAssertion,
  type IdentityAssertionTrust,
} from './identityAssertion';
import { JWT_BEARER_GRANT_TYPE, WAG_GRANT_PROFILE, WAG_JWT_TYPE, WAG_SPEC_URL } from './workloadGrant';
import {
  listWorkloadTrusts,
  workloadScopeAllows,
  workloadSubjectAllowed,
  workloadTrustRevision,
  type StoredWorkloadTrust,
} from './workloadTrust';

const logger = createLogger('iam:workload-as');

/** The `kid` of every access token this server issues: how the client API tells one from an API token. */
export const WORKLOAD_ACCESS_TOKEN_KID = 'cognipeer-workload-at-v1';
const ACCESS_TOKEN_TYPE = 'at+jwt';
const MAX_ACCESS_TOKEN_LENGTH = 8 * 1024;
const MAX_GRANT_LENGTH = 16 * 1024;
const MAX_RESOURCE_LENGTH = 2048;
const MAX_SCOPE_PARAM_LENGTH = 2048;
/** The client API's root: a token issued without a resource is good for all of it. */
const CLIENT_API_PATH = '/api/client/v1';
/** The workspace-qualified alias of the client API (tenantQualifiedUrl.ts). */
export const TENANT_QUALIFIED_API_PREFIX = '/api/t/';
const TENANT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** A JWKS discovery answer (or its failure) is kept this long per issuer. */
const JWKS_URI_CACHE_MS = 10 * 60 * 1000;
const JWKS_URI_FAILURE_CACHE_MS = 30 * 1000;

// ── addresses ────────────────────────────────────────────────────────────

function appUrl(): string {
  return getConfig().app.url.replace(/\/+$/, '');
}

export function isWorkloadTenantId(value: unknown): value is string {
  return typeof value === 'string' && TENANT_ID_PATTERN.test(value);
}

/** The issuer identifier of a workspace's authorization server: the `aud` its grants name and the `iss` of its tokens. */
export function workloadAuthorizationServerIssuer(tenantId: string): string {
  return `${appUrl()}/api/public/oauth/${encodeURIComponent(tenantId)}`;
}

export function workloadTokenEndpoint(tenantId: string): string {
  return `${workloadAuthorizationServerIssuer(tenantId)}/token`;
}

/** RFC 8414 3.1: the metadata address with the well-known part inserted after the host. */
export function workloadAuthorizationServerMetadataUrl(tenantId: string): string {
  const issuer = new URL(workloadAuthorizationServerIssuer(tenantId));
  return `${issuer.origin}/.well-known/oauth-authorization-server${issuer.pathname}`;
}

/** The workspace-qualified client API URL (what an MCP client set up for discovery is given). */
export function tenantQualifiedClientApiUrl(tenantId: string, clientApiPath = ''): string {
  const rest = clientApiPath.replace(/^\/+/, '');
  return `${appUrl()}${TENANT_QUALIFIED_API_PREFIX}${encodeURIComponent(tenantId)}/client/v1${rest ? `/${rest}` : ''}`;
}

/** RFC 9728 3.1: where the protected resource metadata of `resourceUrl` (a URL of this Console) is served. */
export function protectedResourceMetadataUrl(resourceUrl: string): string {
  const url = new URL(resourceUrl);
  return `${url.origin}/.well-known/oauth-protected-resource${url.pathname.replace(/\/+$/, '')}`;
}

/** RFC 8414 metadata of a workspace's authorization server. */
export function workloadAuthorizationServerMetadata(tenantId: string): Record<string, unknown> {
  const issuer = workloadAuthorizationServerIssuer(tenantId);
  return {
    issuer,
    token_endpoint: workloadTokenEndpoint(tenantId),
    grant_types_supported: [JWT_BEARER_GRANT_TYPE],
    authorization_grant_profiles_supported: [WAG_GRANT_PROFILE],
    // No client: a grant is the whole credential (the draft forbids requiring a client registration).
    token_endpoint_auth_methods_supported: ['none'],
    // No authorization endpoint: nothing is ever authorized in a browser here.
    response_types_supported: [],
    service_documentation: WAG_SPEC_URL,
  };
}

/**
 * The client API path a workspace-qualified one stands for, and the workspace it names; null for any other path.
 * `/api/t/<tenantId>/client/v1/x` → `{ tenantId, path: '/api/client/v1/x' }`.
 */
export function splitTenantQualifiedPath(pathname: string): { tenantId: string; path: string } | null {
  if (!pathname.startsWith(TENANT_QUALIFIED_API_PREFIX)) return null;
  const rest = pathname.slice(TENANT_QUALIFIED_API_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  let tenantId: string;
  try {
    tenantId = decodeURIComponent(rest.slice(0, slash));
  } catch {
    return null;
  }
  const path = `/api${rest.slice(slash)}`;
  if (!isWorkloadTenantId(tenantId) || !(path === CLIENT_API_PATH || path.startsWith(`${CLIENT_API_PATH}/`))) return null;
  return { tenantId, path };
}

/**
 * The protected resource metadata (RFC 9728) of a workspace-qualified client API URL, or null when `resourcePath`
 * is not one. `resource` is the URL itself: what the client asked about is what it is told.
 */
export function workloadProtectedResourceMetadata(resourcePath: string): Record<string, unknown> | null {
  const split = splitTenantQualifiedPath(resourcePath.replace(/\/+$/, ''));
  if (!split) return null;
  return {
    resource: `${appUrl()}${resourcePath.replace(/\/+$/, '')}`,
    authorization_servers: [workloadAuthorizationServerIssuer(split.tenantId)],
    bearer_methods_supported: ['header'],
    resource_name: 'Cognipeer Console',
  };
}

/** The `WWW-Authenticate` value a workspace-qualified client API request without a usable token is answered with. */
export function workloadBearerChallenge(originalPath: string, error?: 'invalid_token'): string | null {
  const split = splitTenantQualifiedPath(originalPath.replace(/\/+$/, ''));
  if (!split) return null;
  const metadata = protectedResourceMetadataUrl(`${appUrl()}${originalPath}`);
  return `Bearer resource_metadata="${metadata}"${error ? `, error="${error}"` : ''}`;
}

/**
 * The audience path of a resource: the client API path it stands for (the workspace qualifier removed), without a
 * trailing slash, and for an MCP endpoint the server itself (`/mcp/<key>`), so its transports (`/message`, `/sse`,
 * `/execute`) share one token.
 */
export function workloadAudiencePath(pathname: string): string {
  let path = pathname.replace(/\/+$/, '');
  const split = splitTenantQualifiedPath(path);
  if (split) path = split.path;
  const mcp = /^(\/api\/client\/v1\/mcp\/[^/]+)\/(message|sse|execute)$/.exec(path);
  return mcp ? mcp[1]! : path;
}

/** Whether a request to `pathname` is within `audiencePath` (the same path, or below it at a segment boundary). */
export function withinWorkloadAudience(audiencePath: string, pathname: string): boolean {
  const path = workloadAudiencePath(pathname);
  return path === audiencePath || path.startsWith(`${audiencePath}/`);
}

// ── errors ───────────────────────────────────────────────────────────────

export type WorkloadTokenErrorCode =
  | 'invalid_request'
  | 'unsupported_grant_type'
  | 'invalid_grant'
  | 'invalid_target'
  | 'invalid_scope'
  | 'temporarily_unavailable';

/** A refusal of the token endpoint (RFC 6749 5.2). The description says who must act; it never repeats the grant. */
export class WorkloadTokenError extends Error {
  readonly code: WorkloadTokenErrorCode;
  readonly status: number;
  readonly retryAfterSeconds?: number;
  /** The precise reason, for the workspace's audit log only (the description may be deliberately vague). */
  readonly reason?: string;
  constructor(
    code: WorkloadTokenErrorCode,
    description: string,
    options: { status?: number; retryAfterSeconds?: number; reason?: string } = {},
  ) {
    super(description);
    this.name = 'WorkloadTokenError';
    this.code = code;
    this.status = options.status ?? (code === 'temporarily_unavailable' ? 503 : 400);
    if (options.retryAfterSeconds !== undefined) this.retryAfterSeconds = options.retryAfterSeconds;
    if (options.reason !== undefined) this.reason = options.reason;
  }
}

/** A refusal before the signature is verified: the same words whatever the reason, which the audit row keeps. */
const notAccepted = (reason: string) => new WorkloadTokenError('invalid_grant', WORKLOAD_GRANT_NOT_ACCEPTED, { reason });

const grantRefused = (description: string) => new WorkloadTokenError('invalid_grant', description);

/** What every refusal before the signature is verified says (the reason goes to the audit row only). */
export const WORKLOAD_GRANT_NOT_ACCEPTED =
  'This workspace does not accept this grant. A workspace administrator can see the reason in the audit log '
  + '(event token.workload.exchange).';

// ── key material of a trusted issuer ─────────────────────────────────────

const jwksUriCache = new Map<string, { value: string | null; expiresAt: number }>();

async function jwksUriOf(issuer: string): Promise<string> {
  const hit = jwksUriCache.get(issuer);
  let value = hit && hit.expiresAt > Date.now() ? hit.value : undefined;
  if (value === undefined) {
    value = await fetchIssuerJwksUri(issuer).catch(() => null);
    if (jwksUriCache.size >= 1000 && !jwksUriCache.has(issuer)) {
      const oldest = jwksUriCache.keys().next().value as string | undefined;
      if (oldest !== undefined) jwksUriCache.delete(oldest);
    }
    jwksUriCache.set(issuer, { value, expiresAt: Date.now() + (value ? JWKS_URI_CACHE_MS : JWKS_URI_FAILURE_CACHE_MS) });
  }
  if (!value) {
    throw new WorkloadTokenError(
      'temporarily_unavailable',
      'Console could not verify the grant right now. Try again shortly.',
      {
        retryAfterSeconds: 30,
        reason: 'The discovery document of the grant issuer could not be read (it must name a jwks_uri and this exact issuer). The platform that issues the grants must publish it.',
      },
    );
  }
  return value;
}

async function assertionTrustOf(trust: StoredWorkloadTrust, tenantId: string): Promise<IdentityAssertionTrust> {
  const { config } = trust;
  const keys: IdentityAssertionTrust['keys'] = config.keys.source === 'pem'
    ? { pem: config.keys.pem }
    : { jwksUrl: config.keys.source === 'jwks_url' ? config.keys.jwksUrl : await jwksUriOf(config.issuer) };
  return {
    issuer: config.issuer,
    // The draft: the issuer identifier MUST be accepted; the token endpoint MAY be (Claude Tag sends it when no issuer is set).
    audience: [workloadAuthorizationServerIssuer(tenantId), workloadTokenEndpoint(tenantId)],
    algorithms: [...config.algorithms],
    keys,
    maxTokenAgeSeconds: config.maxGrantLifetimeSeconds,
    clockSkewSeconds: config.clockSkewSeconds,
    // Single use is decided in consumeGrant (across the cluster when there is a shared cache).
    requireSingleUse: false,
  };
}

// ── replay ───────────────────────────────────────────────────────────────

const localGrants = new Map<string, number>();

/** EXPORTED FOR TESTS. */
export function resetWorkloadAuthorizationServerForTests(): void {
  localGrants.clear();
  jwksUriCache.clear();
}

/**
 * Accept a grant id once while the grant can still be used: a cluster-wide claim through the cache when there is one
 * (Redis), else in this process. A cache that cannot be reached falls back to this process rather than refusing every
 * agent; grants are short-lived, so a replay window across nodes stays short.
 */
async function consumeGrant(tenantId: string, issuer: string, jti: string, ttlSeconds: number): Promise<void> {
  const key = `wag-jti:${tenantId}:${Buffer.from(`${issuer}\u0000${jti}`).toString('base64url')}`;
  const now = Date.now();
  for (const [entry, until] of localGrants) {
    if (until > now) break;
    localGrants.delete(entry);
  }
  if ((localGrants.get(key) ?? 0) > now) throw grantRefused('This grant was already used: the platform must sign a new grant (a new jti) for every token request.');
  try {
    const cache = await getCache();
    const owner = await cache.acquireLock(key, Math.max(1, ttlSeconds));
    if (!owner) throw grantRefused('This grant was already used: the platform must sign a new grant (a new jti) for every token request.');
  } catch (error) {
    if (error instanceof WorkloadTokenError) throw error;
    logger.warn('The cluster cache could not record a grant; it is remembered on this node only', { error: error instanceof Error ? error.message : String(error) });
  }
  if (localGrants.size >= 100_000) {
    const oldest = localGrants.keys().next().value as string | undefined;
    if (oldest !== undefined) localGrants.delete(oldest);
  }
  localGrants.set(key, now + ttlSeconds * 1000);
}

// ── the token request ────────────────────────────────────────────────────

export interface WorkloadTokenRequest {
  grant_type?: unknown;
  assertion?: unknown;
  resource?: unknown;
  scope?: unknown;
}

export interface WorkloadTokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  scope?: string;
}

/** What the audit row of an exchange records (never the grant or the token). */
export interface WorkloadExchangeRecord {
  tokenId?: string;
  issuer?: string;
  subject?: string;
  nickname?: string;
  jti?: string;
  audience?: string;
  scope?: string;
  /** The grant named an issuer at least one switched-on trust of the workspace names (worth a row in its audit log). */
  issuerTrusted?: boolean;
  /** Why it was refused, precisely (the answer itself may say less). */
  reason?: string;
}

export interface WorkloadExchangeDeps {
  /** The API token a trust is set on (main database); null when it no longer exists. */
  findApiToken: (tokenId: string, tenantId: string) => Promise<IApiToken | null>;
  /**
   * Counts a request against the rate limit of the trust it matched, before any key is fetched or signature checked;
   * throws a `WorkloadTokenError` (429) when the trust is over its limit. Absent: no limit.
   */
  admit?: (tokenId: string) => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const claimString = (claims: Record<string, unknown>, name: string): string | undefined =>
  typeof claims[name] === 'string' ? (claims[name] as string) : undefined;

function singleParam(value: unknown, name: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new WorkloadTokenError('invalid_request', `The ${name} parameter must be given once`);
  if (value.length > max) throw new WorkloadTokenError('invalid_request', `The ${name} parameter is too long`);
  return value;
}

/** The audience path a `resource` parameter asks for, or the whole client API without one. */
function audiencePathOf(resource: string | undefined, tenantId: string): string {
  if (resource === undefined || resource === '') return CLIENT_API_PATH;
  let url: URL;
  try {
    url = new URL(resource);
  } catch {
    throw new WorkloadTokenError('invalid_target', 'The resource must be an absolute URL of this Console\'s client API');
  }
  const own = new URL(appUrl());
  if (url.origin !== own.origin || url.username || url.password || url.hash) {
    throw new WorkloadTokenError('invalid_target', 'The resource is not served by this Console: give a client API URL of this workspace');
  }
  // RFC 8707 2: a resource indicator has no query component.
  if (url.search || resource.includes('?')) {
    throw new WorkloadTokenError('invalid_target', 'The resource must not have a query: give the client API URL itself');
  }
  const split = splitTenantQualifiedPath(url.pathname.replace(/\/+$/, ''));
  if (split && split.tenantId !== tenantId) {
    throw new WorkloadTokenError('invalid_target', 'The resource belongs to another workspace than this authorization server');
  }
  const path = workloadAudiencePath(url.pathname);
  if (!(path === CLIENT_API_PATH || path.startsWith(`${CLIENT_API_PATH}/`))) {
    throw new WorkloadTokenError('invalid_target', 'The resource must be a client API URL (/api/client/v1/... or /api/t/<workspace>/client/v1/...)');
  }
  return path;
}

function grantedScope(requested: string | undefined, claimScope: string | undefined, allowed: readonly string[]): string | undefined {
  const words = (value: string | undefined) => (value ?? '').split(' ').map((w) => w.trim()).filter(Boolean);
  let scope = words(requested);
  const fromGrant = words(claimScope);
  // What the platform put in the grant bounds what its agent may ask for.
  if (fromGrant.length > 0) {
    if (scope.some((word) => !fromGrant.includes(word))) {
      throw new WorkloadTokenError('invalid_scope', 'The requested scope is wider than the scope of the grant');
    }
    if (scope.length === 0) scope = fromGrant;
  }
  if (allowed.length > 0) {
    if (scope.some((word) => !allowed.includes(word))) {
      throw new WorkloadTokenError('invalid_scope', `This workspace does not grant that scope to this agent; allowed: ${allowed.join(' ')}`);
    }
    if (scope.length === 0) scope = [...allowed];
  }
  return scope.length > 0 ? [...new Set(scope)].join(' ') : undefined;
}

/**
 * The trust the grant is for: exactly one switched-on trust whose issuer, pins and subject list match. Every refusal
 * is `notAccepted` (one answer, the reason for the audit row): it runs before the signature is verified.
 */
function matchTrust(trusts: StoredWorkloadTrust[], claims: Record<string, unknown>, record?: WorkloadExchangeRecord): StoredWorkloadTrust {
  const issuer = claimString(claims, 'iss');
  const subject = claimString(claims, 'sub');
  if (!issuer || !subject) throw grantRefused('The grant must carry iss and sub');
  const ofIssuer = trusts.filter((t) => t.config.enabled && t.config.issuer === issuer);
  if (ofIssuer.length === 0) {
    throw notAccepted('This workspace does not trust grants of this issuer. A workspace administrator must add the issuer to an API token (Trusted workloads).');
  }
  if (record) record.issuerTrusted = true;
  const matching = ofIssuer.filter((t) =>
    (!t.config.tenant || claims.tenant === t.config.tenant)
    && (!t.config.audTenant || claims.aud_tenant === t.config.audTenant)
    && workloadSubjectAllowed(t.config.subjects, subject));
  if (matching.length === 0) {
    throw notAccepted('The issuer is trusted, but not for this agent (its subject, tenant or aud_tenant is not the one configured). A workspace administrator must allow it.');
  }
  if (matching.length > 1) {
    throw notAccepted('This agent matches the workload identity of several API tokens. A workspace administrator must narrow them (subjects, tenant or aud_tenant) so exactly one applies.');
  }
  return matching[0]!;
}

/**
 * Exchange a workload authorization grant for an access token of workspace `tenantId`. Throws `WorkloadTokenError`;
 * `record` is filled as far as the request got, for the audit row.
 */
export async function exchangeWorkloadGrant(input: {
  tenantId: string;
  tenantDbName: string;
  params: WorkloadTokenRequest;
  deps: WorkloadExchangeDeps;
  record?: WorkloadExchangeRecord;
}): Promise<WorkloadTokenResponse> {
  const { tenantId, tenantDbName, params, deps } = input;
  const record = input.record ?? {};

  const grantType = singleParam(params.grant_type, 'grant_type', 200);
  if (!grantType) throw new WorkloadTokenError('invalid_request', 'The grant_type parameter is missing');
  if (grantType !== JWT_BEARER_GRANT_TYPE) {
    throw new WorkloadTokenError('unsupported_grant_type', `This server accepts workload authorization grants only (grant_type=${JWT_BEARER_GRANT_TYPE})`);
  }
  const assertion = singleParam(params.assertion, 'assertion', MAX_GRANT_LENGTH);
  if (!assertion) throw new WorkloadTokenError('invalid_request', 'The assertion parameter is missing');
  const resource = singleParam(params.resource, 'resource', MAX_RESOURCE_LENGTH);
  const requestedScope = singleParam(params.scope, 'scope', MAX_SCOPE_PARAM_LENGTH);

  // 1. Only a workload authorization grant: its issuer uses this type for nothing else.
  let header: ReturnType<typeof decodeProtectedHeader>;
  let unverified: Record<string, unknown>;
  try {
    header = decodeProtectedHeader(assertion);
    unverified = decodeJwt(assertion) as Record<string, unknown>;
  } catch {
    throw grantRefused('The assertion is not a signed JWT');
  }
  if (typeof header.typ !== 'string' || header.typ.toLowerCase().replace(/^application\//, '') !== WAG_JWT_TYPE) {
    throw grantRefused(`The assertion is not a workload authorization grant (its typ header must be ${WAG_JWT_TYPE})`);
  }
  record.issuer = claimString(unverified, 'iss');
  record.subject = claimString(unverified, 'sub');

  // 2. The one trust it is for (unverified claims choose; the verified ones are checked again below).
  let trusts: StoredWorkloadTrust[];
  try {
    trusts = await listWorkloadTrusts(tenantDbName);
  } catch (error) {
    logger.error('Workload trusts could not be read', { tenantDbName, error });
    throw new WorkloadTokenError('temporarily_unavailable', 'Console could not read its workload identity settings. Try again shortly.', { retryAfterSeconds: 5 });
  }
  const trust = matchTrust(trusts, unverified, record);
  record.tokenId = trust.tokenId;
  // Counted only now: a request naming an issuer nobody here trusts never uses up the workspace's budget.
  deps.admit?.(trust.tokenId);

  // 3-4. Signature, audience, times - with this issuer's keys only.
  let claims: Record<string, unknown>;
  try {
    const verified = await verifyIdentityAssertion({
      token: assertion,
      trust: await assertionTrustOf(trust, tenantId),
      expectedType: WAG_JWT_TYPE,
      requiredClaims: ['jti'],
    });
    claims = verified.claims;
  } catch (error) {
    if (error instanceof WorkloadTokenError) throw error;
    if (error instanceof IdentityAssertionError) {
      if (error.code === 'untrusted_key') {
        throw notAccepted(`No key of the trusted issuer verifies this grant (${error.message}). The platform must sign with a key it publishes.`);
      }
      throw notAccepted(`The grant is not acceptable: ${error.message}`);
    }
    logger.warn('Unexpected error while verifying a workload grant', { error: error instanceof Error ? error.message : String(error) });
    throw notAccepted('The grant could not be verified');
  }
  if (Array.isArray(claims.aud) && claims.aud.length !== 1) {
    throw grantRefused('The grant must name this authorization server as its only audience');
  }
  const subject = claimString(claims, 'sub')!;
  const jti = claimString(claims, 'jti');
  if (!jti || jti.length > 256) throw grantRefused('The grant has no usable jti');
  // The verified claims must still choose the same trust.
  if (matchTrust(trusts, claims).tokenId !== trust.tokenId) throw grantRefused('The grant does not match the workload identity it was checked against');
  const nickname = claimString(claims, 'nickname')?.slice(0, 64);
  record.subject = subject;
  record.jti = jti;
  if (nickname) record.nickname = nickname;

  // 5. The API token the agent will act as.
  const apiToken = await deps.findApiToken(trust.tokenId, tenantId).catch((error: unknown) => {
    logger.error('The API token of a workload trust could not be read', { tenantId, error });
    throw new WorkloadTokenError('temporarily_unavailable', 'Console could not read the API token of this workload identity. Try again shortly.', { retryAfterSeconds: 5 });
  });
  if (!apiToken) throw grantRefused('The API token this workload identity is set on no longer exists. A workspace administrator must set it up again.');
  const tokenExpiresAt = apiToken.expiresAt ? new Date(apiToken.expiresAt).getTime() : undefined;
  if (tokenExpiresAt !== undefined && Number.isFinite(tokenExpiresAt) && tokenExpiresAt <= Date.now() + 5_000) {
    throw grantRefused('The API token this workload identity is set on has expired. A workspace administrator must renew it.');
  }
  if (apiToken.requireUserToken === true) {
    throw grantRefused('The API token this workload identity is set on only acts for people, and an agent acting as itself is not one.');
  }

  // 6-7. What the token is for.
  const audiencePath = audiencePathOf(resource, tenantId);
  const audience = `${appUrl()}${audiencePath}`;
  record.audience = audience;
  const scope = grantedScope(requestedScope, claimString(claims, 'scope'), trust.config.scopes);
  if (scope) record.scope = scope;

  // 8. Once.
  const exp = claims.exp as number;
  const nowSec = Math.floor(Date.now() / 1000);
  if (trust.config.requireSingleUse) await consumeGrant(tenantId, trust.config.issuer, jti, Math.max(1, exp - nowSec + trust.config.clockSkewSeconds));

  // The access token: never past the API token's own end.
  let lifetime = trust.config.accessTokenLifetimeSeconds;
  if (tokenExpiresAt !== undefined && Number.isFinite(tokenExpiresAt)) {
    lifetime = Math.min(lifetime, Math.floor((tokenExpiresAt - Date.now()) / 1000));
  }
  const accessToken = await mintAccessToken({
    tenantId,
    tokenId: trust.tokenId,
    issuer: trust.config.issuer,
    subject,
    audience,
    lifetimeSeconds: lifetime,
    trustRevision: workloadTrustRevision(trust.config),
    ...(scope ? { scope } : {}),
    ...(nickname ? { nickname } : {}),
  });
  return { access_token: accessToken, token_type: 'Bearer', expires_in: lifetime, ...(scope ? { scope } : {}) };
}

// ── the access token ─────────────────────────────────────────────────────

const signingKeys = new Map<string, Uint8Array>();

async function accessTokenKey(): Promise<Uint8Array> {
  const secret = getConfig().auth.jwtSecret;
  if (!secret) throw new Error('JWT_SECRET is not defined in environment variables');
  const hit = signingKeys.get(secret);
  if (hit) return hit;
  const encoder = new TextEncoder();
  const hmac = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const key = new Uint8Array(await crypto.subtle.sign('HMAC', hmac, encoder.encode('cognipeer/workload-access-token/v1')));
  signingKeys.clear();
  signingKeys.set(secret, key);
  return key;
}

async function mintAccessToken(input: {
  tenantId: string;
  tokenId: string;
  issuer: string;
  subject: string;
  audience: string;
  lifetimeSeconds: number;
  /** `workloadTrustRevision` of the trust: a later change to it ends the token. */
  trustRevision: string;
  scope?: string;
  nickname?: string;
}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    // RFC 9068 asks for a client_id: the workload has none, the trust stands for it.
    client_id: `workload:${input.tokenId}`,
    tenant_id: input.tenantId,
    api_token_id: input.tokenId,
    wag_iss: input.issuer,
    wag_trv: input.trustRevision,
    ...(input.scope ? { scope: input.scope } : {}),
    ...(input.nickname ? { nickname: input.nickname } : {}),
  })
    .setProtectedHeader({ alg: 'HS256', typ: ACCESS_TOKEN_TYPE, kid: WORKLOAD_ACCESS_TOKEN_KID })
    .setIssuer(workloadAuthorizationServerIssuer(input.tenantId))
    .setSubject(input.subject)
    .setAudience(input.audience)
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(now + input.lifetimeSeconds)
    .setJti(randomUUID())
    .sign(await accessTokenKey());
}

/** Whether a bearer value is (shaped like) an access token this server issued; never decides anything by itself. */
export function looksLikeWorkloadAccessToken(value: string): boolean {
  if (value.length > MAX_ACCESS_TOKEN_LENGTH || value.split('.').length !== 3 || !value.startsWith('eyJ')) return false;
  try {
    const header = decodeProtectedHeader(value);
    return header.kid === WORKLOAD_ACCESS_TOKEN_KID && header.typ === ACCESS_TOKEN_TYPE;
  } catch {
    return false;
  }
}

/** A verified access token of this server: who the agent is and which API token it acts as. */
export interface VerifiedWorkloadAccess {
  tenantId: string;
  tokenId: string;
  issuer: string;
  subject: string;
  audience: string;
  jti: string;
  expiresAt: number;
  /** The revision of the trust it was issued through (`workloadTrustRevision`). */
  trustRevision: string;
  scope?: string;
  nickname?: string;
}

export class WorkloadAccessTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkloadAccessTokenError';
  }
}

/**
 * Verify an access token for a request to `requestPath` (the client API path the route serves; a workspace-qualified
 * request passes the workspace it named as `tenantHint`). Checks the signature, the type, the times, the issuer of the
 * workspace it names and the audience. The trust behind it is checked by the caller once the workspace database is
 * known (`assertWorkloadTrustStillAllows`). Throws `WorkloadAccessTokenError` (the client API answers 401).
 */
export async function verifyWorkloadAccessToken(
  token: string,
  options: { requestPath?: string; tenantHint?: string } = {},
): Promise<VerifiedWorkloadAccess> {
  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(token, await accessTokenKey(), {
      algorithms: ['HS256'],
      typ: ACCESS_TOKEN_TYPE,
      requiredClaims: ['iss', 'sub', 'aud', 'exp', 'iat', 'jti'],
      clockTolerance: 5,
    }));
  } catch (error) {
    if (error instanceof joseErrors.JWTExpired) throw new WorkloadAccessTokenError('The access token has expired: exchange a new workload grant');
    throw new WorkloadAccessTokenError('Invalid access token');
  }
  const tenantId = claimString(payload, 'tenant_id');
  const tokenId = claimString(payload, 'api_token_id');
  const issuer = claimString(payload, 'wag_iss');
  const subject = claimString(payload, 'sub');
  const audience = claimString(payload, 'aud');
  const jti = claimString(payload, 'jti');
  const trustRevision = claimString(payload, 'wag_trv');
  if (!tenantId || !isWorkloadTenantId(tenantId) || !tokenId || !issuer || !subject || !audience || !jti || !trustRevision) {
    throw new WorkloadAccessTokenError('Invalid access token');
  }
  if (payload.iss !== workloadAuthorizationServerIssuer(tenantId)) throw new WorkloadAccessTokenError('Invalid access token');
  if (options.tenantHint !== undefined && options.tenantHint !== tenantId) {
    throw new WorkloadAccessTokenError('The access token belongs to another workspace than the one this URL names');
  }
  let audiencePath: string;
  try {
    const audienceUrl = new URL(audience);
    if (audienceUrl.origin !== new URL(appUrl()).origin) throw new Error('foreign');
    audiencePath = workloadAudiencePath(audienceUrl.pathname);
  } catch {
    throw new WorkloadAccessTokenError('Invalid access token');
  }
  // Without the request's path only a token for the whole client API can be honoured.
  const requestPath = options.requestPath;
  if (requestPath === undefined ? audiencePath !== CLIENT_API_PATH : !withinWorkloadAudience(audiencePath, requestPath)) {
    throw new WorkloadAccessTokenError('The access token was issued for another resource: exchange a grant with this URL as the resource');
  }
  // The scope it was granted narrows it too (an area of the client API, or one resource of it). Without the request's
  // path only a scope that restricts nothing can be honoured.
  const scope = claimString(payload, 'scope');
  if (!workloadScopeAllows(scope, requestPath === undefined ? CLIENT_API_PATH : workloadAudiencePath(requestPath))) {
    throw new WorkloadAccessTokenError('The access token\'s scope does not cover this API: exchange a grant whose scope does');
  }
  return {
    tenantId,
    tokenId,
    issuer,
    subject,
    audience,
    jti,
    trustRevision,
    expiresAt: Number(payload.exp),
    ...(claimString(payload, 'scope') ? { scope: claimString(payload, 'scope') } : {}),
    ...(claimString(payload, 'nickname') ? { nickname: claimString(payload, 'nickname') } : {}),
  };
}

/**
 * The trust an access token was issued through must still allow its agent, unchanged since: switched on, the same
 * revision (any edit - pins, keys, scopes, lifetimes - ends the tokens issued before it), the same issuer, the subject
 * still listed. Throws `WorkloadAccessTokenError` otherwise (and when the settings cannot be read: fail closed).
 */
export async function assertWorkloadTrustStillAllows(tenantDbName: string, access: VerifiedWorkloadAccess): Promise<void> {
  let trusts: StoredWorkloadTrust[];
  try {
    trusts = await listWorkloadTrusts(tenantDbName);
  } catch (error) {
    logger.warn('Workload trusts could not be read for an access token', { tenantDbName, error });
    throw new WorkloadAccessTokenError('The workload identity settings could not be read. Try again shortly.');
  }
  const trust = trusts.find((entry) => entry.tokenId === access.tokenId);
  if (!trust || !trust.config.enabled || trust.config.issuer !== access.issuer || !workloadSubjectAllowed(trust.config.subjects, access.subject)) {
    throw new WorkloadAccessTokenError('The workload identity this access token was issued through is no longer allowed');
  }
  if (workloadTrustRevision(trust.config) !== access.trustRevision) {
    throw new WorkloadAccessTokenError('The workload identity this access token was issued through has changed since: exchange a new workload grant');
  }
}

/** The token endpoint's form body, as a plain object (a repeated parameter becomes an array, which is refused). */
export function parseTokenRequestBody(body: unknown): WorkloadTokenRequest {
  if (typeof body === 'string') {
    const params = new URLSearchParams(body);
    const out: Record<string, unknown> = {};
    for (const key of new Set(params.keys())) {
      const values = params.getAll(key);
      out[key] = values.length === 1 ? values[0] : values;
    }
    return out;
  }
  return isRecord(body) ? body : {};
}
