/**
 * Where a token of an OAuth app may be sent: a list of host patterns, checked on every request that carries one (not
 * only when settings are saved), so a destination that changes later never receives it.
 *
 * A pattern is a host name (`api.example.com`) or a wildcard for exactly one label (`*.example.com` matches
 * `a.example.com`, not `example.com` nor `a.b.example.com`). A bare `*`, a wildcard over a single label (`*.com`), an IP
 * address, a port and anything that is not a DNS name are refused; `localhost` only outside production. Matching
 * compares labels; there is no regular expression involved.
 */
import { getConfig } from '@/lib/core/config';

export const MAX_ALLOWED_HOSTS = 20;
const MAX_HOST_LENGTH = 253;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const isLoopbackName = (host: string) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
const loopbackAllowed = () => getConfig().nodeEnv !== 'production';

function validLabels(labels: string[]): boolean {
  return labels.length > 0 && labels.every((label) => LABEL.test(label));
}

/** Whether every label is numeric: an IPv4 address written as a host name. */
const looksNumeric = (labels: string[]) => labels.every((label) => /^\d+$/.test(label));

/** A host pattern in its stored form (lower case, trimmed), or null when it is not acceptable. */
export function normalizeHostPattern(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase().replace(/\.$/, '');
  if (!value || value.length > MAX_HOST_LENGTH) return null;
  if (isLoopbackName(value)) return loopbackAllowed() ? value : null;
  const wildcard = value.startsWith('*.');
  const rest = wildcard ? value.slice(2) : value;
  const labels = rest.split('.');
  if (!validLabels(labels) || looksNumeric(labels)) return null;
  // A single label is no domain of one owner (`com`, `internal`); a wildcard over one is refused for the same reason.
  if (labels.length < 2) return null;
  return wildcard ? `*.${labels.join('.')}` : labels.join('.');
}

/** The host name of an address as it is matched (lower case, no trailing dot), or null for anything else. */
function hostOf(url: URL): string | null {
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  return host || null;
}

export function hostMatches(pattern: string, host: string): boolean {
  if (pattern === host) return true;
  if (!pattern.startsWith('*.')) return false;
  const suffix = pattern.slice(1); // `.example.com`
  if (!host.endsWith(suffix)) return false;
  const head = host.slice(0, host.length - suffix.length);
  return head.length > 0 && !head.includes('.');
}

/**
 * Whether a token of an app with these allowed hosts may go to `address`: https (http only to this machine outside
 * production), no user name or password in it, and its host matches one of the patterns.
 */
export function tokenMayGoTo(allowedHosts: readonly string[], address: string | URL): boolean {
  let url: URL;
  try {
    url = typeof address === 'string' ? new URL(address) : address;
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  const host = hostOf(url);
  if (!host) return false;
  if (url.protocol === 'http:') {
    if (!(isLoopbackName(host) && loopbackAllowed())) return false;
  } else if (url.protocol !== 'https:') {
    return false;
  }
  return allowedHosts.some((pattern) => hostMatches(pattern, host));
}

/** Whether every host `next` allows is already allowed by `previous` (a narrowing or no change). */
export function hostsWithin(next: readonly string[], previous: readonly string[]): boolean {
  return next.every((pattern) => previous.includes(pattern));
}
