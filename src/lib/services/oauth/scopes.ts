/** OAuth scopes: the tokens an app allows, what an owner was granted, and what a use asks for. */

export const MAX_SCOPES = 100;
/** RFC 6749 3.3 scope-token: printable ASCII except space, `"` and `\`. */
const SCOPE = /^[\x21\x23-\x5B\x5D-\x7E]{1,300}$/;

/** A clean, de-duplicated scope list (from a list or a space/comma separated string), or null when it is not one. */
export function cleanScopes(value: unknown): string[] | null {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,]+/) : null;
  if (!list) return null;
  const scopes: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') return null;
    const scope = item.trim();
    if (!scope) continue;
    if (!SCOPE.test(scope)) return null;
    if (!scopes.includes(scope)) scopes.push(scope);
  }
  return scopes.length > MAX_SCOPES ? null : scopes;
}

/** Whether an app whose ceiling is `allowed` (null: any scope) lets a use ask for `requested`. */
export function scopesAllowed(allowed: readonly string[] | null, requested: readonly string[], always: readonly string[] = []): boolean {
  if (allowed === null) return true;
  return requested.every((scope) => allowed.includes(scope) || always.includes(scope));
}

/** The scopes of `requested` that `allowed` does not allow (for the error text). */
export function scopesOutside(allowed: readonly string[] | null, requested: readonly string[], always: readonly string[] = []): string[] {
  if (allowed === null) return [];
  return requested.filter((scope) => !allowed.includes(scope) && !always.includes(scope));
}

/**
 * Whether a connection granted `granted` covers `required`. A server that did not say what it granted (no `scope` in
 * the answer) is taken to have granted what was asked: `granted` is then the asked list.
 */
export function scopesCover(granted: readonly string[] | undefined, required: readonly string[]): boolean {
  if (!granted) return required.length === 0;
  return required.every((scope) => granted.includes(scope));
}

/** `a` with the scopes of `b` it lacks appended. */
export function unionScopes(a: readonly string[], b: readonly string[]): string[] {
  return [...a, ...b.filter((scope) => !a.includes(scope))];
}
