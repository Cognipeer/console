/**
 * The queue suspension gate (suspensionGate.ts) where a tenant context is established.
 *
 * The gate reads the tenant a job's payload names. A handler may still bind a tenant its payload does not name (a
 * deeper envelope, an id it resolves, a switch to another tenant). So the gate runs every handler as a "gated job",
 * and every database provider calls `assertTenantScopeOpen` where it binds a tenant database (`runWithTenant`,
 * `switchToTenant`: every helper such as `runWithTenantScope`, `runInTenant` or `runWithTenantDb` ends there). Inside a
 * gated job, binding a suspended tenant's database throws `SuspendedTenantScopeError` and marks the job refused; the gate
 * then holds the job back as if its payload had named the tenant, even when the handler swallowed the error.
 *
 * Only while the handler runs: work it leaves behind (a timer it armed, such as a shared batch writer's flush) is not
 * refused once the job is over. Outside a gated job nothing changes: requests are refused at their own entry points,
 * and platform obligations (the CRM's report, the suspension's audit entry, the exempt retention queue) must still
 * reach a suspended tenant's database.
 *
 * Leaf module (only the access seam), so the database providers can import it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isTenantDbSuspended, TenantSuspendedError } from '@/enterprise/tenant-access';

interface GatedJobState {
  open: boolean;
  refused: boolean;
}

const gatedJobs = new AsyncLocalStorage<GatedJobState>();

/** Thrown when a gated queue job binds a suspended tenant's database. */
export class SuspendedTenantScopeError extends TenantSuspendedError {}

export interface GatedJob {
  /** Runs the handler inside the job (once). */
  run<T>(fn: () => T | Promise<T>): Promise<T>;
  /** The handler settled: later work it left running is no longer part of the job. */
  close(): void;
  /** True when the handler tried to bind a suspended tenant's database. */
  readonly refused: boolean;
}

export function openGatedJob(): GatedJob {
  const state: GatedJobState = { open: true, refused: false };
  return {
    run: (fn) => gatedJobs.run(state, async () => fn()),
    close: () => { state.open = false; },
    get refused() { return state.refused; },
  };
}

/**
 * Called by every database provider before it binds `tenantDbName`. Throws SuspendedTenantScopeError inside a gated
 * queue job when that tenant is suspended; a no-op anywhere else. Never throws for any other reason.
 */
export function assertTenantScopeOpen(tenantDbName: string): void {
  const job = gatedJobs.getStore();
  if (!job?.open) return;
  if (!isTenantDbSuspended(tenantDbName)) return;
  job.refused = true;
  throw new SuspendedTenantScopeError();
}
