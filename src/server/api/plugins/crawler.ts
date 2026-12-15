/**
 * Dashboard crawler API (cookie-authenticated).
 * Routes registered under `/crawler/*` (the Fastify plugin mounts at `/api/`).
 */
import type { FastifyPluginAsync } from 'fastify';
import { ZodError } from 'zod';
import { createLogger } from '@/lib/core/logger';
import { isQuotaExceededError, quotaExceededBody } from '@/lib/quota/serviceQuota';
import { isPlanLimitError, planLimitErrorBody, planLimitHeaders } from '@/lib/limits';
import {
  addCrawlerUrls,
  cancelCrawlJob,
  createCrawler,
  deleteCrawler,
  getCrawler,
  getCrawlJob,
  getCrawlResult,
  listCrawlers,
  listCrawlJobResultsPage,
  listCrawlJobs,
  listCrawlerUrls,
  removeCrawlerUrls,
  runAdhocCrawl,
  runCrawler,
  syncCrawlJobToRag,
  updateCrawler,
  createCrawlerInputSchema,
  formatCrawlerValidationError,
  updateCrawlerInputSchema,
  runCrawlerOptionsSchema,
  adhocCrawlInputSchema,
  crawlerUrlsBodySchema,
  crawlOnContainerSchema,
  syncCrawlJobToRagSchema,
} from '@/lib/services/crawler';
import {
  readJsonBody,
  requireProjectContextForRequest,
  sendProjectContextError,
  withApiRequestContext,
} from '../fastify-utils';
import { optionalQueryLimit } from '../utils/pagingQuery';
import { kbBindingRefusal, kbIngestRefusal } from '../ragOwnedResources';

const logger = createLogger('api:crawler');

function sendError(
  reply: { code: (statusCode: number) => { send: (body: Record<string, unknown>) => unknown }; header?: (name: string, value: string) => unknown },
  error: unknown,
  fallback: string,
) {
  // A body that fails its schema is the caller's mistake. Zod's own message (the JSON of its
  // issues) only reads as a 400 below when an issue happens to say "invalid", so it is decided here.
  if (error instanceof ZodError) {
    return reply.code(400).send({ error: formatCrawlerValidationError(error) });
  }
  if (isQuotaExceededError(error)) return reply.code(429).send(quotaExceededBody(error));
  // The plan's monthly crawler-page allowance is used up (hosted deployments only).
  if (isPlanLimitError(error)) {
    for (const [name, value] of Object.entries(planLimitHeaders(error))) reply.header?.(name, value);
    return reply.code(error.status).send(planLimitErrorBody(error));
  }
  const message = error instanceof Error ? error.message : fallback;
  // An error that says it is a bad input is a 400 whatever its wording ("model not found" included).
  const badInput = (error as { statusCode?: unknown } | null)?.statusCode === 400;
  const status = badInput
    ? 400
    : /not found/i.test(message)
      ? 404
      : /already exists|not active|invalid/i.test(message)
        ? 400
        : 500;
  return reply.code(status).send({ error: message });
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = raw ? Math.trunc(Number(raw)) : fallback;
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
}

export const crawlerApiPlugin: FastifyPluginAsync = async (app) => {
  // ── Crawlers (CRUD) ───────────────────────────────────────────────
  app.post('/crawler/crawlers', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const body = createCrawlerInputSchema.parse(readJsonBody<unknown>(request));
      const where = { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId };
      const refusal = await kbBindingRefusal(request, where, body.rag);
      if (refusal) return reply.code(403).send(refusal);
      const created = await createCrawler(where, { ...body, createdBy: session.userEmail ?? session.userId });
      return reply.code(201).send({ crawler: created });
    } catch (error) {
      if (sendProjectContextError(reply, error)) return;
      logger.error('Create crawler failed', { error });
      return sendError(reply, error, 'Failed to create crawler');
    }
  }));

  app.get('/crawler/crawlers', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const query = (request.query ?? {}) as { status?: string; search?: string };
      const crawlers = await listCrawlers(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId },
        { status: query.status, search: query.search },
      );
      return reply.code(200).send({ crawlers });
    } catch (error) {
      if (sendProjectContextError(reply, error)) return;
      logger.error('List crawlers failed', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.get('/crawler/crawlers/:idOrKey', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { idOrKey } = request.params as { idOrKey: string };
      const crawler = await getCrawler(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId },
        idOrKey,
      );
      if (!crawler) return reply.code(404).send({ error: 'Crawler not found' });
      return reply.code(200).send({ crawler });
    } catch (error) {
      if (sendProjectContextError(reply, error)) return;
      logger.error('Get crawler failed', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.patch('/crawler/crawlers/:idOrKey', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { idOrKey } = request.params as { idOrKey: string };
      const body = updateCrawlerInputSchema.parse(readJsonBody<unknown>(request));
      const where = { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId };
      // Its runs send pages in the crawler's own project, which a crawler from before crawlers carried a project lacks.
      const current = body.rag?.enabled ? await getCrawler(where, idOrKey) : null;
      const refusal = await kbBindingRefusal(request, current ? { ...where, projectId: current.projectId } : where, body.rag);
      if (refusal) return reply.code(403).send(refusal);
      const updated = await updateCrawler(where, idOrKey, { ...body, updatedBy: session.userEmail ?? session.userId });
      if (!updated) return reply.code(404).send({ error: 'Crawler not found' });
      return reply.code(200).send({ crawler: updated });
    } catch (error) {
      if (sendProjectContextError(reply, error)) return;
      logger.error('Update crawler failed', { error });
      return sendError(reply, error, 'Failed to update crawler');
    }
  }));

  app.delete('/crawler/crawlers/:idOrKey', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { idOrKey } = request.params as { idOrKey: string };
      const ok = await deleteCrawler(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId },
        idOrKey,
      );
      if (!ok) return reply.code(404).send({ error: 'Crawler not found' });
      return reply.code(204).send();
    } catch (error) {
      if (sendProjectContextError(reply, error)) return;
      logger.error('Delete crawler failed', { error });
      return sendError(reply, error, 'Failed to delete crawler');
    }
  }));

  // ── Container URL management ──────────────────────────────────────
  app.get('/crawler/crawlers/:idOrKey/urls', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { idOrKey } = request.params as { idOrKey: string };
      const urls = await listCrawlerUrls(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId },
        idOrKey,
      );
      return reply.code(200).send({ urls });
    } catch (error) {
      if (sendProjectContextError(reply, error)) return;
      logger.error('List crawler urls failed', { error });
      return sendError(reply, error, 'Failed to list URLs');
    }
  }));

  app.post('/crawler/crawlers/:idOrKey/urls', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { idOrKey } = request.params as { idOrKey: string };
      const body = crawlerUrlsBodySchema.parse(readJsonBody<unknown>(request));
      const urls = await addCrawlerUrls(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId },
        idOrKey,
        body.urls,
        session.userEmail ?? session.userId,
      );
      return reply.code(200).send({ urls });
    } catch (error) {
      if (sendProjectContextError(reply, error)) return;
      logger.error('Add crawler urls failed', { error });
      return sendError(reply, error, 'Failed to add URLs');
    }
  }));

  app.delete('/crawler/crawlers/:idOrKey/urls', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { idOrKey } = request.params as { idOrKey: string };
      const body = crawlerUrlsBodySchema.parse(readJsonBody<unknown>(request));
      const urls = await removeCrawlerUrls(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId },
        idOrKey,
        body.urls,
        session.userEmail ?? session.userId,
      );
      return reply.code(200).send({ urls });
    } catch (error) {
      if (error instanceof SyntaxError) return reply.code(400).send({ error: 'Request body must be valid JSON' });
      if (sendProjectContextError(reply, error)) return;
      logger.error('Remove crawler urls failed', { error });
      return sendError(reply, error, 'Failed to remove URLs');
    }
  }));

  // ── Run dispatch ──────────────────────────────────────────────────
  app.post('/crawler/crawlers/:idOrKey/run', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { idOrKey } = request.params as { idOrKey: string };
      const body = runCrawlerOptionsSchema.parse(readJsonBody<unknown>(request) ?? {});
      const where = { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId };
      // A saved crawler sends pages with the binding it was saved with: access control switched on since then asks again.
      const saved = await getCrawler(where, idOrKey);
      const refusal = await kbBindingRefusal(request, saved ? { ...where, projectId: saved.projectId } : where, saved?.rag);
      if (refusal) return reply.code(403).send(refusal);
      const result = await runCrawler(
        where,
        idOrKey,
        {
          urls: body.urls,
          seeds: body.seeds,
          callbackUrl: body.callbackUrl,
          // Dashboard runs default to async so the button returns immediately;
          // pass `"mode":"sync"` to block for the full crawl.
          mode: body.mode ?? 'async',
          metadata: body.metadata,
          trigger: 'manual',
          triggerActor: session.userEmail ?? session.userId,
        },
      );
      return reply.code(202).send(result);
    } catch (error) {
      if (sendProjectContextError(reply, error)) return;
      logger.error('Run crawler failed', { error });
      return sendError(reply, error, 'Failed to run crawler');
    }
  }));

  /** Container-bound ad-hoc crawl: take URL(s) from the request body and crawl them
   *  using THIS crawler's config (engine, scope, http, rag, webhook). Equivalent to
   *  /run with a URL override but with a more explicit name for external callers. */
  app.post('/crawler/crawlers/:idOrKey/crawl', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { idOrKey } = request.params as { idOrKey: string };
      const body = crawlOnContainerSchema.parse(readJsonBody<unknown>(request));
      const where = { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId };
      // A saved crawler sends pages with the binding it was saved with: access control switched on since then asks again.
      const saved = await getCrawler(where, idOrKey);
      const refusal = await kbBindingRefusal(request, saved ? { ...where, projectId: saved.projectId } : where, saved?.rag);
      if (refusal) return reply.code(403).send(refusal);
      const result = await runCrawler(
        where,
        idOrKey,
        {
          urls: body.urls,
          callbackUrl: body.callbackUrl,
          mode: body.mode ?? 'async',
          metadata: body.metadata,
          trigger: 'manual',
          triggerActor: session.userEmail ?? session.userId,
        },
      );
      return reply.code(202).send(result);
    } catch (error) {
      if (sendProjectContextError(reply, error)) return;
      logger.error('Crawl on container failed', { error });
      return sendError(reply, error, 'Failed to crawl on container');
    }
  }));

  app.post('/crawler/run', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const body = adhocCrawlInputSchema.parse(readJsonBody<unknown>(request));
      const where = { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId };
      const refusal = await kbBindingRefusal(request, where, body.rag);
      if (refusal) return reply.code(403).send(refusal);
      const result = await runAdhocCrawl(
        where,
        { ...body, mode: body.mode ?? 'async', triggerActor: session.userEmail ?? session.userId },
      );
      return reply.code(202).send(result);
    } catch (error) {
      if (sendProjectContextError(reply, error)) return;
      logger.error('Ad-hoc crawl failed', { error });
      return sendError(reply, error, 'Failed to start ad-hoc crawl');
    }
  }));

  // ── Jobs & results ────────────────────────────────────────────────
  app.get('/crawler/jobs', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const query = (request.query ?? {}) as {
        crawlerKey?: string;
        status?: string;
        limit?: string;
      };
      const jobs = await listCrawlJobs(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId },
        {
          crawlerKey: query.crawlerKey,
          status: query.status as never,
          limit: optionalQueryLimit(query.limit),
        },
      );
      return reply.code(200).send({ jobs });
    } catch (error) {
      if (sendProjectContextError(reply, error)) return;
      logger.error('List crawl jobs failed', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.get('/crawler/jobs/:jobId', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { jobId } = request.params as { jobId: string };
      const job = await getCrawlJob(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId },
        jobId,
      );
      if (!job) return reply.code(404).send({ error: 'Job not found' });
      return reply.code(200).send({ job });
    } catch (error) {
      if (sendProjectContextError(reply, error)) return;
      logger.error('Get crawl job failed', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.get('/crawler/jobs/:jobId/results', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { jobId } = request.params as { jobId: string };
      const query = (request.query ?? {}) as {
        limit?: string;
        skip?: string;
        type?: string;
        ragStatus?: string;
        search?: string;
      };
      // The run browser pages through rows without their markdown body and
      // loads one row's body from /results/:resultId when it is selected.
      const page = await listCrawlJobResultsPage(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId },
        jobId,
        {
          limit: clampInt(query.limit, 50, 1, 200),
          skip: clampInt(query.skip, 0, 0, Number.MAX_SAFE_INTEGER),
          type: query.type || undefined,
          ragStatus: query.ragStatus || undefined,
          search: query.search?.slice(0, 200) || undefined,
        },
      );
      return reply.code(200).send(page);
    } catch (error) {
      if (sendProjectContextError(reply, error)) return;
      logger.error('List crawl results failed', { error });
      return sendError(reply, error, 'Failed to list results');
    }
  }));

  app.get('/crawler/jobs/:jobId/results/:resultId', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { jobId, resultId } = request.params as { jobId: string; resultId: string };
      const result = await getCrawlResult(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId },
        jobId,
        resultId,
      );
      if (!result) return reply.code(404).send({ error: 'Result not found' });
      return reply.code(200).send({ result });
    } catch (error) {
      if (sendProjectContextError(reply, error)) return;
      logger.error('Get crawl result failed', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  /** Push a job's already-fetched pages into a Knowledge Engine module
   *  without re-crawling — e.g. after turning ingestion on, or repointing it
   *  at a different module, once the pages are already sitting in the DB. */
  app.post('/crawler/jobs/:jobId/sync-to-rag', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { jobId } = request.params as { jobId: string };
      const body = syncCrawlJobToRagSchema.parse(readJsonBody<unknown>(request) ?? {});
      const where = { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId };
      // The module the sync would write to (the one asked for, else the one the run was bound to), looked up as the
      // ingest looks it up: in the job's own project, which a job from before jobs carried a project does not have.
      const job = await getCrawlJob(where, jobId);
      const ragModuleKey = body.ragModuleKey ?? job?.planSnapshot?.rag?.ragModuleKey;
      const refusal = job && ragModuleKey
        ? await kbIngestRefusal(request, { ...where, projectId: job.projectId }, ragModuleKey)
        : null;
      if (refusal) return reply.code(403).send(refusal);
      const summary = await syncCrawlJobToRag(
        where,
        jobId,
        { ragModuleKey: body.ragModuleKey },
        session.userEmail ?? session.userId,
      );
      return reply.code(200).send(summary);
    } catch (error) {
      if (sendProjectContextError(reply, error)) return;
      logger.error('Sync crawl job to Knowledge Engine failed', { error });
      return sendError(reply, error, 'Failed to sync results to Knowledge Engine');
    }
  }));

  app.post('/crawler/jobs/:jobId/cancel', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { jobId } = request.params as { jobId: string };
      const ok = await cancelCrawlJob(
        { tenantDbName: session.tenantDbName, tenantId: session.tenantId, projectId },
        jobId,
      );
      if (!ok) return reply.code(404).send({ error: 'Job not found or not cancelable' });
      return reply.code(200).send({ ok: true });
    } catch (error) {
      if (sendProjectContextError(reply, error)) return;
      logger.error('Cancel crawl job failed', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));
};
