/**
 * The shape of a Cognipeer API token, in one place.
 *
 * `createApiTokenSecret()` (tokenHashing.ts) issues `cpeer_` followed by 64 hex characters. The pattern here is a
 * little wider on purpose (historical or imported tokens, test fixtures) and still bounded. A shape is only a
 * pre-filter for code that has to pick a credential out of a request or hide one in a text: it never decides
 * anything, the hash lookup does.
 *
 * Pure: no imports, safe in any bundle.
 */

/** Every API token starts with this. */
export const API_TOKEN_PREFIX = 'cpeer_';

/** A whole value that looks like an API token. No flags: safe to share (no `lastIndex` state). */
export const API_TOKEN_SHAPE = /^cpeer_[A-Za-z0-9_-]{16,200}$/;

/** True when `value` is, as a whole (nothing around it, not trimmed here), shaped like an API token. */
export function isApiTokenShaped(value: unknown): value is string {
  return typeof value === 'string' && API_TOKEN_SHAPE.test(value);
}

/**
 * A fresh global pattern for finding token-shaped substrings inside a longer text (a log line, an error message).
 * Unbounded above, so an over-long run is hidden whole. A new object per call: a global pattern keeps state.
 */
export function createApiTokenScanPattern(): RegExp {
  return /cpeer_[A-Za-z0-9_-]{16,}/g;
}
