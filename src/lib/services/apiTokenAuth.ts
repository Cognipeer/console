import { getDatabase, runWithTenantScope } from '@/lib/database';
import { createLogger } from '@/lib/core/logger';
import { getCache } from '@/lib/core/cache';
import { fireAndForget } from '@/lib/core/asyncTask';
import type { ITenant, IUser, IApiToken } from '@/lib/database';
import {
  isTenantSuspended,
  TENANT_SUSPENDED_CODE,
  TENANT_SUSPENDED_MESSAGE,
  TENANT_SUSPENDED_STATUS,
} from '@/enterprise/tenant-access';
import { LicenseManager } from '@/lib/license/license-manager';
import { hashApiToken } from '@/lib/services/apiTokens/tokenHashing';
import { hasIpRestriction, isIpAllowed, TOKEN_IP_NOT_ALLOWED } from '@/lib/services/apiTokens/ipAllowlist';
import { isUserDisabled } from '@/lib/services/users/userAuthState';
import { canTokenOwnerAccessProject } from '@/lib/services/projects/projectAccess';
import {
  WorkloadAccessTokenError,
  assertWorkloadTrustStillAllows,
  looksLikeWorkloadAccessToken,
  verifyWorkloadAccessToken,
  type VerifiedWorkloadAccess,
} from '@/lib/iam/workloadAuthorizationServer';

const logger = createLogger('api-token-auth');
import { ensureDefaultProject } from '@/lib/services/projects/projectService';

/** Who was refused, when a refusal is worth auditing. Never serialized into a response. */
export interface ApiTokenDenialContext {
  tenantId: string;
  tenantDbName: string;
  tokenId?: string;
  userId?: string;
  projectId?: string;
  clientIp?: string;
}

export class ApiTokenAuthError extends Error {
  status: number;
  /** Machine-readable reason for refusals that have one (`ip_not_allowed`); plain 401s carry none. */
  code?: string;
  denial?: ApiTokenDenialContext;

  constructor(message: string, status = 401, code?: string, denial?: ApiTokenDenialContext) {
    super(message);
    this.name = 'ApiTokenAuthError';
    this.status = status;
    this.code = code;
    this.denial = denial;
  }
}

export interface ApiTokenAuthOptions {
  /**
   * The caller's address as the server resolved it (Fastify's `request.ip`,
   * which honours `TRUSTED_PROXIES`). Required for a token that carries an IP
   * allowlist: without it such a token is refused, never waved through.
   */
  clientIp?: string | null;
  /**
   * The client API path the request is for (after the workspace-qualified rewrite). A workload access token is only
   * good for the resource it was issued for: without the path, only one issued for the whole client API is accepted.
   */
  requestPath?: string;
  /** The workspace a workspace-qualified URL named (`/api/t/<tenantId>/...`): a token of any other one is refused. */
  tenantHint?: string;
}

/**
 * A call that acts FOR a person (the application sent a signed statement about them in `X-Cognipeer-User-Token`, see
 * lib/iam/delegationGate.ts). `active`: `user` and `tokenRecord.userId` of the context are that person, `tokenRecord._id`
 * and the scope stay the application's token. `refused`: the statement was not accepted - the call is answered with an
 * error and attributed to the application token alone, never to the token's owner.
 */
export type ApiTokenDelegation =
  | {
    state: 'active';
    issuer: string;
    subject: string;
    kind: 'person' | 'external';
    /** The account the token belongs to: whom the call would have been without the user token. */
    appOwnerId: string;
    created: boolean;
  }
  | { state: 'refused'; code: string; issuer?: string; subject?: string };

/**
 * A call made by an agent of a trusted platform with an access token Console issued for its workload authorization
 * grant (lib/iam/workloadAuthorizationServer.ts). The call is the API token's (`tokenRecord`): this says which agent
 * made it, for the audit trail.
 */
export interface ApiTokenWorkload {
  /** The platform that signed the grant (its `iss`). */
  issuer: string;
  /** The agent (`sub` of the grant). */
  subject: string;
  /** The display name the platform gave the agent; never used to decide anything. */
  nickname?: string;
  scope?: string;
  /** The access token's own id. */
  jti: string;
}

export interface ApiTokenContext {
  token: string;
  tokenRecord: IApiToken;
  tenant: ITenant;
  tenantId: string;
  tenantSlug: string;
  tenantDbName: string;
  projectId: string;
  user: IUser | null;
  /** Set when the call acts for a person (see {@link ApiTokenDelegation}). */
  delegation?: ApiTokenDelegation;
  /** Set when an agent made the call with a workload access token (see {@link ApiTokenWorkload}). */
  workload?: ApiTokenWorkload;
}

export interface ApiTokenRequestLike {
  headers: {
    get(name: string): string | null;
  };
  /** The caller's address (Fastify's `request.ip`); needed to honour a token's IP allowlist. */
  ip?: string | null;
}

/**
 * The auth-cache key for a given token hash. Exported so the token-delete
 * path can invalidate the exact same entry `requireApiTokenFromHeader`
 * writes — without this, a deleted token stayed valid on every replica for
 * up to the cache's own TTL after the delete succeeded.
 */
export function apiAuthCacheKey(tokenHash: string): string {
  return `api-auth:${tokenHash.substring(0, 16)}`;
}

/**
 * Evict the auth-cache entry of one token (by its stored hash) so a delete or
 * owner disable takes effect immediately on every replica instead of after the
 * cache TTL. Best effort: the token row is the source of truth and the entry
 * expires on its own TTL if the cache is unreachable, so this never throws.
 */
export async function invalidateApiTokenAuthCache(tokenHash: string | undefined): Promise<void> {
  if (!tokenHash) return;
  try {
    const cache = await getCache();
    await cache.del(apiAuthCacheKey(tokenHash));
  } catch (error) {
    logger.warn('Failed to invalidate api-auth cache', { error });
  }
}

/**
 * The owner of a token must be able to work in the project the token is bound
 * to, by the same rule the dashboard applies (see `projectAccess`). Like the
 * owner record, access is resolved against live data on every request and never
 * cached with the token, so a membership change applies on the very next call
 * on every replica. Fails closed: an unreadable answer means no access.
 */
async function assertOwnerProjectAccess(
  tenantDbName: string,
  owner: IUser,
  projectId: string,
): Promise<void> {
  let allowed: boolean;
  try {
    allowed = await runWithTenantScope(tenantDbName, (d) => canTokenOwnerAccessProject(d, owner, projectId));
  } catch (error) {
    logger.warn('Unable to verify project access for API token', { error });
    throw new ApiTokenAuthError('Unable to verify API token project access', 503);
  }
  if (!allowed) {
    throw new ApiTokenAuthError('API token owner has no access to the token project', 403);
  }
}

export async function requireApiTokenFromHeader(
  authHeader: string | null | undefined,
  options: ApiTokenAuthOptions = {},
): Promise<ApiTokenContext> {
  const normalizedHeader = authHeader ?? null;

  if (!normalizedHeader || !normalizedHeader.toLowerCase().startsWith('bearer ')) {
    throw new ApiTokenAuthError('Missing or invalid authorization header');
  }

  const token = normalizedHeader.slice('bearer '.length).trim();

  if (!token) {
    throw new ApiTokenAuthError('Missing API token');
  }

  // An agent's access token from a workload authorization grant: the call is the API token the grant's trust is set on.
  if (looksLikeWorkloadAccessToken(token)) return requireWorkloadAccessToken(token, options);

  const db = await getDatabase();

  // Cache tokenRecord + tenant to avoid 2 DB lookups per request
  const tokenHash = hashApiToken(token);
  const cacheKey = apiAuthCacheKey(tokenHash);

  interface CachedAuth { tokenRecord: IApiToken; tenant: ITenant }
  let cached: CachedAuth | undefined;
  try {
    const cache = await getCache();
    cached = await cache.get<CachedAuth>(cacheKey);
  } catch { /* cache miss — continue to DB */ }

  let tokenRecord: IApiToken | null;
  let tenant: ITenant | null;

  if (cached) {
    tokenRecord = cached.tokenRecord;
    tenant = cached.tenant;
  } else {
    tokenRecord = await db.findApiTokenByHash(tokenHash);
    if (!tokenRecord) {
      throw new ApiTokenAuthError('Invalid API token');
    }

    tenant = await db.findTenantById(tokenRecord.tenantId);
    if (!tenant) {
      throw new ApiTokenAuthError('Tenant not found for token', 404);
    }

    try {
      const cache = await getCache();
      await cache.set(cacheKey, { tokenRecord, tenant }, 60);
    } catch { /* best-effort cache write */ }
  }

  // A workspace-qualified URL names one workspace: a token of another one does not authenticate there.
  if (options.tenantHint !== undefined && String(tokenRecord.tenantId) !== options.tenantHint) {
    throw new ApiTokenAuthError('Invalid API token');
  }

  return completeApiTokenContext({ token, tokenRecord, tenant, options, lastUsedHash: tokenHash });
}

/** Where the auth cache entry of an API token is, by its id (its hash is only known once the record is read). */
const workloadTokenHashes = new Map<string, string>();
const MAX_WORKLOAD_TOKEN_HASHES = 10_000;

/**
 * The API token (and its tenant) behind a workload access token: from the same auth cache a token sent itself uses -
 * keyed by its hash, so revoking or editing the token (`invalidateApiTokenAuthCache`) drops it for both - else from
 * the database.
 */
async function workloadTokenRecordOf(access: VerifiedWorkloadAccess): Promise<{ tokenRecord: IApiToken; tenant: ITenant }> {
  const idKey = `${access.tenantId}:${access.tokenId}`;
  const knownHash = workloadTokenHashes.get(idKey);
  if (knownHash) {
    try {
      const cached = await (await getCache()).get<{ tokenRecord: IApiToken; tenant: ITenant }>(apiAuthCacheKey(knownHash));
      if (cached && String(cached.tokenRecord._id) === access.tokenId && String(cached.tokenRecord.tenantId) === access.tenantId) {
        return cached;
      }
    } catch { /* cache miss — continue to DB */ }
  }
  const db = await getDatabase();
  const tokenRecord = await db.findApiTokenById(access.tokenId, access.tenantId);
  if (!tokenRecord) throw new ApiTokenAuthError('The API token behind this access token no longer exists');
  const tenant = await db.findTenantById(tokenRecord.tenantId);
  if (!tenant) throw new ApiTokenAuthError('Tenant not found for token', 404);
  if (tokenRecord.tokenHash) {
    if (workloadTokenHashes.size >= MAX_WORKLOAD_TOKEN_HASHES && !workloadTokenHashes.has(idKey)) {
      const oldest = workloadTokenHashes.keys().next().value as string | undefined;
      if (oldest !== undefined) workloadTokenHashes.delete(oldest);
    }
    workloadTokenHashes.set(idKey, tokenRecord.tokenHash);
    try {
      await (await getCache()).set(apiAuthCacheKey(tokenRecord.tokenHash), { tokenRecord, tenant }, 60);
    } catch { /* best-effort cache write */ }
  }
  return { tokenRecord, tenant };
}

/**
 * An agent's call with an access token Console issued for its workload authorization grant: verified (signature, time,
 * workspace, audience), then the API token behind it is loaded and checked exactly like a token sent itself would be,
 * and the trust it was issued through must still allow the agent.
 */
async function requireWorkloadAccessToken(token: string, options: ApiTokenAuthOptions): Promise<ApiTokenContext> {
  let access: VerifiedWorkloadAccess;
  try {
    access = await verifyWorkloadAccessToken(token, {
      ...(options.requestPath !== undefined ? { requestPath: options.requestPath } : {}),
      ...(options.tenantHint !== undefined ? { tenantHint: options.tenantHint } : {}),
    });
  } catch (error) {
    if (error instanceof WorkloadAccessTokenError) throw new ApiTokenAuthError(error.message);
    throw error;
  }
  const { tokenRecord, tenant } = await workloadTokenRecordOf(access);
  try {
    await assertWorkloadTrustStillAllows(tenant.dbName, access);
  } catch (error) {
    if (error instanceof WorkloadAccessTokenError) throw new ApiTokenAuthError(error.message);
    throw error;
  }
  if (tokenRecord.requireUserToken === true) {
    throw new ApiTokenAuthError('This API token only acts for users and cannot be used by an agent', 403, 'user_token_required');
  }
  return completeApiTokenContext({
    token,
    tokenRecord,
    tenant,
    options,
    lastUsedHash: tokenRecord.tokenHash,
    workload: {
      issuer: access.issuer,
      subject: access.subject,
      jti: access.jti,
      ...(access.nickname ? { nickname: access.nickname } : {}),
      ...(access.scope ? { scope: access.scope } : {}),
    },
  });
}

/** What every credential that resolves to an API token goes through: the token's own rules, its owner and project. */
async function completeApiTokenContext(input: {
  token: string;
  tokenRecord: IApiToken;
  tenant: ITenant;
  options: ApiTokenAuthOptions;
  /** The stored hash the last-used stamp is written by (absent for a record without one). */
  lastUsedHash?: string;
  workload?: ApiTokenWorkload;
}): Promise<ApiTokenContext> {
  const { token, tokenRecord, tenant, options } = input;
  const db = await getDatabase();

  // A suspended tenant (hosted: the vendor switched it off): every token of it is refused. Checked on every request
  // against the process-local suspension set, so the auth cache never delays it.
  if (isTenantSuspended(String(tokenRecord.tenantId))) {
    throw new ApiTokenAuthError(TENANT_SUSPENDED_MESSAGE, TENANT_SUSPENDED_STATUS, TENANT_SUSPENDED_CODE);
  }

  // Reject expired tokens. Checked on every request (not cached on the token
  // record alone) so an expiry that elapses within the auth-cache window still
  // takes effect on the next call.
  if (tokenRecord.expiresAt) {
    const expiresAtMs = new Date(tokenRecord.expiresAt).getTime();
    if (Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now()) {
      throw new ApiTokenAuthError('API token has expired');
    }
  }

  // Network allowlist. Checked on EVERY request (the record may come from the
  // auth cache, which a token edit invalidates), before the permission gate,
  // and before anything with side effects (tenant binding, default-project
  // creation, the last-used stamp), so a refused call leaves no trace on the
  // token. A token without a list is unrestricted; one with a list and no
  // usable client address is refused.
  if (hasIpRestriction(tokenRecord.allowedIpRanges) && !isIpAllowed(options.clientIp, tokenRecord.allowedIpRanges)) {
    throw new ApiTokenAuthError(
      'API token is not allowed from this IP address',
      403,
      TOKEN_IP_NOT_ALLOWED,
      {
        tenantId: String(tokenRecord.tenantId),
        tenantDbName: tenant.dbName,
        tokenId: tokenRecord._id ? String(tokenRecord._id) : undefined,
        userId: tokenRecord.userId ? String(tokenRecord.userId) : undefined,
        projectId: tokenRecord.projectId ? String(tokenRecord.projectId) : undefined,
        clientIp: options.clientIp ?? undefined,
      },
    );
  }

  const effectiveLicense = LicenseManager.getEffectiveLicenseForTenant(tenant);
  const resolvedTenant: ITenant = {
    ...tenant,
    licenseType: effectiveLicense.licenseType,
  };

  // Kept on purpose: routes that authenticate through getApiTokenContextForRequest run
  // without a request-bound tenant scope and still reach the tenant database through
  // this binding. Remove it once those routes open their own scope.
  await db.switchToTenant(resolvedTenant.dbName);

  // Everything below reads the tenant database; this runs before the request-bound
  // tenant scope exists, so it opens its own (a process-global switch could be
  // overwritten by a concurrent request for another tenant).
  return runWithTenantScope(resolvedTenant.dbName, async (scopedDb) => {
    // The owner is loaded fresh on every request (never cached) so disabling or
    // deleting the account cuts off its tokens immediately. It is resolved
    // before anything with side effects (default-project creation, last-used
    // stamp) and fails closed: an unreadable, missing, or disabled owner means
    // no access.
    let user: IUser | null;
    try {
      user = await scopedDb.findUserById(tokenRecord.userId);
    } catch (error) {
      logger.warn('Unable to resolve user for API token', { error });
      throw new ApiTokenAuthError('Unable to verify API token owner', 503);
    }
    if (!user) {
      throw new ApiTokenAuthError('API token owner no longer exists', 401);
    }
    if (isUserDisabled(user)) {
      throw new ApiTokenAuthError('API token owner is disabled', 401);
    }
    // An external account (a person of a host application) holds no API tokens: a token that somehow names one
    // authenticates nobody.
    if (user.kind === 'external') {
      throw new ApiTokenAuthError('API token owner cannot hold API tokens', 401);
    }

    const defaultProject = await ensureDefaultProject(
      resolvedTenant.dbName,
      tokenRecord.tenantId,
      tokenRecord.userId,
    );
    const defaultProjectId = defaultProject._id ? String(defaultProject._id) : undefined;
    const projectId = tokenRecord.projectId || defaultProjectId;
    if (!projectId) {
      throw new ApiTokenAuthError('Token project context is missing', 400);
    }

    // A token without a project works in the default project, under the same rule.
    await assertOwnerProjectAccess(resolvedTenant.dbName, user, projectId);

    // Non-critical last-used timestamp update — fire and forget. Only for
    // requests that were accepted.
    const lastUsedHash = input.lastUsedHash;
    if (lastUsedHash) {
      fireAndForget('token-last-used', async () => {
        const bgDb = await getDatabase();
        await bgDb.updateTokenLastUsedByHash(lastUsedHash);
      });
    }

    return {
      token,
      tokenRecord,
      tenant: resolvedTenant,
      tenantId: tokenRecord.tenantId,
      tenantSlug: resolvedTenant.slug,
      tenantDbName: resolvedTenant.dbName,
      projectId,
      user,
      ...(input.workload ? { workload: input.workload } : {}),
    };
  });
}

export async function requireApiToken(
  request: ApiTokenRequestLike,
): Promise<ApiTokenContext> {
  return requireApiTokenFromHeader(request.headers.get('authorization'), { clientIp: request.ip });
}
