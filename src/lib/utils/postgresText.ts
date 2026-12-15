/**
 * Text as PostgreSQL stores it.
 *
 * A `text` value cannot hold U+0000 (NUL), and `jsonb` refuses its JSON escape `\u0000` (both SQLSTATE 22P05). A lone
 * UTF-16 surrogate (a string cut inside an emoji) reaches a `text` column as U+FFFD (the UTF-8 the driver sends), and
 * `jsonb` refuses it as an escape. SQLite and MongoDB store both. So everything written to PostgreSQL goes through
 * these: NUL is dropped and a lone surrogate becomes U+FFFD, in text and inside JSON (string values and keys, at any
 * depth). Stored JSON then reads back through `::jsonb` (the `sqlite_compat.json_*` functions), and a value compares
 * equal to what the database holds. The MongoDB → PostgreSQL copier drops NUL the same way.
 */

/** A string as a PostgreSQL text column keeps it. */
export function postgresText(value: string): string {
  return (value.includes('\u0000') ? value.replace(/\u0000/g, '') : value).toWellFormed();
}

/**
 * The value a `JSON.stringify` replacer returns so that the JSON text holds no NUL and no lone surrogate: strings as
 * `postgresText` makes them, and a plain object whose keys would change as a copy with those keys (a key that becomes
 * the same as another: the later one wins). `value` is what the replacer was given.
 */
export function postgresJsonValue(value: unknown): unknown {
  if (typeof value === 'string') return postgresText(value);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  let changed = false;
  for (const key of Object.keys(record)) {
    if (postgresText(key) !== key) {
      changed = true;
      break;
    }
  }
  if (!changed) return value;
  // Without a prototype, so that a `__proto__` key (JSON.parse makes it an own property) is set as one, not lost to
  // Object.prototype's `__proto__` setter.
  const out = Object.create(null) as Record<string, unknown>;
  for (const [key, child] of Object.entries(record)) out[postgresText(key)] = child;
  return out;
}

/** JSON text for PostgreSQL (a `jsonb` parameter, or JSON kept in a text column): `JSON.stringify` with postgresJsonValue. */
export function stringifyPostgresJson(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, converted: unknown) => postgresJsonValue(converted));
}
