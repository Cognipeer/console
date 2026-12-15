/**
 * A crawl job taken over by another run while the first run is still ingesting a page into the knowledge base: both runs
 * ingest the same URL. Each run writes vector ids of its own generation (module, document, generation, chunk), so the run
 * that lost the job cannot overwrite the new run's vectors, even with a write already on its way. It must leave nothing
 * once it knows: it takes back its own vectors and chunk rows, and writes no failed status over the new run's indexed
 * document. The crawl passes its claim check as the ingest's fence; the ingest asks it before it writes the document,
 * after the embeddings, after the vectors and before it publishes the document, and again after each read of the
 * document's rows that a delete follows. A vector the store refused to delete keeps the chunk row that names it, so the
 * next cleanup of the document finds it.
 *
 * Real bridge, real RAG service, real providers (SQLite; MongoDB when mongodb-memory-server runs, PARITY_SKIP_MONGODB=1
 * skips it; PostgreSQL when PARITY_POSTGRES_URL names a server). Only what leaves the process is replaced: the embedding
 * model, the vector store (an in-memory one whose writes land when the call does), the file store and the job queue. The
 * overlap is made deterministic by holding the old run's embedding call, vector write or chunk write.
 */

import crypto from 'crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const h = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  embed: vi.fn(),
  upsert: vi.fn(),
  remove: vi.fn(),
  /** Embedding calls to hold, in order: the next call takes the first one. `fails`: the call is refused when released. */
  holds: [] as Array<{ reached: () => void; released: Promise<void>; fails?: boolean }>,
  /** Vector writes to hold, the same way. `fails`: the write lands, then the call fails (it timed out after the store applied it). */
  upsertHolds: [] as Array<{ reached: () => void; released: Promise<void>; fails?: boolean }>,
  /** The vector store: id -> the first value of the vector last written there. */
  store: new Map<string, number>(),
  /** While set, the vector store refuses every delete. */
  deletesRefused: false,
}));

vi.mock('@cognipeer/to-markdown', () => ({ convertToMarkdown: vi.fn() }));
vi.mock('@/lib/services/extraction/engine', () => ({
  extractDocument: vi.fn(),
  convertGuarded: vi.fn(),
  DocumentConversionRefused: class extends Error {},
  removePowerPointWorkingFiles: vi.fn(),
}));
vi.mock('@/lib/services/models/inferenceService', () => ({
  handleChatCompletion: vi.fn(),
  handleEmbeddingRequest: h.embed,
}));
vi.mock('@/lib/services/vector/vectorService', () => ({
  upsertVectors: h.upsert,
  queryVectorIndex: vi.fn().mockResolvedValue({ matches: [] }),
  deleteVectors: h.remove,
  vectorFilterOperatorsOf: vi.fn(() => []),
}));
vi.mock('@/lib/services/reranker', () => ({ runReranker: vi.fn() }));
vi.mock('@/lib/services/rag/ragIngestJob', () => ({ publishRagIngestJob: vi.fn() }));
vi.mock('@/lib/services/files/fileService', () => ({
  uploadFile: vi.fn(),
  downloadFile: vi.fn(),
  deleteFile: vi.fn(),
}));
vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: h.getDatabase,
    runWithTenantScope: async (tenantDbName: string, fn: (db: DatabaseProvider) => unknown) => {
      const db = (await h.getDatabase()) as DatabaseProvider;
      return db.runWithTenant!(tenantDbName, () => fn(db));
    },
  };
});

import { drainPendingTasks } from '@/lib/core/asyncTask';
import type { DatabaseProvider } from '@/lib/database';
import { ingestCrawlPage } from '@/lib/services/crawler/crawlerRagBridge';
import { reingestDocument } from '@/lib/services/rag/ragService';
import { describeForEachProvider } from '../integration/db-parity.helper';

const CHUNK_CONFIG = { strategy: 'recursive_character' as const, chunkSize: 200, chunkOverlap: 20 };
const URL_OF_PAGE = 'https://docs.example.com/guide';

/** Page text in about `n` chunks, every chunk naming `word`. */
function textOf(n: number, word: string): string {
  return Array.from({ length: n }, (_, i) => `${word} paragraph ${i + 1}. ${`${word} `.repeat(25).trim()}.`).join('\n\n');
}

/** The embedding of a chunk says which run's text it is: 1 for alpha (the old run), 2 for beta (the new one). */
const valueOf = (text: string) => (text.includes('alpha') ? 1 : text.includes('beta') ? 2 : 0);

function holdIn(
  queue: Array<{ reached: () => void; released: Promise<void>; fails?: boolean }>,
  options: { fails?: boolean } = {},
): { reached: Promise<void>; release: () => void } {
  let reached!: () => void;
  let release!: () => void;
  const reachedPromise = new Promise<void>((resolve) => { reached = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  queue.push({ reached, released, fails: options.fails });
  return { reached: reachedPromise, release };
}
const holdNextEmbedding = (options: { fails?: boolean } = {}) => holdIn(h.holds, options);
const holdNextVectorWrite = (options: { fails?: boolean } = {}) => holdIn(h.upsertHolds, options);

type VectorWrite = { vectors: Array<{ id: string; values: number[] }> };
type VectorDelete = { ids: string[] };

describeForEachProvider('A crawl run that lost its job while ingesting a page', (getDb) => {
  let tenantDbName = '';
  let tenantId = '';
  let projectId = '';
  let kbCounter = 0;

  const inTenant = <T>(fn: () => Promise<T>): Promise<T> => getDb().runWithTenant!(tenantDbName, fn);

  beforeAll(async () => {
    h.getDatabase.mockImplementation(async () => getDb());
    const db = getDb();
    const slug = `crawl-fence-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    tenantDbName = `tenant_${slug}`;
    tenantId = String((await db.createTenant({ companyName: 'Acme', slug, dbName: tenantDbName, licenseType: 'FREE', ownerId: 'pending' }))._id);
    await inTenant(async () => {
      projectId = String((await db.createProject({ tenantId, key: 'main', name: 'Main', createdBy: 'seed' } as never))._id);
    });
  });

  afterAll(async () => {
    await drainPendingTasks();
    h.getDatabase.mockReset();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    h.holds.length = 0;
    h.upsertHolds.length = 0;
    h.store.clear();
    h.deletesRefused = false;
    h.upsert.mockImplementation(async (_db: string, _tenant: string, _project: string, request: VectorWrite) => {
      const hold = h.upsertHolds.shift();
      if (hold) {
        hold.reached();
        await hold.released;
      }
      for (const vector of request.vectors) h.store.set(vector.id, vector.values[0]);
      if (hold?.fails) throw new Error('The vector store did not answer in time.');
      return { upserted: request.vectors.length };
    });
    h.remove.mockImplementation(async (_db: string, _tenant: string, _project: string, request: VectorDelete) => {
      if (h.deletesRefused) throw new Error('The vector store refused the delete.');
      for (const id of request.ids) h.store.delete(id);
      return { deleted: request.ids.length };
    });
    h.embed.mockImplementation(async (input: { body: { input: string[] } }) => {
      const hold = h.holds.shift();
      if (hold) {
        hold.reached();
        await hold.released;
        if (hold.fails) throw new Error('The embedding service refused the request.');
      }
      return { response: { data: input.body.input.map((text) => ({ embedding: [valueOf(text), 0, 0] })) } };
    });
  });

  async function makeKb(): Promise<string> {
    kbCounter += 1;
    const key = `kb-${kbCounter}`;
    await inTenant(() => getDb().createRagModule({
      tenantId,
      projectId,
      key,
      name: key,
      embeddingModelKey: 'embed',
      vectorProviderKey: 'vec',
      vectorIndexKey: 'idx',
      chunkConfig: CHUNK_CONFIG,
      status: 'active',
      totalDocuments: 0,
      totalChunks: 0,
      createdBy: 'seed',
    }));
    return key;
  }

  /** The page ingested by one run of the crawl job; `owns` is that run's claim check. */
  const ingestPage = (kb: string, content: string, owns: () => boolean | Promise<boolean>) => ingestCrawlPage({
    tenantDbName,
    tenantId,
    projectId,
    rag: { ragModuleKey: kb, enabled: true },
    crawlerKey: 'docs',
    jobId: 'job-1',
    url: URL_OF_PAGE,
    title: 'Guide',
    bodyMarkdown: content,
    createdBy: 'crawler',
    depth: 0,
    fence: async () => owns(),
  });

  const documentsOf = (kb: string) => inTenant(() => getDb().listRagDocuments(kb, { projectId }));
  const chunksOf = (documentId: string) => inTenant(() => getDb().findRagChunksByDocumentId(documentId));

  /** The vectors of a knowledge base in the store: id -> value. */
  const vectorsOf = (kb: string) => new Map([...h.store].filter(([id]) => id.startsWith(`${kb}:`)));

  /** Every vector of the knowledge base's one document is named by one of its chunk rows, and every row by a vector. */
  async function expectEveryVectorNamed(kb: string) {
    const [doc] = await documentsOf(kb);
    const named = (await chunksOf(String(doc._id))).map((chunk) => chunk.vectorId).sort();
    expect([...vectorsOf(kb).keys()].sort()).toEqual(named);
  }

  /**
   * Holds the first read of a document's chunk rows made while `when()` is true; once released, the read runs and answers
   * the rows there are then.
   */
  function holdChunkLookup(when: () => boolean) {
    const db = getDb();
    const find = db.findRagChunksByDocumentId.bind(db);
    let reached!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => { reached = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    let held = false;
    const spy = vi.spyOn(db, 'findRagChunksByDocumentId').mockImplementation(async (documentId: string) => {
      if (!held && when()) {
        held = true;
        reached();
        await released;
      }
      return find(documentId);
    });
    return { arrived, release: () => release(), restore: () => { release(); spy.mockRestore(); } };
  }

  async function expectOnlyTheNewRun(kb: string) {
    const docs = await documentsOf(kb);
    expect(docs).toHaveLength(1);
    expect(docs[0].status).toBe('indexed');
    const chunks = await chunksOf(String(docs[0]._id));
    expect(chunks.length).toBe(docs[0].chunkCount);
    expect(chunks.every((chunk) => chunk.content.includes('beta') && !chunk.content.includes('alpha'))).toBe(true);
    // The store holds the new run's vectors, its values, and nothing else: no vector of the old run (or of the seed).
    const vectors = vectorsOf(kb);
    expect([...vectors.keys()].sort()).toEqual(chunks.map((chunk) => chunk.vectorId).sort());
    for (const chunk of chunks) expect(vectors.get(chunk.vectorId), chunk.vectorId).toBe(2);
    const ragModule = (await inTenant(() => getDb().findRagModuleByKey(kb, projectId)))!;
    expect({ documents: ragModule.totalDocuments, chunks: ragModule.totalChunks }).toEqual({ documents: 1, chunks: docs[0].chunkCount });
  }

  it('writes nothing over a page the run that took the job over has re-ingested meanwhile', async () => {
    const kb = await makeKb();
    expect((await ingestPage(kb, textOf(2, 'seed'), () => true)).ragStatus).toBe('indexed');

    let oldOwns = true;
    const held = holdNextEmbedding();
    const old = ingestPage(kb, textOf(3, 'alpha'), () => oldOwns);
    await held.reached;
    // The job is taken over while the old run embeds; the new run ingests the same page to the end.
    oldOwns = false;
    expect((await ingestPage(kb, textOf(2, 'beta'), () => true)).ragStatus).toBe('indexed');
    held.release();

    expect(await old).toEqual({ ragStatus: 'skipped', superseded: true });
    await expectOnlyTheNewRun(kb);
  });

  it('writes nothing over a new page whose document the run that took the job over finished', async () => {
    const kb = await makeKb();
    let oldOwns = true;
    const held = holdNextEmbedding();
    const old = ingestPage(kb, textOf(3, 'alpha'), () => oldOwns);
    await held.reached;
    // The new run finds the old run's document by the page's address and ingests it again.
    oldOwns = false;
    expect((await ingestPage(kb, textOf(2, 'beta'), () => true)).ragStatus).toBe('indexed');
    held.release();

    expect(await old).toEqual({ ragStatus: 'skipped', superseded: true });
    await expectOnlyTheNewRun(kb);
  });

  it('marks nothing failed when its embedding call is refused after the new run re-ingested the page', async () => {
    const kb = await makeKb();
    expect((await ingestPage(kb, textOf(2, 'seed'), () => true)).ragStatus).toBe('indexed');

    let oldOwns = true;
    const held = holdNextEmbedding({ fails: true });
    const old = ingestPage(kb, textOf(3, 'alpha'), () => oldOwns);
    await held.reached;
    oldOwns = false;
    expect((await ingestPage(kb, textOf(2, 'beta'), () => true)).ragStatus).toBe('indexed');
    h.remove.mockClear();
    held.release();

    expect(await old).toEqual({ ragStatus: 'skipped', superseded: true });
    await expectOnlyTheNewRun(kb);
    // Nothing the new run wrote was rolled back.
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('marks nothing failed when its embedding call is refused after the new run finished a new page', async () => {
    const kb = await makeKb();
    let oldOwns = true;
    const held = holdNextEmbedding({ fails: true });
    const old = ingestPage(kb, textOf(3, 'alpha'), () => oldOwns);
    await held.reached;
    oldOwns = false;
    expect((await ingestPage(kb, textOf(2, 'beta'), () => true)).ragStatus).toBe('indexed');
    h.remove.mockClear();
    held.release();

    expect(await old).toEqual({ ragStatus: 'skipped', superseded: true });
    await expectOnlyTheNewRun(kb);
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('takes back only its own vectors when its vector write fails after the job moved, and marks nothing failed', async () => {
    const kb = await makeKb();
    // The fence holds when it is asked before the write; the job moves while the write is on its way, and the write fails.
    let oldOwns = true;
    h.upsert.mockImplementationOnce(async (_db: string, _tenant: string, _project: string, request: VectorWrite) => {
      oldOwns = false;
      for (const vector of request.vectors) h.store.set(vector.id, vector.values[0]);
      throw new Error('The vector store refused the write.');
    });
    expect(await ingestPage(kb, textOf(3, 'alpha'), () => oldOwns)).toEqual({ ragStatus: 'skipped', superseded: true });
    // The ids it removed are the ones it wrote: its own generation's, which no other run writes.
    const attempted = (h.upsert.mock.calls[0][3] as VectorWrite).vectors.map((vector) => vector.id);
    expect(h.remove.mock.calls.flatMap((call) => (call[3] as VectorDelete).ids).sort()).toEqual(attempted.sort());
    expect(vectorsOf(kb).size).toBe(0);
    const [doc] = await documentsOf(kb);
    expect(doc.status).not.toBe('failed');
  });

  it('overwrites none of the new run\'s vectors with a vector write that was on its way when the job moved, and leaves nothing (review finding 2)', async () => {
    const kb = await makeKb();
    expect((await ingestPage(kb, textOf(2, 'seed'), () => true)).ragStatus).toBe('indexed');

    let oldOwns = true;
    const held = holdNextVectorWrite();
    const old = ingestPage(kb, textOf(3, 'alpha'), () => oldOwns);
    // Past the fence: its write is on its way, and lands only when released.
    await held.reached;
    oldOwns = false;
    expect((await ingestPage(kb, textOf(2, 'beta'), () => true)).ragStatus).toBe('indexed');
    held.release();

    expect(await old).toEqual({ ragStatus: 'skipped', superseded: true });
    await expectOnlyTheNewRun(kb);
  });

  it('overwrites none of the new run\'s vectors with a vector write that landed after the job moved and then failed (review finding 2)', async () => {
    const kb = await makeKb();
    expect((await ingestPage(kb, textOf(2, 'seed'), () => true)).ragStatus).toBe('indexed');

    let oldOwns = true;
    const held = holdNextVectorWrite({ fails: true });
    const old = ingestPage(kb, textOf(3, 'alpha'), () => oldOwns);
    await held.reached;
    oldOwns = false;
    expect((await ingestPage(kb, textOf(2, 'beta'), () => true)).ragStatus).toBe('indexed');
    held.release();

    expect(await old).toEqual({ ragStatus: 'skipped', superseded: true });
    await expectOnlyTheNewRun(kb);
  });

  it('takes back the chunk rows it wrote when the job moved while it wrote them, and publishes nothing (review finding 2)', async () => {
    const kb = await makeKb();
    expect((await ingestPage(kb, textOf(2, 'seed'), () => true)).ragStatus).toBe('indexed');

    // The old run's chunk write is held; the job moves meanwhile and the new run re-ingests the page to the end.
    const db = getDb();
    const insert = db.bulkInsertRagChunks.bind(db);
    let reached!: () => void;
    let release!: () => void;
    const atChunkWrite = new Promise<void>((resolve) => { reached = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    const spy = vi.spyOn(db, 'bulkInsertRagChunks').mockImplementationOnce(async (rows) => {
      reached();
      await released;
      return insert(rows);
    });
    try {
      let oldOwns = true;
      const old = ingestPage(kb, textOf(3, 'alpha'), () => oldOwns);
      await atChunkWrite;
      oldOwns = false;
      expect((await ingestPage(kb, textOf(2, 'beta'), () => true)).ragStatus).toBe('indexed');
      release();

      expect(await old).toEqual({ ragStatus: 'skipped', superseded: true });
    } finally {
      spy.mockRestore();
    }
    await expectOnlyTheNewRun(kb);
  });

  it("removes none of the new run's chunks when it lost the job right after its last check before publishing", async () => {
    const kb = await makeKb();
    expect((await ingestPage(kb, textOf(2, 'seed'), () => true)).ragStatus).toBe('indexed');

    // The old run's check before it publishes answers "still yours", and the run is held right after: the job moves
    // then, and the new run re-ingests the page to the end.
    const db = getDb();
    const insert = db.bulkInsertRagChunks.bind(db);
    let rowsWritten = false;
    const spy = vi.spyOn(db, 'bulkInsertRagChunks').mockImplementationOnce(async (rows) => {
      const written = await insert(rows);
      rowsWritten = true;
      return written;
    });
    let reached!: () => void;
    let release!: () => void;
    const afterCheck = new Promise<void>((resolve) => { reached = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    let oldOwns = true;
    let held = false;
    const oldRunOwns = async () => {
      if (!rowsWritten || held) return oldOwns;
      held = true;
      const answer = oldOwns;
      reached();
      await released;
      return answer;
    };
    try {
      const old = ingestPage(kb, textOf(3, 'alpha'), oldRunOwns);
      await afterCheck;
      oldOwns = false;
      expect((await ingestPage(kb, textOf(2, 'beta'), () => true)).ragStatus).toBe('indexed');
      release();
      await old;
    } finally {
      release();
      spy.mockRestore();
    }

    // The new run's chunk rows and vectors are all there, and nothing else. (The old run's chunk count can still be
    // the one the document shows: what option B leaves open, see ragService's IngestFence.)
    const [doc] = await documentsOf(kb);
    const chunks = await chunksOf(String(doc._id));
    expect(chunks).toHaveLength(2);
    expect(chunks.every((chunk) => chunk.content.includes('beta'))).toBe(true);
    const vectors = vectorsOf(kb);
    expect([...vectors.keys()].sort()).toEqual(chunks.map((chunk) => chunk.vectorId).sort());
    for (const chunk of chunks) expect(vectors.get(chunk.vectorId), chunk.vectorId).toBe(2);
  });

  it("removes none of the new run's chunks when the job moved while it read the document's rows after publishing (review round 2, finding 1)", async () => {
    const kb = await makeKb();
    expect((await ingestPage(kb, textOf(2, 'seed'), () => true)).ragStatus).toBe('indexed');

    // The old run publishes the page, asks the fence (still its job) and reads the document's rows to remove those of
    // other runs. That read is held: the job moves, the new run re-ingests the page to the end, then the read answers
    // with the new run's rows.
    const db = getDb();
    const insert = db.bulkInsertRagChunks.bind(db);
    let rowsWritten = false;
    const insertSpy = vi.spyOn(db, 'bulkInsertRagChunks').mockImplementationOnce(async (rows) => {
      const written = await insert(rows);
      rowsWritten = true;
      return written;
    });
    const lookup = holdChunkLookup(() => rowsWritten);
    try {
      let oldOwns = true;
      const old = ingestPage(kb, textOf(3, 'alpha'), () => oldOwns);
      await lookup.arrived;
      oldOwns = false;
      expect((await ingestPage(kb, textOf(2, 'beta'), () => true)).ragStatus).toBe('indexed');
      lookup.release();
      await old;
    } finally {
      lookup.restore();
      insertSpy.mockRestore();
    }

    await expectOnlyTheNewRun(kb);
  });

  it("removes none of the new run's chunks when the job moved while it read the rows it was to replace (review round 2)", async () => {
    const kb = await makeKb();
    expect((await ingestPage(kb, textOf(2, 'seed'), () => true)).ragStatus).toBe('indexed');

    // The old run asks the fence before it replaces the page (still its job), stores the page's text and reads the rows
    // it is to replace. That read is held: the job moves, the new run re-ingests the page to the end, then it answers.
    const lookup = holdChunkLookup(() => true);
    try {
      let oldOwns = true;
      const old = ingestPage(kb, textOf(3, 'alpha'), () => oldOwns);
      await lookup.arrived;
      oldOwns = false;
      expect((await ingestPage(kb, textOf(2, 'beta'), () => true)).ragStatus).toBe('indexed');
      h.remove.mockClear();
      lookup.release();

      expect(await old).toEqual({ ragStatus: 'skipped', superseded: true });
    } finally {
      lookup.restore();
    }

    await expectOnlyTheNewRun(kb);
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('keeps the chunk rows of the vectors a re-ingest could not delete, and the next re-ingest removes both (review round 2, finding 2)', async () => {
    const kb = await makeKb();
    expect((await ingestPage(kb, textOf(2, 'seed'), () => true)).ragStatus).toBe('indexed');
    const [doc] = await documentsOf(kb);
    const seedIds = (await chunksOf(String(doc._id))).map((chunk) => chunk.vectorId);

    // The store refuses every delete through a whole re-ingest: before it writes, and after it published.
    h.deletesRefused = true;
    expect((await ingestPage(kb, textOf(2, 'beta'), () => true)).ragStatus).toBe('indexed');
    expect(h.remove).toHaveBeenCalled();
    // The seed's vectors are still there, and so are the rows that name them.
    expect((await chunksOf(String(doc._id))).map((chunk) => chunk.vectorId)).toEqual(expect.arrayContaining(seedIds));
    await expectEveryVectorNamed(kb);

    // The store answers again: the next re-ingest removes the seed's vectors through those rows.
    h.deletesRefused = false;
    expect((await ingestPage(kb, textOf(2, 'beta2'), () => true)).ragStatus).toBe('indexed');
    await expectOnlyTheNewRun(kb);
    for (const id of seedIds) expect(h.store.has(id), id).toBe(false);
  });

  it('keeps the chunk rows of the vectors it could not take back when it lost the job, and the next re-ingest removes both (review round 2, finding 2)', async () => {
    const kb = await makeKb();
    expect((await ingestPage(kb, textOf(2, 'seed'), () => true)).ragStatus).toBe('indexed');

    // As above: the old run's chunk write is held while the job moves and the new run re-ingests the page. When the old
    // run then takes back what it wrote, the store refuses the delete.
    const db = getDb();
    const insert = db.bulkInsertRagChunks.bind(db);
    let reached!: () => void;
    let release!: () => void;
    const atChunkWrite = new Promise<void>((resolve) => { reached = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    const spy = vi.spyOn(db, 'bulkInsertRagChunks').mockImplementationOnce(async (rows) => {
      reached();
      await released;
      return insert(rows);
    });
    try {
      let oldOwns = true;
      const old = ingestPage(kb, textOf(3, 'alpha'), () => oldOwns);
      await atChunkWrite;
      oldOwns = false;
      expect((await ingestPage(kb, textOf(2, 'beta'), () => true)).ragStatus).toBe('indexed');
      h.deletesRefused = true;
      release();

      expect(await old).toEqual({ ragStatus: 'skipped', superseded: true });
    } finally {
      release();
      spy.mockRestore();
    }
    // The old run's vectors stay with their rows; nothing of the new run's went.
    await expectEveryVectorNamed(kb);
    const [doc] = await documentsOf(kb);
    expect((await chunksOf(String(doc._id))).filter((chunk) => chunk.content.includes('beta'))).toHaveLength(2);

    h.deletesRefused = false;
    expect((await ingestPage(kb, textOf(2, 'beta2'), () => true)).ragStatus).toBe('indexed');
    await expectOnlyTheNewRun(kb);
  });

  it('removes every vector of a page indexed before generations existed, also those whose chunk rows are gone (review round 3, finding 2)', async () => {
    const kb = await makeKb();
    expect((await ingestPage(kb, textOf(3, 'seed'), () => true)).ragStatus).toBe('indexed');
    const [doc] = await documentsOf(kb);
    const documentId = String(doc._id);
    const rows = await chunksOf(documentId);
    expect(rows.length).toBe(doc.chunkCount);
    expect(rows.length).toBeGreaterThan(1);

    // Make it a page indexed before generations: its vectors and rows carry the old ids (module, document, chunk), and
    // the row of its first chunk is gone.
    const oldId = (chunkIndex: number) => `${kb}:${documentId}:${chunkIndex}`;
    for (const id of vectorsOf(kb).keys()) h.store.delete(id);
    for (const row of rows) h.store.set(oldId(row.chunkIndex), 0);
    await inTenant(async () => {
      await getDb().deleteRagChunksByDocumentId(documentId);
      await getDb().bulkInsertRagChunks(rows
        .filter((row) => row.chunkIndex !== 0)
        .map((row) => ({
          tenantId: row.tenantId,
          projectId: row.projectId,
          ragModuleKey: row.ragModuleKey,
          documentId: row.documentId,
          chunkIndex: row.chunkIndex,
          vectorId: oldId(row.chunkIndex),
          content: row.content,
        })));
    });
    expect((await chunksOf(documentId)).length).toBe(rows.length - 1);

    expect((await ingestPage(kb, textOf(2, 'beta'), () => true)).ragStatus).toBe('indexed');
    // The vector of the missing row went too: the store holds the new run's vectors only.
    await expectOnlyTheNewRun(kb);
    for (const row of rows) expect(h.store.has(oldId(row.chunkIndex)), oldId(row.chunkIndex)).toBe(false);
  });

  /** Lets each of `parties` callers on only once all of them have arrived. */
  function barrier(parties: number) {
    let arrived = 0;
    let open!: () => void;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return async () => {
      arrived += 1;
      if (arrived >= parties) open();
      await opened;
    };
  }

  /**
   * Two re-ingests of one document that no fence orders, overlapping as review round 3 reproduced it: both are past their
   * first step before either writes rows; both write their chunk rows before either publishes; and both read the
   * document's rows to clean up before either deletes, so each sees the other's. The first begins earlier (the older
   * generation): its embedding call is held until the second has begun.
   */
  async function overlappingReingests(first: () => Promise<unknown>, second: () => Promise<unknown>) {
    const db = getDb();
    const insert = db.bulkInsertRagChunks.bind(db);
    const find = db.findRagChunksByDocumentId.bind(db);
    const bothInserted = barrier(2);
    const bothAtCleanup = barrier(2);
    const bothRead = barrier(2);
    let inserts = 0;
    const insertSpy = vi.spyOn(db, 'bulkInsertRagChunks').mockImplementation(async (rows) => {
      const written = await insert(rows);
      inserts += 1;
      await bothInserted();
      return written;
    });
    const findSpy = vi.spyOn(db, 'findRagChunksByDocumentId').mockImplementation(async (documentId: string) => {
      if (inserts < 2) return find(documentId);
      await bothAtCleanup();
      const rows = await find(documentId);
      await bothRead();
      return rows;
    });
    try {
      const held = holdNextEmbedding();
      const older = first();
      await held.reached;
      await new Promise((resolve) => setTimeout(resolve, 5)); // the second begins in a later millisecond
      const newer = second();
      // The newer run embeds without a hold; the older one is let on once the newer one has begun.
      held.release();
      return await Promise.allSettled([older, newer]);
    } finally {
      insertSpy.mockRestore();
      findSpy.mockRestore();
    }
  }

  const reingest = (kb: string, documentId: string, request: { content?: string; metadata?: Record<string, unknown> }) =>
    reingestDocument(tenantDbName, tenantId, projectId, { ragModuleKey: kb, documentId, updatedBy: 'someone', ...request });

  it("two re-ingests that no fence orders leave the newer one's chunks and vectors, never none (review round 3, finding 1)", async () => {
    const kb = await makeKb();
    expect((await ingestPage(kb, textOf(2, 'seed'), () => true)).ragStatus).toBe('indexed');
    const documentId = String((await documentsOf(kb))[0]._id);

    // Two re-ingests from the dashboard: the older with alpha's text, the newer with beta's.
    const results = await overlappingReingests(
      () => reingest(kb, documentId, { content: textOf(3, 'alpha') }),
      () => reingest(kb, documentId, { content: textOf(2, 'beta') }),
    );
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);

    // The newer run's rows and vectors are all there, and nothing else; the document is not left empty.
    const chunks = await chunksOf(documentId);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((chunk) => chunk.content.includes('beta'))).toBe(true);
    const vectors = vectorsOf(kb);
    expect([...vectors.keys()].sort()).toEqual(chunks.map((chunk) => chunk.vectorId).sort());
    for (const chunk of chunks) expect(vectors.get(chunk.vectorId), chunk.vectorId).toBe(2);
  });

  it("a re-ingest from the dashboard during a module re-index's re-ingest of the same document: the newer one's chunks stay (review round 3, finding 1)", async () => {
    const kb = await makeKb();
    expect((await ingestPage(kb, textOf(2, 'beta'), () => true)).ragStatus).toBe('indexed');
    const [doc] = await documentsOf(kb);
    const documentId = String(doc._id);

    // The re-index's re-ingest begins first: no content, the document's metadata (as ragReindexJob calls it), so it
    // indexes the stored text again. The dashboard's begins later, with new text.
    const results = await overlappingReingests(
      () => reingest(kb, documentId, { metadata: doc.metadata }),
      () => reingest(kb, documentId, { content: textOf(3, 'beta2') }),
    );
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);

    const chunks = await chunksOf(documentId);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every((chunk) => chunk.content.includes('beta2'))).toBe(true);
    const vectors = vectorsOf(kb);
    expect([...vectors.keys()].sort()).toEqual(chunks.map((chunk) => chunk.vectorId).sort());
  });

  it('a re-ingest that begins in the same millisecond as the run before it is still the newer one, and replaces it (review round 4)', async () => {
    const kb = await makeKb();
    // The clock stands still, and each generation's random part is lower than the one before: only the order the runs
    // began in can make the second one the newer.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date());
    const randomBytes = crypto.randomBytes.bind(crypto) as (size: number) => Buffer;
    let next = 0xffff;
    const spy = vi.spyOn(crypto, 'randomBytes').mockImplementation(((size: number) => {
      if (size !== 2) return randomBytes(size);
      const value = next;
      next -= 1;
      return Buffer.from([value >> 8, value & 0xff]);
    }) as unknown as typeof crypto.randomBytes);
    try {
      expect((await ingestPage(kb, textOf(2, 'seed'), () => true)).ragStatus).toBe('indexed');
      expect((await ingestPage(kb, textOf(2, 'beta'), () => true)).ragStatus).toBe('indexed');
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
    await expectOnlyTheNewRun(kb);
  });

  it('a run that still owns the job marks a refused embedding call, and a failed vector write, failed as before', async () => {
    const kb = await makeKb();
    h.embed.mockRejectedValueOnce(new Error('The embedding service refused the request.'));
    expect(await ingestPage(kb, textOf(2, 'alpha'), () => true)).toMatchObject({ ragStatus: 'failed' });
    expect((await documentsOf(kb))[0].status).toBe('failed');

    const other = await makeKb();
    h.upsert.mockRejectedValueOnce(new Error('The vector store refused the write.'));
    expect(await ingestPage(other, textOf(2, 'alpha'), () => true)).toMatchObject({ ragStatus: 'failed' });
    expect((await documentsOf(other))[0].status).toBe('failed');
    // Its own partial write is rolled back.
    expect(h.remove).toHaveBeenCalledTimes(1);
  });

  it('replaces nothing of an indexed page when the job moved before the run began writing', async () => {
    const kb = await makeKb();
    expect((await ingestPage(kb, textOf(2, 'seed'), () => true)).ragStatus).toBe('indexed');
    const [before] = await documentsOf(kb);
    h.upsert.mockClear();
    h.remove.mockClear();
    h.embed.mockClear();

    expect(await ingestPage(kb, textOf(3, 'alpha'), () => false)).toEqual({ ragStatus: 'skipped', superseded: true });
    const [after] = await documentsOf(kb);
    expect(after).toMatchObject({ status: 'indexed', chunkCount: before.chunkCount, sourceHash: before.sourceHash });
    expect((await chunksOf(String(after._id))).every((chunk) => chunk.content.includes('seed'))).toBe(true);
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.embed).not.toHaveBeenCalled();

    // A new page: no document is created for it.
    const fresh = await makeKb();
    expect(await ingestPage(fresh, textOf(1, 'alpha'), () => false)).toEqual({ ragStatus: 'skipped', superseded: true });
    expect(await documentsOf(fresh)).toEqual([]);
  });
});
