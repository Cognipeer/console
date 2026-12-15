/**
 * Request body limits for routes that answer callers who are not signed in.
 *
 * The server-wide limit (`NEXT_BODY_SIZE_LIMIT`, 10 MB by default) is sized for the largest legitimate request and is
 * read in full before a route's handler runs. A route whose payload is a few fields (a sign-in form, a reset token, a
 * signed embed token) sets its own, much lower `bodyLimit`, so an anonymous caller cannot make the server buffer the
 * server-wide size on every request. Fastify answers a larger body with 413 before the body is parsed.
 */

/**
 * Largest body of an unauthenticated sign-in style JSON request: login, sign-up, password reset, the single sign-on
 * ticket exchange and the portal embed token exchange. These carry a handful of short fields (the embed token is
 * itself capped at 8 KB).
 */
export const PUBLIC_AUTH_BODY_LIMIT_BYTES = 64 * 1024;
