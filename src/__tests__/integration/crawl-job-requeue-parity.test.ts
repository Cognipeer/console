/**
 * A crawl job put back to `queued`, on every provider: its publish-pending mark
 * is cleared only while it is still the token of the requeue that sent the
 * message (a late acknowledgement of an earlier publish keeps a later
 * requeue's mark), and one crawl result can be deleted on its own (a page a run
 * wrote after its job was claimed by another run).
 */

import { beforeEach, expect, it } from 'vitest';
import { describeForEachProvider } from './db-parity.helper';

describeForEachProvider('Crawl jobs put back to the queue', (getDb) => {
  let tenantId: string;

  beforeEach(async () => {
    const slug = `crawlrq-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const dbName = `tenant_${slug}`;
    const db = getDb();
    const tenant = await db.createTenant({ companyName: 'Crawl Co', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    await db.switchToTenant(dbName);
  });

  async function job(status: 'queued' | 'running', metadata: Record<string, unknown>): Promise<string> {
    const created = await getDb().createCrawlJob({
      tenantId,
      trigger: 'manual',
      triggerActor: 'u1',
      planSnapshot: { seeds: ['https://example.com/'] } as never,
      status: 'queued',
      pagesDiscovered: 0,
      pagesProcessed: 0,
      filesProcessed: 0,
      errorsCount: 0,
      createdBy: 'u1',
      metadata,
    });
    const id = String(created._id);
    if (status === 'running') expect(await getDb().claimCrawlJob(id, tenantId, new Date())).not.toBeNull();
    return id;
  }

  const metadataOf = async (id: string) => (await getDb().findCrawlJobById(id))?.metadata;

  it('clears the mark of the requeue that sent the message', async () => {
    const id = await job('queued', { handoffs: 1, publishPending: 'tok-1' });

    expect(await getDb().clearCrawlJobPublishPending(id, tenantId, 'tok-1', { handoffs: 1 })).toBe(true);
    expect(await metadataOf(id)).toEqual({ handoffs: 1 });
  });

  it('keeps a later requeue\'s mark when an earlier publish is acknowledged late', async () => {
    // Requeued again since (handoffs 2, a new token); the first requeue's acknowledgement arrives now.
    const id = await job('queued', { handoffs: 2, publishPending: 'tok-2' });

    expect(await getDb().clearCrawlJobPublishPending(id, tenantId, 'tok-1', { handoffs: 1 })).toBe(false);
    expect(await metadataOf(id)).toEqual({ handoffs: 2, publishPending: 'tok-2' });
  });

  it('leaves a job a run has claimed meanwhile, and another tenant\'s job', async () => {
    const running = await job('running', { publishPending: 'tok-1' });
    expect(await getDb().clearCrawlJobPublishPending(running, tenantId, 'tok-1', {})).toBe(false);
    expect(await metadataOf(running)).toEqual({ publishPending: 'tok-1' });

    const queued = await job('queued', { publishPending: 'tok-1' });
    expect(await getDb().clearCrawlJobPublishPending(queued, 'another-tenant', 'tok-1', {})).toBe(false);
    expect(await metadataOf(queued)).toEqual({ publishPending: 'tok-1' });
  });

  it('deletes one crawl result and leaves the others', async () => {
    const id = await job('running', {});
    const result = (url: string) => getDb().createCrawlResult({
      tenantId,
      jobId: id,
      crawlerKey: 'docs',
      url,
      depth: 0,
      type: 'html',
      fetchedAt: new Date(),
    } as never);
    const stale = await result('https://example.com/late');
    await result('https://example.com/kept');

    expect(await getDb().deleteCrawlResult(String(stale._id))).toBe(true);
    expect(await getDb().deleteCrawlResult(String(stale._id))).toBe(false);
    const left = await getDb().listCrawlResults(id);
    expect(left.map((r) => r.url)).toEqual(['https://example.com/kept']);
  });
});
