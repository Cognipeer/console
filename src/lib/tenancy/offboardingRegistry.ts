/**
 * The main-database tables that hold a tenant's rows, for tenant offboarding (./offboarding.ts). A leaf module:
 * enterprise code registers its tables at load (src/modules/data-retention/services/enterprise.ts) without loading the
 * purge.
 */

/**
 * A main-database table keyed to a tenant by `field` (`id`: the row key, `_id` on MongoDB). `access` rows go in the
 * purge's access step; `billing` rows when the billing period after the deletion ends.
 */
export interface OffboardingMainTable {
  table: string;
  field: string;
  phase: 'access' | 'billing';
}

const mainTables: OffboardingMainTable[] = [
  { table: 'api_tokens', field: 'tenantId', phase: 'access' },
  { table: 'tenant_user_directory', field: 'tenantId', phase: 'access' },
  { table: 'plan_limit_events', field: 'tenantId', phase: 'access' },
  { table: 'plan_usage_peaks', field: 'tenantId', phase: 'access' },
  { table: 'plan_usage_monthly', field: 'tenantId', phase: 'billing' },
];

export function registerOffboardingMainTable(entry: OffboardingMainTable): void {
  if (!mainTables.some((t) => t.table === entry.table && t.field === entry.field)) mainTables.push(entry);
}

export function offboardingMainTables(): readonly OffboardingMainTable[] {
  return mainTables;
}
