/**
 * Runs the external-account sweep (externalLifecycle.ts) on the queue provider (BullMQ with Redis, in-process without):
 *
 *   tick    every {@link TICK_EVERY_MS}, once per cluster: one `sweep` job per workspace
 *   sweep   one workspace: disable the external accounts that stopped coming, remove the profile of those disabled long
 *           enough
 *
 * Hosted (plan limits on) deployments only: that is where an external account takes a portal seat worth giving back. An
 * on-prem deployment does not meter seats, and nothing about its accounts changes.
 */

import { createLogger } from '@/lib/core/logger';
import { getQueue } from '@/lib/core/queue';
import type { JobContext, QueuePayload } from '@/lib/core/queue';
import { getDatabase } from '@/lib/database';
import { planLimitsActive } from '@/lib/limits/mode';
import { sweepExternalAccounts } from './externalLifecycle';

const log = createLogger('iam:external-lifecycle:scheduler');

export const EXTERNAL_LIFECYCLE_QUEUE = 'external-accounts';
const TICK_EVERY_MS = 6 * 3_600_000;
/** A second tick in the same bucket does not double the jobs. */
const BUCKET_MS = 3_600_000;
const BOOT_TICK_DELAY_MS = 5 * 60_000;

/** Queues one sweep per workspace. Resolves how many. */
export async function enqueueExternalSweeps(now = Date.now()): Promise<number> {
  const queue = await getQueue();
  const tenants = await (await getDatabase()).listTenants();
  const bucket = Math.floor(now / BUCKET_MS);
  let queued = 0;
  for (const tenant of tenants) {
    if (!tenant.dbName || !tenant._id) continue;
    await queue.publish(
      EXTERNAL_LIFECYCLE_QUEUE,
      'sweep',
      { tenantDbName: tenant.dbName, tenantId: String(tenant._id) },
      { attempts: 1, dedupKey: `external-sweep-${tenant.dbName}-${bucket}` },
    );
    queued += 1;
  }
  return queued;
}

export async function handleExternalLifecycleJob(ctx: JobContext<QueuePayload>): Promise<unknown> {
  if (!planLimitsActive()) return { skipped: true };
  if (ctx.name === 'tick') return { queued: await enqueueExternalSweeps() };
  if (ctx.name === 'sweep') {
    const { tenantDbName, tenantId } = ctx.data as Record<string, unknown>;
    if (typeof tenantDbName !== 'string' || !tenantDbName || typeof tenantId !== 'string' || !tenantId) return { skipped: true };
    return sweepExternalAccounts({ tenantDbName, tenantId });
  }
  throw new Error(`Unknown external-account job: ${ctx.name}`);
}

let started = false;

/** Registers the consumer on every node and, on hosted deployments, the cluster-wide tick. */
export async function startExternalLifecycleScheduler(): Promise<void> {
  if (started) return;
  started = true;
  const queue = await getQueue();
  queue.consume(EXTERNAL_LIFECYCLE_QUEUE, handleExternalLifecycleJob, { concurrency: 1 });
  if (!planLimitsActive()) return;
  await queue.schedule('external-accounts-tick', EXTERNAL_LIFECYCLE_QUEUE, 'tick', {}, { everyMs: TICK_EVERY_MS });
  // The first sweep a little after boot, not a whole interval later.
  await queue.publish(EXTERNAL_LIFECYCLE_QUEUE, 'tick', {}, {
    attempts: 1,
    delayMs: BOOT_TICK_DELAY_MS,
    dedupKey: `external-accounts-boot-${Math.floor(Date.now() / BUCKET_MS)}`,
  });
  log.info('External-account lifecycle started', { everyHours: TICK_EVERY_MS / 3_600_000 });
}
