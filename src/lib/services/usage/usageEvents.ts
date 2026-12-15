/**
 * Usage events — THE single entry point for per-service usage accounting.
 *
 * Every service that logs usage calls `recordUsageEvent(...)` which:
 *   1. resolves the shared attribution envelope (userId / apiTokenId /
 *      actorType / requestId / projectId) from the request context
 *      (AsyncLocalStorage) — services never thread identity by hand,
 *   2. feeds the additive counters into the in-memory rollup buffer that is
 *      periodically flushed into the cross-service `usage_daily` table,
 *   3. returns the attribution so the caller can stamp it onto its own raw
 *      log row.
 *
 * Raw detail logs stay in each service's own collection; `usage_daily` is the
 * primary source for usage/spend reports.
 */

import { getRequestContext, type RequestVia } from '@/lib/core/requestContext';
import type {
  IUsageAttributionFields,
  ModelUsageStatus,
  UsageActorType,
  UsageSource,
} from '@/lib/database';
import { runWithTenantScope } from '@/lib/database';
import { isPersonId } from '@/lib/iam/consoleIdentity';
import { getRoutingCaller, type RoutingCallerContext } from '@/lib/services/models/routingCallerContext';
import { bufferUsageIncrement } from './usageRollup';

export interface UsageAttribution extends IUsageAttributionFields {
  requestId?: string;
  projectId?: string;
  /**
   * Set when an application's API token acted for the person in `userId` (`apiTokenId` is the application's token). Not a column
   * of any log: a log that has a metadata field keeps it there as `via`; the others are already complete with the three
   * attribution columns.
   */
  via?: RequestVia;
}

/** Request origin derived from the actor: 1:1 mapping today, kept as its own
 *  rollup dimension so the mapping can diverge without a schema change. */
export function sourceForActor(actorType?: UsageActorType): UsageSource | undefined {
  switch (actorType) {
    case 'api_token':
      return 'api';
    case 'user':
      return 'dashboard';
    case 'system':
      return 'system';
    default:
      return undefined;
  }
}

/**
 * Canonical rollup key for a `metadata` bag: sorted entries, JSON-serialized,
 * so `{b:'2',a:'1'}` and `{a:'1',b:'2'}` collapse into the same dimension.
 * '' when absent/empty — matches the '' convention every other dimension uses.
 *
 * Must be JSON (not a delimited `key=value&...` string): metadata values are
 * arbitrary text, so an unescaped delimiter join lets two different objects
 * collide onto the same key — e.g. `{a:'1&b=2'}` and `{a:'1',b:'2'}` would
 * both join to `'a=1&b=2'`, silently merging unrelated rollup rows.
 * JSON.stringify's quote-escaping keeps the encoding collision-free.
 */
export function canonicalMetadataKey(metadata?: Record<string, string>): string {
  if (!metadata) return '';
  const entries = Object.entries(metadata).filter(([key]) => key.length > 0);
  if (entries.length === 0) return '';
  entries.sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries);
}

/**
 * Resolve the attribution envelope from the ambient request context, with
 * optional explicit overrides for call sites where the AsyncLocalStorage
 * scope is unavailable (queued jobs that captured a snapshot, runners).
 */
export function resolveUsageAttribution(
  overrides?: Partial<UsageAttribution>,
): UsageAttribution {
  const ctx = getRequestContext();
  return {
    userId: overrides?.userId ?? ctx?.userId,
    apiTokenId: overrides?.apiTokenId ?? ctx?.apiTokenId,
    actorType: overrides?.actorType ?? ctx?.actorType,
    requestId: overrides?.requestId ?? ctx?.requestId,
    projectId: overrides?.projectId ?? ctx?.projectId,
    via: overrides?.via ?? ctx?.via,
  };
}

export interface UsageEventInput {
  /** Tenant DB the event belongs to — required, rollup flush groups by it. */
  tenantDbName: string;
  tenantId: string;
  projectId?: string;
  /** Service slug: 'models' | 'websearch' | 'mcp' | 'tools' | 'rag' | ... */
  service: string;
  /** Service-local resource key: modelKey, searchKey, toolKey, ... */
  refKey?: string;
  /** Agent the usage belongs to (tracing agentName); rollup dimension. */
  agentKey?: string;
  /** Free-form caller-supplied attribution tags (tracing `metadata`, e.g.
   *  `{ complexity: 'complex' }`); rollup dimension via `metadataKey`. */
  metadata?: Record<string, string>;
  /** Overrides the actor-derived origin — e.g. 'tracing' for usage derived
   *  from observability ingests rather than gateway-served calls. */
  source?: UsageSource;
  /**
   * When the usage happened, if not now: the rollup counts the event on this
   * instant's UTC day. For a caller that records an event after the fact and
   * needs its day exactly (the AI App Gateway passes the instant its turn
   * finished, which its reports split on). An unparsable value falls back to now.
   */
  occurredAt?: string | Date;
  status?: ModelUsageStatus;
  latencyMs?: number;
  /** When `latencyMs` aggregates multiple calls (trace-derived usage), the
   *  number of calls it covers — weights the rollup's latency average. */
  latencySamples?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  /** Subset of `inputTokens` written to the provider's prompt cache. Threaded
   *  into the `usage_daily` rollup increment, mirroring `cachedInputTokens`. */
  cachedWriteTokens?: number;
  /** Subset of `outputTokens` (e.g. OpenAI `completion_tokens_details.reasoning_tokens`);
   *  never added into `totalTokens` or `costUsd`. Threaded straight into the
   *  `usage_daily` rollup increment, mirroring `cachedInputTokens`. */
  reasoningTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  /** Service-specific additive counters (pages, audioSeconds, results, ...). */
  units?: Record<string, number>;
  /** Explicit attribution for call sites outside the request ALS scope. */
  attribution?: Partial<UsageAttribution>;
}

/**
 * Record one usage event: resolve attribution + buffer the rollup increment.
 * Returns the resolved attribution so the caller spreads it onto its raw log
 * row (`{ ...attribution }` → userId/apiTokenId/actorType columns).
 *
 * Never throws — usage accounting must not break the serving path.
 */
export function recordUsageEvent(event: UsageEventInput): UsageAttribution {
  const attribution = resolveUsageAttribution(event.attribution);
  try {
    bufferUsageIncrement(event, attribution);
  } catch {
    // Rollup buffering is best-effort; raw logging still proceeds.
  }
  return {
    userId: attribution.userId,
    apiTokenId: attribution.apiTokenId,
    actorType: attribution.actorType,
    requestId: attribution.requestId,
    projectId: attribution.projectId,
    ...(attribution.via ? { via: attribution.via } : {}),
  };
}

// ── who a call is for (personal-device models) ─────────────────────────────

/** What `resolveCallerPerson` reads. A `ModelCallInput` fits it as is; a non-chat call passes `{ tenantDbName }`. */
export interface CallerPersonInput {
  tenantDbName?: string;
  tenantId?: string;
  context?: {
    attribution?: Partial<UsageAttribution>;
    callerContext?: RoutingCallerContext;
  };
}

export interface CallerPerson {
  /** The person the call is for. Absent when `reason` says why. */
  userId?: string;
  reason?: 'no-user' | 'trigger' | 'service-token';
}

const TOKEN_OWNER_TTL_MS = 60_000;
const TOKEN_OWNER_MAX = 500;

/** An API token's owner when the owner minted it (self-service), `null` when someone else did; briefly cached. */
const tokenOwners = new Map<string, { at: number; owner: string | null }>();

async function selfServiceTokenOwner(tenantDbName: string, tenantId: string, tokenId: string): Promise<string | null> {
  const cacheKey = `${tenantDbName}\u0000${tokenId}`;
  const hit = tokenOwners.get(cacheKey);
  if (hit && Date.now() - hit.at < TOKEN_OWNER_TTL_MS) return hit.owner;
  const token = await runWithTenantScope(tenantDbName, (db) => db.findApiTokenById(tokenId, tenantId));
  const userId = token?.userId ? String(token.userId) : '';
  // A token with no recorded minter predates the field: minted by its owner.
  const selfService = !!userId && (!token?.createdBy || String(token.createdBy) === userId);
  const owner = selfService ? userId : null;
  if (tokenOwners.size >= TOKEN_OWNER_MAX) tokenOwners.clear();
  tokenOwners.set(cacheKey, { at: Date.now(), owner });
  return owner;
}

/** Test only. */
export function clearCallerPersonCacheForTests(): void {
  tokenOwners.clear();
}

/** A user id written by a run that has no person behind it: triggers, schedules, evaluation, red team, flows. */
function isTriggerActor(userId: string | undefined): boolean {
  if (!userId) return false;
  return userId.startsWith('system:trigger') || userId.startsWith('system:schedule')
    || userId === 'evaluation' || userId === 'redteam' || userId.startsWith('flow:');
}

/**
 * The person a model call is made for: the one whose own device may answer a personal-device model.
 * - a delegated call (an application's token acting for a person, `via`) is that person's;
 * - a self-service API token (minted by its owner) is its owner's;
 * - a signed-in console / portal user is that user;
 * - any other API token is a service: reason `service-token`;
 * - triggers, schedules, evaluation, red-team and flow runs: reason `trigger`;
 * - otherwise reason `no-user`.
 * Reads the explicit attribution / caller context first, then the ambient request context.
 */
export async function resolveCallerPerson(input?: CallerPersonInput): Promise<CallerPerson> {
  const request = getRequestContext();
  const attribution = input?.context?.attribution;
  const caller = input?.context?.callerContext ?? getRoutingCaller();
  const userId = attribution?.userId ?? caller?.userId ?? request?.userId;
  const tokenId = attribution?.apiTokenId ?? caller?.apiTokenId ?? request?.apiTokenId;
  const actorType = attribution?.actorType ?? request?.actorType;
  const via = attribution?.via ?? request?.via;
  const channel = caller?.channel;

  if (isTriggerActor(userId) || channel === 'schedule') return { reason: 'trigger' };
  if (via?.kind === 'delegated') return isPersonId(userId) ? { userId: userId.trim() } : { reason: 'no-user' };
  if (tokenId || actorType === 'api_token') {
    const tenantDbName = input?.tenantDbName;
    const tenantId = input?.tenantId ?? request?.tenantId;
    if (!tokenId || !tenantDbName || !tenantId) return { reason: 'service-token' };
    try {
      const owner = await selfServiceTokenOwner(tenantDbName, tenantId, tokenId);
      return owner && isPersonId(owner) ? { userId: owner.trim() } : { reason: 'service-token' };
    } catch {
      return { reason: 'service-token' };
    }
  }
  if (isPersonId(userId)) return { userId: userId.trim() };
  return { reason: 'no-user' };
}
