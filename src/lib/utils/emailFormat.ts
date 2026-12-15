/**
 * Shared email format check for invites, member creation and imports.
 *
 * The length is bounded first (RFC 5321 allows 254 characters for an address; 320 is the
 * historical limit already used by the auth routes) and the pattern has no overlapping
 * quantifiers, so matching time is linear in the (bounded) input length.
 */
export const MAX_EMAIL_LENGTH = 320;

const EMAIL_FORMAT = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;

export function isValidEmailFormat(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_EMAIL_LENGTH && EMAIL_FORMAT.test(value);
}
