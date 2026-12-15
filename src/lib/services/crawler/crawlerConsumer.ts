/**
 * Crawler queue consumer – registered on every node at bootstrap.
 *
 * Drains the crawler queue and runs each job via `runCrawlJobLocal`. It is
 * the executor for:
 *   - async runs (the default for the HTTP API / dashboard): the service
 *     `publish()`es the job and returns immediately, and this consumer picks
 *     it up — including on single-node in-memory deployments;
 *   - multi-node BullMQ sync runs forwarded to a specific node via
 *     `routeInstanceCall`.
 *
 * For single-node sync runs the service short-circuits to the local handler
 * directly, so this consumer isn't involved.
 */

import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import { onShutdownStart, registerShutdownHandler } from '@/lib/core/lifecycle';
import { runJobUnderLease } from '@/lib/services/planLeases';
import { getQueue, type JobContext, type QueuePayload } from '@/lib/core/queue';
import { queueNameFor } from '@/lib/core/cluster';
import { handOffLocalCrawls, runCrawlJobLocal, startCrawlHandOff } from './crawlerJobService';
import type { CrawlerContext } from './types';

const log = createLogger('crawler.consumer');
let started = false;

interface RunPayload {
  ctx: CrawlerContext;
  jobId: string;
}

/**
 * Concurrent crawl jobs per node.
 *
 * Kept lower than the other consumers on purpose: a single job already fans out
 * to as many as 16 concurrent fetches and may drive a Chromium instance, so the
 * real footprint is this number multiplied by that fan-out.
 */
const concurrency = () => getConfig().queues.crawlerRunConcurrency;

/**
 * How long a shutdown waits for its crawls to stop at their next page and go
 * back to the queue. Pages already being saved finish first; a crawl not back
 * by then is restarted by the orphan sweep once it goes stale.
 */
const HANDOFF_WAIT_MS = 3_000;

export async function startCrawlerQueueConsumer(): Promise<void> {
  if (started) return;
  const queue = await getQueue();
  queue.consume(queueNameFor('crawler'), async (ctx: JobContext<QueuePayload>) => {
    if (ctx.name === 'crawler.run') {
      const payload = ctx.data as unknown as RunPayload;
      // Plan limit (crawler jobs): one 'crawler' lease per crawl job; a full pool requeues it with a delay.
      const leased = await runJobUnderLease({
        tenantId: payload.ctx.tenantId,
        holderId: payload.jobId,
        queueName: queueNameFor('crawler'),
        jobName: 'crawler.run',
        pool: 'crawler',
        payload: payload as unknown as QueuePayload,
        run: () => runCrawlJobLocal(payload.ctx, payload.jobId),
      });
      return { ok: true, ...(leased.deferred ? { deferred: true } : {}) };
    }
    throw new Error(`Unknown crawler job: ${ctx.name}`);
  }, { concurrency: concurrency() });
  // Crawls start stopping as soon as a shutdown starts; the handler (registered
  // after the queue's, so it runs before it) waits for them to be back on the
  // queue before the workers close.
  onShutdownStart(startCrawlHandOff);
  registerShutdownHandler('crawler-runs', async () => {
    await handOffLocalCrawls(HANDOFF_WAIT_MS);
  });
  started = true;
  log.info('Crawler queue consumer registered', { concurrency: concurrency() });
}
