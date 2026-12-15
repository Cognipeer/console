/**
 * The sign-in to a person's own MCP account in a popup, without handing the authorization server a way back.
 *
 *   1. A page of the console (the "Connect your account" card) opens OUR page in a popup:
 *      `/dashboard/account/connections?connect=<serverId>&popup=1` (same origin).
 *   2. That page drops `window.opener`, remembers in the tab's sessionStorage that it is a sign-in popup, and goes to
 *      the authorization server. The authorization server's page cannot reach (or navigate) the console's tab.
 *   3. The callback sends the browser back to `/dashboard/account/connections?server=<id>&oauth=connected|error`.
 *      The popup reads its mark, says how it ended on a same-origin BroadcastChannel, and closes itself.
 *
 * Nothing secret travels: the server id and whether it worked. The resolve route checks the connection itself.
 */

export const MCP_OAUTH_CHANNEL = 'cognipeer-mcp-oauth';
const POPUP_MARK = 'cognipeer.mcpOAuthPopup';
const POPUP_NAME = 'cognipeer-mcp-oauth';

export interface McpOAuthPopupOutcome {
  serverId: string;
  ok: boolean;
  /** The callback's error code (`oauth_denied`, …) when it did not work. */
  code?: string;
}

/** The address the popup opens first: our own page, which starts the sign-in. */
export function signInPopupHref(serverId: string): string {
  return `/dashboard/account/connections?connect=${encodeURIComponent(serverId)}&popup=1`;
}

/** Opens the sign-in popup; null when the browser blocked it (the caller offers the page itself instead). */
export function openSignInPopup(serverId: string): Window | null {
  return window.open(signInPopupHref(serverId), POPUP_NAME, 'popup=yes,width=520,height=720');
}

/** Step 2, in the popup: forget the opener, remember that this tab is a sign-in popup, go to the authorization server. */
export function leaveForAuthorization(serverId: string, authorizationUrl: string): void {
  try {
    window.opener = null;
  } catch {
    /* some browsers make it read-only: the popup was opened by our own page, nothing else holds it */
  }
  window.sessionStorage.setItem(POPUP_MARK, serverId);
  window.location.assign(authorizationUrl);
}

/**
 * Step 3, in the popup: when this tab is a sign-in popup that came back from the callback, tell the opener's page how
 * it ended and say so (the caller closes the window). False on any other visit of the page.
 */
export function reportPopupOutcome(params: Pick<URLSearchParams, 'get'>): boolean {
  const marked = window.sessionStorage.getItem(POPUP_MARK);
  const outcome = params.get('oauth');
  if (!marked || !outcome) return false;
  window.sessionStorage.removeItem(POPUP_MARK);
  const serverId = params.get('server') ?? marked;
  const message: McpOAuthPopupOutcome = {
    serverId,
    ok: outcome === 'connected',
    ...(outcome === 'connected' ? {} : { code: params.get('code') ?? 'oauth_failed' }),
  };
  if (typeof BroadcastChannel !== 'undefined') {
    const channel = new BroadcastChannel(MCP_OAUTH_CHANNEL);
    channel.postMessage(message);
    channel.close();
  }
  return true;
}

/** A message on the channel, if it is a sign-in outcome (anything else is ignored). */
export function readPopupOutcome(data: unknown): McpOAuthPopupOutcome | null {
  if (!data || typeof data !== 'object') return null;
  const { serverId, ok, code } = data as Record<string, unknown>;
  if (typeof serverId !== 'string' || !serverId || typeof ok !== 'boolean') return null;
  return { serverId, ok, ...(typeof code === 'string' ? { code } : {}) };
}

/** Listens for sign-in outcomes on this origin; returns the function that stops listening. */
export function onPopupOutcome(handler: (outcome: McpOAuthPopupOutcome) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => undefined;
  const channel = new BroadcastChannel(MCP_OAUTH_CHANNEL);
  channel.onmessage = (event: MessageEvent) => {
    const outcome = readPopupOutcome(event.data);
    if (outcome) handler(outcome);
  };
  return () => channel.close();
}
