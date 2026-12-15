/**
 * The per-model features of the model form (`metadata.capabilities.features`): where a model differs from its
 * provider's flags. Only an explicit value is stored; "Provider default" is the key's absence.
 */

import { MODEL_FEATURE_KEYS, type ModelFeatureKey, type ModelFeatures } from '@/lib/services/models/modelCapabilities';

const FEATURE_KEYS: readonly ModelFeatureKey[] = MODEL_FEATURE_KEYS;

/** The features a category's form shows: the keys under its prefix (`image.` for `image`). */
export function modelFeatureKeysFor(category: string): ModelFeatureKey[] {
  return FEATURE_KEYS.filter((key) => key.startsWith(`${category}.`));
}

/** The features stored on a model, keeping only well-formed values (the API would refuse the others on save). */
export function storedModelFeatures(metadata: Record<string, unknown> | undefined): ModelFeatures {
  const capabilities = metadata?.capabilities as { features?: unknown } | undefined;
  const stored = capabilities?.features;
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
  const features: ModelFeatures = {};
  for (const key of FEATURE_KEYS) {
    const entry = (stored as Record<string, unknown>)[key];
    if (typeof entry === 'boolean') {
      features[key] = entry;
    }
  }
  return features;
}

/** The features with one changed; `undefined` removes the key (back to the provider's default). */
export function withModelFeature(
  features: ModelFeatures,
  key: ModelFeatureKey,
  value: boolean | undefined,
): ModelFeatures {
  const next = { ...features };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
}

/** The i18n id of a feature key (`image.supports.edit` -> `image_supports_edit`): message paths split on dots. */
export const modelFeatureMessageId = (key: ModelFeatureKey) => key.replace(/\./g, '_');
