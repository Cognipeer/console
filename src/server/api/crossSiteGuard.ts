/**
 * Cross-site request guard for the console API (the cookie-authenticated `/api/*` routes).
 *
 * The console session is the `token` cookie, which a browser attaches to a request that any page starts: a form on
 * another site (or on a sibling subdomain, which `SameSite` does not separate) can POST to the console and the
 * session rides along. A state-changing request that nothing but that cookie vouches for therefore has to come from
 * the console itself. It is refused when
 *
 *   - the browser says it is cross-site (`Sec-Fetch-Site: cross-site`), or
 *   - it carries an `Origin` that is not the console's own host nor a configured one (`isAllowedBrowserOrigin`,
 *     the check the cookie-authenticated WebSockets use; `Origin: null` included).
 *
 * `Sec-Fetch-Site: same-origin` is taken as proof of itself: a page cannot set that header, so it is the one
 * signal that stays right behind a proxy that rewrites `Host`.
 *
 * Never refused: `GET`, `HEAD` and `OPTIONS`; a request that carries another credential (`Authorization`, an API
 * key), which a foreign page cannot make a browser add; and a request without `Origin` and `Sec-Fetch-Site`
 * (curl, SDKs and servers send neither, and hold no ambient cookie). The guard is applied by the global hook
 * (plugin.ts) only after it has found the session cookie, so routes that need no session (sign-in, password reset,
 * single sign-on callbacks, webhooks, the public and client APIs) never reach it.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import { createLogger } from '@/lib/core/logger';
import { isAllowedBrowserOrigin } from './websocketOrigin';

const logger = createLogger('api:cross-site');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Headers that carry a credential of their own; a page on another site cannot make a browser send them. */
const CREDENTIAL_HEADERS = ['authorization', 'x-api-key'] as const;

export type CrossSiteReason = 'cross-site' | 'foreign-origin';

function firstValue(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value) ?? '';
}

/**
 * Why a request that only the session cookie vouches for is refused as cross-site, or null when it may go on.
 * Pure: reads the method and the headers.
 */
export function crossSiteReason(request: Pick<FastifyRequest, 'method' | 'headers'>): CrossSiteReason | null {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return null;
  if (CREDENTIAL_HEADERS.some((name) => firstValue(request.headers[name]).trim() !== '')) return null;
  const fetchSite = firstValue(request.headers['sec-fetch-site']).trim().toLowerCase();
  if (fetchSite === 'same-origin') return null;
  if (fetchSite === 'cross-site') return 'cross-site';
  return isAllowedBrowserOrigin(request) ? null : 'foreign-origin';
}

/** The refusal body of the console API. */
export const CROSS_SITE_REFUSAL = {
  error: 'Forbidden',
  message: 'Cross-site requests are not allowed',
  code: 'cross_site_request',
} as const;

/**
 * Answers 403 to a cookie-authenticated, state-changing request from another site and returns the reply; returns
 * null when the request may go on.
 */
export function refuseCrossSiteCookieRequest(request: FastifyRequest, reply: FastifyReply): FastifyReply | null {
  const reason = crossSiteReason(request);
  if (!reason) return null;
  logger.warn('refused a cookie-authenticated request from another site', {
    reason,
    method: request.method,
    path: (request.raw.url ?? request.url).split('?', 1)[0],
    origin: firstValue(request.headers.origin) || undefined,
    fetchSite: firstValue(request.headers['sec-fetch-site']) || undefined,
  });
  return reply.code(403).send(CROSS_SITE_REFUSAL);
}
