/**
 * Reading (never trusting) a JWT's claims. An access token that is a JWT carries its own end in `exp`; some
 * authorization servers (Salesforce's JWT-based tokens) send no `expires_in`, so the end is read from the token to
 * renew it in time. The signature is not checked: the claims only schedule a renewal or label a connection, the
 * resource server still decides whether the token is good.
 */

const MAX_TOKEN_LENGTH = 16 * 1024;
/** An `exp` this close to now (or past it: clock skew) is not used: renewing before every call would follow. */
const MIN_REMAINING_MS = 60_000;
/** Nor one further away than this: it is not a lifetime anyone gives an access token. */
const MAX_REMAINING_MS = 366 * 24 * 60 * 60_000;

/** The claims of a JWT (`header.payload.signature`), or null when `token` is not one. */
export function decodeJwtClaims(token: string | undefined | null): Record<string, unknown> | null {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** When a JWT access token ends (its `exp`), if it is one and the value is usable for scheduling. */
export function jwtExpiry(token: string | undefined | null, now = Date.now()): Date | undefined {
  const exp = decodeJwtClaims(token)?.exp;
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return undefined;
  const at = exp * 1000;
  if (at - now < MIN_REMAINING_MS || at - now > MAX_REMAINING_MS) return undefined;
  return new Date(at);
}
