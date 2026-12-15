/**
 * Admission of a person to the portal pool, one at a time per workspace.
 *
 * The portal pool is soft, but a licence may name a CEILING that refuses the next person. A ceiling is only as good as the
 * step that checks it: "count the pool, compare with the ceiling, write the account" read and written by two people at once
 * lets both through (each counted before the other wrote). So every write that grows the pool - an account created for a
 * person, an account enabled again, a role that moves an account into the pool - runs its check and its write inside this
 * section, and the sections of one workspace never overlap, on this node or on any other: the lease is a row of the database
 * (the scheduler-claims table every provider has), taken and freed with one atomic statement each.
 *
 * A lease alone is not enough: a holder that stalls (a pause, a slow store) can outlive it, and another holder then gets in. So
 * the lease only makes collisions rare; what keeps the ceiling is a second look. A holder that wrote something that takes a seat
 * tells the section so, right after the write ({@link PortalAdmissionScope.written}, with what takes the write back). When the
 * work is over - whether it returned or threw - the holder counts the pool again: within the ceiling, all is well; over it, the
 * holder takes its own write back and (when the work had returned) is told to try again. Of two admissions that overlapped, the
 * later of the two recounts comes after BOTH writes (each recount follows its own write), so it sees the pool over the ceiling
 * and withdraws; the pool never stays over it. (If both recount after both writes, both withdraw: nobody is let in beyond the
 * ceiling, and both are told to try again.)
 *
 * What takes a write back never removes an account somebody else may already hold: the caller says how (an account just made is
 * disabled again, an account enabled is disabled again as it was, a role is restored).
 *
 * Only a workspace that HAS a ceiling pays for any of this: with none (every licence today) nothing is ever refused for portal
 * seats, so there is nothing to protect and no lease is taken; the same when plan limits are not measured (self-hosted).
 *
 * A holder that dies leaves a lease that simply runs out ({@link LEASE_MS}); a caller that cannot get in within {@link WAIT_MS}
 * is told to try again (a transient 429), never let in unchecked.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createLogger } from '@/lib/core/logger';
import { getDatabase } from '@/lib/database';
import { PlanLimitError } from './errors';
import { portalPoolOverCeiling } from './seats';
import { resolveTenantPlan } from './tenantLimits';

const log = createLogger('limits:admission');

/** How long a holder may keep the section before another caller may take it over (a section lasts milliseconds). */
let LEASE_MS = 15_000;
/** How long a caller waits for the section before it is told to try again. */
let WAIT_MS = 10_000;
/** The wait between two attempts: this, doubled each time up to {@link POLL_MAX_MS}, with jitter. */
let POLL_MIN_MS = 10;
let POLL_MAX_MS = 150;

const LEASE_KEY_PREFIX = 'portal-admission:';

/** What the work of an admission is given. */
export interface PortalAdmissionScope {
  /**
   * Say, right after a write that takes a seat (and before anything else that can fail), how to take it back. Called when the
   * pool is over its ceiling once the work is over. Several writes may be named; they are taken back last first.
   */
  written(undo: () => Promise<void>): void;
}

/** The sections of workspaces the current async context already holds, with their scopes (a section that calls another one does not wait for itself). */
const holding = new AsyncLocalStorage<ReadonlyMap<string, PortalAdmissionScope>>();

/** For work that takes no lease: nothing is counted afterwards, so there is nothing to take back. */
const UNGUARDED: PortalAdmissionScope = { written: () => undefined };

/** Whether the workspace's portal pool has a ceiling that is enforced (hosted deployments that name one). */
async function ceilingApplies(tenantId: string): Promise<boolean> {
  const plan = await resolveTenantPlan(tenantId);
  const seats = plan.limits?.seats;
  return plan.mode !== 'off' && seats?.portal !== undefined && seats.portalCeiling !== undefined;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function busy(): PlanLimitError {
  return new PlanLimitError({
    code: 'tenant_concurrency_limited',
    message: 'New people are being admitted to this workspace right now. Try again in a moment.',
    kind: 'seats',
    dimension: 'portal',
    retryAfterMs: 1000,
  });
}

/**
 * Runs `work` (the seat check and the write that takes the seat) with no other admission of the workspace running anywhere.
 * Call it inside the workspace's tenant scope, like the seat counts. Errors of `work` pass through, the lease is freed either way.
 */
export async function withPortalAdmission<T>(tenantId: string, work: (scope: PortalAdmissionScope) => Promise<T>): Promise<T> {
  const outer = holding.getStore()?.get(tenantId);
  if (outer) return work(outer);
  if (!(await ceilingApplies(tenantId))) return work(UNGUARDED);

  const db = await getDatabase();
  const key = `${LEASE_KEY_PREFIX}${tenantId}`;
  const deadline = Date.now() + WAIT_MS;
  let pause = POLL_MIN_MS;
  for (;;) {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + LEASE_MS);
    if (await db.claimSchedulerLease(key, now, expiresAt)) {
      try {
        return await hold(tenantId, work);
      } finally {
        await db.releaseSchedulerLease(key, expiresAt).catch((error: unknown) => {
          // (it runs out by itself)
          log.warn('The portal admission lease could not be freed', { tenantId, error: error instanceof Error ? error.message : String(error) });
        });
      }
    }
    if (Date.now() >= deadline) throw busy();
    await sleep(Math.round(pause * (0.5 + Math.random())));
    pause = Math.min(POLL_MAX_MS, pause * 2);
  }
}

/** The work, then the second look (also when the work threw: a write it made before failing must not leave the pool over its ceiling). */
async function hold<T>(tenantId: string, work: (scope: PortalAdmissionScope) => Promise<T>): Promise<T> {
  const undos: Array<() => Promise<void>> = [];
  const scope: PortalAdmissionScope = { written: (undo) => { undos.push(undo); } };
  let result: T;
  try {
    result = await holding.run(new Map([...(holding.getStore() ?? []), [tenantId, scope]]), () => work(scope));
  } catch (error) {
    await settle(tenantId, undos);
    throw error; // (the failure of the work is what the caller is told, whatever the second look found)
  }
  if (await settle(tenantId, undos)) throw busy();
  return result;
}

/**
 * After the work: count the pool again. Over its ceiling means another admission got in meanwhile: take the writes back. Returns
 * whether the writes were taken back. Nothing written, nothing to count. Never throws (the caller has something else to say).
 */
async function settle(tenantId: string, undos: ReadonlyArray<() => Promise<void>>): Promise<boolean> {
  if (undos.length === 0) return false;
  let over: boolean;
  try {
    over = await portalPoolOverCeiling(tenantId);
  } catch (error) {
    // (like the seat check before the write, a pool that cannot be counted is not a reason to refuse the person)
    log.warn('The portal pool could not be counted after an admission', { tenantId, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
  if (!over) return false;
  for (const undo of [...undos].reverse()) {
    try {
      await undo();
    } catch (error) {
      log.error('The portal pool is over its ceiling after an admission; taking its write back failed', { tenantId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return true;
}

/** Tests: shorter lease and wait (restore with no argument). */
export function setPortalAdmissionTimingForTests(timing?: { leaseMs?: number; waitMs?: number; pollMinMs?: number; pollMaxMs?: number }): void {
  LEASE_MS = timing?.leaseMs ?? 15_000;
  WAIT_MS = timing?.waitMs ?? 10_000;
  POLL_MIN_MS = timing?.pollMinMs ?? 10;
  POLL_MAX_MS = timing?.pollMaxMs ?? 150;
}
