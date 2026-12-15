/**
 * Crawl job guards: a finalize can be limited to the run that claimed the job
 * (`startedAt`) and to a job nothing has written since a cutoff
 * (`updatedBefore`); a heartbeat only touches a job its run still owns. The
 * SQLite provider on a real database, the MongoDB provider through the
 * filters it builds. (PostgreSQL, an enterprise provider:
 * postgres-crawl-job-guards.test.ts.)
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { SQLiteProvider } from '@/lib/database/sqlite.provider';
import { CrawlerMixin as MongoCrawlerMixin } from '@/lib/database/mongodb/crawler.mixin';

let tmpDir = '';
let db: SQLiteProvider;

beforeAll(async () => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'cognipeer-crawl-guards-'));
  db = new SQLiteProvider(tmpDir, 'crawl_guards_main');
  await db.connect();
  await db.switchToTenant('crawl_guards_tenant');
});

afterAll(async () => {
  await db.disconnect();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

async function runningJob(): Promise<{ id: string; startedAt: Date }> {
  const job = await db.createCrawlJob({
    tenantId: 't1',
    trigger: 'manual',
    triggerActor: 'u1',
    planSnapshot: { seeds: ['https://example.com/'] } as never,
    status: 'queued',
    pagesDiscovered: 0,
    pagesProcessed: 0,
    filesProcessed: 0,
    errorsCount: 0,
    createdBy: 'u1',
  });
  const id = String(job._id);
  const startedAt = new Date();
  expect(await db.claimCrawlJob(id, 't1', startedAt)).not.toBeNull();
  return { id, startedAt };
}

describe('sqlite crawl job guards', () => {
  it('finalizes only under the claim it names', async () => {
    const { id, startedAt } = await runningJob();

    expect(await db.finalizeCrawlJob(id, 't1', { status: 'succeeded' }, { startedAt: new Date(startedAt.getTime() - 1) })).toBeNull();
    expect((await db.finalizeCrawlJob(id, 't1', { status: 'succeeded' }, { startedAt }))?.status).toBe('succeeded');
  });

  it('takes a job only when nothing has written it since the cutoff', async () => {
    const { id } = await runningJob();

    expect(await db.finalizeCrawlJob(id, 't1', { status: 'queued' }, { updatedBefore: new Date(Date.now() - 60_000) })).toBeNull();
    expect((await db.finalizeCrawlJob(id, 't1', { status: 'queued' }, { updatedBefore: new Date(Date.now() + 1_000) }))?.status).toBe('queued');
  });

  it('heartbeats a job only while its run owns it', async () => {
    const { id, startedAt } = await runningJob();
    const before = (await db.findCrawlJobById(id))!.updatedAt!;
    await new Promise((resolve) => setTimeout(resolve, 5));

    const touched = await db.touchCrawlJob(id, 't1', startedAt);
    expect(touched?.updatedAt!.getTime()).toBeGreaterThan(before.getTime());
    expect(await db.touchCrawlJob(id, 't1', new Date(startedAt.getTime() + 1))).toBeNull();

    await db.finalizeCrawlJob(id, 't1', { status: 'queued' });
    expect(await db.touchCrawlJob(id, 't1', startedAt)).toBeNull();
  });

  it('finalizes a running job without a guard as before', async () => {
    const { id } = await runningJob();
    expect((await db.finalizeCrawlJob(id, 't1', { status: 'failed' }))?.status).toBe('failed');
  });
});

describe('mongodb crawl job guards', () => {
  const id = '65f000000000000000000001';

  function provider() {
    const findOneAndUpdate = vi.fn().mockResolvedValue(null);
    const collection = () => ({ findOneAndUpdate });
    class Base {
      getTenantDb() { return { collection, databaseName: 'x' }; }
    }
    const Ops = MongoCrawlerMixin(Base as never) as unknown as new () => {
      finalizeCrawlJob: (...a: unknown[]) => Promise<unknown>;
      touchCrawlJob: (...a: unknown[]) => Promise<unknown>;
    };
    return { ops: new Ops(), findOneAndUpdate };
  }

  it('adds the claim and the cutoff to the finalize filter', async () => {
    const { ops, findOneAndUpdate } = provider();
    const startedAt = new Date('2026-11-13T10:00:00.000Z');
    const updatedBefore = new Date('2026-11-13T10:01:00.000Z');

    await ops.finalizeCrawlJob(id, 't1', { status: 'queued' }, { startedAt, updatedBefore });

    const [filter, update] = findOneAndUpdate.mock.calls[0]!;
    expect(filter).toMatchObject({ tenantId: 't1', status: 'running', startedAt, updatedAt: { $lt: updatedBefore } });
    expect(update.$set).toMatchObject({ status: 'queued' });
  });

  it('keeps the finalize filter as before without a guard', async () => {
    const { ops, findOneAndUpdate } = provider();

    await ops.finalizeCrawlJob(id, 't1', { status: 'failed' });

    const [filter] = findOneAndUpdate.mock.calls[0]!;
    expect(Object.keys(filter).sort()).toEqual(['_id', 'status', 'tenantId']);
  });

  it('heartbeats only the run that claimed the job', async () => {
    const { ops, findOneAndUpdate } = provider();
    const startedAt = new Date('2026-11-13T10:00:00.000Z');

    expect(await ops.touchCrawlJob(id, 't1', startedAt)).toBeNull();

    const [filter, update] = findOneAndUpdate.mock.calls[0]!;
    expect(filter).toMatchObject({ tenantId: 't1', status: 'running', startedAt });
    expect(Object.keys(update.$set)).toEqual(['updatedAt']);
  });
});
