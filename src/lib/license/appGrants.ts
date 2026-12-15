/**
 * App grants in a license: `services.allow` may name single apps as `apps.<app id>` (`apps.contract-review`), next to
 * the `apps` module itself. The `apps` module turns the Apps menu on; an app whose manifest says it is licensed is usable
 * only when the license also names its grant. A free app needs the module only.
 *
 * A grant is not a service: it switches nothing on or off by itself, and a build that does not know an app ignores its
 * grant (an older build ignores every `apps.*` id, as it ignores any id it does not know). `services.deny` may name a
 * grant too, and then wins.
 *
 * Community code (the format of the license claim); the Apps module that reads it is enterprise.
 */

import type { LicenseServiceClaim } from './license-manager';

/** The license module of the Apps menu (an opt-in module: on only when the license names it). */
export const APPS_MODULE = 'apps';

const GRANT_PREFIX = `${APPS_MODULE}.`;

/**
 * An app id: lowercase letters, digits and dashes, starting with a letter, 2 to 40 characters. The same shape the CRM
 * accepts for a module key, so `apps.<app id>` fits a license's allow list.
 */
export const APP_ID_PATTERN = /^[a-z][a-z0-9-]{1,39}$/;

export function isAppId(value: unknown): value is string {
  return typeof value === 'string' && APP_ID_PATTERN.test(value);
}

/** The license id that grants one app: `apps.<app id>`. */
export function appGrantId(appId: string): string {
  return `${GRANT_PREFIX}${appId}`;
}

/** Whether a license service id is an app grant (`apps.<app id>`), whatever the app. */
export function isAppGrantId(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith(GRANT_PREFIX) && isAppId(id.slice(GRANT_PREFIX.length));
}

/** The app ids a claim grants (allow, minus deny), sorted. */
export function grantedAppIds(claim: LicenseServiceClaim | null | undefined): string[] {
  const denied = new Set(claim?.deny ?? []);
  return [...new Set((claim?.allow ?? []).filter((id) => isAppGrantId(id) && !denied.has(id)))]
    .map((id) => id.slice(GRANT_PREFIX.length))
    .sort();
}

/** Whether the claim grants this app: its allow list names `apps.<app id>` and its deny list does not. */
export function claimGrantsApp(claim: LicenseServiceClaim | null | undefined, appId: string): boolean {
  if (!isAppId(appId)) return false;
  const id = appGrantId(appId);
  return Boolean(claim?.allow?.includes(id)) && !claim?.deny?.includes(id);
}
