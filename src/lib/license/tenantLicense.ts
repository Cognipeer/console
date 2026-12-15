/**
 * The live license of a tenant, for code that runs outside a request.
 *
 * The API guard reads the license from the session, but an agent run can be
 * triggered by the client API, a schedule, A2A or the job queue — none of
 * which carry a dashboard session. This resolves the tenant's CURRENT license
 * from the main database, behind the same short-TTL cache the API guard uses
 * (the license admin endpoints invalidate it), so a downgrade takes effect on
 * the next run, not the next login.
 */

import { getDatabase } from '@/lib/database';
import { LicenseManager, type LicenseServiceClaim } from '@/lib/license/license-manager';
import {
  getCachedEnterpriseLicense,
  licenseCacheEpoch,
  liveLicenseFlight,
  setCachedEnterpriseLicense,
} from '@/lib/license/enterprise-license-cache';

export async function resolveLiveLicenseForTenant(
  tenantId: string,
): Promise<{ licenseType: string; licenseExpiresAt?: string; services?: LicenseServiceClaim }> {
  // A cache that cannot be read is a miss, not an answer: the database still knows the licence (the result stays
  // correct, and a cache outage does not switch every licensed module off).
  const cached = await getCachedEnterpriseLicense(tenantId).catch(() => undefined);
  if (cached) {
    return cached;
  }

  // One database read per tenant at a time, however many requests found the entry cold.
  return liveLicenseFlight.run(tenantId, async () => {
    const epoch = licenseCacheEpoch();
    const db = await getDatabase();
    const tenant = await db.findTenantById(tenantId);
    const effective = LicenseManager.getEffectiveLicenseForTenant(tenant);
    const resolved = {
      licenseExpiresAt: effective.expiresAt?.toISOString(),
      licenseType: effective.licenseType,
      ...(effective.services ? { services: effective.services } : {}),
    };
    // Not written back when a licence change was announced while this read ran: it may predate the change.
    if (epoch === licenseCacheEpoch()) {
      await setCachedEnterpriseLicense(tenantId, resolved).catch(() => undefined);
    }
    return resolved;
  });
}

/**
 * True when the tenant's license package includes `module` (a package module such as `portals` or `flows`, or any
 * other service): the license does not switch it off, nor a service it requires.
 *
 * The license alone decides (`isServiceLicensed`). The environment (`CONSOLE_DISABLED_SERVICES`,
 * `CONSOLE_ENABLED_SERVICES`) is not read: it can switch a licensed module off, which does not make this false, and
 * it never makes an unlicensed module licensed. Callers that serve the module also ask `assertServiceEnabled` /
 * `isServiceEnabled`.
 *
 * The license type does not decide it: a STARTER, PROFESSIONAL or ENTERPRISE license gets the modules its
 * `services.allow` names (see `licenseKeepsEveryPackageModule` for licenses issued without an allow list).
 */
export async function isTenantModuleLicensed(tenantId: string | null | undefined, module: string): Promise<boolean> {
  if (!tenantId) return false;
  try {
    // Loaded here: the availability module reads this one, so a static import would make a load-time cycle.
    const { isServiceLicensed } = await import('@/lib/services/availability/serviceAvailability');
    return await isServiceLicensed(tenantId, module);
  } catch {
    // Fail closed: an unreadable license never unlocks a module.
    return false;
  }
}
