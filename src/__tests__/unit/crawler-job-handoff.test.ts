/**
 * A crawl run owns its job only while its claim stands: it keeps the job
 * visibly alive with a heartbeat, writes its progress only under its claim,
 * keeps, counts, meters and announces no page once the job was restarted
 * elsewhere and then stops without an outcome, gives the job back to the queue
 * at shutdown (unless every page is already fetched) marked until its message
 * is sent, and a restarted job drops the earlier run's results when it is
 * claimed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/database', () => {
  const getDatabase = vi.fn();
  return {
    getDatabase,
    runWithTenantScope: vi.fn(async (_name: string, fn: (db: unknown) => unknown) => fn(await getDatabase())),
  };
});
vi.mock('@/lib/services/availability/serviceAvailability', () => ({
  assertServiceEnabled: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/services/usage/usageEvents', () => ({ recordUsageEvent: vi.fn() }));
vi.mock('@/lib/services/crawler/crawlerWebhook', () => ({
  sendCrawlerWebhook: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/services/crawler/crawlerRagBridge', () => ({ ingestCrawlPage: vi.fn() }));
vi.mock('@/lib/limits', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/limits')>()),
  addMonthlyUsage: vi.fn().mockResolvedValue(undefined),
}));

const { engine, queue, restartOrphans } = vi.hoisted(() => ({
  // `pages` are yielded at once; with `hang` the crawl then waits until aborted.
  engine: { pages: 1, hang: true, started: null as null | (() => void) },
  queue: { publish: vi.fn() },
  restartOrphans: { value: true },
}));

vi.mock('@/lib/services/crawler/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/crawler/engine')>()),
  crawl: async function* (_plan: unknown, opts: { signal: AbortSignal }) {
    for (let i = 0; i < engine.pages; i++) {
      yield { url: `https://example.com/p${i}`, depth: 0, type: 'html' as const, httpStatus: 200, body: `# ${i}`, fetchedAt: new Date() };
    }
    engine.started?.();
    if (!engine.hang) return;
    await new Promise<void>((resolve) => {
      if (opts.signal.aborted) resolve();
      opts.signal.addEventListener('abort', () => resolve(), { once: true });
    });
  },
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

import { createMockDb } from '../helpers/db.mock';
import { getDatabase } from '@/lib/database';
import { sendCrawlerWebhook } from '@/lib/services/crawler/crawlerWebhook';
import { addMonthlyUsage } from '@/lib/limits';
import { ingestCrawlPage } from '@/lib/services/crawler/crawlerRagBridge';
import {
  CRAWL_HEARTBEAT_MS,
  handOffLocalCrawls,
  runCrawlJobLocal,
} from '@/lib/services/crawler/crawlerJobService';

const ctx = { tenantDbName: 'tenant_acme', tenantId: 'tenant-1', projectId: 'proj-1' };

function job(metadata?: Record<string, unknown>) {
  return {
    _id: 'job-1',
    tenantId: 'tenant-1',
    projectId: 'proj-1',
    crawlerKey: 'docs',
    triggerActor: 'user-1',
    metadata,
    planSnapshot: {
      seeds: ['https://example.com/'],
      engine: 'axios',
      http: { maxConcurrency: 2 },
      webhook: { url: 'https://hooks.example.com/crawl' },
    },
  };
}

/** Runs the job; `started` resolves once the crawl has yielded its pages and is waiting. */
function startRun(): { run: Promise<void>; started: Promise<void> } {
  const started = new Promise<void>((resolve) => { engine.started = resolve; });
  return { run: runCrawlJobLocal(ctx as never, 'job-1'), started };
}

// Loosely typed: the tests prime partial rows.
type LooseDb = Record<string, ReturnType<typeof vi.fn>>;
let db: LooseDb;

beforeEach(() => {
  engine.pages = 1;
  engine.hang = true;
  engine.started = null;
  restartOrphans.value = true;
  queue.publish.mockReset().mockResolvedValue('q-1');
  db = createMockDb() as unknown as LooseDb;
  (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  db.updateCrawlJob.mockResolvedValue(null);
  db.createCrawlResult.mockResolvedValue({});
  // A guarded write that lands returns the row as it now is.
  db.finalizeCrawlJob.mockImplementation(async (id: string, _tenantId: string, patch: Record<string, unknown>) => ({ _id: id, ...patch }));
  db.touchCrawlJob.mockResolvedValue({ status: 'running' });
  db.clearCrawlJobPublishPending.mockResolvedValue(true);
  db.deleteCrawlResult.mockResolvedValue(true);
  vi.mocked(sendCrawlerWebhook).mockClear();
  vi.mocked(addMonthlyUsage).mockClear();
  vi.mocked(ingestCrawlPage).mockReset();
});

/** The guarded writes that settle the job (give back, finish), not the progress ones. */
function outcomeWrites() {
  return db.finalizeCrawlJob.mock.calls.filter(([, , patch]) => (patch as { status?: string }).status);
}

/** The guarded progress writes. */
function progressWrites() {
  return db.finalizeCrawlJob.mock.calls.filter(([, , patch]) => !(patch as { status?: string }).status);
}

afterEach(() => {
  vi.useRealTimers();
});

describe('crawl run at shutdown', () => {
  it('gives a running crawl back to the queue, guarded by its claim', async () => {
    db.claimCrawlJob.mockResolvedValue(job({ orphanRestarts: 1 }));
    const { run, started } = startRun();
    await started;

    const result = await handOffLocalCrawls(1_000);
    await run;

    expect(result).toEqual({ handedOff: 1, pending: 0 });
    const outcomes = outcomeWrites();
    expect(outcomes).toHaveLength(1);
    const [id, tenantId, patch, guard] = outcomes[0]!;
    expect([id, tenantId]).toEqual(['job-1', 'tenant-1']);
    // Marked until its message is sent: a publish that fails leaves a job the periodic reconcile publishes again.
    expect(patch).toMatchObject({
      status: 'queued',
      pagesProcessed: 0,
      metadata: { orphanRestarts: 1, handoffs: 1, publishPending: expect.any(String) },
    });
    expect(guard).toEqual({ startedAt: db.claimCrawlJob.mock.calls[0]![2] });
    expect(queue.publish).toHaveBeenCalledWith(
      expect.any(String),
      'crawler.run',
      { ctx, jobId: 'job-1' },
      { attempts: 1 },
    );
    // Cleared only while the mark is still this requeue's token.
    const token = (patch as { metadata: { publishPending: string } }).metadata.publishPending;
    expect(db.clearCrawlJobPublishPending).toHaveBeenCalledWith('job-1', 'tenant-1', token, { orphanRestarts: 1, handoffs: 1 });
    // No summary: the job is not over.
    const events = vi.mocked(sendCrawlerWebhook).mock.calls.map(([arg]) => (arg as { event: string }).event);
    expect(events).not.toContain('completed');
    expect(events).not.toContain('failed');
  });

  it('does not queue the job when the claim no longer stands', async () => {
    db.claimCrawlJob.mockResolvedValue(job());
    // Progress still lands; the give-back finds the job claimed again.
    db.finalizeCrawlJob.mockImplementation(async (id: string, _tenantId: string, patch: { status?: string }) =>
      (patch.status ? null : { _id: id }));
    const { run, started } = startRun();
    await started;

    await handOffLocalCrawls(1_000);
    await run;

    expect(outcomeWrites()).toHaveLength(1);
    expect(queue.publish).not.toHaveBeenCalled();
  });

  it('leaves a given-back job marked when its message cannot be sent', async () => {
    db.claimCrawlJob.mockResolvedValue(job());
    queue.publish.mockRejectedValue(new Error('queue down'));
    const { run, started } = startRun();
    await started;

    await handOffLocalCrawls(1_000);
    await run;

    expect(outcomeWrites()[0]![2]).toMatchObject({ status: 'queued', metadata: { publishPending: expect.any(String) } });
    expect(db.clearCrawlJobPublishPending).not.toHaveBeenCalled();
  });

  it('fails the crawl instead when orphaned runs are not restarted', async () => {
    restartOrphans.value = false;
    db.claimCrawlJob.mockResolvedValue(job());
    const { run, started } = startRun();
    await started;

    await handOffLocalCrawls(1_000);
    await run;

    expect(db.finalizeCrawlJob).toHaveBeenCalledWith(
      'job-1',
      'tenant-1',
      expect.objectContaining({ status: 'failed', errorMessage: expect.stringContaining('server restart') }),
      { startedAt: expect.any(Date) },
    );
    expect(queue.publish).not.toHaveBeenCalled();
  });

  it('lets a crawl whose pages are all fetched finish instead of starting it over', async () => {
    engine.hang = false;
    db.claimCrawlJob.mockResolvedValue(job());
    let releaseSave!: () => void;
    const saving = new Promise<void>((resolve) => { releaseSave = resolve; });
    let saveStarted!: () => void;
    const saveBegan = new Promise<void>((resolve) => { saveStarted = resolve; });
    db.createCrawlResult.mockImplementation(async () => {
      saveStarted();
      await saving;
      return {};
    });

    const { run, started } = startRun();
    await Promise.all([started, saveBegan]);
    // Let the runner see the crawl end: it now only waits for the save.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const handoff = handOffLocalCrawls(1_000);
    releaseSave();
    await run;
    await handoff;

    expect(db.finalizeCrawlJob).toHaveBeenCalledWith(
      'job-1',
      'tenant-1',
      expect.objectContaining({ status: 'succeeded', pagesProcessed: 1 }),
      { startedAt: expect.any(Date) },
    );
    expect(queue.publish).not.toHaveBeenCalled();
  });

  it('reports a crawl that does not stop in time as pending', async () => {
    db.claimCrawlJob.mockResolvedValue(job());
    let releaseSave!: () => void;
    db.createCrawlResult.mockImplementation(() => new Promise((resolve) => { releaseSave = () => resolve({}); }));
    const { run, started } = startRun();
    await started;

    const result = await handOffLocalCrawls(20);

    expect(result).toEqual({ handedOff: 0, pending: 1 });
    releaseSave();
    await run;
  });

  it('has nothing to do without crawls', async () => {
    expect(await handOffLocalCrawls(1_000)).toEqual({ handedOff: 0, pending: 0 });
  });
});

describe('crawl run ownership', () => {
  it('stops without an outcome once its job was restarted elsewhere', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    db.claimCrawlJob.mockResolvedValue(job());
    db.touchCrawlJob.mockResolvedValue(null);
    const { run, started } = startRun();
    await started;

    await vi.advanceTimersByTimeAsync(CRAWL_HEARTBEAT_MS);
    await run;

    expect(db.touchCrawlJob).toHaveBeenCalledWith('job-1', 'tenant-1', expect.any(Date));
    expect(db.finalizeCrawlJob).not.toHaveBeenCalled();
    expect(queue.publish).not.toHaveBeenCalled();
    expect(sendCrawlerWebhook).not.toHaveBeenCalledWith(expect.objectContaining({ event: 'completed' }));
  });

  it('stops on a cancel the heartbeat sees', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    db.claimCrawlJob.mockResolvedValue(job());
    db.touchCrawlJob.mockResolvedValue({ status: 'running', cancelRequestedAt: new Date() });
    const { run, started } = startRun();
    await started;

    await vi.advanceTimersByTimeAsync(CRAWL_HEARTBEAT_MS);
    await run;

    expect(db.finalizeCrawlJob).toHaveBeenCalledWith(
      'job-1',
      'tenant-1',
      expect.objectContaining({ status: 'canceled' }),
      { startedAt: expect.any(Date) },
    );
  });

  it('writes its progress only under its claim, and stops once the job was claimed again', async () => {
    engine.hang = false;
    engine.pages = 3;
    db.claimCrawlJob.mockResolvedValue(job());
    // The first progress write finds a replacement run has the job: it writes nothing over that run's counters.
    db.finalizeCrawlJob.mockResolvedValue(null);

    await runCrawlJobLocal(ctx as never, 'job-1');

    const writes = progressWrites();
    expect(writes).toHaveLength(1);
    expect(writes[0]![3]).toEqual({ startedAt: db.claimCrawlJob.mock.calls[0]![2] });
    // No unguarded counter write and no outcome: the job is the replacement's.
    expect(db.updateCrawlJob).not.toHaveBeenCalledWith('job-1', expect.objectContaining({ pagesProcessed: expect.anything() }));
    expect(outcomeWrites()).toEqual([]);
    expect(queue.publish).not.toHaveBeenCalled();
  });

  it('ingests, keeps, meters and announces nothing of a page whose save begins after the job was claimed again', async () => {
    engine.hang = false;
    const ragJob = job();
    db.claimCrawlJob.mockResolvedValue({ ...ragJob, planSnapshot: { ...ragJob.planSnapshot, rag: { enabled: true, ragModuleKey: 'kb' } } });
    db.touchCrawlJob.mockResolvedValue(null);

    await runCrawlJobLocal(ctx as never, 'job-1');

    expect(db.touchCrawlJob).toHaveBeenCalledWith('job-1', 'tenant-1', expect.any(Date));
    expect(ingestCrawlPage).not.toHaveBeenCalled();
    expect(db.createCrawlResult).not.toHaveBeenCalled();
    expect(addMonthlyUsage).not.toHaveBeenCalled();
    expect(sendCrawlerWebhook).not.toHaveBeenCalled();
    expect(db.finalizeCrawlJob).not.toHaveBeenCalled();
  });

  it('counts, meters and announces nothing of a page whose save outlasted the claim', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    db.claimCrawlJob.mockResolvedValue(job());
    // Owned when the save starts; the heartbeat then finds the job claimed again.
    db.touchCrawlJob.mockResolvedValueOnce({ status: 'running' }).mockResolvedValue(null);
    let releaseSave!: () => void;
    let saveStarted!: () => void;
    const saveBegan = new Promise<void>((resolve) => { saveStarted = resolve; });
    db.createCrawlResult.mockImplementation(() => {
      saveStarted();
      return new Promise((resolve) => { releaseSave = () => resolve({ _id: 'result-1' }); });
    });
    const { run, started } = startRun();
    await Promise.all([started, saveBegan]);

    await vi.advanceTimersByTimeAsync(CRAWL_HEARTBEAT_MS);
    releaseSave();
    await run;

    expect(db.deleteCrawlResult).toHaveBeenCalledWith('result-1');
    expect(addMonthlyUsage).not.toHaveBeenCalled();
    expect(sendCrawlerWebhook).not.toHaveBeenCalled();
    expect(db.finalizeCrawlJob).not.toHaveBeenCalled();
  });

  it('drops the row of a page whose save landed after the job was claimed again, before any heartbeat', async () => {
    engine.hang = false;
    db.claimCrawlJob.mockResolvedValue(job());
    // Owned when the save starts; claimed by another run once the row has landed.
    db.touchCrawlJob.mockResolvedValueOnce({ status: 'running' }).mockResolvedValue(null);
    db.createCrawlResult.mockResolvedValue({ _id: 'result-1' });

    await runCrawlJobLocal(ctx as never, 'job-1');

    expect(db.createCrawlResult).toHaveBeenCalledTimes(1);
    expect(db.deleteCrawlResult).toHaveBeenCalledWith('result-1');
    expect(addMonthlyUsage).not.toHaveBeenCalled();
    expect(sendCrawlerWebhook).not.toHaveBeenCalled();
    expect(db.finalizeCrawlJob).not.toHaveBeenCalled();
  });

  it('announces nothing of a page whose metering outlasted the claim', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    db.claimCrawlJob.mockResolvedValue(job());
    // Owned before and after the row is written; the heartbeat then finds the job claimed again.
    db.touchCrawlJob
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValue(null);
    let releaseMeter!: () => void;
    let meterStarted!: () => void;
    const meterBegan = new Promise<void>((resolve) => { meterStarted = resolve; });
    vi.mocked(addMonthlyUsage).mockImplementationOnce(() => {
      meterStarted();
      return new Promise((resolve) => { releaseMeter = () => resolve(undefined as never); });
    });
    const { run, started } = startRun();
    await Promise.all([started, meterBegan]);

    await vi.advanceTimersByTimeAsync(CRAWL_HEARTBEAT_MS);
    releaseMeter();
    await run;

    expect(sendCrawlerWebhook).not.toHaveBeenCalled();
    expect(db.finalizeCrawlJob).not.toHaveBeenCalled();
  });

  it('asks the database before announcing a page, and announces nothing once the job was claimed again', async () => {
    engine.hang = false;
    db.claimCrawlJob.mockResolvedValue(job());
    // Owned before and after the row is written; claimed again by the time the webhook would go out.
    db.touchCrawlJob
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValueOnce({ status: 'running' })
      .mockResolvedValue(null);

    await runCrawlJobLocal(ctx as never, 'job-1');

    expect(db.touchCrawlJob).toHaveBeenCalledTimes(3);
    expect(sendCrawlerWebhook).not.toHaveBeenCalled();
    // (the page's guarded progress write landed; no outcome is written)
    expect(outcomeWrites()).toEqual([]);
  });

  it('keeps the row, meter and webhook of a page saved while it owned the job', async () => {
    engine.hang = false;
    db.claimCrawlJob.mockResolvedValue(job());
    db.createCrawlResult.mockResolvedValue({ _id: 'result-1' });

    await runCrawlJobLocal(ctx as never, 'job-1');

    expect(db.deleteCrawlResult).not.toHaveBeenCalled();
    expect(addMonthlyUsage).toHaveBeenCalledTimes(1);
    expect(sendCrawlerWebhook).toHaveBeenCalledWith(expect.objectContaining({ event: 'page' }));
  });

  it('sends no summary when another run already has the job', async () => {
    engine.hang = false;
    db.claimCrawlJob.mockResolvedValue(job());
    // Progress still lands; the finish finds the job claimed again.
    db.finalizeCrawlJob.mockImplementation(async (id: string, _tenantId: string, patch: { status?: string }) =>
      (patch.status ? null : { _id: id }));

    await runCrawlJobLocal(ctx as never, 'job-1');

    const events = vi.mocked(sendCrawlerWebhook).mock.calls.map(([arg]) => (arg as { event: string }).event);
    expect(events).toEqual(['page']);
  });

  it('drops an earlier run\'s results when a restarted job is claimed', async () => {
    engine.hang = false;
    db.claimCrawlJob.mockResolvedValue(job({ handoffs: 1 }));
    const order: string[] = [];
    db.deleteCrawlResultsByJob.mockImplementation(async () => { order.push('delete'); return 3; });
    db.createCrawlResult.mockImplementation(async () => { order.push('save'); return {}; });

    await runCrawlJobLocal(ctx as never, 'job-1');

    expect(db.deleteCrawlResultsByJob).toHaveBeenCalledWith('job-1');
    expect(order).toEqual(['delete', 'save']);
  });

  it('keeps the results of a job that never ran before', async () => {
    engine.hang = false;
    db.claimCrawlJob.mockResolvedValue(job());

    await runCrawlJobLocal(ctx as never, 'job-1');

    expect(db.deleteCrawlResultsByJob).not.toHaveBeenCalled();
  });
});
