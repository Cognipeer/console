/**
 * Reconciliation for orphaned crawl jobs.
 *
 * A crawl whose process stopped (crash, OOM kill, a deploy that cut it off)
 * never reaches a terminal state on its own: `runCrawlJobLocal`'s `finally`
 * never ran, so the row stays `running`. Cancel doesn't help either: it only
 * stamps `cancelRequestedAt`, which the (now-dead) runner was to observe.
 *
 * A running crawl writes its job at least every CRAWL_HEARTBEAT_MS, so an
 * orphan is a `running` job nothing has written for CRAWL_STALE_MS. Other
 * nodes' crawls are live and are left alone: a node that boots (a rolling
 * deploy, a scale-up) must not restart them. The sweep runs at boot and then
 * every CHECK_INTERVAL_MS on one node at a time; each orphan is taken with a
 * guarded write, so two nodes never restart the same one.
 *
 * An orphan is, by default, restarted from scratch: reset to `queued`, its
 * restart tally bumped, re-published (the new run drops the partial results
 * when it claims the job). After MAX_ORPHAN_RESTARTS it is failed instead
 * (guards against a crash-looping crawl). CRAWLER_RESTART_ORPHANED_RUNS=false
 * fails orphans outright for manual re-run. An orphan with a cancel request
 * is canceled.
 *
 * With the in-memory queue (no Redis — see docker-compose.yml) this process is
 * the only runner, so at boot every `running` job is an orphan; and a message
 * published before the restart was lost with the process, so every `queued`
 * job is published again at boot (the claim makes a duplicate a no-op).
 *
 * A job put back to `queued` (here, or given back at shutdown) carries a
 * publish-pending mark until its message is sent: when the publish fails, a
 * later tick publishes it again instead of leaving it queued until a boot.
 */

import { getConfig } from '@/lib/core/config';
import { getDatabase, runWithTenantScope } from '@/lib/database';
import { createLogger } from '@/lib/core/logger';
import { getCache } from '@/lib/core/cache';
import { getQueue } from '@/lib/core/queue';
import {
  CRAWL_STALE_MS,
  PUBLISH_PENDING_KEY,
  newPublishPendingMark,
  publishCrawlRun,
  publishRequeuedCrawlRun,
} from './crawlerJobService';

const logger = createLogger('crawler:reconcile');

/** How long a job put back to `queued` is left to the node that did it before a tick publishes it again. */
const PUBLISH_RETRY_AFTER_MS = 30_000;

function logPublishFailure(jobId: string, error: unknown): void {
  logger.warn('Could not queue a crawl job; a later reconcile tick tries again', {
    jobId,
    error: error instanceof Error ? error.message : String(error),
  });
}

const ORPHANED_RUNNING_MESSAGE =
  'Crawl job orphaned by a server restart before it finished. Please re-run the crawler.';

// How many times a single job may be auto-restarted after being orphaned by a
// restart. Bounded on purpose: a crawl that reliably crashes the process (e.g.
// OOM on a huge PDF) would otherwise restart → crash → restart forever and take
// the whole service down with it (see [[prod-crash-analysis-crawler]]). After
// the cap the job is failed so an operator can look at it.
const MAX_ORPHAN_RESTARTS = 2;

const CHECK_INTERVAL_MS = 30_000;
const SCHEDULER_LOCK_KEY = 'scheduler:crawl-job-reconciler';
const SCHEDULER_LOCK_TTL_SECONDS = 5 * 60;

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let running = false;

export interface CrawlReconcileResult {
  tenantsScanned: number;
  failedRunningJobs: number;
  restartedRunningJobs: number;
  canceledRunningJobs: number;
  requeuedJobs: number;
}

export async function reconcileOrphanedCrawlJobs(
  opts: { boot?: boolean } = {},
): Promise<CrawlReconcileResult> {
  const mainDb = await getDatabase();
  const tenants = await mainDb.listTenants();
  const queue = await getQueue();
  // Auto-restart interrupted crawls by default (bounded per job below). Set
  // CRAWLER_RESTART_ORPHANED_RUNS=false to instead fail them for manual re-run.
  const autoRestart = getConfig().queues.crawlerRestartOrphanedRuns;
  const inProcessQueue = queue.name === 'memory';
  const now = Date.now();
  // With the in-memory queue nothing else can be running a crawl at boot.
  const staleBefore = new Date(opts.boot && inProcessQueue ? now + 1 : now - CRAWL_STALE_MS);

  const result: CrawlReconcileResult = {
    tenantsScanned: 0,
    failedRunningJobs: 0,
    restartedRunningJobs: 0,
    canceledRunningJobs: 0,
    requeuedJobs: 0,
  };

  for (const tenant of tenants) {
    if (!tenant.dbName || !tenant._id) continue;
    result.tenantsScanned += 1;
    const tenantId = String(tenant._id);

    try {
      const dbName = tenant.dbName;
      await runWithTenantScope(dbName, async (tenantDb) => {
        const runningJobs = await tenantDb.listCrawlJobs(tenantId, { status: 'running' });
        for (const job of runningJobs) {
          if (job.updatedAt && job.updatedAt.getTime() >= staleBefore.getTime()) continue;
          const jobId = String(job._id);
          const guard = { updatedBefore: staleBefore };
          const endedAt = new Date();
          const durationMs = job.startedAt ? endedAt.getTime() - job.startedAt.getTime() : undefined;

          if (job.cancelRequestedAt) {
            const canceled = await tenantDb.finalizeCrawlJob(jobId, tenantId, { status: 'canceled', endedAt, durationMs }, guard);
            if (canceled) result.canceledRunningJobs += 1;
            continue;
          }

          const priorRestarts = Number(
            (job.metadata as Record<string, unknown> | undefined)?.orphanRestarts ?? 0,
          );
          if (autoRestart && priorRestarts < MAX_ORPHAN_RESTARTS) {
            // Back to `queued` with a guarded write (two nodes cannot restart the same crawl). The earlier run's
            // results are dropped when the new run claims the job (crawlerJobService), not here.
            const reset = await tenantDb.finalizeCrawlJob(jobId, tenantId, {
              // The previous attempt's timing and error are cleared: null clears it on every provider; an undefined field is left as it was.
              status: 'queued',
              startedAt: null as unknown as undefined,
              endedAt: null as unknown as undefined,
              durationMs: null as unknown as undefined,
              pagesProcessed: 0,
              filesProcessed: 0,
              errorsCount: 0,
              limitReached: false,
              errorMessage: null as unknown as undefined,
              // Marked until its queue message is sent: a publish that fails is tried again below, on a later tick.
              metadata: { ...(job.metadata ?? {}), orphanRestarts: priorRestarts + 1, [PUBLISH_PENDING_KEY]: newPublishPendingMark() },
            }, guard);
            if (reset) {
              result.restartedRunningJobs += 1;
              await publishRequeuedCrawlRun(tenantDb, { tenantDbName: dbName, tenantId, projectId: job.projectId }, reset)
                .catch((error: unknown) => logPublishFailure(jobId, error));
            }
          } else {
            const finalized = await tenantDb.finalizeCrawlJob(jobId, tenantId, {
              status: 'failed',
              endedAt,
              durationMs,
              errorMessage: autoRestart
                ? `${ORPHANED_RUNNING_MESSAGE} (gave up after ${MAX_ORPHAN_RESTARTS} auto-restarts)`
                : ORPHANED_RUNNING_MESSAGE,
            }, guard);
            if (finalized) result.failedRunningJobs += 1;
          }
        }

        // Queued jobs whose queue message may be missing: at boot, every one (with the in-memory queue its message
        // went with the process); on every tick, the ones put back to `queued` whose publish has not worked yet
        // (left for PUBLISH_RETRY_AFTER_MS first, so the node that put one back can publish it itself).
        const retryBefore = now - PUBLISH_RETRY_AFTER_MS;
        const queuedJobs = await tenantDb.listCrawlJobs(tenantId, { status: 'queued' });
        for (const job of queuedJobs) {
          const marked = Boolean((job.metadata as Record<string, unknown> | undefined)?.[PUBLISH_PENDING_KEY]);
          const due = opts.boot || (marked && (!job.updatedAt || job.updatedAt.getTime() < retryBefore));
          if (!due) continue;
          const jobCtx = { tenantDbName: dbName, tenantId, projectId: job.projectId };
          const published = marked
            ? publishRequeuedCrawlRun(tenantDb, jobCtx, job)
            : publishCrawlRun(jobCtx, String(job._id));
          await published.then(
            () => { result.requeuedJobs += 1; },
            (error: unknown) => logPublishFailure(String(job._id), error),
          );
        }
      });
    } catch (error) {
      logger.warn('Failed to reconcile tenant crawl jobs', {
        error: error instanceof Error ? error.message : String(error),
        tenantDbName: tenant.dbName,
        tenantSlug: tenant.slug,
      });
    }
  }

  if (result.failedRunningJobs > 0 || result.restartedRunningJobs > 0 || result.canceledRunningJobs > 0 || result.requeuedJobs > 0) {
    logger.info('Reconciled orphaned crawl jobs', { ...result, boot: Boolean(opts.boot) });
  }

  return result;
}

async function runOnce(): Promise<void> {
  if (running) return;
  running = true;
  let lockToken: string | undefined;
  try {
    const cache = await getCache();
    lockToken = await cache.acquireLock(SCHEDULER_LOCK_KEY, SCHEDULER_LOCK_TTL_SECONDS);
    if (!lockToken) return;
    await reconcileOrphanedCrawlJobs();
  } catch (error) {
    logger.error('Crawl job reconcile tick failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    if (lockToken) {
      try {
        const cache = await getCache();
        await cache.releaseLock(SCHEDULER_LOCK_KEY, lockToken);
      } catch (error) {
        logger.warn('Failed to release crawl job reconciler lock', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    running = false;
  }
}

/** Sweeps for orphaned crawls every CHECK_INTERVAL_MS (one node per tick). */
export function startCrawlJobReconciler(): void {
  if (schedulerTimer !== null) return;
  schedulerTimer = setInterval(() => {
    void runOnce();
  }, CHECK_INTERVAL_MS);
  if (schedulerTimer.unref) schedulerTimer.unref();
}

export function stopCrawlJobReconciler(): void {
  if (schedulerTimer === null) return;
  clearInterval(schedulerTimer);
  schedulerTimer = null;
}
