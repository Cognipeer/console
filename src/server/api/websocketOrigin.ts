/**
 * Origin check for WebSocket upgrades that are authenticated by the session cookie.
 *
 * The `token` cookie is attached by the browser to a handshake that ANY page starts (a page on a sibling
 * subdomain is the same site, so `SameSite` does not help), and a WebSocket handshake is not covered by CORS.
 * Browsers always send `Origin` on a handshake, so an `Origin` that is neither the console's own host nor a
 * configured origin is never a dashboard connection. A request without `Origin` comes from a non-browser client
 * (CLI, SDK, server), which carries no ambient cookie, and stays allowed. Handlers that authenticate with a
 * bearer token, a signed URL or a host signature do not need this check: the credential is not ambient.
 *
 * Allowed: the host the request was addressed to (`Host`, `X-Forwarded-Host`), the host of `APP_URL`, and the
 * entries of `CORS_ALLOWED_ORIGINS` (exact origins or `*.example.com`). A bare `*`, a TLD-wide wildcard and the
 * opaque `null` origin never match.
 */

import type { FastifyRequest } from 'fastify';
import { getConfig } from '@/lib/core/config';

/** The only request fields the check reads (a Fastify request satisfies it). */
export type OriginCheckedRequest = Pick<FastifyRequest, 'headers'>;

function firstValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** May a browser page on this request's `Origin` open a cookie-authenticated WebSocket here? */
export function isAllowedBrowserOrigin(request: OriginCheckedRequest): boolean {
  const origin = firstValue(request.headers.origin);
  if (!origin) return true;
  let host: string;
  let hostname: string;
  try {
    const parsed = new URL(origin);
    host = parsed.host.toLowerCase();
    hostname = parsed.hostname.toLowerCase();
  } catch {
    return false;
  }
  if (!host) return false;

  const selfHosts = [request.headers.host, request.headers['x-forwarded-host']]
    .map(firstValue)
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .map((value) => value.split(',')[0].trim().toLowerCase());
  if (selfHosts.includes(host)) return true;

  const cfg = getConfig();
  const configured = [cfg.app.url, ...cfg.cors.allowedOrigins];
  return configured.some((entry) => {
    const trimmed = entry.trim();
    // Never honour the unrestricted wildcard — it would re-open the hole.
    if (!trimmed || trimmed === '*') return false;
    if (trimmed.startsWith('*.')) {
      const domain = trimmed.slice(2).toLowerCase();
      return domain.includes('.') && hostname.endsWith(`.${domain}`);
    }
    try {
      return new URL(trimmed).host.toLowerCase() === host;
    } catch {
      return false;
    }
  });
}
