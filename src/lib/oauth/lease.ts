/**
 * Single-flight token renewal across nodes. A refresh token that the server rotates works once: two nodes renewing
 * the same connection at the same time would leave one of them with `invalid_grant` and the connection broken. So one
 * node claims a short lease on the stored connection (an atomic compare-and-set in the database), reads it again
 * after the claim (another node, or an earlier call, may have renewed it since this one read it: the refresh token
 * rotated last is the one that still works) and renews only if it still needs to. The others wait a moment and use
 * what the lease holder stored.
 *
 * Connectors (`modules/connectors/lib/resolver.ts`) follows the same protocol on its own account rows.
 */
import { randomUUID } from 'node:crypto';

export const OAUTH_REFRESH_LEASE_MS = 30_000;
export const OAUTH_LEASE_WAIT_MS = 1_500;

export interface RenewalStore<C> {
  /** Atomically takes the lease when it is free or has ended; false when another holder has it. */
  claim(owner: string, now: Date, until: Date): Promise<boolean>;
  /** The stored value now (null when it is gone or can no longer be used). */
  read(): Promise<C | null>;
  /** Frees the lease if `owner` still holds it. Never throws. */
  release(owner: string): Promise<void>;
}

export type RenewalOutcome<C> =
  /** This node renewed it. */
  | { kind: 'renewed'; value: C }
  /** Someone else had already renewed it: the stored value is good. */
  | { kind: 'reused'; value: C }
  /** Another node holds the lease and did not finish within the wait: `value` is what it stored, if usable. */
  | { kind: 'busy'; value: C | null };

export interface RenewalOptions {
  leaseMs?: number;
  waitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Renews under the lease. `usable(value)` says whether a stored value can be used as it is (not about to end, not the
 * token the server just rejected); `renew(current, leaseOwner)` asks the server and stores the result (throwing on
 * failure, after recording it), writing only while `leaseOwner` still holds the lease: a lease that ended while the
 * server was slow may have been taken by another node, or the value replaced by a new sign-in. The lease is freed
 * afterwards whatever happened.
 */
export async function renewUnderLease<C>(
  store: RenewalStore<C>,
  usable: (value: C) => boolean,
  renew: (current: C | null, leaseOwner: string) => Promise<C>,
  options: RenewalOptions = {},
): Promise<RenewalOutcome<C>> {
  const now = options.now ?? Date.now;
  const owner = randomUUID();
  const start = now();
  if (!(await store.claim(owner, new Date(start), new Date(start + (options.leaseMs ?? OAUTH_REFRESH_LEASE_MS))))) {
    await (options.sleep ?? defaultSleep)(options.waitMs ?? OAUTH_LEASE_WAIT_MS);
    const value = await store.read().catch(() => null);
    return { kind: 'busy', value: value && usable(value) ? value : null };
  }
  try {
    let current: C | null = null;
    try {
      current = await store.read();
    } catch {
      current = null;
    }
    if (current && usable(current)) return { kind: 'reused', value: current };
    return { kind: 'renewed', value: await renew(current, owner) };
  } finally {
    await store.release(owner).catch(() => undefined);
  }
}
