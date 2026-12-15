/**
 * Client-facing crawler API (Bearer-token authenticated).
 * Mirrors /api/crawler under /api/client/v1/crawler/* so external apps can
 * trigger crawls programmatically without a dashboard session.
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
  listCrawlJobResults,
  listCrawlJobs,
  listCrawlerUrls,
  removeCrawlerUrls,
  runAdhocCrawl,
  runCrawler,
  updateCrawler,
  createCrawlerInputSchema,
  formatCrawlerValidationError,
  updateCrawlerInputSchema,
  runCrawlerOptionsSchema,
  adhocCrawlInputSchema,
  crawlerUrlsBodySchema,
  crawlOnContainerSchema,
} from '@/lib/services/crawler';
import {
  getApiTokenContextForRequest,
  readJsonBody,
  withClientApiRequestContext,
} from '../fastify-utils';
import { optionalQueryLimit, queryLimit, querySkip } from '../utils/pagingQuery';
import { kbBindingRefusal } from '../ragOwnedResources';

const logger = createLogger('api:client-crawler');

function actorFromCtx(ctx: { user: { _id?: unknown; email?: string } | null; tokenRecord: { _id?: unknown } }): string {
  return ctx.user?.email ?? String(ctx.user?._id ?? ctx.tokenRecord?._id ?? 'api-token');
}

function projectOf(ctx: { projectId?: string }): string | undefined {
  return ctx.projectId && ctx.projectId.length > 0 ? ctx.projectId : undefined;
}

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

/** Max results inlined into a sync run response; larger jobs page via /jobs/:id/results. */
const SYNC_RESULTS_LIMIT = 100;

/**
 * Response body for a container run. Async keeps the fire-and-forget shape
 * (202 + jobId). Sync blocks until the job finishes, then inlines the final
 * job state and its results (markdown included) so a single request is enough:
 * crawler → request → result.
 */
async function buildRunResponse(
  crawlerCtx: { tenantDbName: string; tenantId: string; projectId?: string },
  run: { jobId: string; status: string },
  mode: 'sync' | 'async',
): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  if (mode !== 'sync') {
    return { statusCode: 202, body: { ...run } };
  }
  const [job, results] = await Promise.all([
    getCrawlJob(crawlerCtx, run.jobId),
    listCrawlJobResults(crawlerCtx, run.jobId, { limit: SYNC_RESULTS_LIMIT }),
  ]);
  return {
    statusCode: 200,
    body: {
      jobId: run.jobId,
      status: job?.status ?? run.status,
      pagesProcessed: job?.pagesProcessed,
      filesProcessed: job?.filesProcessed,
      errorsCount: job?.errorsCount,
      results,
    },
  };
}

export const clientCrawlerApiPlugin: FastifyPluginAsync = async (app) => {
  app.get('/client/v1/crawler/crawlers', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const query = (request.query ?? {}) as { status?: string; search?: string };
      const crawlers = await listCrawlers(
        { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, projectId: projectOf(ctx) },
        { status: query.status, search: query.search },
      );
      return reply.code(200).send({ crawlers });
    } catch (error) {
      logger.error('Client list crawlers failed', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.post('/client/v1/crawler/crawlers', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const body = createCrawlerInputSchema.parse(readJsonBody<unknown>(request));
      const where = { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, projectId: projectOf(ctx) };
      const refusal = await kbBindingRefusal(request, where, body.rag);
      if (refusal) return reply.code(403).send(refusal);
      const created = await createCrawler(where, { ...body, createdBy: actorFromCtx(ctx) });
      return reply.code(201).send({ crawler: created });
    } catch (error) {
      logger.error('Client create crawler failed', { error });
      return sendError(reply, error, 'Failed to create crawler');
    }
  }));

  app.get('/client/v1/crawler/crawlers/:idOrKey', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const { idOrKey } = request.params as { idOrKey: string };
      const crawler = await getCrawler(
        { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, projectId: projectOf(ctx) },
        idOrKey,
      );
      if (!crawler) return reply.code(404).send({ error: 'Crawler not found' });
      return reply.code(200).send({ crawler });
    } catch (error) {
      logger.error('Client get crawler failed', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.patch('/client/v1/crawler/crawlers/:idOrKey', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const { idOrKey } = request.params as { idOrKey: string };
      const body = updateCrawlerInputSchema.parse(readJsonBody<unknown>(request));
      const where = { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, projectId: projectOf(ctx) };
      // Its runs send pages in the crawler's own project, which a crawler from before crawlers carried a project lacks.
      const current = body.rag?.enabled ? await getCrawler(where, idOrKey) : null;
      const refusal = await kbBindingRefusal(request, current ? { ...where, projectId: current.projectId } : where, body.rag);
      if (refusal) return reply.code(403).send(refusal);
      const updated = await updateCrawler(where, idOrKey, { ...body, updatedBy: actorFromCtx(ctx) });
      if (!updated) return reply.code(404).send({ error: 'Crawler not found' });
      return reply.code(200).send({ crawler: updated });
    } catch (error) {
      logger.error('Client update crawler failed', { error });
      return sendError(reply, error, 'Failed to update crawler');
    }
  }));

  app.delete('/client/v1/crawler/crawlers/:idOrKey', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const { idOrKey } = request.params as { idOrKey: string };
      const ok = await deleteCrawler(
        { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, projectId: projectOf(ctx) },
        idOrKey,
      );
      if (!ok) return reply.code(404).send({ error: 'Crawler not found' });
      return reply.code(204).send();
    } catch (error) {
      logger.error('Client delete crawler failed', { error });
      return sendError(reply, error, 'Failed to delete crawler');
    }
  }));

  app.post('/client/v1/crawler/crawlers/:idOrKey/run', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const { idOrKey } = request.params as { idOrKey: string };
      const body = runCrawlerOptionsSchema.parse(readJsonBody<unknown>(request) ?? {});
      const crawlerCtx = { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, projectId: projectOf(ctx) };
      // A saved crawler sends pages with the binding it was saved with: access control switched on since then asks again.
      const saved = await getCrawler(crawlerCtx, idOrKey);
      const refusal = await kbBindingRefusal(request, saved ? { ...crawlerCtx, projectId: saved.projectId } : crawlerCtx, saved?.rag);
      if (refusal) return reply.code(403).send(refusal);
      const mode = body.mode ?? 'async';
      const result = await runCrawler(
        crawlerCtx,
        idOrKey,
        {
          urls: body.urls,
          seeds: body.seeds,
          callbackUrl: body.callbackUrl,
          // External integrations default to async: enqueue, return the jobId,
          // and notify via callbackUrl. Pass `"mode":"sync"` to block instead.
          mode,
          metadata: body.metadata,
          trigger: 'api',
          triggerActor: actorFromCtx(ctx),
        },
      );
      const { statusCode, body: responseBody } = await buildRunResponse(crawlerCtx, result, mode);
      return reply.code(statusCode).send(responseBody);
    } catch (error) {
      logger.error('Client run crawler failed', { error });
      return sendError(reply, error, 'Failed to run crawler');
    }
  }));

  // Container URL management (client side mirror)
  app.get('/client/v1/crawler/crawlers/:idOrKey/urls', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const { idOrKey } = request.params as { idOrKey: string };
      const urls = await listCrawlerUrls(
        { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, projectId: projectOf(ctx) },
        idOrKey,
      );
      return reply.code(200).send({ urls });
    } catch (error) {
      logger.error('Client list urls failed', { error });
      return sendError(reply, error, 'Failed to list URLs');
    }
  }));

  app.post('/client/v1/crawler/crawlers/:idOrKey/urls', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const { idOrKey } = request.params as { idOrKey: string };
      const body = crawlerUrlsBodySchema.parse(readJsonBody<unknown>(request));
      const urls = await addCrawlerUrls(
        { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, projectId: projectOf(ctx) },
        idOrKey,
        body.urls,
        actorFromCtx(ctx),
      );
      return reply.code(200).send({ urls });
    } catch (error) {
      logger.error('Client add urls failed', { error });
      return sendError(reply, error, 'Failed to add URLs');
    }
  }));

  app.delete('/client/v1/crawler/crawlers/:idOrKey/urls', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const { idOrKey } = request.params as { idOrKey: string };
      const body = crawlerUrlsBodySchema.parse(readJsonBody<unknown>(request));
      const urls = await removeCrawlerUrls(
        { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, projectId: projectOf(ctx) },
        idOrKey,
        body.urls,
        actorFromCtx(ctx),
      );
      return reply.code(200).send({ urls });
    } catch (error) {
      if (error instanceof SyntaxError) return reply.code(400).send({ error: 'Request body must be valid JSON' });
      logger.error('Client remove urls failed', { error });
      return sendError(reply, error, 'Failed to remove URLs');
    }
  }));

  /** External app integration: "give me the markdown for these URLs using this crawler's config". */
  app.post('/client/v1/crawler/crawlers/:idOrKey/crawl', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const { idOrKey } = request.params as { idOrKey: string };
      const body = crawlOnContainerSchema.parse(readJsonBody<unknown>(request));
      const crawlerCtx = { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, projectId: projectOf(ctx) };
      // A saved crawler sends pages with the binding it was saved with: access control switched on since then asks again.
      const saved = await getCrawler(crawlerCtx, idOrKey);
      const refusal = await kbBindingRefusal(request, saved ? { ...crawlerCtx, projectId: saved.projectId } : crawlerCtx, saved?.rag);
      if (refusal) return reply.code(403).send(refusal);
      const mode = body.mode ?? 'async';
      const result = await runCrawler(
        crawlerCtx,
        idOrKey,
        {
          urls: body.urls,
          callbackUrl: body.callbackUrl,
          mode,
          metadata: body.metadata,
          trigger: 'api',
          triggerActor: actorFromCtx(ctx),
        },
      );
      const { statusCode, body: responseBody } = await buildRunResponse(crawlerCtx, result, mode);
      return reply.code(statusCode).send(responseBody);
    } catch (error) {
      logger.error('Client crawl on container failed', { error });
      return sendError(reply, error, 'Failed to crawl on container');
    }
  }));

  app.post('/client/v1/crawler/run', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const body = adhocCrawlInputSchema.parse(readJsonBody<unknown>(request));
      const where = { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, projectId: projectOf(ctx) };
      const refusal = await kbBindingRefusal(request, where, body.rag);
      if (refusal) return reply.code(403).send(refusal);
      const result = await runAdhocCrawl(where, { ...body, mode: body.mode ?? 'async', triggerActor: actorFromCtx(ctx) });
      return reply.code(202).send(result);
    } catch (error) {
      logger.error('Client adhoc crawl failed', { error });
      return sendError(reply, error, 'Failed to start ad-hoc crawl');
    }
  }));

  app.get('/client/v1/crawler/jobs', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const query = (request.query ?? {}) as { crawlerKey?: string; status?: string; limit?: string };
      const jobs = await listCrawlJobs(
        { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, projectId: projectOf(ctx) },
        {
          crawlerKey: query.crawlerKey,
          status: query.status as never,
          limit: optionalQueryLimit(query.limit),
        },
      );
      return reply.code(200).send({ jobs });
    } catch (error) {
      logger.error('Client list jobs failed', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.get('/client/v1/crawler/jobs/:jobId', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const { jobId } = request.params as { jobId: string };
      const job = await getCrawlJob(
        { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, projectId: projectOf(ctx) },
        jobId,
      );
      if (!job) return reply.code(404).send({ error: 'Job not found' });
      return reply.code(200).send({ job });
    } catch (error) {
      logger.error('Client get job failed', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.get('/client/v1/crawler/jobs/:jobId/results', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const { jobId } = request.params as { jobId: string };
      const query = (request.query ?? {}) as { limit?: string; skip?: string; type?: string };
      const results = await listCrawlJobResults(
        { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, projectId: projectOf(ctx) },
        jobId,
        {
          limit: queryLimit(query.limit, 100),
          skip: querySkip(query.skip),
          type: query.type,
        },
      );
      return reply.code(200).send({ results });
    } catch (error) {
      logger.error('Client list results failed', { error });
      return sendError(reply, error, 'Failed to list results');
    }
  }));

  app.get('/client/v1/crawler/jobs/:jobId/results/:resultId', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const { jobId, resultId } = request.params as { jobId: string; resultId: string };
      const result = await getCrawlResult(
        { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, projectId: projectOf(ctx) },
        jobId,
        resultId,
      );
      if (!result) return reply.code(404).send({ error: 'Result not found' });
      return reply.code(200).send({ result });
    } catch (error) {
      logger.error('Client get result failed', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));

  app.post('/client/v1/crawler/jobs/:jobId/cancel', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const { jobId } = request.params as { jobId: string };
      const ok = await cancelCrawlJob(
        { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, projectId: projectOf(ctx) },
        jobId,
      );
      if (!ok) return reply.code(404).send({ error: 'Job not found or not cancelable' });
      return reply.code(200).send({ ok: true });
    } catch (error) {
      logger.error('Client cancel job failed', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  }));
};
