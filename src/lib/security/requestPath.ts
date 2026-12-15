/** The path part of a request target as it was received: no query or fragment, no scheme or host (absolute form). */
function rawPathOf(rawUrl: string): string {
  const withoutOrigin = rawUrl.startsWith('/') ? rawUrl : rawUrl.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
  return withoutOrigin.split(/[?#]/, 1)[0] || '/';
}

/**
 * True when the request path holds a `.` or `..` segment (also spelled with `%2e`) or a backslash (also `%5c`).
 * The router matches such a path as written while a URL parser would resolve it, so the server refuses it before
 * routing (`ambiguousPathGuard`). No page or API address of the product has one.
 */
export function hasAmbiguousPathSegment(rawUrl: string | undefined): boolean {
  const path = rawPathOf(rawUrl || '/');
  if (/\\|%5c/i.test(path)) return true;
  return path.split('/').some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment));
}

/**
 * The path as the router will match it. Fastify decodes percent-escapes
 * (decodeURI semantics: reserved characters such as %2F stay encoded) before
 * routing, so `/api/resource%2Dusage/...` and `/api/to%6Fls` reach the same
 * handlers as their plain spelling. Every gate that maps a path to a service
 * MUST look at this canonical form, never at the raw one, or an escape walks
 * around it. Duplicate slashes are collapsed (stricter, never looser). Dot
 * segments are left as they are, as the router leaves them (and the server
 * refuses them before routing: `hasAmbiguousPathSegment`).
 */
export function canonicalizeRequestPathname(rawUrl: string | undefined): string {
  let pathname = rawPathOf(rawUrl || '/');
  try {
    pathname = decodeURI(pathname);
  } catch {
    // Malformed escape: the router answers 400/404; keep the raw form for the gate.
  }
  return pathname.replace(/\/{2,}/g, '/');
}
