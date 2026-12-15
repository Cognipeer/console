/**
 * Database providers seam — shared by both editions (one file, not replaced per edition).
 *
 * The community edition ships the SQLite and MongoDB providers (src/lib/database/index.ts). The enterprise edition
 * registers further providers here from src/enterprise/db-mixins.ts, the leaf module every provider loads, so the
 * registration is in place before getDatabase() runs. A separate leaf file: SEAM_CONTRACT_VERSION is unchanged.
 *
 * Leaf module on purpose: type imports only.
 */
import type { AppConfig } from '@/lib/core/config';
import type { DatabaseProvider } from '@/lib/database/provider.interface';

/** Creates and connects the provider for `DB_PROVIDER=<name>`. */
export type DatabaseProviderFactory = (cfg: AppConfig) => Promise<DatabaseProvider>;

const factories = new Map<string, DatabaseProviderFactory>();

export function registerDatabaseProvider(name: string, factory: DatabaseProviderFactory): void {
  factories.set(name, factory);
}

/** The registered factory for a provider name; undefined when this edition has none. */
export function getDatabaseProviderFactory(name: string): DatabaseProviderFactory | undefined {
  return factories.get(name);
}
