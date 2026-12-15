/**
 * Differential suite of RAG / Knowledge Engine (community core): modules, documents, chunks, query logs, re-index runs,
 * folders, permissions (ACL), identity directories, access filters, vector indexes and migrations, rerankers, web search
 * instances and memory. MongoDB is the reference (see differential.helper.ts).
 *
 * Rows that are listed newest-first are created a few ms apart: MongoDB sorts by a timestamp alone (no tie-breaker), so
 * the comparison must not depend on ties. Tie paging is an invariant test at the end that skips MongoDB.
 */

import { expect, it, vi, afterEach } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import type { IRagDocument, IRagModule } from '@/lib/database/provider/types';
import { describeForEachProvider } from './db-parity.helper';
import { describeDifferential } from './differential.helper';

afterEach(() => {
  vi.useRealTimers();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tick = () => sleep(4);

/** Runs `fn` with the Date clock fixed at `iso`. */
async function at<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

/** 'ok' when the call resolves, else the fact that it threw (error texts differ per provider by nature). */
async function attempt(fn: () => Promise<unknown>): Promise<'ok' | 'threw'> {
  try {
    await fn();
    return 'ok';
  } catch {
    return 'threw';
  }
}

/** Every number's JS type. */
function typesOf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(typesOf);
  if (value instanceof Date) return 'date';
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, typesOf(v)]));
  return value === null ? 'null' : typeof value;
}

/**
 * Drops what SQLite fills in and MongoDB leaves out: an empty `metadata` object and zero module totals (asserted by the
 * "defaults of omitted fields" scenario on its own), so every other scenario compares real content.
 */
function lean(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(lean);
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'metadata' && v && typeof v === 'object' && Object.keys(v).length === 0) continue;
    if ((k === 'totalDocuments' || k === 'totalChunks') && v === 0) continue;
    out[k] = lean(v);
  }
  return out;
}

/** 24-hex ids that belong to no row (valid on every provider's id format). */
const phantomIds = (n: number, seed = 0) =>
  Array.from({ length: n }, (_, i) => (i + 1 + seed * 100_000).toString(16).padStart(24, 'a'));

const moduleOf = (tenantId: string, key: string, over: Partial<Omit<IRagModule, '_id' | 'createdAt' | 'updatedAt'>> = {}) => ({
  tenantId,
  projectId: 'proj-1',
  key,
  name: key,
  embeddingModelKey: 'emb',
  vectorProviderKey: 'vec',
  vectorIndexKey: 'idx',
  chunkConfig: { strategy: 'recursive_character' as const, chunkSize: 1000, chunkOverlap: 200 },
  status: 'active' as const,
  createdBy: 'tester',
  ...over,
});

const docOf = (tenantId: string, fileName: string, over: Partial<Omit<IRagDocument, '_id' | 'createdAt' | 'updatedAt'>> = {}) => ({
  tenantId,
  projectId: 'proj-1',
  ragModuleKey: 'km',
  fileName,
  status: 'indexed' as const,
  createdBy: 'tester',
  ...over,
});

/** Creates documents one after the other (a few ms apart) and answers their ids in creation order. */
async function makeDocs(db: DatabaseProvider, tenantId: string, specs: Array<[string, Partial<IRagDocument>?]>): Promise<string[]> {
  const ids: string[] = [];
  for (const [name, over] of specs) {
    ids.push(String((await db.createRagDocument(docOf(tenantId, name, over as never)))._id));
    await tick();
  }
  return ids;
}

/** Names of the listed documents (the rows are id-free so scenarios compare by what a user sees). */
const names = (rows: Array<{ fileName: string }>) => rows.map((row) => row.fileName);

// ── Modules ──────────────────────────────────────────────────────────────────

describeDifferential('RAG modules', (scenario) => {
  scenario('create / find by id and key round-trip every field, nested JSON included', async (db, { tenantId }) => {
    const created = await db.createRagModule(moduleOf(tenantId, 'km-full', {
      description: 'Üç şirket İstanbul ışığı',
      chunkConfig: { strategy: 'recursive_character', chunkSize: 400, chunkOverlap: 40, separators: ['\n\n', '\n', ' '], contextualHeader: { enabled: true, modelKey: 'm1' } },
      defaultFilter: { tenant: 'acme', nested: { a: [1, 2, { b: null }], ok: true } },
      filterableFields: ['tenant', 'lang'],
      hybrid: { enabled: true, mode: 'weighted', alpha: 0.25 },
      defaultTopK: 8,
      defaultMinScore: 0.45,
      rerankerOversample: 3,
    }));
    const byId = await db.findRagModuleById(String(created._id));
    const byKey = await db.findRagModuleByKey('km-full', 'proj-1');
    const wrongProject = await db.findRagModuleByKey('km-full', 'proj-2');
    const noProject = await db.findRagModuleByKey('km-full');
    return lean({ created, byId, same: JSON.stringify(byId) === JSON.stringify(byKey), wrongProject, noProject: noProject?.key });
  });

  scenario('a module created without a project is not found under a project and vice versa', async (db, { tenantId }) => {
    await db.createRagModule(moduleOf(tenantId, 'km-none', { projectId: undefined }));
    await db.createRagModule(moduleOf(tenantId, 'km-p1'));
    return {
      noneUnderP1: (await db.findRagModuleByKey('km-none', 'proj-1'))?.key,
      noneBare: (await db.findRagModuleByKey('km-none'))?.key,
      p1Bare: (await db.findRagModuleByKey('km-p1'))?.key,
      listP1: (await db.listRagModules({ projectId: 'proj-1' })).map((m) => m.key).sort(),
      listAll: (await db.listRagModules()).map((m) => m.key).sort(),
    };
  });

  scenario('the same key twice in one project: what happens, and in two projects', async (db, { tenantId }) => {
    await db.createRagModule(moduleOf(tenantId, 'dup'));
    const sameProject = await attempt(() => db.createRagModule(moduleOf(tenantId, 'dup')));
    const otherProject = await attempt(() => db.createRagModule(moduleOf(tenantId, 'dup', { projectId: 'proj-2' })));
    return { sameProject, otherProject, count: (await db.listRagModules()).length };
  });

  scenario('listRagModules: status filter and search (case, Turkish, % _ \\)', async (db, { tenantId }) => {
    const specs: Array<[string, string, 'active' | 'disabled']> = [
      ['k-a', 'İstanbul Rehberi', 'active'],
      ['k-b', 'ISTANBUL guide', 'active'],
      ['k-c', 'istanbul notes', 'disabled'],
      ['k-d', '100% organic', 'active'],
      ['k-e', 'under_score', 'active'],
      ['k-f', 'underXscore', 'active'],
      ['k-g', 'back\\slash', 'active'],
    ];
    for (const [key, name, status] of specs) { await db.createRagModule(moduleOf(tenantId, key, { name, status })); await tick(); }
    const keys = async (filters: Parameters<DatabaseProvider['listRagModules']>[0]) => (await db.listRagModules(filters)).map((m) => m.key).sort();
    return {
      active: await keys({ status: 'active' }),
      disabled: await keys({ status: 'disabled' }),
      istanbul: await keys({ search: 'istanbul' }),
      upperI: await keys({ search: 'İSTANBUL' }),
      percent: await keys({ search: '%' }),
      underscore: await keys({ search: '_' }),
      underscoreWord: await keys({ search: 'under_score' }),
      backslash: await keys({ search: '\\' }),
      byKey: await keys({ search: 'k-d' }),
    };
  }, { acceptedKeys: { postgres: { keys: ['istanbul', 'upperI'], why: 'PostgreSQL folds the dotted İ to i (builtin C.UTF-8 case mapping); MongoDB regex /i does not. Accepted: better for Turkish search' } } });

  scenario('listRagModules search folds Turkish letters (Ş ş, ı) like MongoDB case-insensitive regex', async (db, { tenantId }) => {
    for (const [key, name] of [['k-h', 'Şişli ışık'], ['k-i', 'ŞİŞLİ IŞIK'], ['k-j', 'ŞİŞLİ ışık']]) { await db.createRagModule(moduleOf(tenantId, key, { name })); await tick(); }
    const keys = async (search: string) => (await db.listRagModules({ search })).map((m) => m.key).sort();
    return { lower: await keys('şişli'), upper: await keys('ŞİŞLİ'), dotless: await keys('ışık'), upperDotless: await keys('IŞIK') };
  }, { acceptedKeys: { postgres: { keys: ['lower', 'upper'], why: 'PostgreSQL folds the dotted İ to i (builtin C.UTF-8 case mapping); MongoDB regex /i does not. Accepted: better for Turkish search' } }, knownDiff: { sqlite: 'SQLite LIKE folds only ASCII case: a search for şişli does not find Şişli; MongoDB regex /i folds Ş/ş, ı/I' } });

  scenario('listRagModules order is newest first', async (db, { tenantId }) => {
    for (const key of ['m-1', 'm-2', 'm-3']) { await db.createRagModule(moduleOf(tenantId, key)); await tick(); }
    return (await db.listRagModules({ projectId: 'proj-1' })).map((m) => m.key);
  });

  scenario('incrementRagModuleTotals: 20 concurrent increments lose nothing, clamp at 0, totals are numbers', async (db, { tenantId }) => {
    const id = String((await db.createRagModule(moduleOf(tenantId, 'tot')))._id);
    await Promise.all(Array.from({ length: 20 }, () => db.incrementRagModuleTotals(id, { documents: 1, chunks: 3 })));
    const mid = await db.findRagModuleById(id);
    await db.incrementRagModuleTotals(id, { documents: -25, chunks: -100 });
    const low = await db.findRagModuleById(id);
    await db.incrementRagModuleTotals(id, { documents: 2 });
    await db.incrementRagModuleTotals(id, {});
    const end = await db.findRagModuleById(id);
    return { mid: [mid?.totalDocuments, mid?.totalChunks], low: [low?.totalDocuments, low?.totalChunks], end: [end?.totalDocuments, end?.totalChunks], types: typesOf({ d: end?.totalDocuments, c: end?.totalChunks }) };
  });

  scenario('incrementRagModuleTotals on a missing id is a no-op', async (db) => {
    return attempt(() => db.incrementRagModuleTotals(phantomIds(1)[0], { documents: 1 }));
  });

  scenario('updateRagModule: undefined clears (as null), null stays null, empty string stays, nested patch replaces', async (db, { tenantId }) => {
    const id = String((await db.createRagModule(moduleOf(tenantId, 'upd', { rerankerKey: 'rr', description: 'd', defaultTopK: 5, defaultFilter: { a: 1 }, hybrid: { enabled: true } })))._id);
    const updated = await db.updateRagModule(id, { rerankerKey: undefined, description: '', defaultTopK: undefined, defaultFilter: { b: { c: [1] } }, name: 'renamed' });
    const found = await db.findRagModuleById(id);
    return lean({ updated, found: JSON.stringify(found) === JSON.stringify(updated) ? 'same' : found });
  });

  scenario('updateRagModule: undefined in a patch is stored as null (a present key) on MongoDB, cleared (absent) on SQLite', async (db, { tenantId }) => {
    const id = String((await db.createRagModule(moduleOf(tenantId, 'upd-null', { rerankerKey: 'rr', defaultTopK: 5 })))._id);
    const updated = await db.updateRagModule(id, { rerankerKey: undefined, defaultTopK: undefined });
    return { rerankerKey: updated?.rerankerKey, defaultTopK: updated?.defaultTopK, hasKeys: ['rerankerKey', 'defaultTopK'].map((k) => k in (updated ?? {})) };
  }, { strictNull: true, knownDiff: { postgres: 'accepted (hub C1): an undefined field in a patch leaves the stored value on PostgreSQL, as on SQLite; MongoDB $set stores null. Callers that mean to clear pass null', sqlite: 'MongoDB $set stores undefined as null and the key is present; SQLite clears the column and the row reads back without the key' } });

  scenario('defaults of omitted fields on a fresh module, document and chunk (metadata, totals, null columns)', async (db, { tenantId }) => {
    const m = await db.createRagModule(moduleOf(tenantId, 'fresh'));
    const [docId] = await makeDocs(db, tenantId, [['fresh.txt']]);
    const d = await db.findRagDocumentById(docId);
    await db.bulkInsertRagChunks([{ tenantId, projectId: 'proj-1', ragModuleKey: 'km', documentId: docId, chunkIndex: 0, vectorId: 'v', content: 'c' }]);
    const [c] = await db.findRagChunksByDocumentId(docId);
    return { moduleKeys: Object.keys(m).sort(), docKeys: Object.keys(d ?? {}).sort(), chunkKeys: Object.keys(c).sort() };
  }, { knownDiff: { postgres: 'accepted (hub C2): null and absent are one value; PostgreSQL and MongoDB differ only in which of the two an unset field reads back as', sqlite: 'SQLite rows carry metadata: {}, totalDocuments/totalChunks: 0 and null columns (fileBucketKey, updatedBy, sourceText, charStart ...) that MongoDB omits' } });

  scenario('updateRagModule on a missing id answers null; updatedAt moves forward, createdAt stays', async (db, { tenantId }) => {
    const created = await db.createRagModule(moduleOf(tenantId, 'upd2'));
    await sleep(8);
    const updated = await db.updateRagModule(String(created._id), { name: 'x' });
    const missing = await db.updateRagModule(phantomIds(1)[0], { name: 'x' });
    return {
      missing,
      createdSame: updated?.createdAt?.getTime() === created.createdAt?.getTime(),
      moved: (updated?.updatedAt?.getTime() ?? 0) > (created.updatedAt?.getTime() ?? 0),
    };
  });

  scenario('deleteRagModule answers true once, then false', async (db, { tenantId }) => {
    const id = String((await db.createRagModule(moduleOf(tenantId, 'del')))._id);
    return [await db.deleteRagModule(id), await db.deleteRagModule(id), await db.findRagModuleById(id)];
  });

  scenario('countRagModulesByVectorIndexKey with project and excludeKey', async (db, { tenantId }) => {
    await db.createRagModule(moduleOf(tenantId, 'a', { vectorIndexKey: 'shared' }));
    await db.createRagModule(moduleOf(tenantId, 'b', { vectorIndexKey: 'shared' }));
    await db.createRagModule(moduleOf(tenantId, 'c', { vectorIndexKey: 'shared', projectId: 'proj-2' }));
    await db.createRagModule(moduleOf(tenantId, 'd', { vectorIndexKey: 'other' }));
    const n = async (o?: { projectId?: string; excludeKey?: string }) => db.countRagModulesByVectorIndexKey('shared', o);
    return { all: await n(), p1: await n({ projectId: 'proj-1' }), ex: await n({ excludeKey: 'a' }), both: await n({ projectId: 'proj-1', excludeKey: 'a' }), none: await db.countRagModulesByVectorIndexKey('nobody') };
  });
});

// ── Documents ────────────────────────────────────────────────────────────────

describeDifferential('RAG documents: lookups', (scenario) => {
  scenario('findRagDocumentByFileName answers the newest of equally named documents; project scope', async (db, { tenantId }) => {
    await makeDocs(db, tenantId, [
      ['same.pdf', { size: 1 }],
      ['same.pdf', { size: 2 }],
      ['same.pdf', { size: 3, projectId: 'proj-2' }],
      ['Same.pdf', { size: 4 }],
    ]);
    const list = await db.listRagDocumentsByFileName('km', 'same.pdf', 'proj-1');
    return {
      newest: (await db.findRagDocumentByFileName('km', 'same.pdf', 'proj-1'))?.size,
      listSizes: list.map((d) => d.size),
      noProject: (await db.listRagDocumentsByFileName('km', 'same.pdf')).map((d) => d.size),
      otherCase: (await db.findRagDocumentByFileName('km', 'SAME.PDF', 'proj-1'))?.size,
      otherModule: await db.findRagDocumentByFileName('km-other', 'same.pdf', 'proj-1'),
    };
  });

  scenario('file name lookups are exact: % _ \\ and Turkish letters are literal', async (db, { tenantId }) => {
    await makeDocs(db, tenantId, [['100%.txt'], ['100x.txt'], ['a_b.txt'], ['aXb.txt'], ['c\\d.txt'], ['İş.txt'], ['iş.txt'], ['ışık.txt']]);
    const f = async (n: string) => (await db.listRagDocumentsByFileName('km', n, 'proj-1')).length;
    return { pct: await f('100%.txt'), pctWild: await f('100_.txt'), us: await f('a_b.txt'), usWild: await f('a%b.txt'), bs: await f('c\\d.txt'), upperI: await f('İş.txt'), lowerI: await f('iş.txt'), dotless: await f('IŞIK.txt'), lower: await f('ışık.txt') };
  });

  scenario('findRagDocumentsByIds: missing ids skipped, no sourceText, order of the ids given vs stored', async (db, { tenantId }) => {
    const ids = await makeDocs(db, tenantId, [['a.txt', { sourceText: 'secret text a' }], ['b.txt', { sourceText: 'secret text b' }], ['c.txt']]);
    const rows = await db.findRagDocumentsByIds([ids[2], phantomIds(1)[0], ids[0], ids[1]]);
    return { names: names(rows).sort(), sourceText: rows.map((r) => (r as { sourceText?: string }).sourceText ?? null), empty: await db.findRagDocumentsByIds([]) };
  }, { strictNull: true });

  scenario('findRagDocumentsByIds with 6000 ids (bind-parameter limits) still finds the real ones', async (db, { tenantId }) => {
    const ids = await makeDocs(db, tenantId, [['a.txt'], ['b.txt'], ['c.txt']]);
    const many = [...phantomIds(3000), ids[0], ...phantomIds(3000, 1), ids[2]];
    return names(await db.findRagDocumentsByIds(many)).sort();
  });

  scenario('listRagDocuments / count with ids filter of 6000 ids, plus listRagDocumentIds newest first', async (db, { tenantId }) => {
    const ids = await makeDocs(db, tenantId, [['a.txt'], ['b.txt'], ['c.txt', { projectId: 'proj-2' }], ['d.txt']]);
    const many = [...phantomIds(2500), ids[0], ...phantomIds(2500, 1), ids[1], ids[2], ...phantomIds(1500, 2), ids[3]];
    const listed = await db.listRagDocuments('km', { projectId: 'proj-1', ids: many });
    const count = await db.countRagDocuments('km', 'proj-1', { ids: many });
    const idList = await db.listRagDocumentIds('km', { projectId: 'proj-1', ids: many, limit: 10 });
    const limited = await db.listRagDocumentIds('km', { limit: 2 });
    return { listed: names(listed), count, idsNewestFirst: idList.map((id) => ids.indexOf(id)), limited: limited.map((id) => ids.indexOf(id)), emptyIds: await db.listRagDocuments('km', { ids: [] }) };
  });

  scenario('listRagDocuments: status filters, failed documents, totals', async (db, { tenantId }) => {
    await makeDocs(db, tenantId, [
      ['a', { status: 'pending' }], ['b', { status: 'processing' }], ['c', { status: 'indexed' }],
      ['d', { status: 'failed', errorMessage: 'boom' }], ['e', { status: 'failed', errorMessage: 'bang' }], ['f', { status: 'indexed', projectId: 'proj-2' }],
    ]);
    const out: Record<string, unknown> = {};
    for (const status of ['pending', 'processing', 'indexed', 'failed'] as const) {
      out[status] = { names: names(await db.listRagDocuments('km', { projectId: 'proj-1', status })), count: await db.countRagDocuments('km', 'proj-1', { status }) };
    }
    out.all = await db.countRagDocuments('km', 'proj-1');
    out.failed = (await db.listRagDocuments('km', { status: 'failed' })).map((d) => d.errorMessage);
    out.countType = typeof out.all;
    return out;
  });

  // Without a project (or with an empty one) the count is not narrowed: it counts the rows the list returns.
  scenario('countRagDocuments without a project counts every project, like the list', async (db, { tenantId }) => {
    await makeDocs(db, tenantId, [['a'], ['b', { projectId: 'proj-2' }], ['c', { projectId: undefined }], ['d', { projectId: 'proj-2', folderId: 'fa' }]]);
    const listAll = (await db.listRagDocuments('km')).length;
    return {
      listAll,
      countNoProject: await db.countRagDocuments('km'),
      countEmptyProject: await db.countRagDocuments('km', ''),
      countWithUnscoped: await db.countRagDocuments('km', undefined, { withUnscoped: true }),
      countMatchesList: (await db.countRagDocuments('km')) === listAll,
      byFolder: await db.countRagDocumentsByFolder('km', undefined),
      countProject: await db.countRagDocuments('km', 'proj-2'),
    };
  });

  scenario('listRagDocuments: paging (limit/offset) is newest first and consistent with the count', async (db, { tenantId }) => {
    await makeDocs(db, tenantId, Array.from({ length: 11 }, (_, i) => [`doc-${String(i).padStart(2, '0')}`] as [string]));
    const pages: string[][] = [];
    for (let offset = 0; offset < 12; offset += 4) pages.push(names(await db.listRagDocuments('km', { limit: 4, offset })));
    return { pages, total: await db.countRagDocuments('km', 'proj-1'), beyond: await db.listRagDocuments('km', { limit: 4, offset: 40 }) };
  });

  scenario('listRagDocuments with limit 0', async (db, { tenantId }) => {
    await makeDocs(db, tenantId, [['a'], ['b']]);
    return { docs: names(await db.listRagDocuments('km', { limit: 0 })), ids: await db.listRagDocumentIds('km', { limit: 0 }) };
  });

  scenario('listRagDocuments search: case-insensitive, Turkish, % _ \\ literal', async (db, { tenantId }) => {
    await makeDocs(db, tenantId, [
      ['Rapor İstanbul.pdf'], ['rapor istanbul.pdf'], ['RAPOR ISTANBUL.pdf'], ['100% done.txt'], ['100 done.txt'], ['a_b.txt'], ['aXb.txt'], ['back\\slash.txt'],
    ]);
    const s = async (search: string) => names(await db.listRagDocuments('km', { search })).sort();
    const c = async (search: string) => db.countRagDocuments('km', 'proj-1', { search });
    return {
      rapor: await s('rapor'), upperRapor: await s('RAPOR'), istanbul: await s('istanbul'), dotI: await s('İSTANBUL'),
      pct: await s('%'), pct100: await s('100%'), us: await s('_'), usWord: await s('a_b'), bs: await s('\\'),
      counts: [await c('rapor'), await c('%'), await c('_'), await c('\\'), await c('istanbul')],
    };
  }, { acceptedKeys: { postgres: { keys: ['counts', 'dotI', 'istanbul'], why: 'PostgreSQL folds the dotted İ to i (builtin C.UTF-8 case mapping); MongoDB regex /i does not. Accepted: better for Turkish search' } } });

  scenario('listRagDocuments search folds Turkish letters (Ş ş, ı, Ü ü) like a case-insensitive regex', async (db, { tenantId }) => {
    await makeDocs(db, tenantId, [['Şirket ışığı.docx'], ['ŞİRKET IŞIĞI.docx'], ['üç.txt'], ['ÜÇ.txt']]);
    const s = async (search: string) => names(await db.listRagDocuments('km', { search })).sort();
    return { sirket: await s('şirket'), dotless: await s('ışığı'), uc: await s('üç'), upperUc: await s('ÜÇ'), count: await db.countRagDocuments('km', 'proj-1', { search: 'üç' }) };
  }, { acceptedKeys: { postgres: { keys: ['sirket'], why: 'PostgreSQL folds the dotted İ to i (builtin C.UTF-8 case mapping); MongoDB regex /i does not. Accepted: better for Turkish search' } }, knownDiff: { sqlite: 'SQLite LIKE folds only ASCII case: üç does not find ÜÇ, şirket does not find Şirket; MongoDB regex /i folds them' } });

  scenario('document fields round-trip: dates to the ms, nested metadata, extraction, numbers', async (db, { tenantId }) => {
    const lastIndexedAt = new Date('2026-03-04T05:06:07.891Z');
    const created = await db.createRagDocument(docOf(tenantId, 'full.pdf', {
      size: 3_000_000_000, chunkCount: 12, lastIndexedAt, contentType: 'application/pdf', sourceHash: 'abc', fileKey: 'k/1', folderId: 'f1',
      metadata: { tags: ['a', 'b'], nested: { deep: [1, { x: null }], flag: false }, tr: 'İıŞşÜü' },
      extraction: { ocr: { providerKey: 'p', modelKey: 'm' } } as never,
    }));
    const found = await db.findRagDocumentById(String(created._id));
    return { found: lean(found), sizeType: typeof found?.size, ms: found?.lastIndexedAt?.getTime() };
  }, { keepDates: true, ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('a table document\'s schema round-trips (nested columns and last import), lists, and clears', async (db, { tenantId }) => {
    const tableSchema = {
      version: 1 as const,
      title: 'Ürün kataloğu',
      sheet: 'Sayfa1',
      headerRow: 2,
      columns: [
        { name: 'SKU', field: 'sku', type: 'text' as const, role: 'key' as const },
        { name: 'Fiyat (TL)', field: 'fiyat_tl', type: 'number' as const, role: 'filter' as const, description: 'KDV dahil' },
      ],
      lastImport: { at: '2026-12-03T01:02:03.004Z', fileName: 'k.xlsx', rows: 3, added: 2, updated: 0, unchanged: 0, removed: 0, failed: 1, errors: [{ row: 4, message: 'SKU: the key is empty' }] },
    };
    const [id] = await makeDocs(db, tenantId, [['k.xlsx', { status: 'pending', tableSchema }]]);
    const found = await db.findRagDocumentById(id);
    const listed = (await db.listRagDocuments('km', { projectId: 'proj-1' }))[0];
    const next = { ...tableSchema, lastImport: { ...tableSchema.lastImport, added: 0, unchanged: 2, errors: undefined } };
    await db.updateRagDocument(id, { tableSchema: next });
    const updated = (await db.findRagDocumentById(id))?.tableSchema;
    await db.updateRagDocument(id, { tableSchema: undefined });
    return { found: found?.tableSchema, listed: listed?.tableSchema, updated, cleared: (await db.findRagDocumentById(id))?.tableSchema ?? null };
  });

  scenario('a module\'s field guide round-trips and clears', async (db, { tenantId }) => {
    const created = await db.createRagModule(moduleOf(tenantId, 'guide-km', { fieldGuide: { kategori: { label: 'Kategori', type: 'enum', values: ['Kablo', 'Ses'] } } }));
    const found = (await db.findRagModuleByKey('guide-km', 'proj-1'))?.fieldGuide;
    await db.updateRagModule(String(created._id), { fieldGuide: { fiyat: { type: 'number', description: 'TL' } } });
    const updated = (await db.findRagModuleByKey('guide-km', 'proj-1'))?.fieldGuide;
    await db.updateRagModule(String(created._id), { fieldGuide: undefined });
    return { found, updated, cleared: (await db.findRagModuleByKey('guide-km', 'proj-1'))?.fieldGuide ?? null };
  });

  scenario('updateRagDocument: a patch changes only the given fields; a missing id answers null', async (db, { tenantId }) => {
    const [id] = await makeDocs(db, tenantId, [['u.txt', { status: 'failed', errorMessage: 'boom', chunkCount: 4, metadata: { a: 1 } }]]);
    const updated = await db.updateRagDocument(id, { status: 'indexed', errorMessage: '', lastIndexedAt: new Date('2026-01-02T03:04:05.678Z') });
    const found = await db.findRagDocumentById(id);
    return { updated: lean(updated), same: JSON.stringify(found) === JSON.stringify(updated), missing: await db.updateRagDocument(phantomIds(1)[0], { status: 'failed' }) };
  }, { keepDates: true, ignoreKeys: ['updatedAt', 'createdAt'] });

  scenario('updateRagDocument: undefined in a patch clears the field on MongoDB (null) but is skipped on SQLite', async (db, { tenantId }) => {
    const [id] = await makeDocs(db, tenantId, [['u2.txt', { status: 'failed', errorMessage: 'boom', metadata: { a: 1 } }]]);
    await db.updateRagDocument(id, { status: 'indexed', errorMessage: undefined, metadata: undefined });
    const found = await db.findRagDocumentById(id);
    return { errorMessage: found?.errorMessage ?? null, metadata: found?.metadata ?? null };
  }, { knownDiff: { postgres: 'accepted (hub C1): an undefined field in a patch leaves the stored value on PostgreSQL, as on SQLite; MongoDB $set stores null. Callers that mean to clear pass null', sqlite: 'SQLite skips undefined keys of a patch (a stale errorMessage/metadata survives); MongoDB $set stores null, so the field is cleared. The contract says undefined clears (see updateRagFolder).' } });

  scenario('updateRagDocumentReturningPrevious and deleteRagDocumentReturningPrevious answer the row before the write', async (db, { tenantId }) => {
    const [id] = await makeDocs(db, tenantId, [['r.txt', { status: 'indexed', chunkCount: 5 }]]);
    const first = await db.updateRagDocumentReturningPrevious(id, { status: 'processing', chunkCount: 0 });
    const second = await db.updateRagDocumentReturningPrevious(id, { status: 'indexed' });
    const missing = await db.updateRagDocumentReturningPrevious(phantomIds(1)[0], { status: 'indexed' });
    const del = await db.deleteRagDocumentReturningPrevious(id);
    const delAgain = await db.deleteRagDocumentReturningPrevious(id);
    return lean({ first, second, missing, del, delAgain });
  }, { ignoreKeys: ['updatedAt', 'createdAt'] });

  scenario('12 concurrent updateRagDocumentReturningPrevious each see a different "before"', async (db, { tenantId }) => {
    const [id] = await makeDocs(db, tenantId, [['c.txt', { chunkCount: 0 }]]);
    const befores = await Promise.all(Array.from({ length: 12 }, (_, i) => db.updateRagDocumentReturningPrevious(id, { chunkCount: i + 1 })));
    const last = (await db.findRagDocumentById(id))!.chunkCount!;
    return [...befores.map((row) => row!.chunkCount!), last].sort((a, b) => a - b);
  });

  scenario('deleteRagDocument answers true once, then false', async (db, { tenantId }) => {
    const [id] = await makeDocs(db, tenantId, [['x.txt']]);
    return [await db.deleteRagDocument(id), await db.deleteRagDocument(id), await db.findRagDocumentById(id)];
  });

  scenario('documents are isolated by module and project', async (db, { tenantId }) => {
    await makeDocs(db, tenantId, [['a'], ['b', { ragModuleKey: 'km2' }], ['c', { projectId: 'proj-2' }], ['d', { projectId: undefined }]]);
    return {
      km: names(await db.listRagDocuments('km')).sort(),
      km2: names(await db.listRagDocuments('km2')).sort(),
      p1: names(await db.listRagDocuments('km', { projectId: 'proj-1' })).sort(),
      p1Unscoped: names(await db.listRagDocuments('km', { projectId: 'proj-1', withUnscoped: true })).sort(),
      count: [await db.countRagDocuments('km', 'proj-1'), await db.countRagDocuments('km', 'proj-1', { withUnscoped: true }), await db.countRagDocuments('km', 'proj-2')],
    };
  });

  scenario('countFailedRagDocuments in a window: module scope, boundaries, number type', async (db, { tenantId }) => {
    await at('2026-05-01T10:00:00.000Z', () => db.createRagDocument(docOf(tenantId, 'a', { status: 'failed' })));
    await at('2026-05-01T11:00:00.000Z', () => db.createRagDocument(docOf(tenantId, 'b', { status: 'failed', ragModuleKey: 'km2' })));
    await at('2026-05-01T12:00:00.000Z', () => db.createRagDocument(docOf(tenantId, 'c', { status: 'indexed' })));
    await at('2026-05-02T12:00:00.000Z', () => db.createRagDocument(docOf(tenantId, 'd', { status: 'failed' })));
    const q = (from: string, to: string, ragModuleKey?: string) => db.countFailedRagDocuments({ from: new Date(from), to: new Date(to), ragModuleKey } as never);
    return {
      all: await q('2026-05-01T00:00:00Z', '2026-05-03T00:00:00Z'),
      km: await q('2026-05-01T00:00:00Z', '2026-05-03T00:00:00Z', 'km'),
      day1: await q('2026-05-01T00:00:00Z', '2026-05-02T00:00:00Z'),
      edge: await q('2026-05-01T10:00:00Z', '2026-05-01T11:00:00Z'),
      empty: await q('2027-01-01T00:00:00Z', '2027-01-02T00:00:00Z'),
    };
  });
});

// ── Chunks ───────────────────────────────────────────────────────────────────

describeDifferential('RAG chunks', (scenario) => {
  const chunk = (tenantId: string, over: Record<string, unknown> = {}) => ({
    tenantId, projectId: 'proj-1', ragModuleKey: 'km', documentId: 'doc-1', chunkIndex: 0, vectorId: 'v-0', content: 'hello', ...over,
  });

  scenario('bulk insert, find by document id ordered by chunkIndex, nested fields round-trip', async (db, { tenantId }) => {
    await db.bulkInsertRagChunks([
      chunk(tenantId, { chunkIndex: 2, vectorId: 'v-2', content: 'üçüncü', headingPath: ['A', 'B'], tokenCount: 7, charStart: 10, charEnd: 20, metadata: { page: 3, deep: { x: [1, 2] } } }),
      chunk(tenantId, { chunkIndex: 0, vectorId: 'v-0', content: 'first' }),
      chunk(tenantId, { chunkIndex: 1, vectorId: 'v-1', content: 'second', headingPath: [] }),
      chunk(tenantId, { documentId: 'doc-2', chunkIndex: 0, vectorId: 'w-0' }),
    ]);
    return lean({ doc1: await db.findRagChunksByDocumentId('doc-1'), doc2: (await db.findRagChunksByDocumentId('doc-2')).length, none: await db.findRagChunksByDocumentId('nope') });
  });

  scenario('bulk insert of an empty list is a no-op; many chunks at once', async (db, { tenantId }) => {
    await db.bulkInsertRagChunks([]);
    await db.bulkInsertRagChunks(Array.from({ length: 1200 }, (_, i) => chunk(tenantId, { chunkIndex: i, vectorId: `v-${i}`, content: `c${i}` })));
    const all = await db.findRagChunksByDocumentId('doc-1');
    return { count: all.length, firstLast: [all[0].chunkIndex, all[all.length - 1].chunkIndex], sorted: all.every((c, i) => c.chunkIndex === i) };
  });

  scenario('findRagChunksPageByDocumentId pages one document in chunkIndex order, with its total', async (db, { tenantId }) => {
    await db.bulkInsertRagChunks([
      ...[402, 200, 301, 300].map((i) => chunk(tenantId, { chunkIndex: i, vectorId: `v-${i}`, content: `c${i}`, metadata: { _recordKey: `k${i}`, _filters: { n: i } } })),
      chunk(tenantId, { documentId: 'doc-2', chunkIndex: 1, vectorId: 'w-1' }),
    ]);
    const page = async (limit: number, offset: number) => {
      const { chunks, total } = await db.findRagChunksPageByDocumentId('doc-1', { limit, offset });
      return { indexes: chunks.map((c) => c.chunkIndex), total, totalType: typeof total };
    };
    const [first] = (await db.findRagChunksPageByDocumentId('doc-1', { limit: 1, offset: 0 })).chunks;
    return {
      first: await page(2, 0),
      second: await page(2, 2),
      past: await page(2, 10),
      none: await db.findRagChunksPageByDocumentId('nope', { limit: 5, offset: 0 }),
      metadata: first.metadata,
    };
  });

  scenario('findRagChunksByVectorIds with 6000 ids (bind limits) and the empty list', async (db, { tenantId }) => {
    await db.bulkInsertRagChunks(Array.from({ length: 5 }, (_, i) => chunk(tenantId, { chunkIndex: i, vectorId: `vec-${i}` })));
    const ids = [...Array.from({ length: 3000 }, (_, i) => `ghost-${i}`), 'vec-1', ...Array.from({ length: 3000 }, (_, i) => `phantom-${i}`), 'vec-4', 'vec-1'];
    return { found: (await db.findRagChunksByVectorIds(ids)).map((c) => c.vectorId).sort(), empty: await db.findRagChunksByVectorIds([]) };
  });

  scenario('deleteRagChunksByDocumentId counts the removed chunks, leaves other documents', async (db, { tenantId }) => {
    await db.bulkInsertRagChunks([chunk(tenantId), chunk(tenantId, { chunkIndex: 1, vectorId: 'v-1' }), chunk(tenantId, { documentId: 'doc-2', vectorId: 'w-0' })]);
    const removed = await db.deleteRagChunksByDocumentId('doc-1');
    return { removed, again: await db.deleteRagChunksByDocumentId('doc-1'), left: (await db.findRagChunksByDocumentId('doc-2')).length, type: typeof removed };
  });

  scenario('module teardown cascade removes documents and chunks of that module only', async (db, { tenantId }) => {
    await makeDocs(db, tenantId, [['a'], ['b'], ['c', { ragModuleKey: 'keep' }]]);
    await db.bulkInsertRagChunks([chunk(tenantId), chunk(tenantId, { vectorId: 'v1', chunkIndex: 1 }), chunk(tenantId, { ragModuleKey: 'keep', documentId: 'd9', vectorId: 'k1' })]);
    const chunks = await db.deleteRagChunksByModuleKey('km');
    const docs = await db.deleteRagDocumentsByModuleKey('km');
    return { chunks, docs, chunksAgain: await db.deleteRagChunksByModuleKey('km'), keepDocs: await db.countRagDocuments('keep', 'proj-1'), keepChunks: (await db.findRagChunksByDocumentId('d9')).length };
  });
});

// ── Query logs ───────────────────────────────────────────────────────────────

describeDifferential('RAG query logs', (scenario) => {
  const log = (tenantId: string, over: Record<string, unknown> = {}) => ({
    tenantId, projectId: 'proj-1', ragModuleKey: 'km', query: 'q', topK: 5, matchCount: 1, latencyMs: 10, ...over,
  });
  const seed = async (db: DatabaseProvider, tenantId: string) => {
    await at('2026-04-01T10:00:00.000Z', () => db.createRagQueryLog(log(tenantId, { query: 'strong', matchCount: 3, preFilterMatchCount: 3, topScore: 0.92, avgScore: 0.8, latencyMs: 10, userId: 'u1' })));
    await at('2026-04-01T11:00:00.000Z', () => db.createRagQueryLog(log(tenantId, { query: 'mid', matchCount: 2, preFilterMatchCount: 2, topScore: 0.35, latencyMs: 21, userId: 'u2' })));
    await at('2026-04-02T11:00:00.000Z', () => db.createRagQueryLog(log(tenantId, { query: 'gap', matchCount: 0, preFilterMatchCount: 0, topScore: 0, latencyMs: 30, userId: 'u1' })));
    await at('2026-04-03T11:00:00.000Z', () => db.createRagQueryLog(log(tenantId, { query: 'filtered', matchCount: 0, preFilterMatchCount: 4, topScore: 0, latencyMs: 41, minScoreApplied: 0.5 })));
    await at('2026-04-04T11:00:00.000Z', () => db.createRagQueryLog(log(tenantId, { query: 'other project', projectId: 'proj-2', matchCount: 0, latencyMs: 99 })));
    await at('2026-04-05T11:00:00.000Z', () => db.createRagQueryLog(log(tenantId, { query: 'no project', projectId: undefined, matchCount: 1, latencyMs: 50, topScore: 0.61 })));
    await at('2026-04-06T11:00:00.000Z', () => db.createRagQueryLog(log(tenantId, { query: 'other module', ragModuleKey: 'km2' })));
  };

  scenario('list: newest first, project scope keeps unattributed rows, userId, zeroOnly, window, skip/limit', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const q = async (o?: Parameters<DatabaseProvider['listRagQueryLogs']>[1]) => (await db.listRagQueryLogs('km', o)).map((l) => l.query);
    return {
      all: await q(), p1: await q({ projectId: 'proj-1' }), p2: await q({ projectId: 'proj-2' }), u1: await q({ userId: 'u1' }),
      zero: await q({ zeroOnly: true }), zeroP1: await q({ zeroOnly: true, projectId: 'proj-1' }),
      window: await q({ from: new Date('2026-04-02T00:00:00Z'), to: new Date('2026-04-04T00:00:00Z') }),
      boundary: await q({ from: new Date('2026-04-01T11:00:00Z'), to: new Date('2026-04-03T11:00:00Z') }),
      page: await q({ skip: 2, limit: 2 }), limit1: await q({ limit: 1 }),
    };
  });

  scenario('counts: totals, average latency, zero and min-score-filtered, in windows and projects', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const out = {
      all: await db.countRagQueryLogs('km'),
      p1: await db.countRagQueryLogs('km', { projectId: 'proj-1' }),
      window: await db.countRagQueryLogs('km', { from: new Date('2026-04-02T00:00:00Z'), to: new Date('2026-04-04T00:00:00Z') }),
      empty: await db.countRagQueryLogs('nobody'),
    };
    return { out, types: typesOf(out.all) };
  });

  scenario('score distribution buckets (one decimal), by project and window', async (db, { tenantId }) => {
    await seed(db, tenantId);
    await at('2026-04-07T11:00:00.000Z', () => db.createRagQueryLog(log(tenantId, { query: 'edge', topScore: 0.95 })));
    await at('2026-04-07T12:00:00.000Z', () => db.createRagQueryLog(log(tenantId, { query: 'edge2', topScore: 1 })));
    await at('2026-04-07T13:00:00.000Z', () => db.createRagQueryLog(log(tenantId, { query: 'edge3', topScore: 0.05 })));
    return {
      all: await db.aggregateRagQueryScoreDistribution('km'),
      p1: await db.aggregateRagQueryScoreDistribution('km', { projectId: 'proj-1' }),
      window: await db.aggregateRagQueryScoreDistribution('km', { from: new Date('2026-04-01T00:00:00Z'), to: new Date('2026-04-02T00:00:00Z') }),
      none: await db.aggregateRagQueryScoreDistribution('nobody'),
    };
  });

  scenario('log fields round-trip: hybrid flag, scores, metadata, attribution', async (db, { tenantId }) => {
    const created = await db.createRagQueryLog(log(tenantId, { query: 'ERR-4021 İş', hybrid: true, avgScore: 0.61, topScore: 0.7, metadata: { a: { b: [1] } }, userId: 'u9', apiTokenId: 'tok', actorType: 'api_token' }));
    const [stored] = await db.listRagQueryLogs('km');
    return { created, same: JSON.stringify(created) === JSON.stringify(stored) ? 'same' : stored };
  }, { strictNull: true });

  scenario('retention: deleteRagQueryLogsOlderThan is module scoped, boundary exclusive, counts are numbers', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const cutoff = new Date('2026-04-03T11:00:00.000Z');
    const scoped = await db.deleteRagQueryLogsOlderThan(cutoff, 'km');
    const left = (await db.listRagQueryLogs('km')).map((l) => l.query);
    const other = (await db.listRagQueryLogs('km2')).length;
    const all = await db.deleteRagQueryLogsOlderThan(new Date('2026-04-06T20:00:00.000Z'));
    return { scoped, left, other, all, after: (await db.listRagQueryLogs('km')).length + (await db.listRagQueryLogs('km2')).length };
  });
});

// ── Re-index runs ────────────────────────────────────────────────────────────

describeDifferential('RAG re-index runs', (scenario) => {
  const runOf = (tenantId: string, key: string, over: Record<string, unknown> = {}) => ({
    tenantId, projectId: 'proj-1', key, ragModuleKey: 'km', status: 'queued' as const, reason: 'manual' as const, attempt: 1, totalDocuments: 10, processedDocuments: 0, failedDocuments: 0, batchSize: 5, createdBy: 'tester', ...over,
  });
  const staleBefore = () => new Date(Date.now() - 60_000);

  scenario('20 racers claim one run: exactly one wins', async (db, { tenantId }) => {
    await db.createRagReindexRun(runOf(tenantId, 'r1') as never);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => db.claimRagReindexRun('r1', `worker-${i}`, staleBefore())));
    const winners = results.filter(Boolean);
    const held = await db.findRagReindexRunByKey('r1');
    return { winners: winners.length, heldByWinner: held?.claimedBy === (winners[0] as { claimedBy?: string })?.claimedBy, hasClaimAt: held?.claimedAt instanceof Date, hasHeartbeat: held?.heartbeatAt instanceof Date };
  });

  scenario('claim: own re-claim works, a live worker blocks others, a stale heartbeat is taken over', async (db, { tenantId }) => {
    await db.createRagReindexRun(runOf(tenantId, 'r2') as never);
    const a = await db.claimRagReindexRun('r2', 'A', staleBefore());
    const again = await db.claimRagReindexRun('r2', 'A', staleBefore());
    const b = await db.claimRagReindexRun('r2', 'B', staleBefore());
    const bTakeover = await db.claimRagReindexRun('r2', 'B', new Date(Date.now() + 60_000));
    return { a: a?.claimedBy, again: again?.claimedBy, b: b?.claimedBy ?? null, bTakeover: bTakeover?.claimedBy, missing: await db.claimRagReindexRun('nope', 'A', staleBefore()) };
  });

  scenario('claim only matches pending/queued/running runs', async (db, { tenantId }) => {
    const out: Record<string, unknown> = {};
    for (const status of ['pending', 'queued', 'running', 'completed', 'failed', 'cancelled'] as const) {
      await db.createRagReindexRun(runOf(tenantId, `s-${status}`, { status }) as never);
      out[status] = (await db.claimRagReindexRun(`s-${status}`, 'w', staleBefore()))?.claimedBy ?? null;
    }
    return out;
  });

  scenario('heartbeat refreshes only the holder; release only if held, then another worker can claim', async (db, { tenantId }) => {
    await db.createRagReindexRun(runOf(tenantId, 'r3') as never);
    await db.claimRagReindexRun('r3', 'A', staleBefore());
    const before = (await db.findRagReindexRunByKey('r3'))?.heartbeatAt?.getTime() ?? 0;
    await sleep(8);
    const touchA = await db.touchRagReindexRunClaim('r3', 'A');
    const touchB = await db.touchRagReindexRunClaim('r3', 'B');
    const moved = ((await db.findRagReindexRunByKey('r3'))?.heartbeatAt?.getTime() ?? 0) > before;
    await db.releaseRagReindexRunClaim('r3', 'B');
    const stillA = (await db.findRagReindexRunByKey('r3'))?.claimedBy ?? null;
    await db.releaseRagReindexRunClaim('r3', 'A');
    const released = await db.findRagReindexRunByKey('r3');
    const bAfter = await db.claimRagReindexRun('r3', 'B', staleBefore());
    return { touchA, touchB, moved, stillA, released: { by: released?.claimedBy ?? null, at: released?.claimedAt ?? null, hb: released?.heartbeatAt ?? null }, bAfter: bAfter?.claimedBy, touchMissing: await db.touchRagReindexRunClaim('nope', 'A') };
  }, { strictNull: true });

  scenario('runs: create / update (undefined clears) / list filters (module, project, statuses, limit) newest first', async (db, { tenantId }) => {
    for (const [key, over] of [['a', {}], ['b', { status: 'running' }], ['c', { ragModuleKey: 'km2' }], ['d', { projectId: 'proj-2', status: 'completed' }], ['e', { status: 'failed', errorMessage: 'x', progress: { cursor: 'c', nested: { n: [1] } } }]] as Array<[string, Record<string, unknown>]>) {
      await db.createRagReindexRun(runOf(tenantId, key, over) as never);
      await tick();
    }
    const updated = await db.updateRagReindexRun('e', { errorMessage: undefined, processedDocuments: 7, status: 'completed', completedAt: new Date('2026-06-01T00:00:00.000Z') });
    const keys = async (f?: Parameters<DatabaseProvider['listRagReindexRuns']>[0]) => (await db.listRagReindexRuns(f)).map((r) => r.key);
    return {
      updated: { status: updated?.status, processed: updated?.processedDocuments, err: updated?.errorMessage ?? null, progress: updated?.progress, completedAt: updated?.completedAt?.toISOString() },
      all: await keys(), km: await keys({ ragModuleKey: 'km' }), p1: await keys({ projectId: 'proj-1' }), st: await keys({ statuses: ['running', 'completed'] }), lim: await keys({ limit: 2 }),
      del: [await db.deleteRagReindexRun('a'), await db.deleteRagReindexRun('a')],
      missingUpdate: await db.updateRagReindexRun('nope', { status: 'failed' }),
    };
  }, { strictNull: true });

  scenario('a duplicate re-index run key', async (db, { tenantId }) => {
    await db.createRagReindexRun(runOf(tenantId, 'dup') as never);
    return { second: await attempt(() => db.createRagReindexRun(runOf(tenantId, 'dup') as never)), count: (await db.listRagReindexRuns()).length };
  }, { knownDiff: { postgres: 'accepted (hub Q2): PostgreSQL enforces this natural key with a conflict error; MongoDB stores the duplicate (the pre-migration duplicate scan reports them)', sqlite: 'a second run with an existing key: MongoDB accepts it (two rows, no unique index on key), SQLite throws a unique violation' } });
});

// ── Knowledge Engine folders ─────────────────────────────────────────────────

const folderOf = (tenantId: string, name: string, over: Record<string, unknown> = {}) => ({
  tenantId, projectId: 'proj-1', ragModuleKey: 'km', name, createdBy: 'tester', ...over,
});

describeDifferential('Knowledge Engine folders', (scenario) => {
  scenario('tree: create, list top level / subtree / ids / source, find by source, project scope', async (db, { tenantId }) => {
    const root = await db.createRagFolder(folderOf(tenantId, 'Root'));
    await tick();
    const child = await db.createRagFolder(folderOf(tenantId, 'Child', { parentId: String(root._id), ancestorIds: [String(root._id)] }));
    await tick();
    const grand = await db.createRagFolder(folderOf(tenantId, 'Grand', { parentId: String(child._id), ancestorIds: [String(root._id), String(child._id)], source: { kind: 'connector', connectorId: 'c1', sourceId: 's1', externalId: 'ext-1' } }));
    await tick();
    await db.createRagFolder(folderOf(tenantId, 'Other project', { projectId: 'proj-2' }));
    await tick();
    await db.createRagFolder(folderOf(tenantId, 'Other module', { ragModuleKey: 'km2' }));
    const n = async (f?: Parameters<DatabaseProvider['listRagFolders']>[1]) => (await db.listRagFolders('km', f)).map((x) => x.name);
    return {
      all: await n(), p1: await n({ projectId: 'proj-1' }), top: await n({ parentId: null }), topP1: await n({ parentId: null, projectId: 'proj-1' }),
      children: await n({ parentId: String(root._id) }), subtree: await n({ ancestorId: String(root._id) }), subtreeChild: await n({ ancestorId: String(child._id) }),
      ids: await n({ ids: [String(grand._id), String(root._id)] }), noIds: await n({ ids: [] }), source: await n({ sourceId: 's1' }),
      bySource: (await db.findRagFolderBySource('km', 's1', 'ext-1', 'proj-1'))?.name, bySourceWrong: await db.findRagFolderBySource('km', 's1', 'ext-2', 'proj-1'),
      bySourceOtherProject: await db.findRagFolderBySource('km', 's1', 'ext-1', 'proj-2'),
      byId: await db.findRagFolderById(String(grand._id)),
    };
  }, { strictNull: true });

  scenario('listRagFolders with 6000 ids (bind limits)', async (db, { tenantId }) => {
    const a = await db.createRagFolder(folderOf(tenantId, 'A'));
    const b = await db.createRagFolder(folderOf(tenantId, 'B'));
    return (await db.listRagFolders('km', { ids: [...phantomIds(3000), String(a._id), ...phantomIds(3000, 1), String(b._id)] })).map((f) => f.name).sort();
  });

  scenario('updateRagFolder: undefined clears parentId / ancestorIds / aclMode / aclManaged / source', async (db, { tenantId }) => {
    const f = await db.createRagFolder(folderOf(tenantId, 'F', { parentId: 'p', ancestorIds: ['p'], aclMode: 'own', aclManaged: 'sync', source: { kind: 'connector', connectorId: 'c', sourceId: 's', externalId: 'e' } }));
    const updated = await db.updateRagFolder(String(f._id), { parentId: undefined, ancestorIds: undefined, aclMode: undefined, aclManaged: undefined, source: undefined, name: 'F2', updatedBy: 'u' });
    const found = await db.findRagFolderById(String(f._id));
    return { updated, same: JSON.stringify(found) === JSON.stringify(updated), top: (await db.listRagFolders('km', { parentId: null })).map((x) => x.name), missing: await db.updateRagFolder(phantomIds(1)[0], { name: 'x' }) };
  }, { strictNull: true, ignoreKeys: ['updatedAt', 'createdAt'] });

  scenario('aclRevision: 30 concurrent bumps lose no update; absent counts as 0; project scoped', async (db, { tenantId }) => {
    await db.createRagModule(moduleOf(tenantId, 'rev'));
    await db.createRagModule(moduleOf(tenantId, 'rev', { projectId: 'proj-2' }));
    await Promise.all(Array.from({ length: 30 }, () => db.bumpRagModuleAclRevision('rev', 'proj-1')));
    const p1 = await db.findRagModuleByKey('rev', 'proj-1');
    const p2 = await db.findRagModuleByKey('rev', 'proj-2');
    await db.bumpRagModuleAclRevision('rev', 'proj-2');
    await db.bumpRagModuleAclRevision('missing-module', 'proj-1');
    return { p1: (p1 as { aclRevision?: number }).aclRevision, p2Before: (p2 as { aclRevision?: number }).aclRevision ?? null, p2After: ((await db.findRagModuleByKey('rev', 'proj-2')) as { aclRevision?: number }).aclRevision, type: typeof (p1 as { aclRevision?: number }).aclRevision };
  });

  scenario('bumping without a project touches the module that has none', async (db, { tenantId }) => {
    await db.createRagModule(moduleOf(tenantId, 'bare', { projectId: undefined }));
    await db.createRagModule(moduleOf(tenantId, 'bare'));
    await db.bumpRagModuleAclRevision('bare');
    const rev = async (project?: string) => ((await db.findRagModuleByKey('bare', project)) as { aclRevision?: number } | null)?.aclRevision ?? null;
    return { bare: await rev(), p1: await rev('proj-1') };
  });

  scenario('delete a folder; delete all folders of a module counts the removed', async (db, { tenantId }) => {
    const a = await db.createRagFolder(folderOf(tenantId, 'A'));
    await db.createRagFolder(folderOf(tenantId, 'B'));
    await db.createRagFolder(folderOf(tenantId, 'C', { projectId: 'proj-2' }));
    await db.createRagFolder(folderOf(tenantId, 'D', { ragModuleKey: 'km2' }));
    return { one: [await db.deleteRagFolder(String(a._id)), await db.deleteRagFolder(String(a._id))], p1: await db.deleteRagFoldersByModuleKey('km', 'proj-1'), rest: (await db.listRagFolders('km')).map((f) => f.name), all: await db.deleteRagFoldersByModuleKey('km'), km2: (await db.listRagFolders('km2')).length };
  });
});

// ── Knowledge Engine permissions ─────────────────────────────────────────────

describeDifferential('Knowledge Engine permissions (ACL)', (scenario) => {
  const entry = (principal: string, over: Record<string, unknown> = {}) => ({ tenantId: '', principal, ...over });
  const put = (db: DatabaseProvider, tenantId: string, type: 'module' | 'folder' | 'document', id: string, principals: Array<string | [string, Record<string, unknown>?]>, project: string | undefined = 'proj-1', module = 'km') =>
    db.replaceRagAclEntries(module, { type, id }, principals.map((p) => (Array.isArray(p) ? { ...entry(p[0], p[1]), tenantId } : { ...entry(p), tenantId })) as never, project);
  const rows = (list: Array<{ nodeType: string; nodeId: string; principal: string; label?: string; managed?: string }>) =>
    list.map((e) => `${e.nodeType}:${e.nodeId}:${e.principal}:${e.label ?? ''}:${e.managed ?? ''}`).sort();

  scenario('replace swaps every entry of one node, an empty list removes them, other nodes untouched', async (db, { tenantId }) => {
    await put(db, tenantId, 'folder', 'f1', ['user:a', 'user:b', ['group:g', { label: 'Group G', managed: 'sync' }]]);
    await put(db, tenantId, 'folder', 'f2', ['user:z']);
    await put(db, tenantId, 'folder', 'f1', ['user:c']);
    const afterSwap = rows(await db.listRagAclEntries('km'));
    await put(db, tenantId, 'folder', 'f1', []);
    return { afterSwap, afterEmpty: rows(await db.listRagAclEntries('km')) };
  });

  scenario('replace with a duplicated principal in one call', async (db, { tenantId }) => {
    const first = await attempt(() => put(db, tenantId, 'document', 'd1', ['user:a', 'user:a', 'user:b']));
    return { first, entries: rows(await db.listRagAclEntries('km')) };
  });

  scenario('principals differing only in case are different entries; filter by principals is exact', async (db, { tenantId }) => {
    await put(db, tenantId, 'folder', 'f1', ['user:Ada@X.com', 'user:ada@x.com']);
    await put(db, tenantId, 'folder', 'f2', ['USER:ada@x.com', 'user:ADA@X.COM', 'group:İstanbul', 'group:istanbul']);
    const p = async (principals: string[]) => rows(await db.listRagAclEntries('km', { principals }));
    return { lower: await p(['user:ada@x.com']), mixed: await p(['user:Ada@X.com']), upper: await p(['USER:ada@x.com']), turkish: await p(['group:İstanbul']), turkishLower: await p(['group:istanbul']), none: await p([]), nodes: await db.listRagAclNodesForPrincipals('km', ['user:ADA@X.COM'], 'proj-1') };
  });

  scenario('list filters: nodeType, nodeId, nodeIds, principals, project, module', async (db, { tenantId }) => {
    await put(db, tenantId, 'module', 'km', ['role:all']);
    await put(db, tenantId, 'folder', 'f1', ['user:a', 'user:b']);
    await put(db, tenantId, 'document', 'd1', ['user:a']);
    await put(db, tenantId, 'document', 'd2', ['user:c']);
    await put(db, tenantId, 'document', 'd1', ['user:p2'], 'proj-2');
    await put(db, tenantId, 'document', 'dx', ['user:a'], 'proj-1', 'km2');
    const l = async (f?: Parameters<DatabaseProvider['listRagAclEntries']>[1]) => rows(await db.listRagAclEntries('km', f));
    return {
      all: await l(), p1: await l({ projectId: 'proj-1' }), p2: await l({ projectId: 'proj-2' }), docs: await l({ nodeType: 'document' }), node: await l({ nodeType: 'document', nodeId: 'd1' }),
      nodeIds: await l({ nodeIds: ['f1', 'd2'] }), emptyNodeIds: await l({ nodeIds: [] }), principals: await l({ principals: ['user:a', 'user:c'] }), combined: await l({ projectId: 'proj-1', nodeType: 'document', principals: ['user:a'] }),
    };
  });

  scenario('nodes holding any of N principals (2500 principals), distinct nodes, project scope', async (db, { tenantId }) => {
    await put(db, tenantId, 'folder', 'f1', ['user:a', 'group:x']);
    await put(db, tenantId, 'document', 'd1', ['user:a']);
    await put(db, tenantId, 'document', 'd2', ['user:other']);
    await put(db, tenantId, 'document', 'd3', ['user:a'], 'proj-2');
    const many = [...Array.from({ length: 1200 }, (_, i) => `user:ghost-${i}`), 'user:a', ...Array.from({ length: 1300 }, (_, i) => `group:ghost-${i}`), 'group:x'];
    const sorted = (list: Array<{ nodeType: string; nodeId: string }>) => list.map((n) => `${n.nodeType}:${n.nodeId}`).sort();
    return { many: sorted(await db.listRagAclNodesForPrincipals('km', many, 'proj-1')), noProject: sorted(await db.listRagAclNodesForPrincipals('km', ['user:a'])), empty: await db.listRagAclNodesForPrincipals('km', [], 'proj-1'), listMany: rows(await db.listRagAclEntries('km', { principals: many, projectId: 'proj-1' })) };
  });

  scenario('has-any-entry per node, project aware', async (db, { tenantId }) => {
    await put(db, tenantId, 'document', 'd1', ['user:a']);
    await put(db, tenantId, 'document', 'd2', ['user:a'], 'proj-2');
    return { d1: await db.hasRagAclEntries('km', 'document', 'd1', 'proj-1'), d1p2: await db.hasRagAclEntries('km', 'document', 'd1', 'proj-2'), d2p2: await db.hasRagAclEntries('km', 'document', 'd2', 'proj-2'), d1Any: await db.hasRagAclEntries('km', 'document', 'd1'), folder: await db.hasRagAclEntries('km', 'folder', 'd1', 'proj-1'), nope: await db.hasRagAclEntries('km', 'document', 'zz', 'proj-1') };
  });

  scenario('countRagAclEntriesByNode (1000 ids) and countRagAclNodes with a literal prefix', async (db, { tenantId }) => {
    await put(db, tenantId, 'document', 'd1', ['user:a', 'user:b', 'group:g']);
    await put(db, tenantId, 'document', 'd2', ['user:a']);
    await put(db, tenantId, 'document', 'd3', ['100%:x', 'a_b:y', 'a\\b:z']);
    await put(db, tenantId, 'document', 'd4', ['USER:caps']);
    await put(db, tenantId, 'folder', 'f1', ['user:a']);
    const ids = [...Array.from({ length: 998 }, (_, i) => `ghost-${i}`), 'd1', 'd3'];
    const nodes = (principalPrefix?: string, nodeType: 'document' | 'folder' = 'document') => db.countRagAclNodes('km', { projectId: 'proj-1', nodeType, principalPrefix });
    const byNode = await db.countRagAclEntriesByNode('km', { projectId: 'proj-1', nodeType: 'document', nodeIds: ids });
    return {
      byNode, types: typesOf(byNode), empty: await db.countRagAclEntriesByNode('km', { nodeType: 'document', nodeIds: [] }),
      all: await nodes(), user: await nodes('user:'), userUpper: await nodes('USER:'), pct: await nodes('100%'), pctWild: await nodes('100_'), us: await nodes('a_'), usWild: await nodes('a%'), bs: await nodes('a\\'),
      emptyPrefix: await nodes(''), control: await nodes('user\u0000'), folder: await nodes(undefined, 'folder'), type: typeof (await nodes()),
    };
  });

  scenario('delete by principal prefix is literal and case sensitive, tenant wide; empty prefix removes nothing', async (db, { tenantId }) => {
    await put(db, tenantId, 'document', 'd1', ['src:a', 'src:b', 'SRC:c', 'srcX:d']);
    await put(db, tenantId, 'folder', 'f1', ['src:a'], 'proj-2', 'km2');
    await put(db, tenantId, 'document', 'd2', ['100%:x', '100a:y', 'a_b:z', 'aXb:w', 'a\\b:v']);
    const out = {
      pct: await db.deleteRagAclEntriesByPrincipalPrefix('100%'),
      us: await db.deleteRagAclEntriesByPrincipalPrefix('a_'),
      bs: await db.deleteRagAclEntriesByPrincipalPrefix('a\\'),
      empty: await db.deleteRagAclEntriesByPrincipalPrefix(''),
      src: await db.deleteRagAclEntriesByPrincipalPrefix('src:'),
      left: rows(await db.listRagAclEntries('km')),
      leftKm2: rows(await db.listRagAclEntries('km2')),
    };
    return out;
  });

  scenario('principal labels: tenant wide, one per principal, a source-synced label wins, greatest wins, ordered, limited', async (db, { tenantId }) => {
    await put(db, tenantId, 'folder', 'f1', [['u:b', { label: 'Beta console' }], ['u:a', { label: 'Alpha' }], ['u:c', { label: '' }], ['u:d'], ['g:x', { label: 'Zed' }]]);
    await put(db, tenantId, 'folder', 'f2', [['u:b', { label: 'Beta synced', managed: 'sync' }], ['u:a', { label: 'Zulu' }], ['u:e', { label: 'E' }]], 'proj-2', 'km2');
    await put(db, tenantId, 'document', 'd1', [['u:b', { label: 'Beta zzz console' }], ['u:a', { label: 'Alpha' }]]);
    return {
      u: await db.listRagAclPrincipalLabels('u:'), limited: await db.listRagAclPrincipalLabels('u:', { limit: 2 }), none: await db.listRagAclPrincipalLabels(''), upper: await db.listRagAclPrincipalLabels('U:'), g: await db.listRagAclPrincipalLabels('g:'),
    };
  });

  scenario('delete all entries of a module', async (db, { tenantId }) => {
    await put(db, tenantId, 'folder', 'f1', ['u:a', 'u:b']);
    await put(db, tenantId, 'folder', 'f2', ['u:a'], 'proj-2');
    await put(db, tenantId, 'folder', 'f3', ['u:a'], 'proj-1', 'km2');
    return { p1: await db.deleteRagAclEntriesByModuleKey('km', 'proj-1'), rest: rows(await db.listRagAclEntries('km')), all: await db.deleteRagAclEntriesByModuleKey('km'), km2: rows(await db.listRagAclEntries('km2')) };
  });
});

// ── Identity directories ─────────────────────────────────────────────────────

describeDifferential('Knowledge Engine identity directories', (scenario) => {
  const dom = (tenantId: string, key: string, over: Record<string, unknown> = {}) => ({ tenantId, key, kind: 'generic' as const, label: key, userMatch: [{ console: 'email' as const, external: 'email' as const }], ...over });
  const user = (tenantId: string, extId: string, over: Record<string, unknown> = {}) => ({ tenantId, extId, ...over });
  const stamp = new Date('2026-02-03T04:05:06.789Z');

  scenario('domains: upsert twice updates in place, list, find, delete answers true once; nested fields round-trip', async (db, { tenantId }) => {
    const a = await db.upsertRagIdentityDomain(dom(tenantId, 'dir-a', { kind: 'entra', label: 'Azure İş', source: { kind: 'connector', connectorId: 'c1' }, userMatch: [{ console: 'email', external: 'upn' }, { console: 'externalId', external: 'attr:employeeId' }], matchGroupsByExternalId: true }));
    await tick();
    const a2 = await db.upsertRagIdentityDomain(dom(tenantId, 'dir-a', { label: 'Azure 2', userMatch: [] }));
    await db.upsertRagIdentityDomain(dom(tenantId, 'dir-b'));
    return {
      sameId: String(a._id) === String(a2._id), a2, found: await db.findRagIdentityDomain('dir-a'), missing: await db.findRagIdentityDomain('nope'),
      list: (await db.listRagIdentityDomains()).map((d) => d.key).sort(), del: [await db.deleteRagIdentityDomain('dir-b'), await db.deleteRagIdentityDomain('dir-b')],
    };
  }, { strictNull: true, ignoreKeys: ['updatedAt', 'createdAt'] });

  scenario('users: upsert by (domain, extId): last duplicate wins, no extId dropped, values lower-cased, junk attrs dropped, count is a number', async (db, { tenantId }) => {
    await db.upsertRagIdentityDomain(dom(tenantId, 'd'));
    const n = await db.upsertRagIdentityUsers('d', [
      user(tenantId, 'u1', { email: ' Ada@X.COM ', upn: 'ADA@corp', name: 'Ada', type: 'member', groups: ['g1', 'g1', '', 'g2'], attrs: { Dept: ' Ops ', 'bad name': 'x', empty: '  ', $bad: 'y' }, syncRunId: 'r1', syncedAt: stamp }),
      user(tenantId, 'u1', { email: 'later@x.com', syncRunId: 'r1', syncedAt: stamp }),
      user(tenantId, '', { email: 'noid@x.com' }),
      user(tenantId, 'u2', { email: '   ', name: '', type: 'robot' as never, syncRunId: 'r1', syncedAt: stamp }),
      user(tenantId, 'U3', { email: 'İSTANBUL@X.COM', syncedAt: stamp }),
    ]);
    const all = (await db.listRagIdentityUsers('d', { limit: 50 })).users;
    return { n, type: typeof n, users: all.map((u) => ({ ...u, _id: undefined })).sort((a, b) => a.extId.localeCompare(b.extId)), empty: await db.upsertRagIdentityUsers('d', []) };
  }, { strictNull: true, keepDates: true });

  scenario('re-upsert replaces the whole row (fields not sent disappear) and keeps one row per extId', async (db, { tenantId }) => {
    await db.upsertRagIdentityUsers('d', [user(tenantId, 'u1', { email: 'a@x.com', name: 'A', groups: ['g1'], attrs: { k: 'v' }, syncRunId: 'r1', syncedAt: stamp })]);
    await db.upsertRagIdentityUsers('d', [user(tenantId, 'u1', { email: 'b@x.com', syncRunId: 'r2', syncedAt: stamp })]);
    const { users, total } = await db.listRagIdentityUsers('d');
    return { total, users: users.map((u) => ({ ...u, _id: undefined })) };
  }, { strictNull: true, keepDates: true });

  scenario('the same extId in two domains is two users', async (db, { tenantId }) => {
    await db.upsertRagIdentityUsers('d1', [user(tenantId, 'x', { email: 'a@x.com' })]);
    await db.upsertRagIdentityUsers('d2', [user(tenantId, 'x', { email: 'b@x.com' })]);
    return { d1: (await db.findRagIdentityUsers('d1', 'extId', ['x'])).map((u) => u.email), d2: (await db.findRagIdentityUsers('d2', 'extId', ['x'])).map((u) => u.email) };
  });

  scenario('prune deletes the users of another sync run (and users without a run), keeps the current run', async (db, { tenantId }) => {
    await db.upsertRagIdentityUsers('d', [user(tenantId, 'a', { syncRunId: 'r1' }), user(tenantId, 'b', { syncRunId: 'r2' }), user(tenantId, 'c', { syncRunId: 'r2' }), user(tenantId, 'd')]);
    await db.upsertRagIdentityUsers('other', [user(tenantId, 'z', { syncRunId: 'r1' })]);
    const pruned = await db.pruneRagIdentityUsers('d', 'r2');
    return { pruned, type: typeof pruned, left: (await db.listRagIdentityUsers('d')).users.map((u) => u.extId).sort(), other: (await db.listRagIdentityUsers('other')).total, none: await db.pruneRagIdentityUsers('d', 'r2') };
  });

  scenario('lookup by field: extId exact, email/upn/attr lower-cased, unknown field and bad attr names match nothing', async (db, { tenantId }) => {
    await db.upsertRagIdentityUsers('d', [
      user(tenantId, 'Ext-1', { email: 'Ada@X.com', upn: 'ADA@CORP', attrs: { Dept: 'Ops', 'a.b': 'dotted' } }),
      user(tenantId, 'ext-1', { email: 'other@x.com' }),
      user(tenantId, 'u3', { email: 'İvo@x.com', upn: 'ivo@corp' }),
    ]);
    const f = async (field: string, values: string[]) => (await db.findRagIdentityUsers('d', field as never, values)).map((u) => u.extId).sort();
    return {
      extId: await f('extId', ['Ext-1']), extIdLower: await f('extId', ['EXT-1']), email: await f('email', ['ADA@x.COM ']), emailTr: await f('email', ['İvo@X.com']), upn: await f('upn', ['ada@corp']),
      attr: await f('attr:Dept', ['OPS']), attrLowerName: await f('attr:dept', ['ops']), attrDotted: await f('attr:a.b', ['DOTTED']), attrBad: await f('attr:bad name', ['x']), attrDollar: await f('attr:$x', ['x']),
      unknown: await f('name', ['Ada']), emptyValues: await f('email', []), blanks: await f('email', ['', '  ']), dup: await f('email', ['ada@x.com', 'ADA@X.COM']),
    };
  });

  scenario('lookup with 6000 values (bind limits)', async (db, { tenantId }) => {
    await db.upsertRagIdentityUsers('d', [user(tenantId, 'u1', { email: 'a@x.com' }), user(tenantId, 'u2', { email: 'b@x.com' })]);
    const many = [...Array.from({ length: 3000 }, (_, i) => `ghost${i}@x.com`), 'A@x.com', ...Array.from({ length: 3000 }, (_, i) => `phantom${i}@x.com`)];
    return { email: (await db.findRagIdentityUsers('d', 'email', many)).map((u) => u.extId), list: (await db.listRagIdentityUsers('d', { extIds: [...phantomIds(5000), 'u2'] })).users.map((u) => u.extId) };
  });

  scenario('list users: search, paging clamps (default 50, max 200, 0 = total only), extIds / excludeExtIds, total', async (db, { tenantId }) => {
    await db.upsertRagIdentityUsers('d', Array.from({ length: 230 }, (_, i) => user(tenantId, `u${String(i).padStart(3, '0')}`, { email: `user${i}@${i % 2 ? 'odd' : 'even'}.com`, name: i === 7 ? 'Şule Ünal' : `Name ${i}`, upn: `upn${i}@corp` })));
    const page = async (o?: Parameters<DatabaseProvider['listRagIdentityUsers']>[1]) => { const r = await db.listRagIdentityUsers('d', o); return { n: r.users.length, total: r.total, first: r.users[0]?.extId, last: r.users[r.users.length - 1]?.extId, totalType: typeof r.total }; };
    return {
      def: await page(), big: await page({ limit: 1000 }), zero: await page({ limit: 0 }), neg: await page({ limit: -5, offset: -3 }), frac: await page({ limit: 10.9, offset: 2.7 }), nan: await page({ limit: Number.NaN }),
      offset: await page({ limit: 200, offset: 200 }), search: await page({ search: 'odd.com', limit: 5 }), searchName: await page({ search: 'name 1' }), searchPct: await page({ search: '%' }), searchUs: await page({ search: '_' }), searchBs: await page({ search: '\\' }), searchUpn: await page({ search: 'upn12@' }),
      extIds: await page({ extIds: ['u001', 'u002', 'nope'] }), extIdsEmpty: await page({ extIds: [] }), exclude: await page({ excludeExtIds: ['u000', 'u001'], limit: 3 }), both: await page({ extIds: ['u001', 'u002'], excludeExtIds: ['u002'] }),
      excludeMany: await page({ excludeExtIds: [...phantomIds(5000), 'u000'], limit: 1 }), missingDomain: await page({}),
    };
  });

  scenario('list users: search folds case and Turkish letters (name Şule Ünal, e-mail)', async (db, { tenantId }) => {
    await db.upsertRagIdentityUsers('d', [user(tenantId, 'a', { name: 'Şule Ünal', email: 'sule@x.com' }), user(tenantId, 'b', { name: 'ŞULE ÜNAL' }), user(tenantId, 'c', { name: 'Ada Lovelace', email: 'ADA@X.COM' })]);
    const s = async (search: string) => (await db.listRagIdentityUsers('d', { search })).users.map((u) => u.extId).sort();
    return { ascii: await s('ada'), upperAscii: await s('LOVELACE'), tr: await s('şule'), trUpper: await s('ŞULE'), tr2: await s('ünal') };
  });

  scenario('listRagIdentityUsers order: by extId on both providers', async (db, { tenantId }) => {
    await db.upsertRagIdentityUsers('d', ['b', 'a', 'C', 'B', 'é', 'z', '10', '9'].map((x) => user(tenantId, x)));
    return (await db.listRagIdentityUsers('d')).users.map((u) => u.extId);
  });

  scenario('group counts: every group id with how many users, ordered by id, duplicates in one user counted once', async (db, { tenantId }) => {
    await db.upsertRagIdentityUsers('d', [
      user(tenantId, 'u1', { groups: ['b', 'a', 'a', 'Z'] }), user(tenantId, 'u2', { groups: ['a', 'c'] }), user(tenantId, 'u3', { groups: [] }), user(tenantId, 'u4'), user(tenantId, 'u5', { groups: ['b', 'İ', 'ı', 'é'] }),
    ]);
    await db.upsertRagIdentityUsers('other', [user(tenantId, 'x', { groups: ['a'] })]);
    const counts = await db.listRagIdentityGroupCounts('d');
    return { counts, types: typesOf(counts[0]), none: await db.listRagIdentityGroupCounts('nope') };
  });

  scenario('links: create, list by domain / console kind / console ids, delete, delete domain cascades users and links', async (db, { tenantId }) => {
    await db.upsertRagIdentityDomain(dom(tenantId, 'd'));
    await db.upsertRagIdentityUsers('d', [user(tenantId, 'u1')]);
    const l1 = await db.createRagIdentityLink({ tenantId, domain: 'd', externalKind: 'user', externalId: 'u1', consoleKind: 'user', consoleId: 'c1', createdBy: 'me' });
    await tick();
    await db.createRagIdentityLink({ tenantId, domain: 'd', externalKind: 'group', externalId: 'g1', consoleKind: 'group', consoleId: 'c2' });
    await tick();
    await db.createRagIdentityLink({ tenantId, domain: 'other', externalKind: 'user', externalId: 'u9', consoleKind: 'user', consoleId: 'c1' });
    const l = async (f?: Parameters<DatabaseProvider['listRagIdentityLinks']>[0]) => (await db.listRagIdentityLinks(f)).map((x) => `${x.domain}:${x.externalId}:${x.consoleId}`);
    const before = { all: await l(), d: await l({ domain: 'd' }), kind: await l({ consoleKind: 'group' }), ids: await l({ consoleIds: ['c1'] }), emptyIds: await l({ consoleIds: [] }), many: await l({ consoleIds: [...phantomIds(3000), 'c2'] }) };
    const del = [await db.deleteRagIdentityLink(String(l1._id)), await db.deleteRagIdentityLink(String(l1._id))];
    const dupe = await attempt(() => db.createRagIdentityLink({ tenantId, domain: 'd', externalKind: 'group', externalId: 'g1', consoleKind: 'group', consoleId: 'c2' }));
    await db.deleteRagIdentityDomain('d');
    return { before, del, dupe, afterDomain: await l(), users: (await db.listRagIdentityUsers('d')).total };
  });
});

// ── Access filters (documents a principal can see) ──────────────────────────

describeDifferential('Knowledge Engine access filters on documents', (scenario) => {
  /** Own-ACL documents o1 o2 o3, inheriting documents in folders fa / fb, and top-level inheriting ones t1 t2. */
  const seed = async (db: DatabaseProvider, tenantId: string) => {
    const ids: Record<string, string> = {};
    const add = async (name: string, over: Partial<IRagDocument> = {}) => { ids[name] = String((await db.createRagDocument(docOf(tenantId, name, over as never)))._id); await tick(); };
    await add('o1', { aclMode: 'own', folderId: 'fa' });
    await add('o2', { aclMode: 'own' });
    await add('o3', { aclMode: 'own', aclManaged: 'sync', folderId: 'fb' });
    await add('ia1', { folderId: 'fa' });
    await add('ia2', { folderId: 'fa', aclManaged: 'sync' });
    await add('ib1', { folderId: 'fb' });
    await add('t1');
    await add('t2', { folderId: '' });
    await add('other-project', { projectId: 'proj-2', folderId: 'fa' });
    await add('unscoped', { projectId: undefined });
    return ids;
  };
  const lst = async (db: DatabaseProvider, f: Parameters<DatabaseProvider['listRagDocuments']>[1]) => (await db.listRagDocuments('km', { projectId: 'proj-1', ...f })).map((d) => d.fileName);

  scenario('access scope: own ids + inherited folders + top level, and its negation', async (db, { tenantId }) => {
    const ids = await seed(db, tenantId);
    const access = (over: Record<string, unknown>) => ({ ownAllowedIds: [], inheritFolderIds: [], includeTopLevel: false, ...over }) as never;
    const c = (a: unknown) => db.countRagDocuments('km', 'proj-1', { access: a } as never);
    const cases: Record<string, unknown> = {
      nothing: access({}), ownOnly: access({ ownAllowedIds: [ids.o1, ids.o3] }), folderOnly: access({ inheritFolderIds: ['fa'] }), topOnly: access({ includeTopLevel: true }),
      everything: access({ ownAllowedIds: [ids.o1, ids.o2, ids.o3], inheritFolderIds: ['fa', 'fb'], includeTopLevel: true }),
      mixed: access({ ownAllowedIds: [ids.o2], inheritFolderIds: ['fb'], includeTopLevel: true }),
      ownIdOfInheriting: access({ ownAllowedIds: [ids.ia1] }),
      folderOfOwn: access({ inheritFolderIds: ['fb'] }),
    };
    const out: Record<string, unknown> = {};
    for (const [name, a] of Object.entries(cases)) {
      out[name] = { list: (await lst(db, { access: a as never })).sort(), negated: (await lst(db, { access: { ...(a as object), negate: true } as never })).sort(), count: await c(a), countNeg: await c({ ...(a as object), negate: true }) };
    }
    return out;
  });

  scenario('access scope with thousands of ids: 6000 own ids and 6000 folders', async (db, { tenantId }) => {
    const ids = await seed(db, tenantId);
    const access = { ownAllowedIds: [...phantomIds(3000), ids.o1, ...phantomIds(3000, 1)], inheritFolderIds: [...Array.from({ length: 6000 }, (_, i) => `folder-ghost-${i}`), 'fb'], includeTopLevel: true };
    return {
      list: (await lst(db, { access })).sort(), negated: (await lst(db, { access: { ...access, negate: true } })).sort(), count: await db.countRagDocuments('km', 'proj-1', { access }),
      ids: (await db.listRagDocumentIds('km', { projectId: 'proj-1', access, limit: 20 })).map((id) => Object.keys(ids).find((k) => ids[k] === id)),
      byFolder: await db.countRagDocumentsByFolder('km', 'proj-1', { access }),
    };
  });

  scenario('documents per folder: top level counts under "", with and without an access scope, unscoped rows', async (db, { tenantId }) => {
    const ids = await seed(db, tenantId);
    const access = { ownAllowedIds: [ids.o1], inheritFolderIds: ['fb'], includeTopLevel: true };
    return {
      all: await db.countRagDocumentsByFolder('km', 'proj-1'), allWithUnscoped: await db.countRagDocumentsByFolder('km', 'proj-1', { withUnscoped: true }),
      scoped: await db.countRagDocumentsByFolder('km', 'proj-1', { access }), negated: await db.countRagDocumentsByFolder('km', 'proj-1', { access: { ...access, negate: true } }),
      empty: await db.countRagDocumentsByFolder('nobody', 'proj-1'),
    };
  });

  scenario('aclMode / aclManaged / folderId filters, alone and together, with counts', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const both = async (f: Parameters<DatabaseProvider['listRagDocuments']>[1]) => ({ list: (await lst(db, f)).sort(), count: await db.countRagDocuments('km', 'proj-1', f as never) });
    return {
      own: await both({ aclMode: 'own' }), inherit: await both({ aclMode: 'inherit' }), sync: await both({ aclManaged: 'sync' }), console: await both({ aclManaged: 'console' }),
      ownSync: await both({ aclMode: 'own', aclManaged: 'sync' }), inheritConsole: await both({ aclMode: 'inherit', aclManaged: 'console' }),
      folderFa: await both({ folderId: 'fa' }), top: await both({ folderId: null }), folderEmpty: await both({ folderId: '' }), folderStatus: await both({ folderId: 'fa', status: 'indexed' }),
      unscoped: await both({ withUnscoped: true }),
    };
  });
});

// ── Vector indexes and migrations ────────────────────────────────────────────

describeDifferential('Vector indexes', (scenario) => {
  const indexOf = (tenantId: string, key: string, over: Record<string, unknown> = {}) => ({
    tenantId, projectId: 'proj-1', providerKey: 'pgv', key, name: key, externalId: `ext-${key}`, dimension: 1536, metric: 'cosine' as const, createdBy: 'tester', ...over,
  });

  scenario('create / find by id, key, external id; project scoping; nested metadata', async (db, { tenantId }) => {
    const a = await db.createVectorIndex(indexOf(tenantId, 'idx-a', { metadata: { nested: { a: [1, 2] }, tr: 'İş' } }) as never);
    await db.createVectorIndex(indexOf(tenantId, 'idx-a', { projectId: 'proj-2', externalId: 'ext-other' }) as never);
    return {
      a, byId: (await db.findVectorIndexById(String(a._id)))?.key, byKey: (await db.findVectorIndexByKey('pgv', 'idx-a', 'proj-1'))?.externalId, byKeyP2: (await db.findVectorIndexByKey('pgv', 'idx-a', 'proj-2'))?.externalId, byKeyBare: (await db.findVectorIndexByKey('pgv', 'idx-a'))?.externalId ?? null,
      wrongProvider: await db.findVectorIndexByKey('other', 'idx-a', 'proj-1'), byExternal: (await db.findVectorIndexByExternalId('pgv', 'ext-idx-a', 'proj-1'))?.key, byExternalBare: await db.findVectorIndexByExternalId('pgv', 'ext-idx-a'),
    };
  });

  scenario('createVectorIndex with an initial storedBytes / storedVectors', async (db, { tenantId }) => {
    const created = await db.createVectorIndex(indexOf(tenantId, 'sized', { storedBytes: 12, storedVectors: 3 }) as never);
    return { created: [created.storedBytes ?? null, created.storedVectors ?? null], read: [(await db.findVectorIndexById(String(created._id)))?.storedBytes ?? null, await db.sumVectorIndexStoredBytes()] };
  }, { knownDiff: { sqlite: 'MongoDB ignores storedBytes/storedVectors given at creation (the meter starts empty); SQLite stores them' } });

  scenario('a duplicate (provider, key) in one project', async (db, { tenantId }) => {
    await db.createVectorIndex(indexOf(tenantId, 'dup') as never);
    return { same: await attempt(() => db.createVectorIndex(indexOf(tenantId, 'dup', { externalId: 'x2' }) as never)), otherProject: await attempt(() => db.createVectorIndex(indexOf(tenantId, 'dup', { projectId: 'proj-2' }) as never)), otherProvider: await attempt(() => db.createVectorIndex(indexOf(tenantId, 'dup', { providerKey: 'qd' }) as never)), count: (await db.listVectorIndexes()).length };
  });

  scenario('list: provider, project, search (case, Turkish, % _ \\) newest first', async (db, { tenantId }) => {
    for (const [key, name, extra] of [['a', 'Ürün Kataloğu', {}], ['b', 'ürün arşivi', { providerKey: 'qd' }], ['c', '100% index', { projectId: 'proj-2' }], ['d', 'under_score', {}], ['e', 'underXscore', {}], ['f', 'back\\slash', {}]] as Array<[string, string, Record<string, unknown>]>) {
      await db.createVectorIndex(indexOf(tenantId, key, { name, ...extra }) as never);
      await tick();
    }
    const l = async (f?: Parameters<DatabaseProvider['listVectorIndexes']>[0]) => (await db.listVectorIndexes(f)).map((i) => i.key);
    return { all: await l(), pgv: await l({ providerKey: 'pgv' }), p1: await l({ projectId: 'proj-1' }), searchAscii: await l({ search: 'INDEX' }), pct: await l({ search: '%' }), us: await l({ search: '_' }), byKey: await l({ search: 'idx' }) };
  });

  scenario('list search with regex metacharacters ( . \\ ) is literal text', async (db, { tenantId }) => {
    for (const [key, name] of [['a', 'v1.2 release'], ['b', 'v1x2 release'], ['c', 'f(x) plot'], ['d', 'back\\slash']]) { await db.createVectorIndex(indexOf(tenantId, key, { name }) as never); await tick(); }
    const s = async (search: string) => { try { return (await db.listVectorIndexes({ search })).map((i) => i.key).sort(); } catch { return 'threw'; } };
    return { dot: await s('1.2'), paren: await s('f(x'), bs: await s('\\'), star: await s('*'), bracket: await s('[') };
  });

  scenario('list search folds Turkish upper case (Ü ü, Ş ş)', async (db, { tenantId }) => {
    await db.createVectorIndex(indexOf(tenantId, 'a', { name: 'Ürün Kataloğu' }) as never);
    await db.createVectorIndex(indexOf(tenantId, 'b', { name: 'ÜRÜN' }) as never);
    return { lower: (await db.listVectorIndexes({ search: 'ürün' })).map((i) => i.key).sort(), upper: (await db.listVectorIndexes({ search: 'ÜRÜN' })).map((i) => i.key).sort() };
  }, { knownDiff: { sqlite: 'SQLite LIKE folds only ASCII case: ürün does not find ÜRÜN; MongoDB regex /i does' } });

  scenario('update: partial patch, missing id, delete once', async (db, { tenantId }) => {
    const a = await db.createVectorIndex(indexOf(tenantId, 'u', { metadata: { a: 1 } }) as never);
    const upd = await db.updateVectorIndex(String(a._id), { name: 'renamed', dimension: 3072, updatedBy: 'x' });
    return { upd, missing: await db.updateVectorIndex(phantomIds(1)[0], { name: 'z' }), del: [await db.deleteVectorIndex(String(a._id)), await db.deleteVectorIndex(String(a._id))] };
  }, { ignoreKeys: ['updatedAt', 'createdAt'] });

  scenario('update with undefined: MongoDB clears metadata (null), SQLite skips the key', async (db, { tenantId }) => {
    const a = await db.createVectorIndex(indexOf(tenantId, 'u2', { metadata: { a: 1 } }) as never);
    const upd = await db.updateVectorIndex(String(a._id), { metadata: undefined });
    return { metadata: upd?.metadata ?? null, read: (await db.findVectorIndexById(String(a._id)))?.metadata ?? null };
  }, { knownDiff: { postgres: 'accepted (hub C1): an undefined field in a patch leaves the stored value on PostgreSQL, as on SQLite; MongoDB $set stores null. Callers that mean to clear pass null', sqlite: 'undefined in an update patch is skipped by SQLite (old metadata survives); MongoDB $set stores null' } });

  scenario('storage meter: 20 concurrent adjusts, clamp at 0, missing id, totals as numbers', async (db, { tenantId }) => {
    const a = await db.createVectorIndex(indexOf(tenantId, 'm', { storedBytes: 100, storedVectors: 10 }) as never);
    const b = await db.createVectorIndex(indexOf(tenantId, 'n') as never);
    await Promise.all(Array.from({ length: 20 }, () => db.adjustVectorIndexStorage(String(a._id), 1000, 2)));
    const mid = await db.findVectorIndexById(String(a._id));
    const clamped = await db.adjustVectorIndexStorage(String(a._id), -1e9, -1e9);
    const fresh = await db.adjustVectorIndexStorage(String(b._id), 5_000_000_000, 1);
    return { mid: [mid?.storedBytes, mid?.storedVectors], clamped: [clamped?.storedBytes, clamped?.storedVectors], fresh: [fresh?.storedBytes, fresh?.storedVectors], missing: await db.adjustVectorIndexStorage(phantomIds(1)[0], 1, 1), sum: await db.sumVectorIndexStoredBytes(), types: typesOf({ s: await db.sumVectorIndexStoredBytes(), b: fresh?.storedBytes }) };
  });

  scenario('sumVectorIndexStoredBytes of an empty tenant is the number 0', async (db) => {
    const sum = await db.sumVectorIndexStoredBytes();
    return { sum, type: typeof sum };
  });

  scenario('query stats: daily buckets, totals, filter and hybrid counts, window edges, no rows', async (db, { tenantId }) => {
    const q = (iso: string, over: Record<string, unknown>) => db.createVectorQueryLog({ tenantId, projectId: 'proj-1', providerKey: 'pgv', indexKey: 'ix', topK: 5, matchCount: 3, latencyMs: 10, filterApplied: false, timestamp: new Date(iso), ...over } as never);
    await q('2026-04-01T00:00:00.000Z', { latencyMs: 10, avgScore: 0.8 });
    await q('2026-04-01T23:59:59.999Z', { latencyMs: 31, avgScore: 0.4, filterApplied: true });
    await q('2026-04-02T10:00:00.000Z', { latencyMs: 20, hybrid: true });
    await q('2026-04-04T10:00:00.000Z', { latencyMs: 55, avgScore: 0.9, filterApplied: true });
    await q('2026-04-10T10:00:00.000Z', { latencyMs: 99 });
    await q('2026-04-02T10:00:00.000Z', { indexKey: 'other', latencyMs: 1000 });
    const stats = (from: string, to: string, indexKey = 'ix') => db.aggregateVectorQueryStats({ indexKey, from: new Date(from), to: new Date(to) });
    return { wide: await stats('2026-04-01T00:00:00Z', '2026-04-30T00:00:00Z'), narrow: await stats('2026-04-02T00:00:00Z', '2026-04-05T00:00:00Z'), none: await stats('2027-01-01T00:00:00Z', '2027-01-02T00:00:00Z'), nobody: await stats('2026-04-01T00:00:00Z', '2026-04-30T00:00:00Z', 'nobody') };
  });
});

describeDifferential('Vector migrations', (scenario) => {
  const mig = (tenantId: string, key: string, over: Record<string, unknown> = {}) => ({
    tenantId, projectId: 'proj-1', key, name: key, sourceProviderKey: 'src', sourceIndexKey: 'si', sourceIndexName: 'Source', destinationProviderKey: 'dst', destinationIndexKey: 'di', destinationIndexName: 'Dest', status: 'pending' as const, attempt: 0, totalVectors: 0, migratedVectors: 0, failedVectors: 0, batchSize: 100, createdBy: 'tester', ...over,
  });
  const batch = (db: DatabaseProvider, tenantId: string, key: string, attempt: number, batchIndex: number, status: 'success' | 'failed' | 'skipped', iso: string, over: Record<string, unknown> = {}) =>
    at(iso, () => db.createVectorMigrationLog({ tenantId, projectId: 'proj-1', migrationKey: key, attempt, batchIndex, vectorIds: [`v${batchIndex}a`, `v${batchIndex}b`], status, migratedCount: status === 'success' ? 2 : 0, failedCount: status === 'failed' ? 2 : 0, ...over } as never));

  scenario('create / find / list by status(es) / project newest first; metadata checkpoint; undefined clears', async (db, { tenantId }) => {
    for (const [key, over] of [['a', {}], ['b', { status: 'queued' }], ['c', { status: 'running', projectId: 'proj-2' }], ['d', { status: 'failed' }]] as Array<[string, Record<string, unknown>]>) {
      await db.createVectorMigration(mig(tenantId, key, over) as never);
      await tick();
    }
    const upd = await db.updateVectorMigration('b', { status: 'running', startedAt: new Date('2026-01-01T00:00:00.000Z'), errorMessage: 'transient', migratedVectors: 10, totalVectors: 3_000_000_000, metadata: { progress: { cursor: 'c-1', batchIndex: 2 } } });
    const cleared = await db.updateVectorMigration('b', { errorMessage: undefined, startedAt: undefined });
    const l = async (f?: Parameters<DatabaseProvider['listVectorMigrations']>[0]) => (await db.listVectorMigrations(f)).map((m) => m.key);
    return { upd, cleared: { err: cleared?.errorMessage ?? null, started: cleared?.startedAt ?? null }, all: await l(), p1: await l({ projectId: 'proj-1' }), st: await l({ status: 'failed' }), sts: await l({ statuses: ['queued', 'running'] }), stsEmpty: await l({ statuses: [] }), missing: await db.updateVectorMigration('nope', { status: 'failed' }), del: [await db.deleteVectorMigration('a'), await db.deleteVectorMigration('a')] };
  }, { keepDates: true, ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('a duplicate migration key', async (db, { tenantId }) => {
    await db.createVectorMigration(mig(tenantId, 'dup') as never);
    return { second: await attempt(() => db.createVectorMigration(mig(tenantId, 'dup') as never)), count: (await db.listVectorMigrations()).length };
  }, { knownDiff: { postgres: 'accepted (hub Q2): PostgreSQL enforces this natural key with a conflict error; MongoDB stores the duplicate (the pre-migration duplicate scan reports them)', sqlite: 'a second migration with an existing key: MongoDB accepts it (two rows, no unique index on key), SQLite throws a unique violation' } });

  scenario('logs and per-run stats: attempts, statuses, paging, counts, most recent run first', async (db, { tenantId }) => {
    await db.createVectorMigration(mig(tenantId, 'm') as never);
    await batch(db, tenantId, 'm', 1, 0, 'success', '2026-05-01T10:00:00.000Z');
    await batch(db, tenantId, 'm', 1, 1, 'failed', '2026-05-01T10:01:00.000Z', { errorMessage: 'boom', durationMs: 12 });
    await batch(db, tenantId, 'm', 1, 2, 'skipped', '2026-05-01T10:02:00.000Z');
    await batch(db, tenantId, 'm', 2, 0, 'success', '2026-05-02T09:00:00.000Z', { durationMs: 7 });
    await batch(db, tenantId, 'm', 2, 1, 'success', '2026-05-02T09:05:00.000Z');
    await batch(db, tenantId, 'other', 1, 0, 'success', '2026-05-02T09:05:00.000Z');
    const logs = (o?: Parameters<DatabaseProvider['listVectorMigrationLogs']>[1]) => db.listVectorMigrationLogs('m', o);
    const brief = (rows: Array<{ attempt: number; batchIndex: number; status: string }>) => rows.map((r) => `${r.attempt}.${r.batchIndex}.${r.status}`);
    const runs = await db.listVectorMigrationRuns('m');
    return {
      all: brief(await logs()), a1: brief(await logs({ attempt: 1 })), page: brief(await logs({ limit: 2, offset: 1 })), full: (await logs({ attempt: 1 }))[1],
      counts: [await db.countVectorMigrationLogs('m'), await db.countVectorMigrationLogs('m', 'success'), await db.countVectorMigrationLogs('m', 'failed', 1), await db.countVectorMigrationLogs('m', undefined, 2), await db.countVectorMigrationLogs('nope')],
      runs, runTypes: typesOf(runs[0]), none: await db.listVectorMigrationRuns('nope'),
    };
  }, { keepDates: true, ignoreKeys: ['createdAt'] });
});

// ── Rerankers, web search, memory ────────────────────────────────────────────

describeDifferential('Rerankers', (scenario) => {
  const rr = (tenantId: string, key: string, over: Record<string, unknown> = {}) => ({ tenantId, projectId: 'proj-1', key, name: key, strategy: 'heuristic' as const, config: { topN: 5, heuristicWeights: { keyword: 0.5, recency: 0.2 } }, status: 'active' as const, createdBy: 'tester', ...over });

  scenario('create / find by id and key / list filters and search, newest first; nested config', async (db, { tenantId }) => {
    const specs: Array<[string, Record<string, unknown>]> = [['a', { name: 'Hızlı İş' }], ['b', { name: 'quick', status: 'disabled' }], ['c', { name: '100% rank', projectId: 'proj-2' }], ['d', { name: 'under_score' }], ['e', { name: 'underXscore' }]];
    const made = [];
    for (const [key, over] of specs) { made.push(await db.createReranker(rr(tenantId, key, over) as never)); await tick(); }
    const l = async (f?: Parameters<DatabaseProvider['listRerankers']>[0]) => (await db.listRerankers(f)).map((r) => r.key);
    return {
      a: lean(made[0]), byId: (await db.findRerankerById(String(made[0]._id)))?.key, byKey: (await db.findRerankerByKey('a', 'proj-1'))?.key, byKeyWrong: await db.findRerankerByKey('a', 'proj-2'), byKeyBare: (await db.findRerankerByKey('a'))?.key ?? null,
      all: await l(), p1: await l({ projectId: 'proj-1' }), active: await l({ status: 'active' }), disabled: await l({ status: 'disabled' }), pct: await l({ search: '%' }), us: await l({ search: '_' }), quick: await l({ search: 'QUICK' }), byKeySearch: await l({ search: 'c' }),
    };
  });

  scenario('update: partial, undefined clears, usage stats numbers; delete once', async (db, { tenantId }) => {
    const r = await db.createReranker(rr(tenantId, 'u', { description: 'd', totalRuns: 2, avgLatencyMs: 10.5, lastUsedAt: new Date('2026-01-01T00:00:00.000Z') }) as never);
    const upd = await db.updateReranker(String(r._id), { name: 'u2', description: undefined, totalRuns: 3, avgLatencyMs: 11.25, config: { topN: 9 } });
    return { upd: lean(upd), missing: await db.updateReranker(phantomIds(1)[0], { name: 'z' }), del: [await db.deleteReranker(String(r._id)), await db.deleteReranker(String(r._id))], dup: await attempt(() => db.createReranker(rr(tenantId, 'u') as never)) };
  }, { keepDates: true, ignoreKeys: ['createdAt', 'updatedAt'], knownDiff: { postgres: 'accepted (hub C1): an undefined field in a patch leaves the stored value on PostgreSQL, as on SQLite; MongoDB $set stores null. Callers that mean to clear pass null', sqlite: 'undefined in an update patch: MongoDB stores null (key present), SQLite skips/clears it; the duplicate-key behaviour is part of the answer too' } });

  scenario('run logs: newest first, window, skip/limit, project scope (empty = tenant-wide rows)', async (db, { tenantId }) => {
    const log = (iso: string, over: Record<string, unknown> = {}) => at(iso, () => db.createRerankerRunLog({ tenantId, projectId: 'proj-1', rerankerKey: 'r', strategy: 'heuristic', query: 'q', inputCount: 10, outputCount: 5, latencyMs: 12, status: 'success', ...over } as never));
    await log('2026-04-01T10:00:00.000Z', { query: 'one' });
    await log('2026-04-02T10:00:00.000Z', { query: 'two', status: 'error', errorMessage: 'bad', source: 'rag', ragModuleKey: 'km', metadata: { x: [1] } });
    await log('2026-04-03T10:00:00.000Z', { query: 'three', projectId: 'proj-2' });
    await log('2026-04-04T10:00:00.000Z', { query: 'four', projectId: undefined });
    await log('2026-04-05T10:00:00.000Z', { query: 'other', rerankerKey: 'x' });
    const q = async (o?: Parameters<DatabaseProvider['listRerankerRunLogs']>[1]) => (await db.listRerankerRunLogs('r', o)).map((l) => l.query);
    return { all: await q(), p1: await q({ projectId: 'proj-1' }), p2: await q({ projectId: 'proj-2' }), tenantWide: await q({ projectId: '' }), window: await q({ from: new Date('2026-04-02T00:00:00Z'), to: new Date('2026-04-03T10:00:00Z') }), page: await q({ skip: 1, limit: 2 }), row: (await db.listRerankerRunLogs('r', { limit: 4 }))[2] };
  }, { strictNull: true });
});

describeDifferential('Web search instances', (scenario) => {
  const ws = (tenantId: string, key: string, over: Record<string, unknown> = {}) => ({ tenantId, projectId: 'proj-1', key, name: key, providerKey: 'serp', status: 'active' as const, settings: { region: 'tr', nested: { a: [1, { b: 2 }] } }, createdBy: 'tester', ...over });

  scenario('create / find by key (tenant wide) / list by provider; project null vs string; nested settings', async (db, { tenantId }) => {
    const a = await db.createWebSearchInstance(ws(tenantId, 'a') as never);
    await tick();
    await db.createWebSearchInstance(ws(tenantId, 'b', { providerKey: 'bing', projectId: null, platform: true }) as never);
    await tick();
    await db.createWebSearchInstance(ws(tenantId, 'c', { projectId: undefined }) as never);
    const l = async (f?: { providerKey?: string }) => (await db.listWebSearchInstances(tenantId, f)).map((i) => i.key);
    return { a: lean(a), byKey: (await db.findWebSearchInstanceByKey(tenantId, 'b'))?.key, platform: (await db.findWebSearchInstanceByKey(tenantId, 'b'))?.platform, projectOfB: (await db.findWebSearchInstanceByKey(tenantId, 'b'))?.projectId ?? 'nullish', missing: await db.findWebSearchInstanceByKey(tenantId, 'nope'), otherTenant: await db.findWebSearchInstanceByKey('someone-else', 'a'), all: await l(), serp: await l({ providerKey: 'serp' }), bing: await l({ providerKey: 'bing' }), otherTenantList: await db.listWebSearchInstances('someone-else') };
  });

  scenario('update: partial patch; delete once', async (db, { tenantId }) => {
    const a = await db.createWebSearchInstance(ws(tenantId, 'u', { description: 'd' }) as never);
    const upd = await db.updateWebSearchInstance(String(a._id), { name: 'u2', status: 'disabled', settings: { only: true }, updatedBy: 'x' });
    return { upd: lean(upd), missing: await db.updateWebSearchInstance(phantomIds(1)[0], { name: 'z' }), del: [await db.deleteWebSearchInstance(String(a._id)), await db.deleteWebSearchInstance(String(a._id))] };
  }, { ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('a duplicate web search instance key', async (db, { tenantId }) => {
    await db.createWebSearchInstance(ws(tenantId, 'd1') as never);
    return { second: await attempt(() => db.createWebSearchInstance(ws(tenantId, 'd1') as never)), count: (await db.listWebSearchInstances(tenantId)).length };
  }, { knownDiff: { postgres: 'accepted (hub Q2): PostgreSQL enforces this natural key with a conflict error; MongoDB stores the duplicate (the pre-migration duplicate scan reports them)', sqlite: 'a second instance with an existing key: MongoDB accepts it (two rows), SQLite throws a unique violation' } });

  scenario('run logs: results array, window, paging, newest first', async (db, { tenantId }) => {
    const log = (iso: string, over: Record<string, unknown> = {}) => at(iso, () => db.createWebSearchRunLog({ tenantId, projectId: 'proj-1', searchKey: 's', driver: 'serp', query: 'q', resultCount: 2, latencyMs: 40, status: 'success', ...over } as never));
    await log('2026-04-01T10:00:00.000Z', { query: 'one', answer: 'yes', results: [{ title: 'T', url: 'https://x', snippet: 's', position: 1 }, { title: 'U', url: 'https://y', snippet: 'İş', position: 2 }] });
    await log('2026-04-02T10:00:00.000Z', { query: 'two', status: 'error', errorMessage: 'bad' });
    await log('2026-04-03T10:00:00.000Z', { query: 'three', searchKey: 'other' });
    await log('2026-04-04T10:00:00.000Z', { query: 'four' });
    const q = async (o?: Parameters<DatabaseProvider['listWebSearchRunLogs']>[1]) => (await db.listWebSearchRunLogs('s', o)).map((l) => l.query);
    return { all: await q(), window: await q({ from: new Date('2026-04-02T00:00:00Z'), to: new Date('2026-04-03T00:00:00Z') }), page: await q({ skip: 1, limit: 1 }), first: lean((await db.listWebSearchRunLogs('s', { limit: 3 }))[2]) };
  });
});

describeDifferential('Memory stores and items', (scenario) => {
  const store = (tenantId: string, key: string, over: Record<string, unknown> = {}) => ({ tenantId, projectId: 'proj-1', key, name: key, vectorProviderKey: 'v', vectorIndexKey: 'ix', embeddingModelKey: 'emb', config: { embeddingDimension: 8, metric: 'cosine' as const, defaultScope: 'user' as const, deduplication: true, autoSummarize: false, ttlDays: 30 }, status: 'active' as const, memoryCount: 0, createdBy: 'tester', ...over });
  const item = (tenantId: string, content: string, over: Record<string, unknown> = {}) => ({ tenantId, projectId: 'proj-1', storeKey: 'mem', content, contentHash: `h-${content}`, scope: 'user' as const, scopeId: 'u1', metadata: {}, tags: [] as string[], importance: 0.5, accessCount: 0, embeddingVersion: 'e1', vectorId: `vec-${content}`, status: 'active' as const, ...over });
  const seedItems = async (db: DatabaseProvider, tenantId: string) => {
    const specs: Array<[string, Record<string, unknown>]> = [
      ['alpha', { tags: ['work', 'urgent'], importance: 0.9 }], ['Beta İş', { tags: ['work'], scope: 'agent', scopeId: 'a1' }], ['100% gamma', { tags: ['home'], status: 'archived' }], ['under_score', { scopeId: 'u2', expiresAt: new Date('2026-01-01T00:00:00.000Z') }],
      ['underXscore', { scope: 'global', scopeId: undefined, expiresAt: new Date('2027-01-01T00:00:00.000Z') }], ['back\\slash', { projectId: 'proj-2' }], ['delta', { storeKey: 'other', vectorId: 'vec-other' }], ['epsilon', { metadata: { nested: { a: [1, 2] }, tr: 'İşıŞ' }, summary: 'sum', source: 'chat' }],
    ];
    const ids: string[] = [];
    for (const [content, over] of specs) { ids.push(String((await db.createMemoryItem(item(tenantId, content, over) as never))._id)); await tick(); }
    return ids;
  };

  scenario('stores: create / find / list filters and search / update / delete', async (db, { tenantId }) => {
    const specs: Array<[string, Record<string, unknown>]> = [['mem-a', { name: 'Notlar İş' }], ['mem-b', { name: 'plain', status: 'inactive' }], ['mem-c', { name: '100% store', projectId: 'proj-2' }]];
    const made = [];
    for (const [key, over] of specs) { made.push(await db.createMemoryStore(store(tenantId, key, over) as never)); await tick(); }
    const upd = await db.updateMemoryStore(String(made[0]._id), { description: 'now', memoryCount: 7, lastActivityAt: new Date('2026-02-02T02:02:02.002Z'), config: { embeddingDimension: 16, metric: 'euclidean', defaultScope: 'global', deduplication: false, autoSummarize: true } });
    const l = async (f?: Parameters<DatabaseProvider['listMemoryStores']>[0]) => (await db.listMemoryStores(f)).map((s) => s.key);
    return { a: lean(made[0]), upd: lean(upd), byId: (await db.findMemoryStoreById(String(made[0]._id)))?.key, byKey: (await db.findMemoryStoreByKey('mem-a', 'proj-1'))?.key, byKeyWrong: await db.findMemoryStoreByKey('mem-a', 'proj-2'), all: await l(), p1: await l({ projectId: 'proj-1' }), st: await l({ status: 'inactive' }), search: await l({ search: 'PLAIN' }), pct: await l({ search: '%' }), del: [await db.deleteMemoryStore(String(made[1]._id)), await db.deleteMemoryStore(String(made[1]._id))], dup: await attempt(() => db.createMemoryStore(store(tenantId, 'mem-a') as never)), missing: await db.updateMemoryStore(phantomIds(1)[0], { name: 'z' }) };
  }, { keepDates: true, ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('items: list filters (project, scope, scopeId, tags, status, search, expiry) with totals and paging', async (db, { tenantId }) => {
    await seedItems(db, tenantId);
    const l = async (f?: Parameters<DatabaseProvider['listMemoryItems']>[1]) => { const r = await db.listMemoryItems('mem', f); return { items: r.items.map((i) => i.content), total: r.total, type: typeof r.total }; };
    return {
      all: await l(), p1: await l({ projectId: 'proj-1' }), p2: await l({ projectId: 'proj-2' }), user: await l({ scope: 'user' }), agent: await l({ scope: 'agent', scopeId: 'a1' }), scopeId: await l({ scopeId: 'u2' }),
      tagWork: await l({ tags: ['work'] }), tagBoth: await l({ tags: ['work', 'urgent'] }), tagNone: await l({ tags: ['nope'] }), tagEmpty: await l({ tags: [] }), archived: await l({ status: 'archived' }),
      search: await l({ search: 'BETA' }), searchTr: await l({ search: 'İş' }), pct: await l({ search: '%' }), us: await l({ search: '_' }), bs: await l({ search: '\\' }),
      notExpired: await l({ notExpiredAt: new Date('2026-06-01T00:00:00Z') }), edge: await l({ notExpiredAt: new Date('2026-01-01T00:00:00Z') }),
      page: await l({ limit: 2, skip: 1 }), pageTotal: await l({ limit: 1, skip: 100 }),
    };
  });

  scenario('listMemoryItems with limit 0: the total only, or every row', async (db, { tenantId }) => {
    await seedItems(db, tenantId);
    const r = await db.listMemoryItems('mem', { limit: 0 });
    return { items: r.items.length, total: r.total };
  });

  scenario('item fields round-trip (nested metadata, tags, dates to the ms, numbers); update; delete', async (db, { tenantId }) => {
    const ids = await seedItems(db, tenantId);
    const found = await db.findMemoryItemById(ids[7]);
    const upd = await db.updateMemoryItem(ids[7], { importance: 0.25, tags: ['x'], summary: undefined, status: 'archived', expiresAt: new Date('2026-09-09T09:09:09.009Z'), lastAccessedAt: new Date('2026-09-10T10:10:10.010Z') });
    return { found: lean(found), upd: lean(upd), missing: await db.updateMemoryItem(phantomIds(1)[0], { importance: 1 }), del: [await db.deleteMemoryItem(ids[0]), await db.deleteMemoryItem(ids[0])], byId: await db.findMemoryItemById(ids[0]) };
  }, { keepDates: true, ignoreKeys: ['createdAt', 'updatedAt'], knownDiff: { postgres: 'accepted (hub C1): summary: undefined leaves the stored summary on PostgreSQL, as on SQLite; MongoDB $set stores null. Also: updateMemoryItem ignores lastAccessedAt on PostgreSQL and SQLite (only the access path sets it; no caller passes it)', sqlite: 'summary: undefined in an update patch is stored as null on MongoDB (key present) and skipped on SQLite (the old summary survives)' } });

  scenario('item lookups: by hash (project aware), by vector ids (6000), counts', async (db, { tenantId }) => {
    await seedItems(db, tenantId);
    const vecs = [...Array.from({ length: 3000 }, (_, i) => `ghost-${i}`), 'vec-alpha', 'vec-epsilon', ...Array.from({ length: 3000 }, (_, i) => `phantom-${i}`)];
    return {
      hash: (await db.findMemoryItemByHash('mem', 'h-alpha'))?.content, hashP1: (await db.findMemoryItemByHash('mem', 'h-alpha', 'proj-1'))?.content, hashWrongProject: await db.findMemoryItemByHash('mem', 'h-alpha', 'proj-2'), hashOtherStore: await db.findMemoryItemByHash('other', 'h-alpha'),
      vectors: (await db.findMemoryItemsByVectorIds('mem', vecs)).map((i) => i.content).sort(), vectorsP2: (await db.findMemoryItemsByVectorIds('mem', ['vec-alpha'], 'proj-2')).length, vectorsEmpty: await db.findMemoryItemsByVectorIds('mem', []),
      count: await db.countMemoryItems('mem'), countP1: await db.countMemoryItems('mem', 'proj-1'), countP2: await db.countMemoryItems('mem', 'proj-2'), countType: typeof (await db.countMemoryItems('mem')),
    };
  });

  scenario('bulk delete by scope / scopeId / tags / before, project aware; counts', async (db, { tenantId }) => {
    await seedItems(db, tenantId);
    const left = async () => (await db.listMemoryItems('mem')).items.map((i) => i.content).sort();
    const out: Record<string, unknown> = {};
    out.tags = await db.deleteMemoryItems('mem', { projectId: 'proj-1', tags: ['home'] });
    out.scope = await db.deleteMemoryItems('mem', { projectId: 'proj-1', scope: 'agent', scopeId: 'a1' });
    out.p2 = await db.deleteMemoryItems('mem', { projectId: 'proj-2' });
    out.before = await db.deleteMemoryItems('mem', { before: new Date(Date.now() + 60_000), scopeId: 'u2' });
    out.left = await left();
    out.rest = await db.deleteMemoryItems('mem');
    out.type = typeof out.rest;
    out.other = (await db.listMemoryItems('other')).total;
    return out;
  });

  scenario('access counter: 20 concurrent increments, lastAccessedAt set, missing id is a no-op', async (db, { tenantId }) => {
    const ids = await seedItems(db, tenantId);
    await Promise.all(Array.from({ length: 20 }, () => db.incrementMemoryAccess(ids[0])));
    const found = await db.findMemoryItemById(ids[0]);
    return { accessCount: found?.accessCount, type: typeof found?.accessCount, touched: found?.lastAccessedAt instanceof Date, missing: await attempt(() => db.incrementMemoryAccess(phantomIds(1)[0])) };
  });
});

// ── Invariants that are not comparisons ──────────────────────────────────────

describeForEachProvider('RAG paging over tied timestamps', (getDb) => {
  it('document pages hold every row exactly once', async () => {
    const db = getDb();
    const slug = `ragties-${Math.random().toString(36).slice(2, 8)}`;
    const tenant = await db.createTenant({ companyName: 'Ties', slug, dbName: `tenant_${slug.replace(/-/g, '_')}`, licenseType: 'FREE', ownerId: 'o' });
    await db.switchToTenant(tenant.dbName);
    const tenantId = String(tenant._id);
    await Promise.all(Array.from({ length: 40 }, (_, i) => db.createRagDocument(docOf(tenantId, `d-${i}`))));
    const seen: string[] = [];
    for (let offset = 0; offset < 40; offset += 7) seen.push(...(await db.listRagDocuments('km', { projectId: 'proj-1', limit: 7, offset })).map((d) => d.fileName));
    expect(seen).toHaveLength(40);
    expect(new Set(seen).size).toBe(40);
  });

  it('query log pages hold every row exactly once', async () => {
    const db = getDb();
    const slug = `ragqties-${Math.random().toString(36).slice(2, 8)}`;
    const tenant = await db.createTenant({ companyName: 'Ties', slug, dbName: `tenant_${slug.replace(/-/g, '_')}`, licenseType: 'FREE', ownerId: 'o' });
    await db.switchToTenant(tenant.dbName);
    const tenantId = String(tenant._id);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-04-01T00:00:00.000Z'));
    await Promise.all(Array.from({ length: 30 }, (_, i) => db.createRagQueryLog({ tenantId, ragModuleKey: 'km', query: `q-${i}`, topK: 5, matchCount: 1 })));
    vi.useRealTimers();
    const seen: string[] = [];
    for (let skip = 0; skip < 30; skip += 7) seen.push(...(await db.listRagQueryLogs('km', { skip, limit: 7 })).map((l) => l.query));
    expect(seen).toHaveLength(30);
    expect(new Set(seen).size).toBe(30);
  });
});
