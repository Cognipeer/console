/**
 * More places where MongoDB answered differently from SQLite, on real providers of both kinds.
 *
 * - Search text is literal text. Several MongoDB lists passed the text straight into a regular expression: a user who
 *   typed `(`, `[` or `\` got a 500 ("Regular expression is invalid"), and `.` matched any character.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FindCursor } from 'mongodb';
import type { Db, Document } from 'mongodb';

import type { DatabaseProvider } from '@/lib/database';
import { ensureTenantCollectionIndexes } from '@/lib/database/mongodb/indexManifest';
import { describeForEachProvider, sqliteQueryPlan } from './db-parity.helper';

/** The provider's MongoDB tenant `Db`, or null on SQLite (test-only access to a private method). */
function mongoTenantDb(db: DatabaseProvider): Db | null {
  const handle = (db as unknown as { getTenantDb(): { prepare?: unknown } }).getTenantDb();
  return typeof handle.prepare === 'function' ? null : (handle as unknown as Db);
}

/** Every `stage` (with its index) in a MongoDB winning plan, depth first; classic and slot-based explain shapes. */
function planStages(node: unknown, out: Array<{ stage: string; indexName?: string }> = []) {
  if (Array.isArray(node)) {
    for (const child of node) planStages(child, out);
  } else if (node && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    if (typeof record.stage === 'string') {
      out.push({ stage: record.stage, ...(typeof record.indexName === 'string' ? { indexName: record.indexName } : {}) });
    }
    for (const value of Object.values(record)) planStages(value, out);
  }
  return out;
}

/** The winning plan of the first find `read` runs on `collection`: the provider's own query, explained as built. */
async function winningPlanOf(collection: string, read: () => Promise<unknown>): Promise<Document> {
  const original = FindCursor.prototype.toArray;
  let explained: Document | undefined;
  const spy = vi.spyOn(FindCursor.prototype, 'toArray').mockImplementation(async function toArray(this: FindCursor) {
    if (!explained && this.namespace.collection === collection) explained = await this.clone().explain('queryPlanner');
    return original.call(this);
  });
  try {
    await read();
  } finally {
    spy.mockRestore();
  }
  if (!explained) throw new Error(`no find on ${collection}`);
  return (explained.queryPlanner as Document).winningPlan as Document;
}

const METACHARACTERS = ['(', '[', '\\', '*', '+?', 'a.c', '.*', '^$', '{2}', '|'];

describeForEachProvider('mongo correctness (2)', (getDb) => {
  let tenantId: string;

  beforeEach(async () => {
    const slug = `mc2-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const db = getDb();
    const tenant = await db.createTenant({ companyName: 'Mc2', slug, dbName: `tenant_${slug.replace(/-/g, '_')}`, licenseType: 'FREE', ownerId: 'o' });
    tenantId = String(tenant._id);
    await db.switchToTenant(tenant.dbName);
  });

  describe('search text is literal', () => {
    const lists = (db: DatabaseProvider, search: string) => [
      () => db.listVectorIndexes({ search }),
      () => db.listCrawlers(tenantId, { search }),
      () => db.listBrowsers(tenantId, { search }),
      () => db.listBrowserSessions(tenantId, { search } as never),
      () => db.listBrowserFlows(tenantId, { search }),
      () => db.listConfigGroups({ search }),
      () => db.listConfigItems({ search }),
      () => db.listPiiPolicies({ search }),
    ];

    it('regex metacharacters never fail a list', async () => {
      const db = getDb();
      for (const search of METACHARACTERS) {
        for (const list of lists(db, search)) await expect(list()).resolves.toEqual(expect.any(Array));
      }
    });

    it('a backslash and a dot in a config search match themselves only', async () => {
      const db = getDb();
      const group = await db.createConfigGroup({ tenantId, key: 'g', name: 'G', createdBy: 'u' } as never);
      const item = (key: string, name: string) => db.createConfigItem({
        tenantId, groupId: String(group._id), key, name, value: 'v', valueType: 'string', isSecret: false, version: 1, createdBy: 'u',
      } as never);
      await item('back\\slash', 'bs');
      await item('dot.key', 'dotted');
      await item('plainkey', 'plain');
      expect((await db.listConfigItems({ search: '\\' })).map((i) => i.key)).toEqual(['back\\slash']);
      expect((await db.listConfigItems({ search: '.' })).map((i) => i.key)).toEqual(['dot.key']);
      expect((await db.listConfigItems({ search: 't.k' })).map((i) => i.key)).toEqual(['dot.key']);
      expect((await db.listConfigItems({ search: 'PLAIN' })).map((i) => i.key)).toEqual(['plainkey']);
    });
  });

  describe('evaluation dataset item positions', () => {
    const msg = (content: string) => [{ role: 'user' as const, content }];
    const dataset = (db: DatabaseProvider, over: Record<string, unknown> = {}) =>
      db.createEvaluationDataset({ tenantId, key: `ds-${Math.random().toString(36).slice(2, 8)}`, name: 'DS', source: 'manual', createdBy: 'u1', ...over } as never);

    it('10 concurrent appends never share a position', async () => {
      const db = getDb();
      const id = String((await dataset(db))._id);
      await Promise.all(Array.from({ length: 10 }, (_, i) => db.createEvaluationDatasetItems(id, [{ id: `i${i}`, input: msg(String(i)) }])));
      const items = await db.listEvaluationDatasetItems(id);
      expect(items).toHaveLength(10);
      expect(new Set(items.map((i) => i.position)).size).toBe(10);
    });

    it('appends follow the items a dataset was created or replaced with, and the counter never shows', async () => {
      const db = getDb();
      const ds = await dataset(db, { items: [{ id: 'a', input: msg('a') }, { id: 'b', input: msg('b') }] });
      const id = String(ds._id);
      await Promise.all([
        db.createEvaluationDatasetItems(id, [{ id: 'c', input: msg('c') }, { id: 'd', input: msg('d') }]),
        db.createEvaluationDatasetItems(id, [{ id: 'e', input: msg('e') }]),
      ]);
      const positions = (await db.listEvaluationDatasetItems(id)).map((i) => i.position);
      expect(new Set(positions).size).toBe(5);
      expect(Math.min(...positions)).toBe(0);
      expect(Math.max(...positions)).toBe(4);

      // Only the order is the contract: a MongoDB replace places its rows below every earlier position (no
      // overlapping append can land on them: eval-dataset-position-interleavings.test.ts), SQLite at 0..n-1.
      await db.replaceEvaluationDatasetItems(id, [{ id: 'x', input: msg('x') }]);
      await db.createEvaluationDatasetItems(id, [{ id: 'y', input: msg('y') }]);
      const after = await db.listEvaluationDatasetItems(id);
      expect(after.map((i) => i.id)).toEqual(['x', 'y']);
      expect(after[1].position).toBeGreaterThan(after[0].position);

      const found = await db.findEvaluationDatasetById(id);
      expect(found).not.toHaveProperty('nextItemPosition');
      expect(found).not.toHaveProperty('replaceItemPosition');
      expect(found?.itemCount).toBe(2);
      const listed = (await db.listEvaluationDatasets({})).find((d) => String(d._id) === id);
      expect(listed).not.toHaveProperty('nextItemPosition');
      expect(listed).not.toHaveProperty('replaceItemPosition');
    });
  });

  describe('limit: 0 is an empty page (MongoDB read it as "no limit")', () => {
    it('RAG documents, RAG query logs, memory items (with their total) and expired session files', async () => {
      const db = getDb();
      for (const fileName of ['a.txt', 'b.txt']) {
        await db.createRagDocument({ tenantId, projectId: 'proj-1', ragModuleKey: 'km', fileName, status: 'indexed', createdBy: 'tester' } as never);
        await db.createRagQueryLog({ tenantId, ragModuleKey: 'km', query: fileName, topK: 5, matchCount: 1 } as never);
        await db.createMemoryItem({
          tenantId, projectId: 'proj-1', storeKey: 'mem', content: fileName, contentHash: `h-${fileName}`, scope: 'user', scopeId: 'u1',
          metadata: {}, tags: [], importance: 0.5, accessCount: 0, embeddingVersion: 'e1', vectorId: `vec-${fileName}`, status: 'active',
        } as never);
        await db.createFileRecord({
          tenantId, projectId: 'proj-1', providerKey: 'disk', bucketKey: 'docs', key: `e/${fileName}`, name: fileName, size: 10,
          contentType: 'text/plain', markdownStatus: 'skipped', createdBy: 'u1', purpose: 'conversation', conversationId: 'c',
          expiresAt: new Date('2026-01-01T00:00:00.000Z'),
        } as never);
      }
      const later = new Date('2027-01-01T00:00:00.000Z');

      expect(await db.listRagDocuments('km', { limit: 0 })).toEqual([]);
      expect(await db.listRagQueryLogs('km', { limit: 0 })).toEqual([]);
      expect(await db.listMemoryItems('mem', { limit: 0 })).toEqual({ items: [], total: 2 });
      expect(await db.listExpiredConversationFiles(later, 0)).toEqual([]);

      // And a positive limit still reads.
      expect(await db.listRagDocuments('km', { limit: 1 })).toHaveLength(1);
      expect(await db.listRagQueryLogs('km', { limit: 1 })).toHaveLength(1);
      expect((await db.listMemoryItems('mem', { limit: 1 })).items).toHaveLength(1);
      expect(await db.listExpiredConversationFiles(later, 1)).toHaveLength(1);
    });
  });

  describe('rows with the same createdAt keep a fixed order', () => {
    const SAME_MS = new Date('2026-04-01T00:00:00.000Z');
    /** Runs `write` with the clock stopped, so every row it writes gets the same createdAt. */
    async function inOneMillisecond(write: () => Promise<unknown>) {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(SAME_MS);
      try {
        await write();
      } finally {
        vi.useRealTimers();
      }
    }
    async function pages<T>(total: number, size: number, read: (skip: number, limit: number) => Promise<T[]>): Promise<T[]> {
      const seen: T[] = [];
      for (let skip = 0; skip < total; skip += size) seen.push(...await read(skip, size));
      return seen;
    }

    it('crawl result pages hold every row exactly once', async () => {
      const db = getDb();
      await inOneMillisecond(() => Promise.all(Array.from({ length: 40 }, (_, i) =>
        db.createCrawlResult({ tenantId, jobId: 'job-ties', url: `https://e.com/${i}`, depth: 0, type: 'html' } as never))));
      const seen = await pages(40, 7, (skip, limit) => db.listCrawlResults('job-ties', { skip, limit }));
      expect(new Set(seen.map((r) => r.url)).size).toBe(40);
      expect(seen).toHaveLength(40);
    });

    it('session events written in one burst are listed in sequence order', async () => {
      const db = getDb();
      await inOneMillisecond(() => Promise.all(Array.from({ length: 30 }, (_, i) =>
        db.createBrowserSessionEvent({ tenantId, sessionId: 'sess-ties', sequence: 29 - i, type: 'goto' } as never))));
      expect((await db.listBrowserSessionEvents('sess-ties')).map((e) => e.sequence)).toEqual(Array.from({ length: 30 }, (_, i) => i));
      expect((await db.listBrowserSessionEvents('sess-ties', { skip: 10, limit: 5 })).map((e) => e.sequence)).toEqual([10, 11, 12, 13, 14]);
    });

    it('RAG query log pages hold every row exactly once', async () => {
      const db = getDb();
      await inOneMillisecond(() => Promise.all(Array.from({ length: 30 }, (_, i) =>
        db.createRagQueryLog({ tenantId, ragModuleKey: 'km-ties', query: `q-${i}`, topK: 5, matchCount: i % 3 === 0 ? 0 : 1 } as never))));
      const all = await pages(30, 7, (skip, limit) => db.listRagQueryLogs('km-ties', { skip, limit }));
      expect(new Set(all.map((l) => l.query)).size).toBe(30);
      const zero = await pages(10, 3, (skip, limit) => db.listRagQueryLogs('km-ties', { skip, limit, zeroOnly: true }));
      expect(new Set(zero.map((l) => l.query)).size).toBe(10);
    });

    // The tie-breaks above changed two sorts: an index must still serve them, or every page of a large crawl job or
    // browser session scans and sorts all of its rows in memory (a blocking SORT stage) before skipping to the page.
    it('crawl result and session event pages are read in index order, not sorted in memory', async () => {
      const db = getDb();
      await Promise.all(Array.from({ length: 20 }, (_, i) => db.createCrawlResult({ tenantId, jobId: 'job-plan', url: `https://e.com/${i}`, depth: 0, type: 'html' } as never)));
      await Promise.all(Array.from({ length: 20 }, (_, i) => db.createBrowserSessionEvent({ tenantId, sessionId: 'sess-plan', sequence: i, type: 'goto' } as never)));
      const mongo = mongoTenantDb(db);
      if (!mongo) {
        // The providers' SQL. Crawl results may sort rows that share a createdAt (the index lists them by rowid
        // descending), never the whole job.
        const crawl = sqliteQueryPlan(db, 'SELECT * FROM crawl_results WHERE jobId = @jobId ORDER BY createdAt ASC, rowid ASC LIMIT 5 OFFSET 10', { jobId: 'job-plan' });
        // SQLite's query plan only; another SQL provider's planner is not checked here.
        if (crawl === null) return;
        expect(crawl).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/);
        const events = sqliteQueryPlan(db, 'SELECT * FROM browser_session_events WHERE sessionId = @sessionId ORDER BY sequence ASC, createdAt ASC, rowid ASC LIMIT 5 OFFSET 10', { sessionId: 'sess-plan' });
        expect(events).toMatch(/USING INDEX idx_browser_session_events_seq_createdAt/);
        expect(events).not.toMatch(/TEMP B-TREE/);
        return;
      }
      // The tenant-bind pass builds these in the background; await them here.
      await ensureTenantCollectionIndexes(mongo, 'crawl_results');
      await ensureTenantCollectionIndexes(mongo, 'browser_session_events');

      const crawl = planStages(await winningPlanOf('crawl_results', () => db.listCrawlResults('job-plan', { skip: 10, limit: 5, omitBody: true })));
      expect(crawl.map((s) => s.stage)).not.toContain('SORT');
      expect(crawl).toContainEqual({ stage: 'IXSCAN', indexName: 'idx_job_createdAt_id' });

      const events = planStages(await winningPlanOf('browser_session_events', () => db.listBrowserSessionEvents('sess-plan', { skip: 10, limit: 5 })));
      expect(events.map((s) => s.stage)).not.toContain('SORT');
      expect(events).toContainEqual({ stage: 'IXSCAN', indexName: 'idx_session_sequence_createdAt_id' });
    });

    it('users and projects made in the same millisecond list newest first, the same way every time', async () => {
      const db = getDb();
      const emails = Array.from({ length: 5 }, (_, i) => `tie-${i}@example.com`);
      const keys = Array.from({ length: 5 }, (_, i) => `tie-project-${i}`);
      await inOneMillisecond(async () => {
        for (const email of emails) {
          await db.createUser({ tenantId, email, name: email, password: '$2b$10$x', role: 'user', licenseId: 'FREE', features: [] } as never);
        }
        for (const key of keys) await db.createProject({ tenantId, key, name: key, createdBy: 'u' } as never);
      });
      const userOrder = (await db.listUsers()).map((u) => u.email).filter((e) => emails.includes(e));
      expect(userOrder).toEqual([...emails].reverse());
      expect((await db.listProjects(tenantId)).map((p) => p.key).filter((k) => keys.includes(k))).toEqual([...keys].reverse());
    });
  });
});
