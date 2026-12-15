/**
 * The crawl reconciler restarts only orphans — `running` crawls nothing has
 * written for CRAWL_STALE_MS — so a node that boots (a rolling deploy, a
 * scale-up) leaves the crawls other nodes are running alone. With the
 * in-memory queue this process is the only runner, so at boot every running
 * crawl is an orphan and every queued one is published again. A job put back
 * to `queued` stays marked until its message is sent, so a later tick
 * publishes it again when that failed.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mainDb, tenantDb, queue, restartOrphans } = vi.hoisted(() => ({
  mainDb: { listTenants: vi.fn() },
  tenantDb: {
    listCrawlJobs: vi.fn(),
    finalizeCrawlJob: vi.fn(),
    clearCrawlJobPublishPending: vi.fn(),
    deleteCrawlResultsByJob: vi.fn(),
  },
  queue: { name: 'bullmq' as 'bullmq' | 'memory', publish: vi.fn() },
  restartOrphans: { value: true },
}));

vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(async () => mainDb),
  runWithTenantScope: vi.fn(async (_name: string, fn: (db: unknown) => unknown) => fn(tenantDb)),
}));
vi.mock('@/lib/core/queue', () => ({ getQueue: vi.fn(async () => queue) }));
vi.mock('@/lib/core/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/config')>();
  return {
    ...actual,
    getConfig: () => {
      const cfg = actual.getConfig();
      return { ...cfg, queues: { ...cfg.queues, crawlerRestartOrphanedRuns: restartOrphans.value } };
    },
  };
});

import { reconcileOrphanedCrawlJobs } from '@/lib/services/crawler/crawlerJobReconciler';
import { CRAWL_STALE_MS } from '@/lib/services/crawler/crawlerJobService';

function crawlJob(id: string, ageMs: number, extra: Record<string, unknown> = {}) {
  const updatedAt = new Date(Date.now() - ageMs);
  return { _id: id, tenantId: 't1', projectId: 'p1', status: 'running', startedAt: updatedAt, updatedAt, ...extra };
}

function jobsByStatus(running: unknown[], queued: unknown[] = []) {
  tenantDb.listCrawlJobs.mockImplementation(async (_tenantId: string, filters: { status: string }) =>
    (filters.status === 'running' ? running : queued));
}

beforeEach(() => {
  vi.clearAllMocks();
  queue.name = 'bullmq';
  restartOrphans.value = true;
  mainDb.listTenants.mockResolvedValue([{ _id: 't1', dbName: 'tenant_t1', slug: 't1' }]);
  // A guarded write that lands returns the row as it now is.
  tenantDb.finalizeCrawlJob.mockImplementation(async (id: string, _tenantId: string, patch: Record<string, unknown>) => ({ _id: id, ...patch }));
  tenantDb.clearCrawlJobPublishPending.mockResolvedValue(true);
  queue.publish.mockResolvedValue('q');
});

describe('crawl reconcile', () => {
  it('leaves a crawl another node is running alone when a node boots', async () => {
    jobsByStatus([crawlJob('live', 5_000)]);

    const result = await reconcileOrphanedCrawlJobs({ boot: true });

    expect(result.restartedRunningJobs).toBe(0);
    expect(tenantDb.finalizeCrawlJob).not.toHaveBeenCalled();
    expect(tenantDb.deleteCrawlResultsByJob).not.toHaveBeenCalled();
    expect(queue.publish).not.toHaveBeenCalled();
  });

  it('restarts a crawl nothing has written for too long, guarded by its staleness', async () => {
    jobsByStatus([crawlJob('orphan', CRAWL_STALE_MS + 10_000, { metadata: { source: 'api' } })]);
    const before = Date.now();

    const result = await reconcileOrphanedCrawlJobs();

    expect(result.restartedRunningJobs).toBe(1);
    const [id, tenantId, patch, guard] = tenantDb.finalizeCrawlJob.mock.calls[0]!;
    expect([id, tenantId]).toEqual(['orphan', 't1']);
    expect(patch).toMatchObject({ status: 'queued', pagesProcessed: 0, metadata: { source: 'api', orphanRestarts: 1 } });
    const cutoff = (guard as { updatedBefore: Date }).updatedBefore.getTime();
    expect(cutoff).toBeGreaterThanOrEqual(before - CRAWL_STALE_MS);
    expect(cutoff).toBeLessThanOrEqual(Date.now() - CRAWL_STALE_MS);
    expect(queue.publish).toHaveBeenCalledWith(
      expect.any(String),
      'crawler.run',
      { ctx: { tenantDbName: 'tenant_t1', tenantId: 't1', projectId: 'p1' }, jobId: 'orphan' },
      { attempts: 1 },
    );
    // The new run drops the partial results when it claims the job.
    expect(tenantDb.deleteCrawlResultsByJob).not.toHaveBeenCalled();
  });

  it('marks a restarted orphan until its message is sent', async () => {
    jobsByStatus([crawlJob('orphan', CRAWL_STALE_MS + 10_000, { metadata: { source: 'api' } })]);

    await reconcileOrphanedCrawlJobs();

    const reset = tenantDb.finalizeCrawlJob.mock.calls[0]![2] as { metadata: Record<string, unknown> };
    expect(reset.metadata.publishPending).toEqual(expect.any(String));
    // Cleared only while the mark is still this restart's token.
    expect(tenantDb.clearCrawlJobPublishPending).toHaveBeenCalledWith(
      'orphan', 't1', reset.metadata.publishPending, { source: 'api', orphanRestarts: 1 },
    );
  });

  it('gives every restart a mark of its own', async () => {
    jobsByStatus([crawlJob('orphan', CRAWL_STALE_MS + 10_000)]);
    await reconcileOrphanedCrawlJobs();
    jobsByStatus([crawlJob('orphan', CRAWL_STALE_MS + 10_000, { metadata: { orphanRestarts: 1 } })]);
    await reconcileOrphanedCrawlJobs();

    const marks = tenantDb.finalizeCrawlJob.mock.calls.map((call) => (call[2] as { metadata: { publishPending: string } }).metadata.publishPending);
    expect(marks).toHaveLength(2);
    expect(marks[0]).not.toEqual(marks[1]);
  });

  it('publishes a restarted orphan again on a later tick when its publish failed', async () => {
    jobsByStatus([crawlJob('orphan', CRAWL_STALE_MS + 10_000)]);
    queue.publish.mockRejectedValueOnce(new Error('queue down'));

    const first = await reconcileOrphanedCrawlJobs();

    expect(first.restartedRunningJobs).toBe(1);
    const reset = tenantDb.finalizeCrawlJob.mock.calls[0]![2] as { metadata: Record<string, unknown> };
    expect(reset.metadata.publishPending).toEqual(expect.any(String));
    // The mark stays: nothing was sent.
    expect(tenantDb.clearCrawlJobPublishPending).not.toHaveBeenCalled();

    // A later tick (not a boot) finds the job queued, still marked, and left alone long enough.
    jobsByStatus([], [crawlJob('orphan', 60_000, { status: 'queued', metadata: reset.metadata })]);
    const second = await reconcileOrphanedCrawlJobs();

    expect(second.requeuedJobs).toBe(1);
    expect(queue.publish).toHaveBeenCalledTimes(2);
    expect(queue.publish).toHaveBeenLastCalledWith(
      expect.any(String),
      'crawler.run',
      { ctx: { tenantDbName: 'tenant_t1', tenantId: 't1', projectId: 'p1' }, jobId: 'orphan' },
      { attempts: 1 },
    );
    expect(tenantDb.clearCrawlJobPublishPending).toHaveBeenCalledWith(
      'orphan', 't1', reset.metadata.publishPending, { orphanRestarts: 1 },
    );
  });

  it('leaves a job just put back to the node that did it before publishing it again', async () => {
    jobsByStatus([], [crawlJob('given-back', 5_000, { status: 'queued', metadata: { handoffs: 1, publishPending: 'tok-1' } })]);

    expect((await reconcileOrphanedCrawlJobs()).requeuedJobs).toBe(0);
    expect(queue.publish).not.toHaveBeenCalled();
  });

  it('keeps a job marked when its publish on a later tick fails again', async () => {
    jobsByStatus([], [crawlJob('given-back', 60_000, { status: 'queued', metadata: { handoffs: 1, publishPending: 'tok-1' } })]);
    queue.publish.mockRejectedValue(new Error('queue down'));

    const result = await reconcileOrphanedCrawlJobs();

    expect(result.requeuedJobs).toBe(0);
    expect(tenantDb.clearCrawlJobPublishPending).not.toHaveBeenCalled();
  });

  it('does not publish an orphan another node took first', async () => {
    jobsByStatus([crawlJob('orphan', CRAWL_STALE_MS + 10_000)]);
    tenantDb.finalizeCrawlJob.mockResolvedValue(null);

    const result = await reconcileOrphanedCrawlJobs();

    expect(result.restartedRunningJobs).toBe(0);
    expect(queue.publish).not.toHaveBeenCalled();
  });

  it('cancels an orphan whose cancel was requested', async () => {
    jobsByStatus([crawlJob('orphan', CRAWL_STALE_MS + 10_000, { cancelRequestedAt: new Date() })]);

    const result = await reconcileOrphanedCrawlJobs();

    expect(result.canceledRunningJobs).toBe(1);
    expect(tenantDb.finalizeCrawlJob).toHaveBeenCalledWith(
      'orphan', 't1', expect.objectContaining({ status: 'canceled' }), { updatedBefore: expect.any(Date) },
    );
    expect(queue.publish).not.toHaveBeenCalled();
  });

  it('fails an orphan restarted too often', async () => {
    jobsByStatus([crawlJob('orphan', CRAWL_STALE_MS + 10_000, { metadata: { orphanRestarts: 2 } })]);

    const result = await reconcileOrphanedCrawlJobs();

    expect(result.failedRunningJobs).toBe(1);
    expect(tenantDb.finalizeCrawlJob).toHaveBeenCalledWith(
      'orphan', 't1', expect.objectContaining({ status: 'failed' }), { updatedBefore: expect.any(Date) },
    );
    expect(queue.publish).not.toHaveBeenCalled();
  });

  it('fails orphans outright when they are not to be restarted', async () => {
    restartOrphans.value = false;
    jobsByStatus([crawlJob('orphan', CRAWL_STALE_MS + 10_000)]);

    const result = await reconcileOrphanedCrawlJobs();

    expect(result.failedRunningJobs).toBe(1);
    expect(queue.publish).not.toHaveBeenCalled();
  });

  it('with the in-memory queue, restarts every running crawl at boot', async () => {
    queue.name = 'memory';
    jobsByStatus([crawlJob('recent', 1_000)], [crawlJob('waiting', 1_000, { status: 'queued' })]);

    const result = await reconcileOrphanedCrawlJobs({ boot: true });

    expect(result.restartedRunningJobs).toBe(1);
    expect(result.requeuedJobs).toBe(1);
    const published = queue.publish.mock.calls.map((call) => (call[2] as { jobId: string }).jobId);
    expect(published.sort()).toEqual(['recent', 'waiting']);
  });

  it('with the in-memory queue, leaves a recent crawl alone after boot', async () => {
    queue.name = 'memory';
    jobsByStatus([crawlJob('recent', 1_000)]);

    const result = await reconcileOrphanedCrawlJobs();

    expect(result.restartedRunningJobs).toBe(0);
  });

  it('publishes queued crawls again only at boot', async () => {
    jobsByStatus([], [crawlJob('waiting', 1_000, { status: 'queued' })]);

    expect((await reconcileOrphanedCrawlJobs()).requeuedJobs).toBe(0);
    expect(queue.publish).not.toHaveBeenCalled();

    expect((await reconcileOrphanedCrawlJobs({ boot: true })).requeuedJobs).toBe(1);
  });
});
