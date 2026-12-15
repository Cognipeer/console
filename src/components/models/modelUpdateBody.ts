/**
 * What the model edit form sends to `PUT /api/models/:id`, as pure functions.
 *
 * The form edits either the whole model ("Edit all settings") or one section of it (the "Edit" of a section on the
 * model page's Settings tab). A section sends only the fields it owns, so saving the reasoning default cannot write back
 * a price or a capability someone changed elsewhere in the meantime. The update API takes a partial body: an absent
 * field is unchanged, and inside `settings` a `null` removes the key (`mergeSettings`). Two fields are replaced as a
 * whole by the API, so a section that touches them sends the whole object, rebuilt from the record the form loaded:
 * `pricing` (with the unit prices of other categories, which the form does not show) and `capabilities`.
 */

import { inputModalitiesPayload, isMultimodalFor, shownInputModalities } from '@/components/models/inputModalities';
import { normalizePromptCaching } from '@/components/models/promptCachingForm';
import { reasoningFormFromSettings, reasoningSettingsPatch } from '@/components/models/reasoningForm';
import { numberSettingOrNull, parseRequestDefaults, toStringArray } from '@/components/models/requestParams';
import { piiPolicyKeyOf, piiProtectionPayload } from '@/components/pii/piiProtectionForm';
import {
  getDefaultModelOutputModalities,
  type ModelFeatures,
  type ModelInputModality,
} from '@/lib/services/models/modelCapabilities';
import { upstreamApiForUpdate } from '@/lib/services/models/upstreamApi';
import { UNIT_PRICE_KEYS, type UnitPriceKey } from '@/components/models/modelFormSections/UnitPriceFields';

export type ModelCategory = 'llm' | 'embedding' | 'rerank' | 'stt' | 'tts' | 'ocr' | 'image' | 'moderation' | 'decision';

/**
 * The sections the edit form can open on its own. Guardrail bindings are not one of them: `ModelGuardrailModal` edits
 * and saves them separately.
 */
export const MODEL_EDIT_SECTIONS = [
  'general',
  'provider',
  'capabilities',
  'pricing',
  'reasoning',
  'promptCaching',
  'upstreamApi',
  'requestParams',
  'semanticCache',
  'pii',
] as const;
export type ModelEditSection = (typeof MODEL_EDIT_SECTIONS)[number];

export function isModelEditSection(value: unknown): value is ModelEditSection {
  return typeof value === 'string' && (MODEL_EDIT_SECTIONS as readonly string[]).includes(value);
}

/** The values of the model edit form. */
export interface ModelFormValues {
  name: string;
  description?: string;
  key: string;
  providerKey: string;
  modelId: string;
  pricing: {
    currency: string;
    inputTokenPer1M: number;
    outputTokenPer1M: number;
    cachedTokenPer1M: number | '';
    cacheWriteTokenPer1M: number | '';
  } & Partial<Record<UnitPriceKey, number | ''>>;
  settings: Record<string, unknown>;
  isMultimodal: boolean;
  supportsToolCalls: boolean;
  contextWindow: number | '';
  maxOutputTokens: number | '';
  supportsReasoning: boolean;
  supportsStructuredOutputs: boolean;
  /**
   * Where this model differs from its provider's flags, as the form holds them: they start from the stored ones,
   * because the API replaces `capabilities` as a whole. A key's absence is "Provider default".
   */
  features?: ModelFeatures;
  semanticCacheEnabled: boolean;
  semanticCacheVectorProviderKey: string;
  semanticCacheVectorIndexKey: string;
  semanticCacheEmbeddingModelKey: string;
  semanticCacheSimilarityThreshold: number;
  semanticCacheTtlSeconds: number;
  /** The PII protection policy key; '' = off. */
  piiPolicyKey: string;
}

/** What the body needs besides the form values: the loaded record and the state the form keeps outside Mantine. */
export interface ModelUpdateContext {
  category: ModelCategory;
  /** The stored pricing: its other units are sent back unchanged, because the API replaces `pricing` as a whole. */
  storedPricing: Record<string, unknown>;
  /** The stored PII protection: the field is sent only when the choice changed. */
  storedPiiProtection: unknown;
  /** The provider's driver: what "the provider's default" prompt caching is. */
  driver?: string;
  /** The "Extra request body" editor's text (valid JSON or empty; the form checks it before building). */
  requestDefaultsText: string;
  /** The input types someone ticked; null = detected from the model id. */
  inputModalities: ModelInputModality[] | null;
  /** What the model id is known to accept. */
  inferredModalities: ModelInputModality[];
}

type Body = Record<string, unknown>;

/** The unit prices the form holds (its category's): a blank one is removed, the others are kept as stored. */
function unitPricesOf(values: ModelFormValues): Body {
  const out: Body = {};
  for (const key of UNIT_PRICE_KEYS) {
    const value = values.pricing[key];
    if (value === undefined) continue;
    out[key] = value === '' ? undefined : value;
  }
  return out;
}

function pricingOf(values: ModelFormValues, ctx: ModelUpdateContext): Body {
  return {
    ...ctx.storedPricing,
    ...unitPricesOf(values),
    currency: values.pricing.currency,
    inputTokenPer1M: values.pricing.inputTokenPer1M,
    outputTokenPer1M: values.pricing.outputTokenPer1M,
    // Blank cache prices are omitted (not sent as 0): billed at the input price.
    cachedTokenPer1M: values.pricing.cachedTokenPer1M === '' ? undefined : values.pricing.cachedTokenPer1M,
    cacheWriteTokenPer1M: values.pricing.cacheWriteTokenPer1M === '' ? undefined : values.pricing.cacheWriteTokenPer1M,
  };
}

function capabilitiesOf(values: ModelFormValues, ctx: ModelUpdateContext): Body {
  return {
    ...(values.contextWindow !== '' ? { contextWindow: values.contextWindow } : {}),
    ...(values.maxOutputTokens !== '' ? { maxOutputTokens: values.maxOutputTokens } : {}),
    // Only an explicit choice is stored. Writing the category default back here pinned every edited model to
    // "text only" whether or not it ever took images.
    ...inputModalitiesPayload(ctx.inputModalities),
    outputModalities: getDefaultModelOutputModalities(ctx.category),
    supportsReasoning: values.supportsReasoning,
    supportsStructuredOutputs: values.supportsStructuredOutputs,
    supportsToolCalls: values.supportsToolCalls,
    // Left out when empty: the API stores no `features` then.
    ...(values.features && Object.keys(values.features).length > 0 ? { features: values.features } : {}),
  };
}

function semanticCacheOf(values: ModelFormValues): Body {
  return {
    enabled: values.semanticCacheEnabled,
    vectorProviderKey: values.semanticCacheVectorProviderKey,
    vectorIndexKey: values.semanticCacheVectorIndexKey,
    embeddingModelKey: values.semanticCacheEmbeddingModelKey,
    similarityThreshold: values.semanticCacheSimilarityThreshold,
    ttlSeconds: values.semanticCacheTtlSeconds,
  };
}

/** `null` clears the key server-side, so an emptied editor removes the defaults instead of storing `{}`. */
function requestDefaultsOf(ctx: ModelUpdateContext): unknown {
  return ctx.requestDefaultsText.trim() ? parseRequestDefaults(ctx.requestDefaultsText) ?? null : null;
}

function unsupportedParamsOf(values: ModelFormValues): string[] | null {
  const params = toStringArray(values.settings.unsupportedParams);
  return params.length ? params : null;
}

/** "Not set" must stop sending anything: `null` removes the key. */
function reasoningOf(values: ModelFormValues): Body {
  return reasoningSettingsPatch(reasoningFormFromSettings(values.settings), null, values.settings);
}

/** Only a change from the provider's default is stored; `null` removes the key (back to the default). */
function promptCachingOf(values: ModelFormValues, ctx: ModelUpdateContext): unknown {
  return normalizePromptCaching(values.settings.promptCaching, ctx.driver, values.modelId) ?? null;
}

/**
 * Sent only when it changed (absent = unchanged): the API checks the key against the project's PII policies, so
 * echoing back a policy deleted since would refuse an unrelated edit.
 */
function piiOf(values: ModelFormValues, ctx: ModelUpdateContext): Body {
  return values.piiPolicyKey !== (piiPolicyKeyOf(ctx.storedPiiProtection) ?? '')
    ? { piiProtection: piiProtectionPayload(values.piiPolicyKey) }
    : {};
}

function isMultimodalOf(ctx: ModelUpdateContext): boolean {
  return isMultimodalFor(shownInputModalities(ctx.inputModalities, ctx.inferredModalities));
}

/**
 * The update body for one section, or for the whole form (`'all'`).
 *
 * No guardrail field of any kind: the bindings are written by their own overlay (which sends `guardrails`, and lets the
 * API derive the two deprecated columns from it); resending the legacy keys from here would either be a stale echo of
 * columns the API now owns, or, on a model whose bindings moved into the list, the exact write the API rejects.
 */
export function buildModelUpdate(
  section: ModelEditSection | 'all',
  values: ModelFormValues,
  ctx: ModelUpdateContext,
): Body {
  const isLlm = ctx.category === 'llm';
  switch (section) {
    case 'general':
      return { name: values.name, description: values.description, key: values.key };
    case 'provider':
      return { providerKey: values.providerKey || undefined, modelId: values.modelId };
    case 'capabilities':
      return {
        isMultimodal: isMultimodalOf(ctx),
        supportsToolCalls: values.supportsToolCalls,
        capabilities: capabilitiesOf(values, ctx),
        // A cleared "Default max tokens" is `null` too: the key is removed instead of being stored as ''.
        settings: { maxTokens: numberSettingOrNull(values.settings.maxTokens) },
      };
    case 'pricing':
      return { pricing: pricingOf(values, ctx) };
    case 'reasoning':
      return isLlm ? { settings: reasoningOf(values) } : {};
    case 'promptCaching':
      // The section can fill the cache prices from the catalog, and they are part of Pricing.
      return isLlm ? { pricing: pricingOf(values, ctx), settings: { promptCaching: promptCachingOf(values, ctx) } } : {};
    case 'upstreamApi':
      // Default sends `null`, which removes a saved choice; leaving the key out would keep it.
      return isLlm ? { settings: { upstreamApi: upstreamApiForUpdate(values.settings) } } : {};
    case 'requestParams':
      return {
        settings: {
          requestDefaults: requestDefaultsOf(ctx),
          unsupportedParams: unsupportedParamsOf(values),
          // Switches someone never touched stay absent (unchanged).
          autoDropUnsupportedParams: values.settings.autoDropUnsupportedParams,
          allowUnknownPassthrough: values.settings.allowUnknownPassthrough,
        },
      };
    case 'semanticCache':
      return { semanticCache: semanticCacheOf(values) };
    case 'pii':
      return piiOf(values, ctx);
    case 'all':
      return {
        name: values.name,
        description: values.description,
        key: values.key,
        providerKey: values.providerKey || undefined,
        modelId: values.modelId,
        pricing: pricingOf(values, ctx),
        settings: {
          ...values.settings,
          maxTokens: numberSettingOrNull(values.settings.maxTokens),
          requestDefaults: requestDefaultsOf(ctx),
          unsupportedParams: unsupportedParamsOf(values),
          ...(isLlm ? reasoningOf(values) : {}),
          ...(isLlm ? { upstreamApi: upstreamApiForUpdate(values.settings) } : {}),
          ...(isLlm ? { promptCaching: promptCachingOf(values, ctx) } : {}),
        },
        isMultimodal: isMultimodalOf(ctx),
        supportsToolCalls: values.supportsToolCalls,
        capabilities: capabilitiesOf(values, ctx),
        semanticCache: semanticCacheOf(values),
        ...piiOf(values, ctx),
      };
    default:
      return {};
  }
}

export interface FieldChange {
  /** Dotted path of the field in the update body, e.g. `settings.reasoning.effort`. */
  path: string;
  before: unknown;
  after: unknown;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * The fields that differ between two update bodies, leaf by leaf (arrays compare as a whole). A missing key and
 * `undefined` are the same thing, as they are to the API.
 */
export function changedFields(before: unknown, after: unknown, prefix = ''): FieldChange[] {
  if (isPlainObject(before) || isPlainObject(after)) {
    const left = isPlainObject(before) ? before : {};
    const right = isPlainObject(after) ? after : {};
    // A whole object appearing or disappearing is one change, not one per leaf.
    if (prefix && (!isPlainObject(before) || !isPlainObject(after))) {
      return JSON.stringify(before ?? null) === JSON.stringify(after ?? null) ? [] : [{ path: prefix, before, after }];
    }
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])];
    return keys.flatMap((key) => changedFields(left[key], right[key], prefix ? `${prefix}.${key}` : key));
  }
  const same = JSON.stringify(before ?? null) === JSON.stringify(after ?? null);
  return same ? [] : [{ path: prefix, before, after }];
}
