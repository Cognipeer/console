/**
 * `IUser.department` and `IUser.costCenter`: free-text allocation attributes of a person.
 *
 * One shape on every provider, one place that decides what is a usable value:
 *   - SQLite and PostgreSQL keep them in the account's identity document (the users table has no column for them; see
 *     `sqlite/userIdentity.ts`), so no migration is needed;
 *   - MongoDB keeps them as plain fields of the user document and clears them with `$unset`.
 * A field that is not set is `undefined` on every provider, never `null` or an empty string.
 */

export const MAX_USER_ATTRIBUTE_LENGTH = 120;

/** The two attributes, by the name they have on `IUser`. */
export const USER_ATTRIBUTE_FIELDS = ['department', 'costCenter'] as const;
export type UserAttributeField = (typeof USER_ATTRIBUTE_FIELDS)[number];

/** A trimmed non-empty string within bounds, or undefined (not set). Longer values are not cut here: callers validate or truncate. */
export function normalizeUserAttribute(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_USER_ATTRIBUTE_LENGTH) return undefined;
  return trimmed;
}
