/**
 * Directory attribute-sync seam — COMMUNITY (open-source) edition.
 *
 * A directory connection (LDAP, single sign-on) can be set to fill a person's department and cost centre
 * from the directory at every sign-in. While it does, that attribute of such an account is the directory's:
 * the people screens show it as "Managed by your directory" and the server refuses to change it by hand
 * (409 `directory_managed`). An attribute the connection does not map stays editable, even on a directory account.
 *
 * The community core has to know WHICH attributes of WHICH accounts that applies to without reading the
 * connection settings (they belong to the enterprise overlay). This leaf module is the whole contract:
 *
 *   - Nothing is registered in the community edition: no attribute is directory-managed and every one stays editable.
 *   - The overlay calls `registerDirectoryAttributeSyncResolver(...)` once at load, from its own `registry.ts`. This is
 *     a separate community file (NOT replaced by the overlay), so the `registry.ts` seam shape and
 *     SEAM_CONTRACT_VERSION do not change because of it.
 *   - The resolver answers for ONE workspace (the tenant is passed in) and returns, per sign-in provider (spelled like
 *     `IUser.authProvider`: `ldap`, `oidc`), the attributes its sign-in really fills right now: the connection is
 *     usable and licensed, and maps that attribute. It reads the live settings, so removing a mapping makes the
 *     attribute editable again at once, with no per-account flag left behind to go stale.
 *
 * Leaf module on purpose: no imports besides the logger, so the overlay registry can import it at load time without
 * creating a cycle.
 */
import { createLogger } from '@/lib/core/logger';

const logger = createLogger('iam:directory-attribute-sync-seam');

export type DirectoryAttributeField = 'department' | 'costCenter';

export interface DirectoryAttributeSyncTenant {
  tenantDbName: string;
  tenantId: string;
}

/** Sign-in provider (`IUser.authProvider` value) to the attributes its sign-in sets. */
export type DirectoryAttributeSyncResolver = (
  tenant: DirectoryAttributeSyncTenant,
) => Promise<Readonly<Record<string, readonly DirectoryAttributeField[]>>>;

let resolver: DirectoryAttributeSyncResolver | null = null;

/** The overlay registers its resolver once at load; `null` clears it (tests). A later registration replaces the earlier one. */
export function registerDirectoryAttributeSyncResolver(fn: DirectoryAttributeSyncResolver | null): void {
  resolver = fn;
}

/** True when this build has directory connections that can map attributes (the overlay registered its resolver). */
export function hasDirectoryAttributeSyncResolver(): boolean {
  return resolver !== null;
}

/**
 * The attributes each sign-in provider fills in this workspace right now. Empty when this build has none, or when no
 * connection maps any. `null` when the resolver failed (logged): which attributes the directory fills is then unknown,
 * which is not the same as "none" (the caller decides what may still be changed by hand).
 */
export async function resolveDirectoryAttributeSync(
  tenant: DirectoryAttributeSyncTenant,
): Promise<ReadonlyMap<string, ReadonlySet<DirectoryAttributeField>> | null> {
  const result = new Map<string, ReadonlySet<DirectoryAttributeField>>();
  if (!resolver) return result;
  try {
    const answer = (await resolver(tenant)) ?? {};
    for (const [provider, fields] of Object.entries(answer)) {
      if (fields.length > 0) result.set(provider, new Set(fields));
    }
  } catch (error) {
    logger.warn('The directory attribute-sync resolver failed', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
  return result;
}
