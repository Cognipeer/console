/**
 * MongoDB Provider – Crawlers, Crawl jobs & results mixin
 */

import type {
  CrawlResultFilters,
  ICrawler,
  ICrawlJob,
  ICrawlResult,
} from '../provider.interface';
import type { Constructor } from './types';
import { MongoDBProviderBase, COLLECTIONS } from './base';
import { foldedRegexSource } from '@/lib/shared/searchFold';
import { toIdString, toObjectIdOrThrow } from './docIds';

const toId = toIdString;
const objectId = toObjectIdOrThrow;

export function CrawlerMixin<TBase extends Constructor<MongoDBProviderBase>>(Base: TBase) {
  return class CrawlerOps extends Base {
    // ── Crawlers ─────────────────────────────────────────────────────
    async createCrawler(
      record: Omit<ICrawler, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<ICrawler> {
      const db = this.getTenantDb();
      const now = new Date();
      const doc: Omit<ICrawler, '_id'> = { ...record, createdAt: now, updatedAt: now };
      const result = await db
        .collection<ICrawler>(COLLECTIONS.crawlers)
        .insertOne(doc as unknown as ICrawler);
      return { ...doc, _id: result.insertedId.toString() };
    }

    async updateCrawler(
      id: string,
      data: Partial<Omit<ICrawler, '_id' | 'tenantId' | 'createdAt'>>,
    ): Promise<ICrawler | null> {
      const db = this.getTenantDb();
      const payload: Partial<ICrawler> = { ...data, updatedAt: new Date() };
      delete payload._id;
      delete payload.tenantId;
      delete payload.createdAt;
      const result = await db
        .collection<ICrawler>(COLLECTIONS.crawlers)
        .findOneAndUpdate(
          { _id: objectId(id) },
          { $set: payload },
          { returnDocument: 'after' },
        );
      if (!result) return null;
      return { ...result, _id: toId(result._id) } as ICrawler;
    }

    async deleteCrawler(id: string): Promise<boolean> {
      const db = this.getTenantDb();
      const crawler = await db
        .collection<ICrawler>(COLLECTIONS.crawlers)
        .findOne({ _id: objectId(id) });
      const result = await db
        .collection<ICrawler>(COLLECTIONS.crawlers)
        .deleteOne({ _id: objectId(id) });
      if (crawler) {
        await db.collection<ICrawlJob>(COLLECTIONS.crawlJobs)
          .deleteMany({ crawlerKey: crawler.key, tenantId: crawler.tenantId });
        await db.collection<ICrawlResult>(COLLECTIONS.crawlResults)
          .deleteMany({ crawlerKey: crawler.key, tenantId: crawler.tenantId });
      }
      return result.deletedCount > 0;
    }

    async findCrawlerById(id: string): Promise<ICrawler | null> {
      const db = this.getTenantDb();
      try {
        const record = await db
          .collection<ICrawler>(COLLECTIONS.crawlers)
          .findOne({ _id: objectId(id) });
        if (!record) return null;
        return { ...record, _id: toId(record._id) } as ICrawler;
      } catch {
        return null;
      }
    }

    async findCrawlerByKey(
      tenantId: string,
      key: string,
      projectId?: string,
    ): Promise<ICrawler | null> {
      const db = this.getTenantDb();
      const query: Record<string, unknown> = { tenantId, key };
      if (projectId) query.projectId = projectId;
      const record = await db.collection<ICrawler>(COLLECTIONS.crawlers).findOne(query);
      if (!record) return null;
      return { ...record, _id: toId(record._id) } as ICrawler;
    }

    async listCrawlers(
      tenantId: string,
      filters?: { projectId?: string; status?: string; search?: string },
    ): Promise<ICrawler[]> {
      const db = this.getTenantDb();
      const query: Record<string, unknown> = { tenantId };
      if (filters?.projectId) query.projectId = filters.projectId;
      if (filters?.status) query.status = filters.status;
      if (filters?.search) query.name = { $regex: this.escapeRegex(filters.search), $options: 'i' };
      const docs = await db
        .collection<ICrawler>(COLLECTIONS.crawlers)
        .find(query)
        .sort({ createdAt: -1 })
        .toArray();
      return docs.map((d) => ({ ...d, _id: toId(d._id) }) as ICrawler);
    }

    // ── Crawl jobs ───────────────────────────────────────────────────
    async createCrawlJob(
      record: Omit<ICrawlJob, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<ICrawlJob> {
      const db = this.getTenantDb();
      const now = new Date();
      const doc: Omit<ICrawlJob, '_id'> = { ...record, createdAt: now, updatedAt: now };
      const result = await db
        .collection<ICrawlJob>(COLLECTIONS.crawlJobs)
        .insertOne(doc as unknown as ICrawlJob);
      return { ...doc, _id: result.insertedId.toString() };
    }

    async updateCrawlJob(
      id: string,
      data: Partial<Omit<ICrawlJob, '_id' | 'tenantId' | 'createdAt'>>,
    ): Promise<ICrawlJob | null> {
      const db = this.getTenantDb();
      const payload: Partial<ICrawlJob> = { ...data, updatedAt: new Date() };
      delete payload._id;
      delete payload.tenantId;
      delete payload.createdAt;
      const result = await db
        .collection<ICrawlJob>(COLLECTIONS.crawlJobs)
        .findOneAndUpdate(
          { _id: objectId(id) },
          { $set: payload },
          { returnDocument: 'after' },
        );
      if (!result) return null;
      return { ...result, _id: toId(result._id) } as ICrawlJob;
    }

    async claimCrawlJob(id: string, tenantId: string, startedAt: Date): Promise<ICrawlJob | null> {
      const db = this.getTenantDb();
      const result = await db
        .collection<ICrawlJob>(COLLECTIONS.crawlJobs)
        .findOneAndUpdate(
          { _id: objectId(id), tenantId, status: 'queued' },
          { $set: { status: 'running', startedAt, updatedAt: new Date() } },
          { returnDocument: 'after' },
        );
      if (!result) return null;
      return { ...result, _id: toId(result._id) } as ICrawlJob;
    }

    async requestCrawlJobCancel(id: string, tenantId: string): Promise<ICrawlJob | null> {
      const db = this.getTenantDb();
      const now = new Date();
      // Fast path: job hasn't started yet, cancel it outright.
      const queuedResult = await db
        .collection<ICrawlJob>(COLLECTIONS.crawlJobs)
        .findOneAndUpdate(
          { _id: objectId(id), tenantId, status: 'queued' },
          { $set: { status: 'canceled', endedAt: now, updatedAt: now } },
          { returnDocument: 'after' },
        );
      if (queuedResult) {
        return { ...queuedResult, _id: toId(queuedResult._id) } as ICrawlJob;
      }
      // Already running (possibly on another node) — stamp the request so
      // the owning runner observes it on its next DB round trip.
      const runningResult = await db
        .collection<ICrawlJob>(COLLECTIONS.crawlJobs)
        .findOneAndUpdate(
          { _id: objectId(id), tenantId, status: 'running' },
          { $set: { cancelRequestedAt: now, updatedAt: now } },
          { returnDocument: 'after' },
        );
      if (!runningResult) return null;
      return { ...runningResult, _id: toId(runningResult._id) } as ICrawlJob;
    }

    async finalizeCrawlJob(
      id: string,
      tenantId: string,
      data: Partial<Omit<ICrawlJob, '_id' | 'tenantId' | 'createdAt'>>,
      guard?: { startedAt?: Date; updatedBefore?: Date },
    ): Promise<ICrawlJob | null> {
      const db = this.getTenantDb();
      const payload: Partial<ICrawlJob> = { ...data, updatedAt: new Date() };
      delete payload._id;
      delete payload.tenantId;
      delete payload.createdAt;
      const filter: Record<string, unknown> = { _id: objectId(id), tenantId, status: 'running' };
      if (guard?.startedAt) filter.startedAt = guard.startedAt;
      if (guard?.updatedBefore) filter.updatedAt = { $lt: guard.updatedBefore };
      const result = await db
        .collection<ICrawlJob>(COLLECTIONS.crawlJobs)
        .findOneAndUpdate(filter, { $set: payload }, { returnDocument: 'after' });
      if (!result) return null;
      return { ...result, _id: toId(result._id) } as ICrawlJob;
    }

    async touchCrawlJob(id: string, tenantId: string, startedAt: Date): Promise<ICrawlJob | null> {
      const db = this.getTenantDb();
      const result = await db
        .collection<ICrawlJob>(COLLECTIONS.crawlJobs)
        .findOneAndUpdate(
          { _id: objectId(id), tenantId, status: 'running', startedAt },
          { $set: { updatedAt: new Date() } },
          { returnDocument: 'after' },
        );
      if (!result) return null;
      return { ...result, _id: toId(result._id) } as ICrawlJob;
    }

    async clearCrawlJobPublishPending(
      id: string,
      tenantId: string,
      token: string,
      metadata: Record<string, unknown>,
    ): Promise<boolean> {
      const db = this.getTenantDb();
      const filter: Record<string, unknown> = { _id: objectId(id), tenantId, status: 'queued', 'metadata.publishPending': token };
      const result = await db
        .collection<ICrawlJob>(COLLECTIONS.crawlJobs)
        .updateOne(filter as never, { $set: { metadata, updatedAt: new Date() } });
      return result.modifiedCount === 1;
    }

    async findCrawlJobById(id: string): Promise<ICrawlJob | null> {
      const db = this.getTenantDb();
      try {
        const record = await db
          .collection<ICrawlJob>(COLLECTIONS.crawlJobs)
          .findOne({ _id: objectId(id) });
        if (!record) return null;
        return { ...record, _id: toId(record._id) } as ICrawlJob;
      } catch {
        return null;
      }
    }

    async listCrawlJobs(
      tenantId: string,
      filters?: {
        projectId?: string;
        crawlerKey?: string;
        status?: string;
        limit?: number;
      },
    ): Promise<ICrawlJob[]> {
      const db = this.getTenantDb();
      const query: Record<string, unknown> = { tenantId };
      if (filters?.projectId) query.projectId = filters.projectId;
      if (filters?.crawlerKey) query.crawlerKey = filters.crawlerKey;
      if (filters?.status) query.status = filters.status;
      const cursor = db
        .collection<ICrawlJob>(COLLECTIONS.crawlJobs)
        .find(query)
        .sort({ createdAt: -1 });
      if (filters?.limit && filters.limit > 0) cursor.limit(filters.limit);
      const docs = await cursor.toArray();
      return docs.map((d) => ({ ...d, _id: toId(d._id) }) as ICrawlJob);
    }

    // ── Crawl results ────────────────────────────────────────────────
    async createCrawlResult(
      record: Omit<ICrawlResult, '_id' | 'createdAt'>,
    ): Promise<ICrawlResult> {
      const db = this.getTenantDb();
      const doc: Omit<ICrawlResult, '_id'> = { ...record, createdAt: new Date() };
      const result = await db
        .collection<ICrawlResult>(COLLECTIONS.crawlResults)
        .insertOne(doc as unknown as ICrawlResult);
      return { ...doc, _id: result.insertedId.toString() };
    }

    private crawlResultQuery(jobId: string, filters?: CrawlResultFilters): Record<string, unknown> {
      const query: Record<string, unknown> = { jobId };
      if (filters?.type) query.type = filters.type;
      if (filters?.ragStatus === 'none') query.ragStatus = { $in: [null, ''] };
      else if (filters?.ragStatus) query.ragStatus = filters.ragStatus;
      const search = filters?.search?.trim();
      if (search) {
        const pattern = foldedRegexSource(search);
        query.$or = [
          { url: { $regex: pattern, $options: 'i' } },
          { title: { $regex: pattern, $options: 'i' } },
          { errorMessage: { $regex: pattern, $options: 'i' } },
        ];
      }
      return query;
    }

    async listCrawlResults(
      jobId: string,
      options?: CrawlResultFilters & { limit?: number; skip?: number; omitBody?: boolean },
    ): Promise<ICrawlResult[]> {
      const db = this.getTenantDb();
      const cursor = db
        .collection<ICrawlResult>(COLLECTIONS.crawlResults)
        .find(this.crawlResultQuery(jobId, options))
        // _id breaks createdAt ties (results written in the same millisecond), as rowid does on SQLite: without it
        // the order of tied rows is not fixed and offset pages can repeat or skip rows.
        .sort({ createdAt: 1, _id: 1 });
      if (options?.omitBody) cursor.project({ bodyMarkdown: 0 });
      if (options?.skip) cursor.skip(options.skip);
      if (options?.limit) cursor.limit(options.limit);
      const docs = await cursor.toArray();
      return docs.map((d) => ({ ...d, _id: toId(d._id) }) as ICrawlResult);
    }

    async findCrawlResultById(id: string): Promise<ICrawlResult | null> {
      const db = this.getTenantDb();
      try {
        const record = await db
          .collection<ICrawlResult>(COLLECTIONS.crawlResults)
          .findOne({ _id: objectId(id) });
        if (!record) return null;
        return { ...record, _id: toId(record._id) } as ICrawlResult;
      } catch {
        return null;
      }
    }

    async updateCrawlResult(
      id: string,
      data: Partial<Pick<ICrawlResult, 'ragDocumentId' | 'ragStatus' | 'errorMessage'>>,
    ): Promise<ICrawlResult | null> {
      const db = this.getTenantDb();
      const payload: Record<string, unknown> = {};
      if (data.ragDocumentId !== undefined) payload.ragDocumentId = data.ragDocumentId;
      if (data.ragStatus !== undefined) payload.ragStatus = data.ragStatus;
      if (data.errorMessage !== undefined) payload.errorMessage = data.errorMessage;
      const result = await db
        .collection<ICrawlResult>(COLLECTIONS.crawlResults)
        .findOneAndUpdate(
          { _id: objectId(id) },
          { $set: payload },
          { returnDocument: 'after' },
        );
      if (!result) return null;
      return { ...result, _id: toId(result._id) } as ICrawlResult;
    }

    async countCrawlResults(jobId: string, filters?: CrawlResultFilters): Promise<number> {
      const db = this.getTenantDb();
      return db
        .collection<ICrawlResult>(COLLECTIONS.crawlResults)
        .countDocuments(this.crawlResultQuery(jobId, filters));
    }

    async countCrawlResultsByType(
      jobId: string,
    ): Promise<Partial<Record<ICrawlResult['type'], number>>> {
      const db = this.getTenantDb();
      const rows = await db
        .collection<ICrawlResult>(COLLECTIONS.crawlResults)
        .aggregate<{ _id: ICrawlResult['type']; count: number }>([
          { $match: { jobId } },
          { $group: { _id: '$type', count: { $sum: 1 } } },
        ])
        .toArray();
      const counts: Partial<Record<ICrawlResult['type'], number>> = {};
      for (const row of rows) counts[row._id] = row.count;
      return counts;
    }

    async deleteCrawlResultsByJob(jobId: string): Promise<number> {
      const db = this.getTenantDb();
      const res = await db
        .collection<ICrawlResult>(COLLECTIONS.crawlResults)
        .deleteMany({ jobId });
      return res.deletedCount ?? 0;
    }

    async deleteCrawlResult(id: string): Promise<boolean> {
      const db = this.getTenantDb();
      const res = await db
        .collection<ICrawlResult>(COLLECTIONS.crawlResults)
        .deleteOne({ _id: objectId(id) } as never);
      return res.deletedCount === 1;
    }
  };
}
