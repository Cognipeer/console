/**
 * The browser binding cookie of an OAuth sign-in (lib/services/oauth/flow.ts): set by the route that starts a sign-in
 * (its hash goes into the sealed state), read and cleared by the one callback, `GET /api/oauth/callback`. HttpOnly;
 * SameSite=Lax, which is what the authorization server's top-level GET back carries; path `/`, since the callback is
 * another route than the start.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { OAUTH_BINDING_MAX_AGE_SECONDS, oauthBindingCookie } from '@/lib/services/oauth';

/** Sets the binding of a sign-in that was just started (`newOAuthBinding().value`). */
export function setOAuthBindingCookie(reply: FastifyReply, value: string): void {
  const cookie = oauthBindingCookie();
  reply.setCookie(cookie.name, value, {
    httpOnly: true,
    sameSite: 'lax',
    secure: cookie.secure,
    path: '/',
    maxAge: OAUTH_BINDING_MAX_AGE_SECONDS,
  });
}

/** The binding the callback came back with; spent either way (a second answer in this browser has nothing to match). */
export function takeOAuthBindingCookie(request: FastifyRequest, reply: FastifyReply): string | undefined {
  const cookie = oauthBindingCookie();
  const value = (request.cookies as Record<string, string | undefined> | undefined)?.[cookie.name];
  void reply.clearCookie(cookie.name, { path: '/', httpOnly: true, sameSite: 'lax', secure: cookie.secure });
  return value;
}
