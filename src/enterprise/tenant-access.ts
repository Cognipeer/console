/**
 * Tenant access seam - shared by both editions.
 *
 * A hosted deployment can switch a whole tenant off (the vendor suspends it). Core asks `isTenantSuspended` at its
 * entry points (console session, sign-in, API tokens, portal, public hooks, realtime, background jobs) and refuses
 * with `tenantSuspendedBody()`. With no check registered (the community edition, or a deployment without plan limits)
 * no tenant is ever suspended.
 *
 * The registered check must be synchronous and cheap (a process-local set kept fresh by the overlay): it runs on every
 * request. While it cannot know yet (its first read has not landed) it answers true for every tenant: fail closed.
 *
 * Leaf module: no imports, so any layer can import it at load.
 */

export type TenantSuspensionCheck = (tenantId: string) => boolean;

export const TENANT_SUSPENDED_CODE = 'tenant_suspended';
export const TENANT_SUSPENDED_MESSAGE = 'This workspace is suspended. Contact your account manager.';
export const TENANT_SUSPENDED_STATUS = 403;

let check: TenantSuspensionCheck | null = null;
let databaseCheck: TenantSuspensionCheck | null = null;
let readyCheck: (() => boolean) | null = null;

/**
 * Called by the overlay at boot. A later call replaces all three. `byDatabase` answers for a tenant database name
 * (background jobs often carry only that). `ready` is false while the check cannot answer yet: the process then
 * reports itself not ready (see isTenantAccessReady).
 */
export function registerTenantSuspensionCheck(
  fn: TenantSuspensionCheck | null,
  byDatabase: TenantSuspensionCheck | null = null,
  ready: (() => boolean) | null = null,
): void {
  check = fn;
  databaseCheck = fn ? byDatabase : null;
  readyCheck = fn ? ready : null;
}

/**
 * False while a registered check cannot answer yet (it refuses every tenant until then): the process must not take
 * traffic, so the readiness probe and the API answer 503 "starting up" instead of a suspension for everyone. True with
 * no check registered. Never throws.
 */
export function isTenantAccessReady(): boolean {
  if (!readyCheck) return true;
  try {
    return readyCheck() === true;
  } catch {
    return false;
  }
}

function ask(fn: TenantSuspensionCheck | null, key: string | null | undefined): boolean {
  if (!fn || typeof key !== 'string' || key.length === 0) return false;
  try {
    return fn(key);
  } catch {
    return false;
  }
}

/** True when the tenant is suspended. Never throws; an unknown or empty id is not suspended. */
export function isTenantSuspended(tenantId: string | null | undefined): boolean {
  return ask(check, tenantId);
}

/** True when the tenant that owns this database is suspended. Never throws. */
export function isTenantDbSuspended(tenantDbName: string | null | undefined): boolean {
  return ask(databaseCheck, tenantDbName);
}

/** The body every refusal sends (with status TENANT_SUSPENDED_STATUS). */
export function tenantSuspendedBody(): { error: string; code: string; message: string } {
  return { error: TENANT_SUSPENDED_MESSAGE, code: TENANT_SUSPENDED_CODE, message: TENANT_SUSPENDED_MESSAGE };
}

/** For code that refuses by throwing: carries the status and body above. */
export class TenantSuspendedError extends Error {
  readonly status = TENANT_SUSPENDED_STATUS;
  readonly code = TENANT_SUSPENDED_CODE;

  constructor() {
    super(TENANT_SUSPENDED_MESSAGE);
    this.name = 'TenantSuspendedError';
  }
}

/** Throws TenantSuspendedError when the tenant is suspended. */
export function assertTenantNotSuspended(tenantId: string | null | undefined): void {
  if (isTenantSuspended(tenantId)) throw new TenantSuspendedError();
}

export type TenantSuspendedListener = (tenantId: string) => void;

const suspendedListeners = new Set<TenantSuspendedListener>();

/**
 * Called on this process when a tenant becomes suspended here (the overlay's set picked it up): long-lived connections
 * of the tenant (realtime sockets, streams) close themselves. Synchronous; a throwing listener never stops the others.
 * Returns the unsubscribe function.
 */
export function onTenantSuspended(listener: TenantSuspendedListener): () => void {
  suspendedListeners.add(listener);
  return () => { suspendedListeners.delete(listener); };
}

/** The overlay calls this once per tenant that entered the suspended set on this process. */
export function notifyTenantSuspended(tenantId: string): void {
  for (const listener of [...suspendedListeners]) {
    try {
      listener(tenantId);
    } catch {
      // A listener's failure is its own: the others still run.
    }
  }
}
