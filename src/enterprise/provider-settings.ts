/**
 * Derived provider settings seam — COMMUNITY (open-source) edition.
 *
 * A provider record can leave a runtime setting unset that the module which created the record can still answer at
 * call time: for example an OpenAI-compatible provider published for the platform's own deployment before the
 * provider had a `serverType` setting, whose server is known from the deployment. The registered resolver is asked
 * through `deriveProviderSettings` (services/providers/derivedProviderSettings.ts) by `buildModelRuntime`, which lays
 * what it returns UNDER the stored settings (a value the record holds always wins), and by the Model Hub's provider
 * list, which shows it as derived. Nothing is written back.
 *
 * Nothing is registered in the community edition: the stored settings are used as they are.
 *
 * Leaf module on purpose: only types are imported, so the overlay registry can import it at load time without
 * creating a cycle, and it is a separate community file (NOT replaced by the overlay), so the `registry.ts` seam
 * shape and SEAM_CONTRACT_VERSION do not change because of it. Never read a registered value at module scope:
 * resolve it at call time.
 */
import type { IProviderRecord } from '@/lib/database';

/** What a resolver reads of a provider: a stored record or the view a provider list holds. */
export type ProviderSettingsSubject = Pick<IProviderRecord, 'key' | 'driver' | 'settings' | 'metadata'>;

/** Settings derived for a provider, and who derived them (shown next to a derived value, e.g. `device-center`). */
export interface DerivedProviderSettings {
  settings: Record<string, unknown>;
  source: string;
  /**
   * Settings left underived because the sources they come from disagree, with the values found: e.g. a pool whose
   * members run on servers that need different requests. The call uses the stored value; the form says so.
   */
  conflicts?: Record<string, string[]>;
}

/**
 * Settings to lay under the record's own, or undefined for none. Called on every model call of a provider and for
 * every row of a provider list, so it answers a record it has nothing for without any I/O, and caches what it looks
 * up.
 */
export type ProviderSettingsResolver = (input: {
  tenantDbName: string;
  tenantId: string;
  record: ProviderSettingsSubject;
}) => Promise<DerivedProviderSettings | undefined>;

let resolver: ProviderSettingsResolver | null = null;

export function registerProviderSettingsResolver(fn: ProviderSettingsResolver): void {
  resolver = fn;
}

export function getProviderSettingsResolver(): ProviderSettingsResolver | null {
  return resolver;
}

/** Tests only: forget the registered resolver (the enterprise registry registers one when it loads). */
export function __resetProviderSettingsResolverForTests(): void {
  resolver = null;
}
