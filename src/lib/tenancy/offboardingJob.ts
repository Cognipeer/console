/**
 * The tenant offboarding runs (./offboarding.ts): an hourly cluster-wide tick on the `tenant-offboarding` queue, and
 * the process's set of closed tenant databases (../database/tenantClosure).
 *
 * The tick runs whatever the retention engine's switches say: offboarding only acts on an explicit deletion request.
 */
import { createLogger } from '@/lib/core/logger';
import { getQueue, type JobContext, type QueuePayload } from '@/lib/core/queue';
import { armTenantClosureGuard, startClosedTenantRefresh } from '@/lib/database/tenantClosure';
import { listClosedTenantDbNames, runOffboardingPass } from './offboarding';

const log = createLogger('tenant-offboarding');

export const OFFBOARDING_QUEUE = 'tenant-offboarding';
const HOUR_MS = 3_600_000;
const BOOT_TICK_DELAY_MS = 3 * 60_000;

export async function handleOffboardingJob(ctx: JobContext<QueuePayload>): Promise<unknown> {
  if (ctx.name !== 'tick') throw new Error(`Unknown tenant offboarding job: ${ctx.name}`);
  const outcomes = await runOffboardingPass();
  if (Object.keys(outcomes).length > 0) log.info('Tenant offboarding pass', { outcomes });
  return { outcomes };
}

let started = false;

/** Registers the consumer and the hourly tick (and one shortly after boot). */
export async function startTenantOffboarding(): Promise<void> {
  if (started) return;
  started = true;
  const queue = await getQueue();
  queue.consume(OFFBOARDING_QUEUE, handleOffboardingJob, { concurrency: 1 });
  await queue.schedule('tenant-offboarding-tick', OFFBOARDING_QUEUE, 'tick', {}, { everyMs: HOUR_MS });
  await queue.publish(OFFBOARDING_QUEUE, 'tick', {}, {
    attempts: 1,
    delayMs: BOOT_TICK_DELAY_MS,
    dedupKey: `tenant-offboarding-boot-${Math.floor(Date.now() / HOUR_MS)}`,
  });
}

/** Loads the closed tenants before anything binds a tenant database, then every minute. */
/**
 * From now on no tenant database is bound until the closed tenants have been read (the server, first thing at boot):
 * a node that cannot read them refuses tenant work as unavailable instead of serving a closed tenant.
 */
export function armClosedTenantGuard(): void {
  armTenantClosureGuard();
}

export function startClosedTenantGuard(): Promise<void> {
  return startClosedTenantRefresh(listClosedTenantDbNames, (error) => {
    log.warn('Could not reload the closed tenants; keeping the last set', { error: String(error) });
  });
}
