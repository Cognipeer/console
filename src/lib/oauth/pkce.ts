/**
 * PKCE (RFC 7636). Only the S256 method is used: the verifier never leaves Console, the authorization server sees its
 * SHA-256 hash in the sign-in request and the verifier itself only in the code exchange.
 */
import { createHash, randomBytes } from 'node:crypto';

export interface PkcePair {
  /** 43 characters of base64url (32 random bytes), kept in the sealed state until the code exchange. */
  verifier: string;
  /** base64url(SHA-256(verifier)), sent as `code_challenge` with `code_challenge_method=S256`. */
  challenge: string;
}

export function pkceChallengeOf(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

export function pkcePair(): PkcePair {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: pkceChallengeOf(verifier) };
}
