/**
 * Enterprise DB provider mixins — COMMUNITY edition: there are none.
 *
 * The database providers import the mixin seam from this module rather than from registry.ts, so
 * that in the enterprise edition loading a provider does not load every enterprise plugin (see the
 * enterprise version of this file). The community registry has no runtime imports, so re-exporting
 * its no-op implementations here cannot form an import cycle.
 */
export { applyEnterpriseSqliteDbMixins, applyEnterpriseMongoDbMixins } from './registry';

import type { SqliteMigration } from '@/lib/database/sqlite/migrations';

/** Community: no enterprise tables or columns, so no extra SQLite migrations. */
export const enterpriseSqliteMainMigrations: SqliteMigration[] = [];
export const enterpriseSqliteTenantMigrations: SqliteMigration[] = [];
