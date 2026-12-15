/**
 * The one place a provider's derived settings are read (`@/enterprise/provider-settings`): the model call
 * (`buildModelRuntime`) builds its runtime with them, and the Model Hub's provider list shows them, so the form says
 * what a call does.
 */

import { createLogger } from '@/lib/core/logger';
import {
  getProviderSettingsResolver,
  type DerivedProviderSettings,
  type ProviderSettingsSubject,
} from '@/enterprise/provider-settings';

const log = createLogger('provider-settings');

/** Unset as a provider form or a database leaves it: absent, null (Mongo stores undefined as null) or empty. */
function isUnset(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

/**
 * What the module that published the provider derives for the settings the record leaves unset, or undefined (no
 * resolver, as in the community edition; nothing derived; every derived key already stored). Keys the record holds
 * are dropped, so the stored value always wins. A resolver that fails yields undefined: the stored settings are used.
 */
export async function deriveProviderSettings(
  tenantDbName: string,
  tenantId: string,
  record: ProviderSettingsSubject,
): Promise<DerivedProviderSettings | undefined> {
  const resolver = getProviderSettingsResolver();
  if (!resolver) return undefined;
  try {
    const derived = await resolver({ tenantDbName, tenantId, record });
    if (!derived) return undefined;
    const stored = (record.settings ?? {}) as Record<string, unknown>;
    const missing = Object.entries(derived.settings).filter(([key, value]) => !isUnset(value) && isUnset(stored[key]));
    const conflicts = Object.entries(derived.conflicts ?? {}).filter(([key]) => isUnset(stored[key]));
    if (missing.length === 0 && conflicts.length === 0) return undefined;
    return {
      settings: Object.fromEntries(missing),
      source: derived.source,
      ...(conflicts.length > 0 ? { conflicts: Object.fromEntries(conflicts) } : {}),
    };
  } catch (error) {
    log.warn('Derived provider settings unavailable; using the stored settings', {
      providerKey: record.key,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/**
 * A provider list with `derivedSettings` on each row that has some: the values a model call of that provider is built
 * with, shown as derived (never written into `settings`). A platform provider is left as it is: its settings belong
 * to the deployment and are not shown to tenants.
 */
export async function withDerivedProviderSettings<T extends ProviderSettingsSubject & { platform?: boolean }>(
  tenantDbName: string,
  tenantId: string,
  providers: T[],
): Promise<Array<T & { derivedSettings?: DerivedProviderSettings }>> {
  if (!getProviderSettingsResolver()) return providers;
  return Promise.all(providers.map(async (provider) => {
    if (provider.platform) return provider;
    const derived = await deriveProviderSettings(tenantDbName, tenantId, provider);
    return derived ? { ...provider, derivedSettings: derived } : provider;
  }));
}
