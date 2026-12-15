/**
 * Knowledge Engine table documents over HTTP and real SQLite: preview, import, the ingest job that embeds the records,
 * re-imports that embed only what changed, the records page, and the refusals. The embedding model and the vector
 * store are stubbed (no outside call); everything else is the live code.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';

// SQLite + tmp dir BEFORE getDatabase() is imported.
const tmpRoot = mkdtempSync(path.join(tmpdir(), 'cognipeer-rag-tables-'));
process.env.DB_PROVIDER = 'sqlite';
process.env.SQLITE_DATA_DIR = tmpRoot;
process.env.MAIN_DB_NAME = 'rag_tables_main';

// ragService pulls in to-markdown, whose file-type CJS import trips vitest's ESM resolver.
vi.mock('@cognipeer/to-markdown', () => ({
  convertToMarkdown: async (input: string | Buffer) => (typeof input === 'string' ? input : input.toString('utf8')),
}));

const FAKE_PROJECT_ID = 'tables-project-1';

vi.mock('@/lib/services/projects/projectContext', () => ({
  ProjectContextError: class extends Error {
    status = 400;
  },
  resolveProjectContext: vi.fn(async (ctx: { tenantDbName: string; tenantId: string; userId: string }) => ({
    projectId: FAKE_PROJECT_ID,
    project: { _id: FAKE_PROJECT_ID, tenantId: ctx.tenantId, name: 'Test', key: 'test', status: 'active' },
    user: { _id: ctx.userId, tenantId: ctx.tenantId, email: 'tester@example.com', role: 'owner', status: 'active' },
    userProject: null,
  })),
  requireProjectContext: vi.fn(),
}));

/** The ingest job is run by the test itself (indexPendingRagDocument), so publishing it only records it. */
const ingestJobs = vi.hoisted(() => ({
  publishRagIngestJob: vi.fn<(payload: { documentId: string }) => Promise<undefined>>(async () => undefined),
}));
vi.mock('@/lib/services/rag/ragIngestJob', () => ingestJobs);

/** The vector store, in memory. */
const store = vi.hoisted(() => ({
  vectors: new Map<string, { id: string; metadata: Record<string, unknown> }>(),
  deleted: [] as string[],
  failDeletes: false,
  queryDocumentIds: [] as string[],
}));
vi.mock('@/lib/services/vector/vectorService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/vector/vectorService')>();
  return {
    ...actual,
    upsertVectors: vi.fn(async (_t: string, _ti: string, _p: string, request: { vectors: Array<{ id: string; metadata: Record<string, unknown> }> }) => {
      for (const vector of request.vectors) store.vectors.set(vector.id, { id: vector.id, metadata: vector.metadata });
    }),
    // The store answers with every vector it holds of the documents the test names: a search is not what is tested.
    queryVectorIndex: vi.fn(async () => ({
      matches: [...store.vectors.values()]
        .filter((vector) => store.queryDocumentIds.includes(String(vector.metadata._documentId)))
        .map((vector) => ({ id: vector.id, score: 0.9, metadata: vector.metadata })),
    })),
    deleteVectors: vi.fn(async (_t: string, _ti: string, _p: string, request: { ids: string[] }) => {
      if (store.failDeletes) throw new Error('the vector store is down');
      for (const id of request.ids) {
        store.vectors.delete(id);
        store.deleted.push(id);
      }
    }),
  };
});

/** The embedding model: one small vector per text, counted. */
const embeddings = vi.hoisted(() => ({ texts: [] as string[], failNext: false }));
vi.mock('@/lib/services/models/inferenceService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/models/inferenceService')>();
  return {
    ...actual,
    handleEmbeddingRequest: vi.fn(async ({ body }: { body: { input: string[] } }) => {
      if (embeddings.failNext) {
        embeddings.failNext = false;
        throw new Error('the embedding model is down');
      }
      embeddings.texts.push(...body.input);
      return { response: { data: body.input.map(() => ({ embedding: [0.1, 0.2, 0.3] })) } };
    }),
  };
});

import { reloadConfig } from '@/lib/core/config';
import { disconnectDatabase, getDatabase } from '@/lib/database';
import {
  createRagModule,
  deleteRagDocument,
  getRagDocumentFullText,
  indexPendingRagDocument,
  queryRag,
} from '@/lib/services/rag/ragService';
import { anonymousKbCaller } from '@/lib/services/rag/access';
import { ragTablesApiPlugin } from '@/server/api/plugins/rag-tables';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';

const TENANT_DB_NAME = 'rag_tables_tenant';
const TENANT_ID = 'tenant-tables-1';
const MODULE_KEY = 'tables-module';
const SCREENED_MODULE_KEY = 'tables-screened';
let USER_ID = 'pending';

const HEADERS: Record<string, string> = {
  'x-tenant-db-name': TENANT_DB_NAME,
  'x-tenant-id': TENANT_ID,
  'x-tenant-slug': 'test',
  'x-user-id': USER_ID,
  'x-user-email': 'tester@example.com',
  'x-user-role': 'owner',
  'x-license-type': 'FREE',
  'content-type': 'application/json',
};

let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;

const CATALOG = [
  'SKU;Ürün adı;Kategori;Fiyat (TL);Açıklama',
  'A-1;USB-C kablo;Kablo;189,90;Hızlı şarj destekli',
  'A-2;Kulaklık;Ses;1.250 TL;Kablosuz',
  'A-3;HDMI kablo;Kablo;99,50;2 metre, 4K',
  'A-4;Hoparlör;Ses;2400;Bluetooth 5.3',
].join('\n');

const SCHEMA = {
  title: 'Ürün kataloğu',
  headerRow: 1,
  columns: [
    { name: 'SKU', field: 'sku', type: 'text', role: 'key' },
    { name: 'Ürün adı', field: 'urun_adi', type: 'text', role: 'text' },
    { name: 'Kategori', field: 'kategori', type: 'enum', role: 'filter_text' },
    { name: 'Fiyat (TL)', field: 'fiyat_tl', type: 'number', role: 'filter' },
    { name: 'Açıklama', field: 'aciklama', type: 'text', role: 'text', description: 'Ürünün kısa tanımı' },
  ],
};

function file(text: string, fileName = 'katalog.csv') {
  return { fileName, contentType: 'text/csv', data: Buffer.from(text, 'utf-8').toString('base64') };
}

async function post(url: string, body: Record<string, unknown>) {
  const res = await app.inject({ method: 'POST', url, headers: HEADERS, payload: JSON.stringify(body) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the tests read the answers' nested fields loosely
  return { status: res.statusCode, body: parseJsonBody<Record<string, any>>(res.body) };
}

async function runIngestJob(documentId: string) {
  await indexPendingRagDocument(TENANT_DB_NAME, TENANT_ID, FAKE_PROJECT_ID, MODULE_KEY, documentId);
}

async function tenantDb() {
  const db = await getDatabase();
  await db.switchToTenant(TENANT_DB_NAME);
  return db;
}

beforeAll(async () => {
  reloadConfig();
  const db = await getDatabase();
  await db.createTenant({ companyName: 'Rag Tables', slug: 'rag-tables', dbName: TENANT_DB_NAME, licenseType: 'FREE', ownerId: 'pending' });
  await db.switchToTenant(TENANT_DB_NAME);
  const owner = await db.createUser({
    tenantId: TENANT_ID,
    email: 'tester@example.com',
    name: 'Tester',
    password: '$2b$10$x',
    role: 'owner',
    licenseId: 'FREE',
    features: [],
  });
  USER_ID = String(owner._id);
  HEADERS['x-user-id'] = USER_ID;

  const base = {
    embeddingModelKey: 'embed-model',
    vectorProviderKey: 'vec-provider',
    vectorIndexKey: 'vec-index',
    chunkConfig: { strategy: 'recursive_character' as const, chunkSize: 800, chunkOverlap: 100, parentWindowSize: 2000 },
    createdBy: USER_ID,
  };
  await createRagModule(TENANT_DB_NAME, TENANT_ID, FAKE_PROJECT_ID, { ...base, name: 'Tables', key: MODULE_KEY });
  const screened = await createRagModule(TENANT_DB_NAME, TENANT_ID, FAKE_PROJECT_ID, { ...base, name: 'Screened', key: SCREENED_MODULE_KEY });
  await (await tenantDb()).updateRagModule(String(screened._id), { safety: { ingest: { piiPolicyKey: 'pii-default' } } });

  app = await createFastifyApiTestApp(ragTablesApiPlugin);
}, 30_000);

afterAll(async () => {
  await app.close();
  await disconnectDatabase();
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('Knowledge Engine tables', () => {
  let documentId = '';

  it('POST /tables/preview proposes a schema and shows the first records as the model will read them', async () => {
    const { status, body } = await post(`/api/rag/modules/${MODULE_KEY}/tables/preview`, file(CATALOG));
    expect(status).toBe(200);
    const { preview } = body;
    expect(preview.format).toBe('csv');
    expect(preview.dataRows).toBe(4);
    expect(preview.schema.title).toBe('katalog');
    expect(preview.schema.columns.map((c: { field: string; role: string }) => `${c.field}:${c.role}`))
      .toEqual(['sku:key', 'urun_adi:text', 'kategori:filter_text', 'fiyat_tl:filter', 'aciklama:text']);
    expect(preview.records[1].content).toContain('Fiyat (TL): 1250');
    expect(preview.failed).toBe(0);
  });

  it('POST /tables/preview says which sheets of a workbook would not make a table', async () => {
    const book = new ExcelJS.Workbook();
    const marks = book.addWorksheet('Marks');
    marks.addRow(['Öğrenci', 'Puan']);
    marks.addRow(['S1', 70]);
    marks.addRow(['S2', 85]);
    const explanation = book.addWorksheet('Explanation');
    explanation.getCell('A1').value = 'Dear all, the columns mean the following.';
    explanation.mergeCells('A1:C4');
    book.addWorksheet('Empty');
    const one = book.addWorksheet('One row');
    one.addRow(['Ad', 'Not']);
    one.addRow(['S1', 'A']);
    // Duplicate rows under their own header are a table, not a block of text.
    const orders = book.addWorksheet('Orders');
    orders.addRow(['Item', 'Quantity']);
    orders.addRow(['Widget', 1]);
    orders.addRow(['Widget', 1]);
    const data = Buffer.from(await book.xlsx.writeBuffer()).toString('base64');

    const { status, body } = await post(`/api/rag/modules/${MODULE_KEY}/tables/preview`, { fileName: 'notlar.xlsx', data });
    expect(status).toBe(200);
    expect(body.preview.schema.sheet).toBe('Marks');
    expect(body.preview.sheets.map((s: { name: string; notTable?: string }) => `${s.name}:${s.notTable ?? 'table'}`))
      .toEqual(['Marks:table', 'Explanation:repeated', 'Empty:empty', 'One row:table', 'Orders:table']);
    // What a sheet that is not a table says comes with it once, so it can be kept as text; a table's does not.
    expect(body.preview.sheets.map((s: { text?: string }) => s.text ?? null))
      .toEqual([null, 'Dear all, the columns mean the following.', null, null, null]);
  });

  it('POST /tables stores the rows as pending records and queues the job', async () => {
    const { status, body } = await post(`/api/rag/modules/${MODULE_KEY}/tables`, { ...file(CATALOG), schema: SCHEMA });
    expect(status).toBe(201);
    documentId = String(body.document._id);
    expect(body.document.status).toBe('pending');
    expect(body.document.tableSchema.sheet).toBe('katalog');
    expect(body.import).toMatchObject({ rows: 4, added: 4, updated: 0, unchanged: 0, removed: 0, failed: 0 });
    // The module's first document: its keys become the module's filterable fields.
    expect(body.filters).toEqual({ fields: ['sku', 'kategori', 'fiyat_tl'], exposed: true });
    expect(ingestJobs.publishRagIngestJob).toHaveBeenLastCalledWith(expect.objectContaining({ documentId }));
    expect(store.vectors.size).toBe(0);
  });

  it('the ingest job embeds the records, writes their vectors with the filter values, and indexes the table', async () => {
    await runIngestJob(documentId);
    const db = await tenantDb();
    const document = await db.findRagDocumentById(documentId);
    expect(document).toMatchObject({ status: 'indexed', chunkCount: 4 });
    expect(store.vectors.size).toBe(4);
    const a2 = [...store.vectors.values()].find((vector) => vector.metadata._recordKey === 'A-2')!;
    expect(a2.metadata).toMatchObject({ sku: 'A-2', kategori: 'Ses', fiyat_tl: 1250, _ragModule: MODULE_KEY, _documentId: documentId });

    const ragModule = await db.findRagModuleByKey(MODULE_KEY, FAKE_PROJECT_ID);
    expect(ragModule?.filterableFields).toEqual(['sku', 'kategori', 'fiyat_tl']);
    expect(ragModule?.fieldGuide?.kategori).toEqual({ label: 'Kategori', type: 'enum', values: ['Kablo', 'Ses'] });
    expect(ragModule).toMatchObject({ totalDocuments: 1, totalChunks: 4 });
  });

  it('GET /tables/:documentId/records lists the records in sheet order', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/rag/modules/${MODULE_KEY}/tables/${documentId}/records?limit=2`, headers: HEADERS });
    expect(res.statusCode).toBe(200);
    const page = parseJsonBody<{ records: Array<Record<string, unknown>>; total: number }>(res.body);
    expect(page.total).toBe(4);
    expect(page.records.map((record) => record.key)).toEqual(['A-1', 'A-2']);
    expect(page.records[0]).toMatchObject({ row: 2, pending: false, fields: { sku: 'A-1', fiyat_tl: 189.9 } });
  });

  it('an agent reading the table gets its records as text', async () => {
    const db = await tenantDb();
    const document = (await db.findRagDocumentById(documentId))!;
    const read = await getRagDocumentFullText(TENANT_DB_NAME, TENANT_ID, FAKE_PROJECT_ID, document);
    expect(read?.text.split('\n\n')).toHaveLength(4);
    expect(read?.text.startsWith('Ürün kataloğu · A-1\nÜrün adı: USB-C kablo')).toBe(true);
  });

  it('POST /tables/:documentId/imports embeds only what changed and removes the rows that left the file', async () => {
    embeddings.texts.length = 0;
    const next = [
      'SKU;Ürün adı;Kategori;Fiyat (TL);Açıklama',
      'A-1;USB-C kablo;Kablo;189,90;Hızlı şarj destekli',
      'A-2;Kulaklık;Ses;999;Kablosuz, indirimde',
      'A-3;HDMI kablo;Kablo;99,50;2 metre, 4K',
      'A-5;Mikrofon;Ses;750;USB',
    ].join('\n');
    const { status, body } = await post(`/api/rag/modules/${MODULE_KEY}/tables/${documentId}/imports`, file(next, 'katalog-v2.csv'));
    expect(status).toBe(200);
    expect(body.import).toMatchObject({ fileName: 'katalog-v2.csv', added: 1, updated: 1, unchanged: 2, removed: 1 });
    expect(body.document.status).toBe('pending');
    expect(store.deleted.some((id) => id.startsWith(`${MODULE_KEY}:${documentId}:r:`))).toBe(true);
    expect([...store.vectors.values()].some((vector) => vector.metadata._recordKey === 'A-4')).toBe(false);

    await runIngestJob(documentId);
    expect(embeddings.texts).toHaveLength(2);
    const db = await tenantDb();
    expect(await db.findRagDocumentById(documentId)).toMatchObject({ status: 'indexed', chunkCount: 4 });
    expect([...store.vectors.values()].find((vector) => vector.metadata._recordKey === 'A-2')?.metadata.fiyat_tl).toBe(999);
    expect(store.vectors.size).toBe(4);
  });

  it('the same file again changes nothing and needs no job', async () => {
    const jobs = ingestJobs.publishRagIngestJob.mock.calls.length;
    const same = [
      'SKU;Ürün adı;Kategori;Fiyat (TL);Açıklama',
      'A-1;USB-C kablo;Kablo;189,90;Hızlı şarj destekli',
      'A-2;Kulaklık;Ses;999;Kablosuz, indirimde',
      'A-3;HDMI kablo;Kablo;99,50;2 metre, 4K',
      'A-5;Mikrofon;Ses;750;USB',
    ].join('\n');
    const { status, body } = await post(`/api/rag/modules/${MODULE_KEY}/tables/${documentId}/imports`, file(same));
    expect(status).toBe(200);
    expect(body.import).toMatchObject({ added: 0, updated: 0, unchanged: 4, removed: 0 });
    expect(body.document).toMatchObject({ status: 'indexed', chunkCount: 4 });
    expect(ingestJobs.publishRagIngestJob.mock.calls.length).toBe(jobs);
  });

  it('refuses a file that is not a spreadsheet, a module that screens what it indexes, and the records of a plain document', async () => {
    const html = await post(`/api/rag/modules/${MODULE_KEY}/tables/preview`, file('<html><table></table></html>', 'x.xls'));
    expect(html.status).toBe(400);
    expect(html.body.code).toBe('table_file_unreadable');

    const screened = await post(`/api/rag/modules/${SCREENED_MODULE_KEY}/tables`, { ...file(CATALOG), schema: SCHEMA });
    expect(screened.status).toBe(409);
    expect(screened.body.code).toBe('table_screening_unsupported');

    const db = await tenantDb();
    const plain = await db.createRagDocument({
      tenantId: TENANT_ID,
      projectId: FAKE_PROJECT_ID,
      ragModuleKey: MODULE_KEY,
      fileName: 'notes.md',
      size: 5,
      status: 'indexed',
      createdBy: USER_ID,
    });
    const res = await app.inject({ method: 'GET', url: `/api/rag/modules/${MODULE_KEY}/tables/${String(plain._id)}/records`, headers: HEADERS });
    expect(res.statusCode).toBe(400);
    expect(parseJsonBody<{ code: string }>(res.body).code).toBe('not_a_table');
    await db.deleteRagDocument(String(plain._id));
  });

  it('refuses a schema with a column the sheet does not have', async () => {
    const schema = { ...SCHEMA, columns: [...SCHEMA.columns, { name: 'Renk', field: 'renk', type: 'text', role: 'text' }] };
    const { status, body } = await post(`/api/rag/modules/${MODULE_KEY}/tables`, { ...file(CATALOG), schema });
    expect(status).toBe(400);
    expect(body.code).toBe('table_schema_invalid');
  });

  it('refuses an import while another one works on the table', async () => {
    const db = await tenantDb();
    await db.updateRagDocument(documentId, { status: 'processing' });
    const { status, body } = await post(`/api/rag/modules/${MODULE_KEY}/tables/${documentId}/imports`, file(CATALOG));
    expect(status).toBe(409);
    expect(body.code).toBe('table_busy');
    await db.updateRagDocument(documentId, { status: 'indexed' });
  });

  it('deleting the table removes the vectors of its records', async () => {
    store.deleted.length = 0;
    await deleteRagDocument(TENANT_DB_NAME, TENANT_ID, FAKE_PROJECT_ID, { ragModuleKey: MODULE_KEY, documentId });
    expect(store.vectors.size).toBe(0);
    expect(store.deleted).toHaveLength(4);
    const db = await tenantDb();
    expect(await db.findRagChunksByDocumentId(documentId)).toEqual([]);
  });
});

describe('Knowledge Engine tables: a re-import never loses what it did not replace', () => {
  const TWO = { title: 'Katalog', headerRow: 1, columns: [
    { name: 'SKU', field: 'sku', type: 'text', role: 'key' },
    { name: 'Fiyat', field: 'fiyat', type: 'number', role: 'filter' },
    { name: 'Not', field: 'not', type: 'text', role: 'text' },
  ] };
  const LONG = 'kelime '.repeat(2_000).trim();

  const vectorsOf = (documentId: string) => [...store.vectors.values()].filter((vector) => vector.metadata._documentId === documentId);

  async function importTable(csv: string, schema: Record<string, unknown>): Promise<string> {
    const { status, body } = await post(`/api/rag/modules/${MODULE_KEY}/tables`, { ...file(csv), schema });
    expect(status).toBe(201);
    const id = String(body.document._id);
    await runIngestJob(id);
    return id;
  }

  it('a row that is not a record refuses the import: its record and its vectors stay', async () => {
    const id = await importTable('SKU;Fiyat;Not\nA;10;birinci\nB;20;ikinci', TWO);
    expect(vectorsOf(id)).toHaveLength(2);
    store.deleted.length = 0;

    // A has a price that is not a number, B has a valid edit.
    const { status, body } = await post(`/api/rag/modules/${MODULE_KEY}/tables/${id}/imports`, file('SKU;Fiyat;Not\nA;on iki;birinci\nB;25;ikinci, düzenlendi'));
    expect(status).toBe(400);
    expect(body.code).toBe('table_rows_rejected');
    expect(body.error).toContain('row 2');

    const db = await tenantDb();
    expect(await db.findRagDocumentById(id)).toMatchObject({ status: 'indexed', chunkCount: 2 });
    expect(vectorsOf(id).map((vector) => vector.metadata._recordKey).sort()).toEqual(['A', 'B']);
    expect(store.deleted).toEqual([]);
    const rows = await db.findRagChunksByDocumentId(id);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.metadata?._pending !== true)).toBe(true);

    // A missing key and a repeated key are refused the same way.
    for (const csv of ['SKU;Fiyat;Not\n;10;birinci\nB;20;ikinci', 'SKU;Fiyat;Not\nA;10;birinci\nA;11;kopya\nB;20;ikinci']) {
      const res = await post(`/api/rag/modules/${MODULE_KEY}/tables/${id}/imports`, file(csv));
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('table_rows_rejected');
    }
    expect(vectorsOf(id)).toHaveLength(2);
    await deleteRagDocument(TENANT_DB_NAME, TENANT_ID, FAKE_PROJECT_ID, { ragModuleKey: MODULE_KEY, documentId: id });
  });

  it('a record that shrinks keeps all its earlier parts until the new version is embedded', async () => {
    const id = await importTable(`SKU;Fiyat;Not\nA;10;${LONG}`, TWO);
    const before = vectorsOf(id).length;
    expect(before).toBeGreaterThanOrEqual(3);

    const { status } = await post(`/api/rag/modules/${MODULE_KEY}/tables/${id}/imports`, file('SKU;Fiyat;Not\nA;10;kısa'));
    expect(status).toBe(200);
    // Importing alone removes nothing.
    expect(vectorsOf(id)).toHaveLength(before);

    // The embedding fails: the earlier version of A is whole.
    embeddings.failNext = true;
    await expect(runIngestJob(id)).rejects.toThrow();
    expect(vectorsOf(id)).toHaveLength(before);
    const db = await tenantDb();
    const afterFailure = (await db.findRagChunksByDocumentId(id)).filter((row) => row.metadata?._pending !== true);
    expect(afterFailure).toHaveLength(before);

    // The retry embeds the new version, and only then do the surplus parts go.
    await runIngestJob(id);
    expect(vectorsOf(id)).toHaveLength(1);
    const rows = await db.findRagChunksByDocumentId(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].content).toContain('kısa');
    expect(await db.findRagDocumentById(id)).toMatchObject({ status: 'indexed', chunkCount: 1 });
    await deleteRagDocument(TENANT_DB_NAME, TENANT_ID, FAKE_PROJECT_ID, { ragModuleKey: MODULE_KEY, documentId: id });
  });

  it('a failed removal of the earlier parts fails the indexing, and the retry finishes it', async () => {
    const id = await importTable(`SKU;Fiyat;Not\nA;10;${LONG}`, TWO);
    const before = vectorsOf(id).length;
    expect(before).toBeGreaterThanOrEqual(3);
    const { status } = await post(`/api/rag/modules/${MODULE_KEY}/tables/${id}/imports`, file('SKU;Fiyat;Not\nA;10;kısa'));
    expect(status).toBe(200);

    store.failDeletes = true;
    try {
      await expect(runIngestJob(id)).rejects.toThrow();
    } finally {
      store.failDeletes = false;
    }
    const db = await tenantDb();
    // Not indexed: the document says failed, and the obsolete parts are still there to be removed.
    expect(await db.findRagDocumentById(id)).toMatchObject({ status: 'failed' });
    expect((await db.findRagChunksByDocumentId(id)).length).toBeGreaterThan(1);

    // A duplicate delivery of the job does not short-circuit a document that is not indexed.
    await runIngestJob(id);
    expect(await db.findRagDocumentById(id)).toMatchObject({ status: 'indexed', chunkCount: 1 });
    expect(vectorsOf(id)).toHaveLength(1);
    expect(await db.findRagChunksByDocumentId(id)).toHaveLength(1);
    await deleteRagDocument(TENANT_DB_NAME, TENANT_ID, FAKE_PROJECT_ID, { ragModuleKey: MODULE_KEY, documentId: id });
  });

  it('shown-only text is never embedded, however long it is', async () => {
    const schema = { ...TWO, columns: [
      { name: 'SKU', field: 'sku', type: 'text', role: 'key' },
      { name: 'Ad', field: 'ad', type: 'text', role: 'text' },
      { name: 'Not', field: 'not', type: 'text', role: 'display' },
    ] };
    embeddings.texts.length = 0;
    const id = await importTable(`SKU;Ad;Not\nA;kısa ad;${LONG} SENTINELTAIL`, schema);
    expect(embeddings.texts).toHaveLength(1);
    expect(embeddings.texts.join('\n')).not.toContain('kelime');
    expect(embeddings.texts.join('\n')).not.toContain('SENTINELTAIL');

    // The embedding input excludes it, yet a match reads the whole record, the shown-only tail included.
    store.queryDocumentIds = [id];
    const result = await queryRag(TENANT_DB_NAME, TENANT_ID, FAKE_PROJECT_ID, { ragModuleKey: MODULE_KEY, query: 'kısa ad', topK: 5 }, {
      caller: anonymousKbCaller('unknown'),
    });
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0].content).toContain('Ad: kısa ad');
    expect(result.matches[0].content).toContain('SENTINELTAIL');
    // The title line is not repeated for each part.
    expect((result.matches[0].content ?? '').split('Katalog · A')).toHaveLength(2);
    store.queryDocumentIds = [];
    // The record's text is whole for a reader: the display parts are stored, with no vector.
    expect(vectorsOf(id)).toHaveLength(1);
    const db = await tenantDb();
    const rows = await db.findRagChunksByDocumentId(id);
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.some((row) => row.content.includes('kelime'))).toBe(true);
    expect(await db.findRagDocumentById(id)).toMatchObject({ status: 'indexed', chunkCount: rows.length });
    await deleteRagDocument(TENANT_DB_NAME, TENANT_ID, FAKE_PROJECT_ID, { ragModuleKey: MODULE_KEY, documentId: id });
  });

  it('two documents with the same record each read their own record when both match', async () => {
    const schema = { ...TWO, columns: [
      { name: 'SKU', field: 'sku', type: 'text', role: 'key' },
      { name: 'Ad', field: 'ad', type: 'text', role: 'text' },
      { name: 'Not', field: 'not', type: 'text', role: 'display' },
    ] };
    const csv = `SKU;Ad;Not\nA;kısa ad;${LONG} SENTINELTAIL`;
    const first = await importTable(csv, schema);
    const second = await importTable(csv, schema);
    const query = () => queryRag(TENANT_DB_NAME, TENANT_ID, FAKE_PROJECT_ID, { ragModuleKey: MODULE_KEY, query: 'kısa ad', topK: 5 }, {
      caller: anonymousKbCaller('unknown'),
    });

    // The record read alone, from one document.
    store.queryDocumentIds = [first];
    const alone = (await query()).matches[0].content ?? '';
    // Both documents match: the parts of both are read together, and each match must keep only its own.
    store.queryDocumentIds = [first, second];
    const both = (await query()).matches;
    store.queryDocumentIds = [];

    expect(alone.split('SENTINELTAIL')).toHaveLength(2);
    expect(both).toHaveLength(2);
    for (const match of both) {
      expect(match.content).toBe(alone);
      expect((match.content ?? '').split('SENTINELTAIL')).toHaveLength(2);
    }
    for (const documentId of [first, second]) {
      await deleteRagDocument(TENANT_DB_NAME, TENANT_ID, FAKE_PROJECT_ID, { ragModuleKey: MODULE_KEY, documentId });
    }
  });
});
