/**
 * Platform service and licence module ids that were renamed. Signed licence claims and environment switches
 * written before a rename still carry the old id and cannot be re-issued, so the places that read them map them
 * through `canonicalServiceId` first, and so does the availability check (`serviceOffReason`).
 *
 * IAM is not renamed: Device Center's IAM service id is still 'gpu-fleet' (rbac.ts), because saved Cedar policies,
 * structured policy specs, role permissions and token scopes name it. Never map an IAM id through this table.
 */
const LEGACY_SERVICE_IDS: Readonly<Record<string, string>> = {
  'gpu-fleet': 'device-center',
};

/** The current id for `id` (unchanged when it was never renamed). */
export function canonicalServiceId<T extends string>(id: T): T | string {
  return Object.hasOwn(LEGACY_SERVICE_IDS, id) ? LEGACY_SERVICE_IDS[id] : id;
}

/** `ids` with renamed ids replaced by their current id, de-duplicated, order kept. */
export function canonicalServiceIds(ids: readonly string[]): string[] {
  return [...new Set(ids.map((id) => canonicalServiceId(id)))];
}
