/**
 * Crawl job runner – the function the queue consumer (and single-node
 * fast path) calls to actually execute a queued CrawlJob.
 *
 * Pulls the job's plan snapshot, streams pages from the engine, writes
 * each result to the DB, optionally ingests into RAG, fires per-page
 * and end-of-run webhooks, and updates job counters as work progresses.
 */

import { randomUUID } from 'node:crypto';

import { assertServiceEnabled } from '@/lib/services/availability/serviceAvailability';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import { getQueue, type QueuePayload } from '@/lib/core/queue';
import { queueNameFor } from '@/lib/core/cluster';
import { runWithTenantScope, type DatabaseProvider } from '@/lib/database';
import type { ICrawlJob, ICrawlPlanSnapshot } from '@/lib/database';
import { addMonthlyUsage, checkMonthlyAllowance, resolveTenantPlan } from '@/lib/limits';
import { crawl } from './engine';
import type { CrawlPlan, PageResult } from './engine';
import { openHttpConfig } from './httpConfigSecrets';
import { recordUsageEvent } from '@/lib/services/usage/usageEvents';
import { recordServiceUsage, serviceQuotaContext } from '@/lib/quota/serviceQuota';
import { sendCrawlerWebhook } from './crawlerWebhook';
import { ingestCrawlPage } from './crawlerRagBridge';
import { crawlerExtractionDeps } from './ocrExtractor';
import type { CrawlerContext } from './types';

const logger = createLogger('crawler:job');

// In-process cancel registry. Cross-node cancellation lands in Faz 2.
const cancelRequested = new Set<string>();

export function markJobCancelRequested(jobId: string): void {
  cancelRequested.add(jobId);
}

/**
 * A running crawl writes its job at least this often (progress, or a bare
 * heartbeat when no page finishes), so a crawl whose process stopped can be
 * told apart from one that is still running on another node.
 */
export const CRAWL_HEARTBEAT_MS = 15_000;
/** A running crawl not written for this long has lost its runner (six missed heartbeats). */
export const CRAWL_STALE_MS = 90_000;

const RESTARTED_BY_SHUTDOWN_MESSAGE =
  'Crawl job stopped by a server restart before it finished. Please re-run the crawler.';

/** Crawls running in this process, so a shutdown can give them back to the queue. */
const localCrawls = new Map<string, { handOff: () => void; done: Promise<void> }>();

/** Queue a crawl job's run. `attempts: 1`: the job row, not the queue, decides whether it runs again. */
export async function publishCrawlRun(ctx: CrawlerContext, jobId: string): Promise<void> {
  const queue = await getQueue();
  const payload = { ctx, jobId } as unknown as QueuePayload;
  await queue.publish(queueNameFor('crawler'), 'crawler.run', payload, { attempts: 1 });
}

/**
 * The metadata mark of a job put back to `queued` (a restarted orphan, a crawl given back at shutdown) whose queue
 * message may not have been sent. It is written together with the `queued` status and cleared once the publish
 * worked, so a publish that fails, or a process that stops in between, leaves a job the periodic reconcile publishes
 * again (crawlerJobReconciler.ts). The claim makes a duplicate message a no-op.
 *
 * Its value is a token new to each requeue, and the clear applies only while the stored mark is still that token
 * (`clearCrawlJobPublishPending`): a late acknowledgement of an earlier publish never clears a later requeue's mark.
 */
export const PUBLISH_PENDING_KEY = 'publishPending';

/** A new publish-pending mark, for the write that puts a job back to `queued`. */
export function newPublishPendingMark(): string {
  return randomUUID();
}

/** Publishes the run of a job put back to `queued`, then clears its publish-pending mark. Throws when the publish fails. */
export async function publishRequeuedCrawlRun(
  db: DatabaseProvider,
  ctx: CrawlerContext,
  job: { _id?: unknown; tenantId?: string; metadata?: Record<string, unknown> | null },
): Promise<void> {
  const jobId = String(job._id);
  await publishCrawlRun(ctx, jobId);
  const token = job.metadata?.[PUBLISH_PENDING_KEY];
  if (typeof token !== 'string') return;
  const metadata: Record<string, unknown> = { ...(job.metadata ?? {}) };
  delete metadata[PUBLISH_PENDING_KEY];
  // Cleared only while the mark is still this requeue's (a mark left by a failed clear only costs one more, ignored, message).
  await db.clearCrawlJobPublishPending(jobId, ctx.tenantId, token, metadata).catch((err: unknown) => {
    logger.warn('Could not clear the publish-pending mark of a crawl job', { jobId, error: err instanceof Error ? err.message : String(err) });
  });
}

/** Shutdown start: every crawl this process runs stops at its next page (idempotent; does not wait). */
export function startCrawlHandOff(): void {
  for (const crawl of localCrawls.values()) crawl.handOff();
}

/**
 * Shutdown: every crawl this process runs stops at its next page and goes back
 * to `queued` for another node, instead of being cut off and found orphaned
 * only after CRAWL_STALE_MS. Waits up to `timeoutMs` for them; a crawl that has
 * not given its job back by then is left to the orphan sweep.
 */
export async function handOffLocalCrawls(timeoutMs: number): Promise<{ handedOff: number; pending: number }> {
  const crawls = [...localCrawls.values()];
  if (crawls.length === 0) return { handedOff: 0, pending: 0 };
  let settled = 0;
  startCrawlHandOff();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(crawls.map((crawl) => crawl.done.then(() => { settled += 1; }))),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  clearTimeout(timer);
  const result = { handedOff: settled, pending: crawls.length - settled };
  logger.info('Crawls handed back to the queue at shutdown', result);
  return result;
}

export function snapshotToPlan(snapshot: ICrawlPlanSnapshot): CrawlPlan {
  // The plan snapshot's `http` is sealed at rest (see `httpConfigSecrets.ts`)
  // — this is the one place execution is allowed to recover the plaintext
  // bearer token / basic-auth password / cookie values to actually reach
  // the target site. Every read path (serializeJob) must keep masking it.
  const http = openHttpConfig(snapshot.http);
  return {
    seeds: snapshot.seeds ?? [],
    engine: snapshot.engine ?? 'auto',
    maxDepth: snapshot.maxDepth ?? 0,
    maxPages: snapshot.maxPages ?? 0,
    autoCrawl: snapshot.autoCrawl ?? false,
    scope: {
      sameDomainOnly: snapshot.scope?.sameDomainOnly ?? true,
      includeSubdomains: snapshot.scope?.includeSubdomains ?? false,
      allowList: snapshot.scope?.allowList,
      blockList: snapshot.scope?.blockList,
    },
    http: {
      userAgent: http.userAgent,
      acceptLanguage: http.acceptLanguage,
      timeoutMs: http.timeoutMs,
      maxConcurrency: http.maxConcurrency,
      retries: http.retries,
      headers: http.headers,
      cookies: http.cookies?.map((c) => ({ ...c, value: c.value ?? '' })),
      basicAuth: http.basicAuth
        ? { username: http.basicAuth.username, password: http.basicAuth.password ?? '' }
        : undefined,
      bearerToken: http.bearerToken,
      allowPrivateNetwork: http.allowPrivateNetwork,
      allowInsecureTls: http.allowInsecureTls,
      blockTrackers: http.blockTrackers,
      blockedHosts: http.blockedHosts,
    },
    downloadableMimes: snapshot.downloadableMimes,
    markdownOptions: snapshot.markdownOptions,
  };
}

/**
 * Public entry point. Pins the tenant DB via ALS for the entire run so no
 * concurrent request for another tenant can redirect this job's writes, then
 * delegates to the inner runner.
 */
export async function runCrawlJobLocal(
  ctx: CrawlerContext,
  jobId: string,
): Promise<void> {
  return runWithTenantScope(ctx.tenantDbName, (db) =>
    runCrawlJobInner(db, ctx, jobId));
}

async function runCrawlJobInner(
  db: DatabaseProvider,
  ctx: CrawlerContext,
  jobId: string,
): Promise<void> {
  const startedAt = new Date();
  // Atomic queued -> running transition (CAS on `status`). If this returns
  // `null`, another consumer already claimed the job — a duplicate/
  // redelivered queue message MUST NOT re-run it (duplicate crawl results,
  // duplicate RAG ingestion, duplicate signed webhooks otherwise).
  const job = await db.claimCrawlJob(jobId, ctx.tenantId, startedAt);
  if (!job) {
    logger.info('Crawl job already claimed or not queued; skipping duplicate run', { jobId });
    return;
  }
  logger.info('Crawl job started', { jobId, crawlerKey: job.crawlerKey });

  let release!: () => void;
  const done = new Promise<void>((resolve) => { release = resolve; });
  try {
    await runClaimedCrawl(db, ctx, job, startedAt, done);
  } finally {
    localCrawls.delete(jobId);
    release();
  }
}

async function runClaimedCrawl(
  db: DatabaseProvider,
  ctx: CrawlerContext,
  job: ICrawlJob,
  startedAt: Date,
  done: Promise<void>,
): Promise<void> {
  const jobId = String(job._id);
  const plan = snapshotToPlan(job.planSnapshot);
  const abort = new AbortController();

  // Set by a shutdown: stop at the next page and give the job back to the queue.
  let handedOff = false;
  // Set when the job is no longer this run's (it was restarted elsewhere after
  // this process stalled): stop, and leave the job to the run that has it.
  let lost = false;
  let crawlFinished = false;
  localCrawls.set(jobId, { handOff: () => { handedOff = true; abort.abort(); }, done });

  // An earlier run of this job (restarted after its runner stopped) may have
  // left results; this run writes them all again.
  const meta = job.metadata as Record<string, unknown> | undefined;
  if (meta?.orphanRestarts || meta?.handoffs) await db.deleteCrawlResultsByJob(jobId);

  const markLost = (): void => {
    if (!lost) logger.warn('Crawl job is no longer this run\'s; stopping', { jobId });
    lost = true;
    abort.abort();
  };

  // The heartbeat keeps the job visibly alive when no page finishes for a
  // while (a slow fetch, a large file), and notices a cancel from another node
  // or a job that moved on without this run.
  const heartbeat = setInterval(() => {
    void db.touchCrawlJob(jobId, ctx.tenantId, startedAt).then((current) => {
      if (!current) {
        markLost();
      } else if (current.cancelRequestedAt && !cancelRequested.has(jobId)) {
        cancelRequested.add(jobId);
        abort.abort();
      }
    }).catch((err: unknown) => {
      logger.warn('Crawl job heartbeat failed', { jobId, error: err instanceof Error ? err.message : String(err) });
    });
  }, CRAWL_HEARTBEAT_MS);
  heartbeat.unref?.();

  let pagesProcessed = 0;
  let filesProcessed = 0;
  let errorsCount = 0;
  let limitReached = false;
  let failureMessage: string | undefined;

  // Pages are persisted as concurrently as the engine fetches them (same
  // clamp as the engine's). Persisting is the expensive half when RAG is on —
  // chunk + embed + vector upsert takes as long as a fetch or longer — so
  // awaiting it page by page held the whole run to one page at a time,
  // whatever maxConcurrency said.
  const pageConcurrency = Math.min(Math.max(1, plan.http.maxConcurrency ?? 5), 16);
  const persisting = new Set<Promise<void>>();
  let persistFailure: unknown;

  // Progress counters go through one serialized, coalescing writer: pages now
  // finish out of order, and parallel writes of absolute counters could land
  // an older (smaller) snapshot last. One write runs, at most one more waits,
  // and the waiting one reads the counters when it actually runs. Each write is
  // guarded by this run's claim: once the job was restarted elsewhere, it
  // writes nothing (the new run's counters stay) and this run stops.
  let progress: Promise<void> = Promise.resolve();
  let progressQueued = false;
  const writeProgress = (): void => {
    if (progressQueued || lost) return;
    progressQueued = true;
    progress = progress
      .then(async () => {
        progressQueued = false;
        if (lost) return;
        const updated = await db.finalizeCrawlJob(jobId, ctx.tenantId, {
          pagesProcessed,
          filesProcessed,
          errorsCount,
          limitReached,
        }, { startedAt });
        if (!updated) {
          markLost();
          return;
        }
        // Cross-node cancellation: a cancel request may have been recorded by
        // a different node than the one running this job. `cancelRequestedAt`
        // rides along on the progress update (no extra DB round trip), so it's
        // observed here even without any pub/sub between nodes.
        if (updated?.cancelRequestedAt && !cancelRequested.has(jobId)) {
          logger.info('Cross-node cancel request observed; aborting crawl', { jobId });
          cancelRequested.add(jobId);
          abort.abort();
        }
      })
      .catch((err: unknown) => {
        persistFailure ??= err;
      });
  };

  // Plan limit (monthly crawler pages): count each processed page, and in enforcing mode stop the crawl once the
  // allowance is used up. Never throws; a no-op when limits are off for the tenant.
  let allowanceStopped = false;
  const meterCrawledPage = async (): Promise<void> => {
    try {
      await addMonthlyUsage(ctx.tenantId, 'crawlerPages', 1);
      if (allowanceStopped) return;
      const plan = await resolveTenantPlan(ctx.tenantId);
      if (plan.mode !== 'on') return;
      const decision = await checkMonthlyAllowance({ tenantId: ctx.tenantId, meter: 'crawlerPages', source: { type: 'job', id: jobId } });
      if (!decision.allowed) {
        allowanceStopped = true;
        limitReached = true;
        logger.info('Monthly crawler page allowance used up; stopping crawl', { jobId });
        abort.abort();
      }
    } catch (err) {
      logger.warn('Crawler page allowance check failed', { jobId, error: err instanceof Error ? err.message : String(err) });
    }
  };

  // Whether this run still owns the job, asked of the database (the heartbeat
  // only notices every CRAWL_HEARTBEAT_MS). A failed check keeps going: the
  // heartbeat and the guarded progress write still stop a run that lost it.
  const stillOwnsJob = async (): Promise<boolean> => {
    if (lost) return false;
    const current = await db.touchCrawlJob(jobId, ctx.tenantId, startedAt).catch(() => undefined);
    if (current === null) markLost();
    return !lost;
  };

  const handlePage = async (page: PageResult): Promise<void> => {
    // A page that arrives after the job moved on is not this run's to keep.
    if (lost) return;
    // Persisting can outlast the claim (the job restarted elsewhere meanwhile):
    // persistPage asks the database whether this run still owns the job before
    // it ingests or writes anything and again once the row landed, so counting,
    // metering and the page webhook happen only for a page written while this
    // run owned the job, and the run that has the job now does not see them twice.
    const written = await persistPage(db, ctx, job, page, stillOwnsJob);
    if (!written || lost) return;
    if (page.type === 'html') {
      pagesProcessed += 1;
      await meterCrawledPage();
      // Metering awaits I/O: the heartbeat may have found the job claimed again meanwhile.
      if (lost) return;
    } else if (page.type === 'file') filesProcessed += 1;
    else if (page.type === 'error') {
      errorsCount += 1;
      // Page-level errors were previously only ever persisted to
      // `crawl_results` (visible if someone happens to open this exact
      // job's result row in the UI) and never written to the
      // application logs — logging them here means they show up
      // alongside every other server-side log line during the run.
      logger.error('Crawl page failed', {
        jobId,
        url: page.url,
        parentUrl: page.parentUrl,
        error: page.errorMessage,
      });
    }

    if (plan.maxPages > 0 && pagesProcessed + filesProcessed >= plan.maxPages) {
      limitReached = true;
    }
    writeProgress();

    if ((page.type === 'html' || page.type === 'file') && sendsPageWebhook(job)) {
      // The page is announced only by a run that still owns its job, asked of
      // the database right before the delivery starts (a run that lost the job
      // after the row landed leaves the announcement to the run that has it).
      if (!(await stillOwnsJob())) return;
      // A failed per-page webhook delivery used to vanish with no trace at
      // all (neither logs nor DB) — log it so a misconfigured/unreachable
      // webhook endpoint is actually visible instead of silently dropped.
      await fireWebhook(job, page, written.ragDocumentId, 'page').catch((err) => {
        logger.warn('Per-page webhook delivery failed', {
          jobId,
          url: page.url,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  };

  // The for-await loop below only gets a chance to check `cancelRequested`
  // BETWEEN pages the engine yields, while up to `maxConcurrency` fetches are
  // in flight inside it. `abort.signal` is what actually interrupts those
  // axios/Playwright requests, so waiting for the next page to arrive before
  // aborting is exactly the "I clicked Cancel and it just stays Running"
  // symptom. Poll the same-node flag on a short timer instead, so
  // `abort.abort()` fires within a fraction of a second of the button being
  // clicked, regardless of what the generator is doing.
  const cancelPollTimer = setInterval(() => {
    if (!abort.signal.aborted && cancelRequested.has(jobId)) {
      abort.abort();
    }
  }, 250);

  try {
    // After the claim and inside the try: a queued job whose service has been
    // switched off ends as failed (summary webhook included) and is not retried.
    await assertServiceEnabled({ tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId }, 'crawler');
    for await (const page of crawl(plan, {
      logger: {
        info: (m, meta) => logger.info(m, { jobId, ...meta }),
        warn: (m, meta) => logger.warn(m, { jobId, ...meta }),
        error: (m, meta) => logger.error(m, { jobId, ...meta }),
      },
      signal: abort.signal,
      // Present only when the plan turns OCR on; a crawl without it is untouched.
      ...crawlerExtractionDeps(ctx, plan.markdownOptions, 'background'),
    })) {
      if (cancelRequested.has(jobId)) {
        abort.abort();
        break;
      }

      const task: Promise<void> = handlePage(page)
        .catch((err: unknown) => {
          persistFailure ??= err;
        })
        .finally(() => persisting.delete(task));
      persisting.add(task);
      // Pulling the next page only once a slot is free is the backpressure:
      // the engine stops fetching ahead while every slot is busy persisting.
      if (persisting.size >= pageConcurrency) await Promise.race(persisting);
      if (persistFailure) throw persistFailure;
    }
    // Every page is fetched: a shutdown from here on lets the run finish
    // rather than start it over elsewhere.
    crawlFinished = !abort.signal.aborted;
    await Promise.all(persisting);
    await progress;
    if (persistFailure) throw persistFailure;
  } catch (err) {
    failureMessage = err instanceof Error ? err.message : String(err);
    errorsCount += 1;
    logger.error('Crawl job failed', { jobId, error: failureMessage });
  } finally {
    // Pages already handed to a persist belong to this run even when it ended
    // early (cancel, failure): let them land so the final counters include them.
    await Promise.allSettled(persisting);
    await progress;
    clearInterval(cancelPollTimer);
    clearInterval(heartbeat);
    const canceled = cancelRequested.has(jobId);
    cancelRequested.delete(jobId);
    if (lost) {
      logger.warn('Crawl run stopped without an outcome: its job runs elsewhere now', { jobId });
    } else if (handedOff && !canceled && !crawlFinished) {
      await giveBack(db, ctx, job, startedAt);
    } else {
      await finish(canceled);
    }
  }

  async function finish(canceled: boolean): Promise<void> {
    const endedAt = new Date();
    const durationMs = endedAt.getTime() - startedAt.getTime();
    // Persisted job status must reflect ALL failures, not just a thrown
    // exception from the crawl generator itself. Per-page failures (TLS
    // errors, 404s, timeouts, etc.) are streamed as `page.type === 'error'`
    // and rolled into `errorsCount` above — without checking it here, a run
    // with 50 good pages and 20 broken ones was persisted to the DB as
    // `succeeded`, and the UI had no correct status to ever display.
    const hadFailure = Boolean(failureMessage) || errorsCount > 0;
    const processedAny = pagesProcessed + filesProcessed > 0;
    const status: ICrawlJob['status'] = canceled
      ? 'canceled'
      : !hadFailure
        ? 'succeeded'
        : processedAny
          ? 'partial'
          : 'failed';

    // Guarded by `WHERE status = 'running'` and this run's claim — this runner
    // is the exclusive owner of the job (claimed atomically above), so this
    // only fails to apply if something already moved the job out of this run.
    const finalized = await db.finalizeCrawlJob(jobId, ctx.tenantId, {
      status,
      endedAt,
      durationMs,
      pagesProcessed,
      filesProcessed,
      errorsCount,
      limitReached,
      errorMessage: failureMessage,
    }, { startedAt });
    if (!finalized) {
      // Another run has the job now (it was restarted after this process
      // stalled): that run reports the outcome, not this one.
      logger.warn('Crawl job finalize skipped: job was no longer this run\'s', { jobId, status });
      return;
    }

    // Rollup event at completion — attribution comes from the fields stamped
    // on the job row at creation (the runner is outside the request ALS).
    recordUsageEvent({
      tenantDbName: ctx.tenantDbName,
      tenantId: ctx.tenantId,
      projectId: job.projectId,
      service: 'crawler',
      refKey: job.crawlerKey ?? '',
      status: status === 'failed' ? 'error' : 'success',
      latencyMs: durationMs,
      units: { pagesProcessed },
      attribution: {
        userId: job.userId,
        apiTokenId: job.apiTokenId,
        actorType: job.actorType,
      },
    });

    // Pages actually fetched count against the caller's page window. The
    // runner is outside the request context, so the caller comes from the job
    // row. Scheduler runs were not checked at start and are not counted.
    if (job.trigger !== 'schedule' && pagesProcessed > 0) {
      await recordServiceUsage(
        serviceQuotaContext(
          {
            tenantDbName: ctx.tenantDbName,
            tenantId: ctx.tenantId,
            projectId: job.projectId,
            userId: job.userId,
            tokenId: job.apiTokenId,
          },
          { domain: 'crawler', resourceKey: job.crawlerKey },
        ),
        { units: pagesProcessed },
      );
    }

    const event = status === 'failed' ? 'failed' : 'completed';
    await fireSummaryWebhook(job, status, {
      pagesProcessed,
      filesProcessed,
      errorsCount,
      durationMs,
    }, event).catch((err) => {
      logger.warn('Summary webhook delivery failed', {
        jobId,
        status,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    logger.info('Crawl job ended', {
      jobId,
      status,
      pagesProcessed,
      filesProcessed,
      errorsCount,
      durationMs,
    });
  }
}

/**
 * A crawl stopped by a shutdown goes back to `queued` and onto the queue, so
 * another node starts it at once (from the beginning: the results so far are
 * dropped when it is claimed). With CRAWLER_RESTART_ORPHANED_RUNS=false it is
 * failed instead, as an orphaned run would be.
 */
async function giveBack(
  db: DatabaseProvider,
  ctx: CrawlerContext,
  job: ICrawlJob,
  startedAt: Date,
): Promise<void> {
  const jobId = String(job._id);
  if (!getConfig().queues.crawlerRestartOrphanedRuns) {
    const endedAt = new Date();
    await db.finalizeCrawlJob(jobId, ctx.tenantId, {
      status: 'failed',
      endedAt,
      durationMs: endedAt.getTime() - startedAt.getTime(),
      errorMessage: RESTARTED_BY_SHUTDOWN_MESSAGE,
    }, { startedAt });
    return;
  }
  const meta = (job.metadata ?? {}) as Record<string, unknown>;
  const requeued = await db.finalizeCrawlJob(jobId, ctx.tenantId, {
    // As the reconciler does: the attempt's timing is cleared (null clears it on every provider).
    status: 'queued',
    startedAt: null as unknown as undefined,
    endedAt: null as unknown as undefined,
    durationMs: null as unknown as undefined,
    pagesProcessed: 0,
    filesProcessed: 0,
    errorsCount: 0,
    limitReached: false,
    metadata: { ...meta, handoffs: Number(meta.handoffs ?? 0) + 1, [PUBLISH_PENDING_KEY]: newPublishPendingMark() },
  }, { startedAt });
  if (!requeued) return;
  // A publish that fails leaves the job queued and marked: the periodic reconcile publishes it again.
  await publishRequeuedCrawlRun(db, ctx, requeued).catch((err: unknown) => {
    logger.warn('Could not queue a crawl given back at shutdown', {
      jobId,
      error: err instanceof Error ? err.message : String(err),
    });
  });
  logger.info('Crawl job given back to the queue at shutdown', { jobId });
}

/**
 * Ingests the page into RAG (when the plan says so) and writes its result row, fenced by the run's claim: `stillOwned`
 * asks the database whether the run still owns its job. Asked first, before anything is ingested or written; asked
 * again once the row landed, and a row written after the job was claimed by another run is deleted again (that run
 * dropped the earlier results when it claimed the job; this row came later). Returns null when the page is not this
 * run's to keep. (A page ingested just before the claim moved is replaced, not duplicated, when the new run ingests
 * it: the bridge replaces a crawler's page by its URL.) The ingest asks too, before it writes the document and before it
 * writes the vectors: a run that lost the job while embedding writes nothing over the new run's copy of the page.
 */
async function persistPage(
  db: DatabaseProvider,
  ctx: CrawlerContext,
  job: ICrawlJob,
  page: PageResult,
  stillOwned: () => Promise<boolean>,
): Promise<{ ragDocumentId?: string } | null> {
  if (!(await stillOwned())) return null;
  let ragDocumentId: string | undefined;
  let ragStatus: 'pending' | 'indexed' | 'skipped' | 'failed' | undefined;
  let ragError: string | undefined;

  if (
    (page.type === 'html' || page.type === 'file') &&
    job.planSnapshot.rag?.enabled &&
    page.body
  ) {
    // Must be the tenant DB NAME (`tenant_<slug>`), not the tenant id:
    // ingestDocument switches the shared provider to this database, so a
    // wrong value here both breaks the module lookup AND redirects every
    // subsequent write in this job (results, counters, finalize) into a
    // phantom database.
    const ingest = await ingestCrawlPage({
      tenantDbName: ctx.tenantDbName,
      tenantId: job.tenantId,
      projectId: job.projectId,
      rag: job.planSnapshot.rag,
      crawlerKey: job.crawlerKey,
      jobId: String(job._id),
      url: page.url,
      title: page.title,
      bodyMarkdown: page.body,
      depth: page.depth,
      createdBy: job.triggerActor,
      // Asked again before the document and its vectors are written: embedding takes long, and a run that lost the job
      // meanwhile would otherwise write over what the run that took it over ingested for the same page.
      fence: stillOwned,
    });
    // Lost the job while ingesting: nothing was written, and the page is not this run's to keep.
    if (ingest.superseded) return null;
    ragDocumentId = ingest.ragDocumentId;
    ragStatus = ingest.ragStatus;
    ragError = ingest.errorMessage;
    if (ragError) {
      // Previously only persisted on the crawl_result row (silent unless
      // someone opens that specific page's detail modal) — log it too.
      logger.warn('RAG ingestion failed for crawled page', {
        jobId: String(job._id),
        url: page.url,
        error: ragError,
      });
    }
  }

  const row = await db.createCrawlResult({
    tenantId: job.tenantId,
    projectId: job.projectId,
    jobId: String(job._id),
    crawlerKey: job.crawlerKey,
    url: page.url,
    parentUrl: page.parentUrl,
    depth: page.depth,
    type: page.type,
    httpStatus: page.httpStatus,
    contentType: page.contentType,
    title: page.title,
    description: page.description,
    bodyMarkdown: page.body,
    bytes: page.bytes,
    engine: page.engine,
    fetchMs: page.fetchMs,
    ragDocumentId,
    ragStatus,
    errorMessage: page.errorMessage ?? ragError,
    fetchedAt: page.fetchedAt,
  });

  if (!(await stillOwned())) {
    if (row?._id) {
      await db.deleteCrawlResult(String(row._id)).catch((err: unknown) => {
        logger.warn('Could not delete the result of a page written after its job moved on', {
          jobId: String(job._id),
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
    return null;
  }
  return { ragDocumentId };
}

/** Whether a page webhook goes out for this job (the same target and event rules as sendCrawlerWebhook). */
function sendsPageWebhook(job: ICrawlJob): boolean {
  const url = job.callbackUrl ?? job.planSnapshot.webhook?.url;
  if (!url) return false;
  return (job.planSnapshot.webhook?.events ?? ['page', 'completed', 'failed']).includes('page');
}

async function fireWebhook(
  job: ICrawlJob,
  page: PageResult,
  ragDocumentId: string | undefined,
  event: 'page',
): Promise<void> {
  const previewLen = 500;
  await sendCrawlerWebhook({
    webhook: job.planSnapshot.webhook,
    overrideUrl: job.callbackUrl,
    allowPrivateNetwork: job.planSnapshot.http?.allowPrivateNetwork,
    event,
    payload: {
      tenantId: job.tenantId,
      projectId: job.projectId,
      crawlerKey: job.crawlerKey,
      jobId: String(job._id),
      data: {
        url: page.url,
        parentUrl: page.parentUrl,
        depth: page.depth,
        type: page.type,
        httpStatus: page.httpStatus,
        contentType: page.contentType,
        title: page.title,
        markdownPreview: page.body ? page.body.slice(0, previewLen) : undefined,
        markdownBytes: page.body ? Buffer.byteLength(page.body, 'utf8') : undefined,
        ragDocumentId,
      },
    },
  });
}

async function fireSummaryWebhook(
  job: ICrawlJob,
  status: ICrawlJob['status'],
  counts: {
    pagesProcessed: number;
    filesProcessed: number;
    errorsCount: number;
    durationMs: number;
  },
  event: 'completed' | 'failed',
): Promise<void> {
  await sendCrawlerWebhook({
    webhook: job.planSnapshot.webhook,
    overrideUrl: job.callbackUrl,
    allowPrivateNetwork: job.planSnapshot.http?.allowPrivateNetwork,
    event,
    payload: {
      tenantId: job.tenantId,
      projectId: job.projectId,
      crawlerKey: job.crawlerKey,
      jobId: String(job._id),
      data: {
        status,
        ...counts,
      },
    },
  });
}
