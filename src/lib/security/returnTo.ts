/**
 * Post-login return-to handling, shared by the Edge middleware, the login /
 * register / change-password / SSO-callback pages and the enterprise SSO flow.
 *
 * A `returnTo` value travels through query strings and (for SSO) through the
 * IdP round trip, so it is attacker-controlled input. The only thing it may
 * ever express is "a same-origin path on this console"; anything else would
 * make /login an open redirect. Pure and dependency-free so it also runs in the
 * Edge runtime and in the browser.
 */

export const DEFAULT_RETURN_TO = '/dashboard';
export const MAX_RETURN_TO_LENGTH = 2048;

// A fixed, unroutable origin used only to resolve and compare: if the value
// escapes it (protocol-relative, absolute URL, backslash tricks), it is not a
// same-origin path.
const PROBE_ORIGIN = 'http://return-to.invalid';

// C0 controls and DEL. Tab/CR/LF matter most: URL parsers silently strip them,
// so "/\t/evil.com" would otherwise resolve to "//evil.com".
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * Returns `value` when it is a safe same-origin path (with optional query and
 * hash), otherwise `fallback`.
 */
export function safeReturnTo(
  value: string | null | undefined,
  fallback: string = DEFAULT_RETURN_TO,
): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_RETURN_TO_LENGTH) {
    return fallback;
  }
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) {
    return fallback;
  }
  if (value.includes('://') || value.includes('\\') || CONTROL_CHARS.test(value)) {
    return fallback;
  }
  // Percent-encoded leading tab/LF/CR/slash/backslash/dot: browsers keep them
  // literal, but a proxy or server that decodes them yields "//host".
  if (/^\/%(09|0a|0d|2f|5c|2e)/i.test(value)) return fallback;
  try {
    const parsed = new URL(value, PROBE_ORIGIN);
    if (parsed.origin !== PROBE_ORIGIN) return fallback;
    // The URL parser collapses dot segments ("/..//evil.com" -> "//evil.com"),
    // which stays on the probe origin but is protocol-relative once echoed
    // back. Only a path that survives parsing unchanged is a plain path, so
    // reject any value the parser would rewrite.
    const rawPath = value.split(/[?#]/, 1)[0];
    if (parsed.pathname !== rawPath || parsed.pathname.startsWith('//')) return fallback;
    return value;
  } catch {
    return fallback;
  }
}

/** A workspace slug: lower-case letters, digits and inner hyphens, at most 128 characters (what /auth/login accepts). */
const WORKSPACE_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,126}[a-z0-9])?$/;

/**
 * A workspace slug as a link may carry it (`/login?workspace=`), lower-cased, or '' for anything else. It is only a
 * hint for which of the person's workspaces a password sign-in is for; it never names an authenticator.
 */
export function safeWorkspaceHint(value: string | null | undefined): string {
  const slug = (typeof value === 'string' ? value : '').trim().toLowerCase();
  return WORKSPACE_SLUG.test(slug) ? slug : '';
}

/**
 * `/login?returnTo=<encoded>` for a protected path. A value that fails
 * validation is left out (the bare `/login`), so a hostile path can never be
 * echoed back into the redirect. `workspace` keeps the workspace the sign-in
 * was for (a single sign-on that failed, a portal's own address), `ssoError`
 * the code of a single sign-on that failed; a workspace hint that is not a
 * slug is left out too. `prompt: 'login'` keeps "show the form" (the person
 * is signed in to another workspace); any other prompt is left out.
 */
export function buildLoginPath(
  returnTo: string | null | undefined,
  options: { workspace?: string | null; ssoError?: string | null; prompt?: 'login' | null } = {},
): string {
  const params: string[] = [];
  if (options.ssoError) params.push(`ssoError=${encodeURIComponent(options.ssoError)}`);
  const safe = safeReturnTo(returnTo, '');
  if (safe) params.push(`returnTo=${encodeURIComponent(safe)}`);
  const workspace = safeWorkspaceHint(options.workspace);
  if (workspace) params.push(`workspace=${workspace}`);
  if (options.prompt === 'login') params.push('prompt=login');
  return params.length > 0 ? `/login?${params.join('&')}` : '/login';
}

/**
 * The query the login page sends to `/api/auth/sso/start`: the way back (a
 * same-origin path, else /dashboard), the workspace hint and `prompt=login`,
 * so a single sign-on that fails comes back to the same form.
 */
export function ssoStartQuery(
  returnTo: string,
  options: { workspace?: string | null; prompt?: 'login' | null } = {},
): string {
  const params = [`returnTo=${encodeURIComponent(safeReturnTo(returnTo))}`];
  const workspace = safeWorkspaceHint(options.workspace);
  if (workspace) params.push(`workspace=${workspace}`);
  if (options.prompt === 'login') params.push('prompt=login');
  return params.join('&');
}

/** True for the end-user portal pages (`/p`, `/p/<key>`), never for `/pricing`. */
export function isPortalPagePath(pathname: string): boolean {
  return pathname === '/p' || pathname.startsWith('/p/');
}

/**
 * True for the Agent Channels account-link page (`/channels/link/<token>`): a
 * link a chat bot sends to someone in Slack / Teams, opened cold, so it must
 * survive the trip through login.
 */
export function isChannelLinkPagePath(pathname: string): boolean {
  return pathname.startsWith('/channels/link/');
}

/**
 * True for a canvas's neutral link (`/canvas/<id>`): a link an agent gives in an answer, opened cold, so it must
 * survive the trip through login (the page then sends a portal's canvas on to its portal).
 */
export function isCanvasLinkPagePath(pathname: string): boolean {
  return /^\/canvas\/[^/]+\/?$/.test(pathname);
}

/**
 * Where to send someone who just authenticated but must set a new password
 * first. The destination rides along so the interstitial can finish the trip.
 */
export function buildChangePasswordPath(returnTo: string): string {
  const safe = safeReturnTo(returnTo);
  return safe === DEFAULT_RETURN_TO
    ? '/change-password'
    : `/change-password?returnTo=${encodeURIComponent(safe)}`;
}

/**
 * Full page load for the portal. A soft router.push from /login would keep the
 * Mantine notification host (the "Login successful" toast would follow the user
 * onto the portal) and let the dashboard stylesheet bleed into a page that ships
 * its own CSS reset. The same for a way back through the server (`/api/...`, e.g.
 * the portal host's sign-in, which redirects on to the portal's own address):
 * the client router has no page there. Returns true when it navigated; the
 * caller falls back to router.push/replace otherwise. Browser-only.
 */
export function assignIfPortal(path: string): boolean {
  const pathname = path.split(/[?#]/, 1)[0];
  // (a canvas's neutral link answers with a redirect, often to the portal's own address: a full page load too)
  if (typeof window === 'undefined' || !(isPortalPagePath(pathname) || isCanvasLinkPagePath(pathname) || pathname.startsWith('/api/'))) {
    return false;
  }
  window.location.assign(path);
  return true;
}
