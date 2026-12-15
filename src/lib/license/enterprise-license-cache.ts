/**
 * Short-lived cache for a tenant's LIVE effective license, used by the
 * enterprise API access guard (see `plugin.ts`'s onRequest hook).
 *
 * Session JWTs embed the licenseType/licenseExpiresAt that was true at
 * login time and can live for days. Without this, a license downgrade or
 * removal would only take effect for the acting admin's own re-issued
 * cookie — every other already-logged-in user of the tenant would keep
 * enterprise access until their token naturally expires. Re-fetching the
 * tenant on every gated request would work but adds a DB round-trip to the
 * hot path, so the result is cached briefly and the cache entry is
 * invalidated by the license admin endpoints (`plugins/license.ts`)
 * immediately after a license change is persisted, so both upgrades and
 * downgrades take effect on the very next request instead of waiting out
 * the TTL.
 */
import { getCache } from '@/lib/core/cache';
import { SingleFlight } from '@/lib/core/singleFlight';
import type { LicenseServiceClaim, LicenseType } from './license-manager';

/**
 * How long a tenant's live license is served from the shared cache (Redis in SaaS, in-process otherwise). This is the
 * worst-case delay for a licence change to reach a replica that did not see the write when the cache is not shared
 * (memory provider); with Redis the write path deletes the key and every replica sees it at once (apart from the
 * 3 s in-process memo in `serviceAvailability`).
 */
const TTL_SECONDS = 30;

/**
 * One database load per tenant at a time (a cold or just-invalidated entry asked by many requests at once), and a
 * counter that every invalidation bumps: a load that started before an invalidation must not write its (possibly
 * pre-change) result back into the cache after it.
 */
export const liveLicenseFlight = new SingleFlight<{
  licenseType: string;
  licenseExpiresAt?: string;
  services?: LicenseServiceClaim;
}>();
let invalidationEpoch = 0;
export function licenseCacheEpoch(): number {
  return invalidationEpoch;
}

export interface CachedEnterpriseLicense {
  licenseType: LicenseType | string;
  expiresAt?: string;
  licenseExpiresAt?: string;
  services?: LicenseServiceClaim;
}

export function enterpriseLicenseCacheKey(tenantId: string): string {
  return `enterprise-license:${tenantId}`;
}

export async function getCachedEnterpriseLicense(
  tenantId: string,
): Promise<CachedEnterpriseLicense | undefined> {
  const cache = await getCache();
  return cache.get<CachedEnterpriseLicense>(enterpriseLicenseCacheKey(tenantId));
}

export async function setCachedEnterpriseLicense(
  tenantId: string,
  value: CachedEnterpriseLicense,
): Promise<void> {
  const cache = await getCache();
  await cache.set(enterpriseLicenseCacheKey(tenantId), value, TTL_SECONDS);
}

/**
 * Bust the cached live license for a tenant. Must be called right after any
 * write that changes a tenant's licenseType/licenseExpiresAt (license
 * apply/reset) so the change is visible on the next gated request instead
 * of only after the TTL expires.
 */
export async function invalidateEnterpriseLicenseCache(tenantId: string): Promise<void> {
  // Local state first (synchronous): a running load is not handed to later callers and may not write back.
  invalidationEpoch += 1;
  liveLicenseFlight.forget(tenantId);
  const cache = await getCache();
  await cache.del(enterpriseLicenseCacheKey(tenantId));
}
