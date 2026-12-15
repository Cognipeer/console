/**
 * Pages that run a screen written by someone else in a sandboxed frame (an app's screen: `/dashboard/apps/<id>/open`).
 *
 * A sandboxed screen may not navigate its own frame to another address. The screen's own policy cannot enforce that;
 * navigations of a frame are checked against the `frame-src` of the page that holds it, so that page says
 * `frame-src 'none'`: a `srcdoc` document is not fetched and still loads, nothing else does.
 *
 * A document keeps the policy it was loaded with, also when the person moves on inside the app (client-side
 * navigation): the page that holds the frame is therefore always a full page load, entered and left (see
 * `modules/apps/ui/ownDocument.ts`), and every frame the Console shows elsewhere (the docs panel, a file preview) is
 * on documents without this policy.
 */

/** `/dashboard/apps/<id>/open`: the page that holds an app's screen. */
export function isEmbeddedScreenPagePath(pathname: string): boolean {
  return /^\/dashboard\/apps\/[^/]+\/open\/?$/.test(pathname);
}

/** The policy of those pages: no frame is navigated to anywhere (a `srcdoc` frame is not a navigation). */
export const EMBEDDED_SCREEN_CSP = "frame-src 'none'";
