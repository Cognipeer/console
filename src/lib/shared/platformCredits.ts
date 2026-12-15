/**
 * What a platform model costs in credits, as its record says. A chat model has rates per 1K tokens (uncached input,
 * input read from the prompt cache, output) and a call minimum, or (under the per-call rule, for a model the token
 * rule does not price yet) credits per call; an embedding model has credits per 1M tokens; a speech-to-text model has
 * credits per minute of audio and a call minimum; a text-to-speech model has credits per 1K characters; an OCR model has
 * credits per page.
 * Shared by the API (which reads the record) and every screen that shows the price, so the wording is the same
 * everywhere. Pure: no imports.
 */
export interface PlatformModelCredits {
  inputPer1K?: number;
  cachedInputPer1K?: number;
  outputPer1K?: number;
  minimumPerCall?: number;
  /** Per-call rule: the base credits of one call (the gateway multiplies it by the prompt's size tier). */
  perCall?: number;
  perMillionTokens?: number;
  /** Speech to text: credits per minute of audio, billed by the second. */
  perMinute?: number;
  /** Text to speech: credits per 1K characters of text. */
  per1KCharacters?: number;
  /** OCR: credits per page read. */
  perPage?: number;
}

const FIELDS = ['inputPer1K', 'cachedInputPer1K', 'outputPer1K', 'minimumPerCall', 'perCall', 'perMillionTokens', 'perMinute', 'per1KCharacters', 'perPage'] as const;

/** The credit facts of a record's `metadata.credits`, or undefined when it has none. Only the known fields. */
export function readPlatformModelCredits(value: unknown): PlatformModelCredits | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const out: PlatformModelCredits = {};
  for (const field of FIELDS) {
    const n = record[field];
    // A cached-input rate of 0 is a real price (the cache is free); every other field must be positive.
    if (typeof n === 'number' && Number.isFinite(n) && (n > 0 || (n === 0 && field === 'cachedInputPer1K'))) out[field] = n;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

type Translate = (key: string, values?: Record<string, string | number>) => string;

const defaultFormat = (n: number): string => n.toLocaleString(undefined, { maximumFractionDigits: 4 });

/**
 * "1.25 credits / 1K input · 0.1 / 1K cached · 5 / 1K output · min 4 / call", or "2 credits / 1M tokens".
 * `t` reads the `modelCatalog` messages.
 */
export function platformCreditsText(
  credits: PlatformModelCredits | undefined,
  t: Translate,
  format: (n: number) => string = defaultFormat,
): string | undefined {
  if (!credits) return undefined;
  const parts: string[] = [];
  if (credits.inputPer1K !== undefined) {
    const key = credits.inputPer1K === 1 ? 'platform.creditsInputPer1KOne' : 'platform.creditsInputPer1K';
    parts.push(t(key, { count: format(credits.inputPer1K) }));
  }
  if (credits.cachedInputPer1K !== undefined) parts.push(t('platform.creditsCachedPer1K', { count: format(credits.cachedInputPer1K) }));
  if (credits.outputPer1K !== undefined) parts.push(t('platform.creditsOutputPer1K', { count: format(credits.outputPer1K) }));
  if (credits.perMinute !== undefined) {
    const key = credits.perMinute === 1 ? 'platform.creditsPerMinuteOne' : 'platform.creditsPerMinute';
    parts.push(t(key, { count: format(credits.perMinute) }));
  }
  if (credits.per1KCharacters !== undefined) {
    const key = credits.per1KCharacters === 1 ? 'platform.creditsPer1KCharactersOne' : 'platform.creditsPer1KCharacters';
    parts.push(t(key, { count: format(credits.per1KCharacters) }));
  }
  if (credits.perPage !== undefined) {
    const key = credits.perPage === 1 ? 'platform.creditsPerPageOne' : 'platform.creditsPerPage';
    parts.push(t(key, { count: format(credits.perPage) }));
  }
  if (credits.minimumPerCall !== undefined) parts.push(t('platform.creditsMinimum', { count: format(credits.minimumPerCall) }));
  if (credits.perCall !== undefined) {
    const key = credits.perCall === 1 ? 'platform.creditsPerCallOne' : 'platform.creditsPerCall';
    parts.push(t(key, { count: format(credits.perCall) }));
  }
  if (credits.perMillionTokens !== undefined) {
    const key = credits.perMillionTokens === 1 ? 'platform.creditsPerMillionOne' : 'platform.creditsPerMillion';
    parts.push(t(key, { count: format(credits.perMillionTokens) }));
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}
