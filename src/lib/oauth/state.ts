/**
 * The `state` of an OAuth sign-in: sealed with the deployment key (AES-256-GCM, `@/lib/utils/crypto`), so it can be
 * neither forged nor read by the browser or the authorization server, and it ends after {@link OAUTH_STATE_TTL_MS}.
 * The caller puts in it who started the sign-in (tenant, user, ...) and the PKCE verifier, and checks those fields
 * again when the callback opens it.
 */
import { decryptObject, encryptObject } from '@/lib/utils/crypto';

export const OAUTH_STATE_TTL_MS = 10 * 60_000;
/** A sealed state is a few hundred characters; anything far longer is not one of ours. */
const MAX_STATE_LENGTH = 4096;

export function sealOAuthState<T extends object>(payload: T, now = Date.now(), ttlMs = OAUTH_STATE_TTL_MS): string {
  return Buffer.from(encryptObject({ ...payload, exp: now + ttlMs }), 'base64').toString('base64url');
}

/**
 * The payload of a sealed state, or null when it is not a string we sealed, was changed, or has expired. The caller
 * still checks the payload's own fields: this only proves Console sealed it within the TTL.
 */
export function openOAuthState<T extends object>(raw: unknown, now = Date.now()): (Partial<T> & { exp: number }) | null {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_STATE_LENGTH) return null;
  let value: (Partial<T> & { exp?: unknown }) | null;
  try {
    value = decryptObject<Partial<T> & { exp?: unknown }>(Buffer.from(raw, 'base64url').toString('base64'));
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || typeof value.exp !== 'number' || value.exp < now) return null;
  return value as Partial<T> & { exp: number };
}
