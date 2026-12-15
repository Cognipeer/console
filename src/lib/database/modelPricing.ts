import type { IModelPricing } from './provider.interface';

const PRICING_NUMBER_KEYS = [
  'inputTokenPer1M',
  'outputTokenPer1M',
  'cachedTokenPer1M',
  'cacheWriteTokenPer1M',
  'inputSecondPer1K',
  'outputSecondPer1K',
  'inputCharacterPer1M',
  'pagePer1K',
  'imagePer1K',
  'imageInputTokenPer1M',
  'imageOutputTokenPer1M',
] as const;

/**
 * Pricing as stored: every `IModelPricing` price that is a finite number >= 0
 * is kept as entered; blank/undefined/null/NaN/negative keys are dropped, and
 * the currency defaults to USD. Mongo has no `ignoreUndefined`, so an explicit
 * `undefined` would be stored as `null`, and a `?? 0` would turn "not entered"
 * into a real 0 price.
 */
export function sanitizePricing(pricing: IModelPricing): IModelPricing {
  const source = pricing as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { currency: pricing.currency || 'USD' };
  for (const key of PRICING_NUMBER_KEYS) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      out[key] = value;
    }
  }
  return out as unknown as IModelPricing;
}
