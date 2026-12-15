/**
 * Where the browser lands after a person signed in with their own account (an MCP server's, or another personal
 * account's: `@/enterprise/personal-accounts`): on this deployment, with the outcome in the query; never an address a
 * request names.
 *
 * - `account` (the Console's "My connections"): on their connected accounts page.
 * - `portal`: back on the portal page it was started on (from the sealed state), or, when the state names none, on the
 *   fixed "done" page (`/api/mcp/oauth/done`), which tells nothing but the outcome.
 *
 * `id` is the entry's id as every client knows it (an MCP server's id, or a personal account's id): the pages and the
 * apps match the outcome to the entry with it.
 */
import { getConfig } from '@/lib/core/config';
import type { OAuthPortalReturn } from './flow';

export type PersonalLandingOutcome = { ok: true } | { ok: false; code: string };

export function personalAccountLandingUrl(
  origin: 'account' | 'portal',
  id: string | null,
  back: OAuthPortalReturn | undefined,
  outcome: PersonalLandingOutcome,
): string {
  if (origin === 'portal' && back) return portalLandingUrl(back, id, outcome);
  const base = getConfig().app.url.replace(/\/+$/, '');
  const url = origin === 'portal' ? new URL(`${base}/api/mcp/oauth/done`) : new URL(`${base}/dashboard/account/connections`);
  if (id) url.searchParams.set('server', id);
  url.searchParams.set('oauth', outcome.ok ? 'connected' : 'error');
  if (!outcome.ok) url.searchParams.set('code', outcome.code);
  return url.toString();
}

/**
 * Where a portal sign-in comes back to: the portal page it was started on, at the portal's own address (the Console's
 * `/p/<key>`, the workspace's portal host, ...). The address comes from the sealed state only (it was checked against
 * the tenant's portal addresses when the connect link was made), never from this request. The outcome rides in
 * `mcp_*` parameters (none of them secret); `mcp_popup=1` tells the page it is the small sign-in window, which signals
 * the portal's tab on the portal origin's own BroadcastChannel and closes.
 */
export function portalLandingUrl(back: OAuthPortalReturn, id: string | null, outcome: PersonalLandingOutcome): string {
  const url = new URL(back.url);
  for (const key of [...url.searchParams.keys()]) {
    if (key === 'mcp' || key.startsWith('mcp_')) url.searchParams.delete(key);
  }
  if (id) url.searchParams.set('mcp_server', id);
  url.searchParams.set('mcp_result', outcome.ok ? 'connected' : 'error');
  if (!outcome.ok) url.searchParams.set('mcp_code', outcome.code);
  if (back.mode === 'popup') url.searchParams.set('mcp_popup', '1');
  url.hash = '';
  return url.toString();
}
