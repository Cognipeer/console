/**
 * Differential suite of files, crawler, OCR, batch and browser stores (community core): file objects and buckets,
 * crawlers / crawl jobs / crawl results, OCR jobs and items, batch jobs and items, browser sessions / events / flows /
 * runs. MongoDB is the reference (see differential.helper.ts).
 *
 * Rows listed newest-first or oldest-first are created a few ms apart: MongoDB sorts by a timestamp alone (no
 * tie-breaker), so comparisons must not depend on ties.
 */

import { afterEach, expect, it, vi } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import type { IFileRecord } from '@/lib/database/provider/types';
import { describeForEachProvider, parityKindOf } from './db-parity.helper';
import { describeDifferential } from './differential.helper';
import { toSessionFileView } from '@/lib/services/agents/sessionFiles';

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

const EMPTY_KEYS = new Set(['metadata', 'inputs', 'outputs', 'captures', 'markdownOptions', 'features', 'downloadableMimes']);
const ZERO_KEYS = new Set(['eventCount', 'costLlm', 'costOcr', 'costTotal', 'usageInputTokens', 'usageOutputTokens', 'usageTotalTokens', 'usagePages', 'usageOcrTokens', 'usageLlmTokens']);

/**
 * Drops what SQLite fills in and MongoDB leaves out: empty `metadata` / `inputs` / `outputs` / `captures` /
 * `markdownOptions` objects, empty `features` / `downloadableMimes` lists, zero OCR counters and a zero `eventCount`
 * (the "defaults of omitted fields" scenario asserts that on its own).
 */
function lean(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(lean);
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (EMPTY_KEYS.has(k) && v && typeof v === 'object' && (Array.isArray(v) ? v.length === 0 : Object.keys(v).length === 0)) continue;
    if (ZERO_KEYS.has(k) && v === 0) continue;
    out[k] = lean(v);
  }
  return out;
}

const phantomIds = (n: number, seed = 0) =>
  Array.from({ length: n }, (_, i) => (i + 1 + seed * 100_000).toString(16).padStart(24, 'b'));

// ── File records ─────────────────────────────────────────────────────────────

type FileInput = Omit<IFileRecord, '_id' | 'createdAt' | 'updatedAt'>;
const fileOf = (tenantId: string, key: string, over: Partial<FileInput> = {}): FileInput => ({
  tenantId, projectId: 'proj-1', providerKey: 'disk', bucketKey: 'docs', key, name: key.split('/').pop()!, size: 10, contentType: 'text/plain', markdownStatus: 'skipped', createdBy: 'u1', ...over,
});
const putFiles = async (db: DatabaseProvider, tenantId: string, specs: Array<string | [string, Partial<FileInput>]>) => {
  const ids: string[] = [];
  for (const spec of specs) {
    const [key, over] = typeof spec === 'string' ? [spec, {}] : spec;
    ids.push(String((await db.createFileRecord(fileOf(tenantId, key, over)))._id));
    await tick();
  }
  return ids;
};
const keysOf = (rows: Array<{ key: string }>) => rows.map((r) => r.key);
/** Keys sorted: listFileRecords is ordered by `_id` on MongoDB (insertion order) and by a random uuid on SQLite. */
const ks = (rows: Array<{ key: string }>) => keysOf(rows).sort();

describeDifferential('File records: listing', (scenario) => {
  // A writer passes expiresAt as undefined (a file that is kept); MongoDB stores that as null.
  scenario('a session file written without an expiry shows none in its view', async (db, { tenantId }) => {
    const [id] = await putFiles(db, tenantId, [['kept.txt', { purpose: 'conversation', conversationId: 'c1', expiresAt: undefined, uploadedBy: undefined } as never]]);
    const record = await db.findFileRecordById(id);
    return { view: record ? toSessionFileView(record) : null };
  }, { strictNull: true, ignoreKeys: ['createdAt'] });

  const list = (db: DatabaseProvider, f: Partial<Parameters<DatabaseProvider['listFileRecords']>[0]> = {}) =>
    db.listFileRecords({ providerKey: 'disk', bucketKey: 'docs', projectId: 'proj-1', ...f });

  scenario('listFileRecords: bucket / provider / project isolation, limit with a cursor walks every row once', async (db, { tenantId }) => {
    await putFiles(db, tenantId, ['b.txt', 'a.txt', 'dir/c.txt', 'dir/sub/d.txt', ['e.txt', { bucketKey: 'other' }], ['f.txt', { providerKey: 'other' }], ['g.txt', { projectId: 'proj-2' }]]);
    const page = await list(db, { limit: 2 });
    const walked: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i += 1) {
      const p = await list(db, { limit: 2, cursor });
      walked.push(...keysOf(p.items));
      cursor = p.nextCursor;
      if (!cursor) break;
    }
    return { all: ks((await list(db)).items), firstPageSize: page.items.length, hasCursor: Boolean(page.nextCursor), walked: walked.sort(), noProject: ks((await db.listFileRecords({ providerKey: 'disk', bucketKey: 'docs' })).items) };
  });

  scenario('listFileRecords order is insertion order (MongoDB sorts by _id)', async (db, { tenantId }) => {
    await putFiles(db, tenantId, Array.from({ length: 12 }, (_, i) => `f-${String(i).padStart(2, '0')}.txt`).reverse());
    return keysOf((await list(db)).items);
  }, { knownDiff: { sqlite: 'listFileRecords is ordered by id on both providers, but SQLite ids are random uuids: the order is arbitrary, MongoDB ObjectIds give insertion order' } });

  scenario('prefix filter is literal, deep, case sensitive; % _ \\ in a prefix match nothing special', async (db, { tenantId }) => {
    await putFiles(db, tenantId, ['dir/a.txt', 'dir/sub/b.txt', 'dir2/c.txt', 'Dir/d.txt', '100%/e.txt', '100x/f.txt', 'a_b/g.txt', 'aXb/h.txt', 'back\\slash/i.txt', 'İş/j.txt', 'iş/k.txt']);
    const p = async (prefix: string) => ks((await list(db, { prefix })).items);
    return { dir: await p('dir/'), dirBare: await p('dir'), upper: await p('Dir/'), pct: await p('100%'), pctWild: await p('100_'), us: await p('a_b'), usWild: await p('a%'), bs: await p('back\\'), tr: await p('İş/'), trLower: await p('iş/'), empty: await p('') };
  });

  scenario('search is by name or key, case-insensitive; % _ \\ literal', async (db, { tenantId }) => {
    await putFiles(db, tenantId, ['Report Q1.pdf', 'report q2.PDF', 'REPORT-final.docx', '100% done.txt', '100 done.txt', 'a_b.txt', 'aXb.txt', 'back\\slash.txt', 'folder/Hidden Report.txt']);
    const s = async (search: string) => ks((await list(db, { search })).items);
    return { report: await s('report'), upper: await s('REPORT'), pct: await s('%'), pct100: await s('100%'), us: await s('_'), usWord: await s('a_b'), bs: await s('\\'), folder: await s('folder'), none: await s('zzz') };
  });

  scenario('search folds Turkish letters (İ ı Ş ş Ü ü)', async (db, { tenantId }) => {
    await putFiles(db, tenantId, ['Şirket Raporu.pdf', 'ŞİRKET RAPORU.pdf', 'üç.txt', 'ÜÇ.txt', 'ışık.txt', 'IŞIK.txt']);
    const s = async (search: string) => keysOf((await list(db, { search })).items).sort();
    return { sirket: await s('şirket'), upperSirket: await s('ŞİRKET'), uc: await s('üç'), upperUc: await s('ÜÇ'), dotless: await s('ışık') };
  });

  scenario('type filter: content type first, the name extension as fallback for a missing or generic type', async (db, { tenantId }) => {
    await putFiles(db, tenantId, [
      ['a.pdf', { contentType: 'application/pdf' }], ['b.bin', { contentType: 'application/pdf' }], ['c.pdf', { contentType: undefined }], ['d.pdf', { contentType: 'application/octet-stream' }], ['e.PDF', { contentType: '' }],
      ['f.png', { contentType: 'image/png' }], ['g.jpg', { contentType: 'application/octet-stream' }], ['h.txt', { contentType: 'text/plain; charset=utf-8' }], ['i.md', { contentType: undefined }], ['j.json', { contentType: 'application/json' }],
      ['k.docx', { contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }], ['l.xlsx', { contentType: undefined }], ['m.zip', { contentType: 'application/zip' }], ['n.pdf', { contentType: 'image/png' }], ['o', { contentType: undefined }], ['p.TXT', { contentType: 'TEXT/PLAIN' }],
    ]);
    const t = async (type: 'pdf' | 'image' | 'text' | 'office' | 'other') => ks((await list(db, { type })).items);
    return { pdf: await t('pdf'), image: await t('image'), text: await t('text'), office: await t('office'), other: await t('other'), typeAndSearch: ks((await list(db, { type: 'pdf', search: 'a' })).items) };
  });

  scenario('purpose filter and session files: conversation files are listed apart from the rest', async (db, { tenantId }) => {
    await putFiles(db, tenantId, ['a.txt', ['agent-sessions/bot/s1/x.txt', { purpose: 'conversation', conversationId: 's1', agentKey: 'bot' }], ['agent-sessions/bot/s2/y.txt', { purpose: 'conversation', conversationId: 's2' }], 'agent-sessions/notes.txt']);
    return { conversation: ks((await list(db, { purpose: 'conversation' })).items), other: ks((await list(db, { purpose: 'other' })).items), all: ks((await list(db)).items) };
  });

  scenario('listFileEntries: folders and files with a delimiter, paging by cursor, purpose', async (db, { tenantId }) => {
    await putFiles(db, tenantId, ['readme.txt', 'zeta.txt', 'invoices/2024/jan.pdf', 'invoices/2025/feb.pdf', 'invoices/total.pdf', 'agent-sessions/bot/s1/a.txt', ['agent-sessions/bot/s2/b.txt', { purpose: 'conversation', conversationId: 's2' }], 'Ünlü/x.txt', 'ünlü/y.txt', 'a b/c.txt', 'a-b/c.txt']);
    const e = (prefix: string, extra: Record<string, unknown> = {}) => db.listFileEntries({ providerKey: 'disk', bucketKey: 'docs', projectId: 'proj-1', prefix, ...extra } as never);
    const walked: Array<{ folders: string[]; items: string[] }> = [];
    let cursor: string | undefined;
    for (let i = 0; i < 12; i += 1) {
      const p = await e('', { limit: 2, cursor });
      walked.push({ folders: p.folders, items: keysOf(p.items) });
      cursor = p.nextCursor;
      if (!cursor) break;
    }
    const brief = async (prefix: string, extra: Record<string, unknown> = {}) => { const p = await e(prefix, extra); return { folders: p.folders, items: keysOf(p.items), more: Boolean(p.nextCursor) }; };
    return { root: await brief(''), invoices: await brief('invoices/'), invoicesNoSlash: await brief('invoices'), deep: await brief('invoices/2024/'), sessions: await brief('agent-sessions/bot/s2/'), conv: await brief('agent-sessions/bot/s2/', { purpose: 'conversation' }), other: await brief('agent-sessions/bot/s2/', { purpose: 'other' }), walked, nothing: await brief('nope/') };
  });

  scenario('listFileRecordsByKeys: key and markdownKey fields, 6000 keys, empty list', async (db, { tenantId }) => {
    await putFiles(db, tenantId, [['a.pdf', { markdownKey: 'a.md', markdownStatus: 'succeeded' }], ['b.pdf', { markdownKey: 'b.md' }], 'c.txt', ['d.txt', { projectId: 'proj-2' }]]);
    const many = [...Array.from({ length: 3000 }, (_, i) => `ghost-${i}`), 'a.pdf', 'c.txt', ...Array.from({ length: 3000 }, (_, i) => `phantom-${i}`), 'd.txt'];
    const by = async (keys: string[], field?: 'key' | 'markdownKey') => keysOf(await db.listFileRecordsByKeys({ providerKey: 'disk', bucketKey: 'docs', projectId: 'proj-1', keys, field })).sort();
    return { many: await by(many), md: await by(['a.md', 'b.md', 'zzz.md'], 'markdownKey'), mdMany: await by([...Array.from({ length: 6000 }, (_, i) => `x${i}.md`), 'b.md'], 'markdownKey'), empty: await by([]), keyFieldOnMd: await by(['a.md']) };
  });
});

describeDifferential('File records: single-row reads and writes', (scenario) => {
  scenario('create / find by id and by key round-trip: dates, big size, nested metadata, markdown extraction', async (db, { tenantId }) => {
    const expiresAt = new Date('2026-07-08T09:10:11.123Z');
    const created = await db.createFileRecord(fileOf(tenantId, 'dir/big.bin', {
      size: 9_007_199_254_740_000, checksum: 'abc', etag: '"e"', expiresAt, uploadedBy: 'u9', origin: 'import', markdownStatus: 'succeeded', markdownKey: 'dir/big.md', markdownSize: 55, markdownContentType: 'text/markdown',
      metadata: { tags: ['a', 'b'], nested: { deep: [1, { x: null }], flag: false }, tr: 'İıŞşÜü', long: 'x'.repeat(5000) },
      markdownExtraction: { method: 'ocr', pages: 3 } as never,
    }));
    const byId = await db.findFileRecordById(String(created._id));
    const byKey = await db.findFileRecordByKey('disk', 'docs', 'dir/big.bin', 'proj-1');
    return { byId: lean(byId), same: JSON.stringify(byId) === JSON.stringify(byKey), wrongProject: await db.findFileRecordByKey('disk', 'docs', 'dir/big.bin', 'proj-2'), noProject: (await db.findFileRecordByKey('disk', 'docs', 'dir/big.bin'))?.key ?? null, sizeType: typeof byId?.size, expires: byId?.expiresAt?.toISOString() };
  }, { keepDates: true, ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('a duplicate (provider, bucket, key)', async (db, { tenantId }) => {
    await db.createFileRecord(fileOf(tenantId, 'dup.txt'));
    return { same: await attempt(() => db.createFileRecord(fileOf(tenantId, 'dup.txt'))), otherProject: await attempt(() => db.createFileRecord(fileOf(tenantId, 'dup.txt', { projectId: 'proj-2' }))), otherBucket: await attempt(() => db.createFileRecord(fileOf(tenantId, 'dup.txt', { bucketKey: 'x' }))) };
  });

  scenario('updateFileRecord: partial patch, null clears a clearable field, missing id answers null', async (db, { tenantId }) => {
    const [id] = await putFiles(db, tenantId, [['u.txt', { markdownStatus: 'failed', markdownError: 'boom', markdownKey: 'u.md', markdownSize: 4, expiresAt: new Date('2026-01-01T00:00:00.000Z'), metadata: { a: 1 } }]]);
    const updated = await db.updateFileRecord(id, { markdownStatus: 'succeeded', markdownError: null, expiresAt: null, size: 77, name: 'renamed.txt' } as never);
    const found = await db.findFileRecordById(id);
    return { updated: lean(updated), same: JSON.stringify(found) === JSON.stringify(updated), missing: await db.updateFileRecord(phantomIds(1)[0], { size: 1 }) };
  }, { keepDates: true, ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('updateFileRecord with undefined: MongoDB stores null, SQLite skips the key', async (db, { tenantId }) => {
    const [id] = await putFiles(db, tenantId, [['u2.txt', { contentType: 'text/plain', metadata: { a: 1 } }]]);
    await db.updateFileRecord(id, { contentType: undefined, metadata: undefined } as never);
    const found = await db.findFileRecordById(id);
    return { contentType: found?.contentType ?? null, metadata: found?.metadata ?? null };
  }, { knownDiff: { postgres: 'accepted (hub C1): an undefined field in a patch leaves the stored value on PostgreSQL, as on SQLite; MongoDB $set stores null. Callers that mean to clear pass null', sqlite: 'undefined in a patch: MongoDB $set stores null (field cleared), SQLite skips the key (old contentType/metadata survive)' } });

  scenario('deleteFileRecord answers true once; counts and byte sums follow', async (db, { tenantId }) => {
    const ids = await putFiles(db, tenantId, [['a', { size: 5 }], ['b', { size: 7 }], ['c', { size: 11, projectId: 'proj-2' }]]);
    const before = [await db.countFileRecords(), await db.countFileRecords({ projectId: 'proj-1' }), await db.sumFileRecordBytes(), await db.sumFileRecordBytes({ projectId: 'proj-1' })];
    const del = [await db.deleteFileRecord(ids[0]), await db.deleteFileRecord(ids[0])];
    return { before, del, after: [await db.countFileRecords({ projectId: 'proj-1' }), await db.sumFileRecordBytes({ projectId: 'proj-1' })], types: typesOf(before) };
  });

  scenario('sums and counts of an empty tenant are the number 0', async (db) => {
    const out = [await db.countFileRecords(), await db.sumFileRecordBytes(), await db.listFileBucketStats()];
    return { out, types: typesOf(out) };
  });
});

describeDifferential('File records: sessions and retention', (scenario) => {
  scenario('session files of a conversation are listed oldest first, other conversations and plain files left out', async (db, { tenantId }) => {
    await putFiles(db, tenantId, [
      ['s/1.txt', { purpose: 'conversation', conversationId: 'c1', size: 1 }], ['s/2.txt', { purpose: 'conversation', conversationId: 'c1', size: 2 }], ['s/3.txt', { purpose: 'conversation', conversationId: 'c2' }], ['plain.txt', { conversationId: 'c1' }], ['s/4.txt', { purpose: 'conversation', conversationId: 'c1', size: 4 }],
    ]);
    return { c1: keysOf(await db.listFileRecordsByConversation('c1')), c2: keysOf(await db.listFileRecordsByConversation('c2')), none: await db.listFileRecordsByConversation('nope') };
  });

  scenario('expired session files: before is exclusive, limit applies, rows without expiry and non-session files left out', async (db, { tenantId }) => {
    const d = (iso: string) => new Date(iso);
    await putFiles(db, tenantId, [
      ['e/1.txt', { purpose: 'conversation', conversationId: 'c', expiresAt: d('2026-01-01T00:00:00.000Z') }], ['e/2.txt', { purpose: 'conversation', conversationId: 'c', expiresAt: d('2026-02-01T00:00:00.000Z') }], ['e/3.txt', { purpose: 'conversation', conversationId: 'c', expiresAt: d('2026-03-01T00:00:00.000Z') }],
      ['e/4.txt', { purpose: 'conversation', conversationId: 'c', expiresAt: null }], ['e/5.txt', { purpose: 'conversation', conversationId: 'c' }], ['plain.txt', { expiresAt: d('2026-01-01T00:00:00.000Z') }], ['e/6.txt', { purpose: 'conversation', conversationId: 'c', expiresAt: d('2026-02-01T00:00:00.000Z') }],
    ]);
    const x = async (before: string, limit: number) => keysOf(await db.listExpiredConversationFiles(new Date(before), limit)).sort();
    return { all: await x('2027-01-01T00:00:00Z', 100), edge: await x('2026-02-01T00:00:00Z', 100), edgePlus: await x('2026-02-01T00:00:00.001Z', 100), none: await x('2025-01-01T00:00:00Z', 100), limited: (await x('2027-01-01T00:00:00Z', 2)).length };
  });

  scenario('listExpiredConversationFiles with limit 0', async (db, { tenantId }) => {
    await putFiles(db, tenantId, [['e/1.txt', { purpose: 'conversation', conversationId: 'c', expiresAt: new Date('2026-01-01T00:00:00.000Z') }]]);
    return (await db.listExpiredConversationFiles(new Date('2027-01-01T00:00:00Z'), 0)).length;
  });
});

describeDifferential('File buckets and bucket stats', (scenario) => {
  const bucket = (tenantId: string, key: string, over: Record<string, unknown> = {}) => ({ tenantId, projectId: 'proj-1', key, name: key, providerKey: 'disk', status: 'active' as const, createdBy: 'u1', ...over });

  scenario('buckets: create / find by id and key / list newest first / project scope / nested metadata', async (db, { tenantId }) => {
    const made = [];
    for (const [key, over] of [['docs', { metadata: { a: { b: [1] } }, prefix: 'pre/', description: 'İş' }], ['logs', {}], ['other', { projectId: 'proj-2' }], ['bare', { projectId: undefined }]] as Array<[string, Record<string, unknown>]>) { made.push(await db.createFileBucket(bucket(tenantId, key, over) as never)); await tick(); }
    return {
      first: lean(made[0]), byId: (await db.findFileBucketById(String(made[0]._id)))?.key, byKey: (await db.findFileBucketByKey(tenantId, 'docs', 'proj-1'))?.key, byKeyWrong: await db.findFileBucketByKey(tenantId, 'docs', 'proj-2'), byKeyBare: (await db.findFileBucketByKey(tenantId, 'docs'))?.key ?? null, bareByKey: (await db.findFileBucketByKey(tenantId, 'bare'))?.key ?? null,
      all: (await db.listFileBuckets(tenantId)).map((b) => b.key), p1: (await db.listFileBuckets(tenantId, 'proj-1')).map((b) => b.key), foreignTenant: await db.listFileBuckets('someone-else'),
    };
  }, { ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('a duplicate bucket key in one project', async (db, { tenantId }) => {
    await db.createFileBucket(bucket(tenantId, 'dup') as never);
    return { same: await attempt(() => db.createFileBucket(bucket(tenantId, 'dup') as never)), otherProject: await attempt(() => db.createFileBucket(bucket(tenantId, 'dup', { projectId: 'proj-2' }) as never)) };
  });

  scenario('update / delete a bucket', async (db, { tenantId }) => {
    const b = await db.createFileBucket(bucket(tenantId, 'u', { description: 'd', metadata: { a: 1 } }) as never);
    const upd = await db.updateFileBucket(String(b._id), { name: 'U', status: 'disabled', metadata: { z: 1 }, updatedBy: 'x' });
    return { upd: lean(upd), missing: await db.updateFileBucket(phantomIds(1)[0], { name: 'z' }), del: [await db.deleteFileBucket(String(b._id)), await db.deleteFileBucket(String(b._id))] };
  }, { ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('bucket stats: counts and bytes (original + markdown copy), sums are numbers, narrowing, project scope, session files included', async (db, { tenantId }) => {
    await putFiles(db, tenantId, [
      ['a', { size: 100, markdownSize: 20 }], ['b', { size: 3_000_000_000 }], ['c', { size: 5, bucketKey: 'logs' }], ['d', { size: 7, providerKey: 'other', bucketKey: 'docs' }], ['e', { size: 9, projectId: 'proj-2' }],
      ['s/x', { size: 11, purpose: 'conversation', conversationId: 'c1' }], ['f', { size: 0 }],
    ]);
    const norm = (rows: Array<{ providerKey: string; bucketKey: string; fileCount: number; totalBytes: number }>) => rows.map((r) => ({ ...r })).sort((a, b) => `${a.providerKey}/${a.bucketKey}`.localeCompare(`${b.providerKey}/${b.bucketKey}`));
    const all = norm(await db.listFileBucketStats());
    return {
      all, types: typesOf(all), p1: norm(await db.listFileBucketStats({ projectId: 'proj-1' })), narrowed: norm(await db.listFileBucketStats({ buckets: [{ providerKey: 'disk', bucketKey: 'logs' }] })),
      narrowedMany: norm(await db.listFileBucketStats({ buckets: [...Array.from({ length: 2000 }, (_, i) => ({ providerKey: 'disk', bucketKey: `ghost-${i}` })), { providerKey: 'disk', bucketKey: 'docs' }] })),
      narrowedNone: await db.listFileBucketStats({ buckets: [] }), sum: await db.sumFileRecordBytes(), sumType: typeof (await db.sumFileRecordBytes()),
    };
  });
});

// ── Crawlers ─────────────────────────────────────────────────────────────────

describeDifferential('Crawlers and crawl jobs', (scenario) => {
  const crawler = (tenantId: string, key: string, over: Record<string, unknown> = {}) => ({
    tenantId, projectId: 'proj-1', key, name: key, status: 'active' as const, seeds: ['https://example.com'], engine: 'axios' as const, maxDepth: 2, maxPages: 50, autoCrawl: false,
    scope: { sameDomainOnly: true, includeSubdomains: false, allowList: ['^/docs'] }, http: { timeoutMs: 5000, headers: { 'x-a': 'b' }, cookies: [] }, createdBy: 'u1', ...over,
  });
  const job = (tenantId: string, over: Record<string, unknown> = {}) => ({
    tenantId, projectId: 'proj-1', crawlerKey: 'c1', trigger: 'manual' as const, triggerActor: 'u1', status: 'queued' as const, pagesDiscovered: 0, pagesProcessed: 0, filesProcessed: 0, errorsCount: 0, createdBy: 'u1',
    planSnapshot: { seeds: ['https://example.com'], engine: 'axios' as const, maxDepth: 2, maxPages: 50, autoCrawl: false, scope: { sameDomainOnly: true, includeSubdomains: false }, http: {} }, ...over,
  });

  scenario('crawlers: create / find / list filters and search / nested config round-trip', async (db, { tenantId }) => {
    const specs: Array<[string, Record<string, unknown>]> = [['c1', { name: 'Haber İş', description: 'turkish' }], ['c2', { name: 'plain', status: 'disabled' }], ['c3', { name: '100% crawl', projectId: 'proj-2' }], ['c4', { name: 'under_score' }], ['c5', { name: 'underXscore' }]];
    const made = [];
    for (const [key, over] of specs) { made.push(await db.createCrawler(crawler(tenantId, key, { ...over, rag: key === 'c1' ? { moduleKey: 'km', mode: 'sync' } : undefined, schedule: key === 'c1' ? { cron: '0 3 * * *', timezone: 'Europe/Istanbul', enabled: true } : undefined, metadata: key === 'c1' ? { a: { b: [1, 2] } } : undefined }) as never)); await tick(); }
    const l = async (f?: Parameters<DatabaseProvider['listCrawlers']>[1]) => (await db.listCrawlers(tenantId, f)).map((c) => c.key);
    return {
      c1: lean(made[0]), byId: (await db.findCrawlerById(String(made[0]._id)))?.key, byKey: (await db.findCrawlerByKey(tenantId, 'c1', 'proj-1'))?.key, wrong: await db.findCrawlerByKey(tenantId, 'c1', 'proj-2'), bare: (await db.findCrawlerByKey(tenantId, 'c1'))?.key ?? null,
      all: await l(), p1: await l({ projectId: 'proj-1' }), disabled: await l({ status: 'disabled' }), search: await l({ search: 'PLAIN' }), pct: await l({ search: '%' }), us: await l({ search: '_' }),
    };
  }, { ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('crawler search folds Turkish upper case (Ş ş, İ)', async (db, { tenantId }) => {
    await db.createCrawler(crawler(tenantId, 'a', { name: 'Şirket Haberleri' }) as never);
    await db.createCrawler(crawler(tenantId, 'b', { name: 'ŞİRKET' }) as never);
    return { lower: (await db.listCrawlers(tenantId, { search: 'şirket' })).map((c) => c.key).sort(), upper: (await db.listCrawlers(tenantId, { search: 'ŞİRKET' })).map((c) => c.key).sort() };
  }, { acceptedKeys: { postgres: { keys: ['lower', 'upper'], why: 'PostgreSQL folds the dotted İ to i (builtin C.UTF-8 case mapping); MongoDB regex /i does not. Accepted: better for Turkish search' } }, knownDiff: { sqlite: 'SQLite LIKE folds only ASCII case: şirket does not find Şirket; MongoDB regex /i does' } });

  scenario('crawler update (partial), delete once', async (db, { tenantId }) => {
    const c = await db.createCrawler(crawler(tenantId, 'u', { description: 'd' }) as never);
    const upd = await db.updateCrawler(String(c._id), { name: 'U2', maxPages: 500, autoCrawl: true, scope: { sameDomainOnly: false, includeSubdomains: true }, updatedBy: 'x' });
    return { upd: lean(upd), missing: await db.updateCrawler(phantomIds(1)[0], { name: 'z' }), del: [await db.deleteCrawler(String(c._id)), await db.deleteCrawler(String(c._id))] };
  }, { ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('a duplicate crawler key', async (db, { tenantId }) => {
    await db.createCrawler(crawler(tenantId, 'dup') as never);
    return { second: await attempt(() => db.createCrawler(crawler(tenantId, 'dup') as never)), count: (await db.listCrawlers(tenantId)).length };
  }, { knownDiff: { postgres: 'accepted (hub Q2): PostgreSQL enforces this natural key with a conflict error; MongoDB stores the duplicate (the pre-migration duplicate scan reports them)', sqlite: 'a second crawler with an existing key: MongoDB accepts it (no unique index), SQLite throws a unique violation' } });

  scenario('jobs: create / find / list filters (project, crawlerKey, status, limit) newest first; plan snapshot round-trip', async (db, { tenantId }) => {
    const made = [];
    for (const over of [{}, { status: 'running' }, { crawlerKey: 'c2' }, { projectId: 'proj-2', status: 'succeeded' }, { status: 'failed', errorMessage: 'boom', pagesDiscovered: 3_000_000_000 }] as Array<Record<string, unknown>>) { made.push(await db.createCrawlJob(job(tenantId, over) as never)); await tick(); }
    const l = async (f?: Parameters<DatabaseProvider['listCrawlJobs']>[1]) => (await db.listCrawlJobs(tenantId, f)).map((j) => `${j.crawlerKey}:${j.status}:${j.projectId}`);
    return { first: lean(made[0]), byId: (await db.findCrawlJobById(String(made[4]._id)))?.pagesDiscovered, all: await l(), p1: await l({ projectId: 'proj-1' }), c1: await l({ crawlerKey: 'c1' }), running: await l({ status: 'running' }), limited: await l({ limit: 2 }), foreign: await db.listCrawlJobs('someone-else') };
  }, { ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('claimCrawlJob: 20 racers, exactly one wins; a running job cannot be claimed again; wrong tenant', async (db, { tenantId }) => {
    const j = await db.createCrawlJob(job(tenantId) as never);
    const id = String(j._id);
    const results = await Promise.all(Array.from({ length: 20 }, () => db.claimCrawlJob(id, tenantId, new Date('2026-05-05T05:05:05.005Z'))));
    const won = results.filter(Boolean);
    const found = await db.findCrawlJobById(id);
    const other = await db.createCrawlJob(job(tenantId) as never);
    return { winners: won.length, status: won[0]?.status, startedAt: found?.startedAt?.toISOString(), again: await db.claimCrawlJob(id, tenantId, new Date()), wrongTenant: await db.claimCrawlJob(String(other._id), 'someone-else', new Date()), stillQueued: (await db.findCrawlJobById(String(other._id)))?.status, missing: await db.claimCrawlJob(phantomIds(1)[0], tenantId, new Date()) };
  });

  scenario('cancel request: a queued job is canceled at once, a running job is stamped, a terminal job answers null', async (db, { tenantId }) => {
    const queued = await db.createCrawlJob(job(tenantId) as never);
    const running = await db.createCrawlJob(job(tenantId, { status: 'running' }) as never);
    const done = await db.createCrawlJob(job(tenantId, { status: 'succeeded' }) as never);
    const q = await db.requestCrawlJobCancel(String(queued._id), tenantId);
    const r = await db.requestCrawlJobCancel(String(running._id), tenantId);
    return { queued: q?.status, queuedStamp: q?.cancelRequestedAt instanceof Date, running: r?.status, runningStamp: r?.cancelRequestedAt instanceof Date, done: await db.requestCrawlJobCancel(String(done._id), tenantId), wrongTenant: await db.requestCrawlJobCancel(String(running._id), 'someone-else'), missing: await db.requestCrawlJobCancel(phantomIds(1)[0], tenantId) };
  });

  scenario('finalizeCrawlJob applies only while running; a late second writer does not clobber', async (db, { tenantId }) => {
    const j = await db.createCrawlJob(job(tenantId, { status: 'running' }) as never);
    const id = String(j._id);
    const first = await db.finalizeCrawlJob(id, tenantId, { status: 'succeeded', pagesProcessed: 12, durationMs: 345, endedAt: new Date('2026-05-05T05:05:06.000Z') });
    const second = await db.finalizeCrawlJob(id, tenantId, { status: 'canceled' });
    const queued = await db.createCrawlJob(job(tenantId) as never);
    return { first: first?.status, firstCounters: [first?.pagesProcessed, first?.durationMs], second, after: (await db.findCrawlJobById(id))?.status, queuedFinalize: await db.finalizeCrawlJob(String(queued._id), tenantId, { status: 'failed' }), wrongTenant: await db.finalizeCrawlJob(id, 'someone-else', { status: 'failed' }) };
  });

  scenario('20 concurrent finalizes of one running job: exactly one applies', async (db, { tenantId }) => {
    const j = await db.createCrawlJob(job(tenantId, { status: 'running' }) as never);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => db.finalizeCrawlJob(String(j._id), tenantId, { status: i % 2 ? 'failed' : 'succeeded', pagesProcessed: i })));
    return { winners: results.filter(Boolean).length };
  });

  scenario('updateCrawlJob: partial patch, dates to the ms, missing id', async (db, { tenantId }) => {
    const j = await db.createCrawlJob(job(tenantId) as never);
    const upd = await db.updateCrawlJob(String(j._id), { status: 'partial', limitReached: true, endedAt: new Date('2026-05-05T05:05:05.678Z'), errorsCount: 2, metadata: { z: [1] } });
    return { upd: lean(upd), missing: await db.updateCrawlJob(phantomIds(1)[0], { status: 'failed' }) };
  }, { keepDates: true, ignoreKeys: ['createdAt', 'updatedAt'] });
});

describeDifferential('Crawl results', (scenario) => {
  const result = (tenantId: string, url: string, over: Record<string, unknown> = {}) => ({ tenantId, projectId: 'proj-1', jobId: 'job-1', crawlerKey: 'c1', url, depth: 0, type: 'html' as const, ...over });
  const seed = async (db: DatabaseProvider, tenantId: string) => {
    const specs: Array<[string, Record<string, unknown>]> = [
      ['https://e.com/', { title: 'Home İş', bodyMarkdown: '# Home', ragStatus: 'indexed', httpStatus: 200, bytes: 100 }], ['https://e.com/a', { depth: 1, title: 'About', description: '100% sure', ragStatus: 'pending' }],
      ['https://e.com/b.pdf', { depth: 1, type: 'file', contentType: 'application/pdf', ragStatus: 'failed', errorMessage: 'bad pdf' }], ['https://e.com/c', { depth: 2, type: 'error', errorMessage: 'timeout', httpStatus: 504 }],
      ['https://e.com/under_score', { depth: 2, title: 'a_b' }], ['https://e.com/x', { depth: 2, title: 'aXb' }], ['https://e.com/back', { depth: 2, title: 'back\\slash' }], ['https://e.com/other-job', { jobId: 'job-2' }],
      ['https://e.com/ü', { depth: 3, title: 'Üç Şehir', fetchedAt: new Date('2026-03-04T05:06:07.891Z'), fetchMs: 12 }],
    ];
    for (const [url, over] of specs) { await db.createCrawlResult(result(tenantId, url, over) as never); await tick(); }
  };
  const urls = (rows: Array<{ url: string }>) => rows.map((r) => r.url.replace('https://e.com', ''));

  scenario('list: filters type / ragStatus / search, paging, order, omitBody', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const l = async (o?: Parameters<DatabaseProvider['listCrawlResults']>[1]) => urls(await db.listCrawlResults('job-1', o));
    return {
      all: await l(), html: await l({ type: 'html' }), file: await l({ type: 'file' }), error: await l({ type: 'error' }), indexed: await l({ ragStatus: 'indexed' }), failed: await l({ ragStatus: 'failed' }), both: await l({ type: 'file', ragStatus: 'failed' }),
      search: await l({ search: 'about' }), searchUrl: await l({ search: '/b.pdf' }), searchDesc: await l({ search: 'SURE' }), pct: await l({ search: '%' }), us: await l({ search: '_' }), bs: await l({ search: '\\' }), usWord: await l({ search: 'a_b' }),
      page: await l({ limit: 3, skip: 2 }), beyond: await l({ skip: 50 }), otherJob: await l({}).then(() => db.listCrawlResults('job-2').then(urls)), none: await db.listCrawlResults('job-none'),
    };
  });

  scenario('result search folds Turkish upper case (Ü, Ş)', async (db, { tenantId }) => {
    await seed(db, tenantId);
    return { lower: urls(await db.listCrawlResults('job-1', { search: 'üç' })), upper: urls(await db.listCrawlResults('job-1', { search: 'ŞEHİR' })), home: urls(await db.listCrawlResults('job-1', { search: 'iş' })) };
  });

  scenario('listing without the body keeps every other field; the body comes back on demand', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const withBody = (await db.listCrawlResults('job-1', { limit: 1, skip: 8 }))[0];
    const [light] = await db.listCrawlResults('job-1', { limit: 1, skip: 8, omitBody: true });
    const home = (await db.listCrawlResults('job-1', { search: 'Home' }))[0];
    const [homeLight] = await db.listCrawlResults('job-1', { search: 'Home', omitBody: true });
    return { withBody: lean(withBody), light: lean(light), homeBody: home.bodyMarkdown, homeLight: homeLight.bodyMarkdown ?? null, byId: (await db.findCrawlResultById(String(home._id)))?.bodyMarkdown };
  }, { keepDates: true, ignoreKeys: ['createdAt'], strictNull: true });

  scenario('counts: total with the same filters, per type, delete by job', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const out = {
      total: await db.countCrawlResults('job-1'), html: await db.countCrawlResults('job-1', { type: 'html' }), failed: await db.countCrawlResults('job-1', { ragStatus: 'failed' }), search: await db.countCrawlResults('job-1', { search: '%' }), searchUs: await db.countCrawlResults('job-1', { search: '_' }), none: await db.countCrawlResults('job-none'),
      byType: await db.countCrawlResultsByType('job-1'), byTypeEmpty: await db.countCrawlResultsByType('job-none'),
    };
    const del = await db.deleteCrawlResultsByJob('job-1');
    return { out, types: typesOf(out.total), del, delAgain: await db.deleteCrawlResultsByJob('job-1'), otherJob: await db.countCrawlResults('job-2') };
  });

  scenario('updateCrawlResult patches only the ingest outcome', async (db, { tenantId }) => {
    const r = await db.createCrawlResult(result(tenantId, 'https://e.com/u', { title: 'T', bodyMarkdown: 'body', ragStatus: 'pending', errorMessage: 'old' }) as never);
    const upd = await db.updateCrawlResult(String(r._id), { ragStatus: 'indexed', ragDocumentId: 'doc-1', errorMessage: '' });
    return { upd: lean(upd), missing: await db.updateCrawlResult(phantomIds(1)[0], { ragStatus: 'failed' }) };
  }, { ignoreKeys: ['createdAt'] });

  scenario('a fractional fetchMs is stored as given', async (db, { tenantId }) => {
    const r = await db.createCrawlResult(result(tenantId, 'https://e.com/f', { fetchMs: 1234.5678 }) as never);
    return (await db.findCrawlResultById(String(r._id)))?.fetchMs;
  }, { knownDiff: { sqlite: 'SQLite rounds fetchMs to an integer (crawler.mixin.ts:427 Math.round, INTEGER column); MongoDB keeps 1234.5678' } });

  scenario('result fields round-trip: integer fetchMs, dates, unicode body, large body', async (db, { tenantId }) => {
    const body = 'İıŞşÜü '.repeat(20_000);
    const r = await db.createCrawlResult(result(tenantId, 'https://e.com/big', { bodyMarkdown: body, fetchMs: 1234, bytes: 3_000_000_000, fetchedAt: new Date('2026-03-04T05:06:07.891Z'), engine: 'playwright', parentUrl: 'https://e.com/', depth: 7 }) as never);
    const found = await db.findCrawlResultById(String(r._id));
    return { bodyLen: found?.bodyMarkdown?.length, bodyOk: found?.bodyMarkdown === body, rest: { ...found, bodyMarkdown: undefined } };
  }, { keepDates: true, ignoreKeys: ['createdAt'] });
});

// ── OCR ──────────────────────────────────────────────────────────────────────

describeDifferential('OCR jobs and items', (scenario) => {
  const ocrJob = (tenantId: string, over: Record<string, unknown> = {}) => ({ tenantId, projectId: 'proj-1', name: 'job', status: 'active' as const, bucketKey: 'docs', ocrModelKey: 'ocr-1', outputs: ['full_text' as const], itemsTotal: 0, itemsProcessed: 0, itemsFailed: 0, createdBy: 'u1', ...over });
  const item = (tenantId: string, jobId: string, index: number, over: Record<string, unknown> = {}) => ({ tenantId, jobId, index, source: { kind: 'bucket' as const, bucketKey: 'docs', objectKey: `f${index}.pdf` }, fileName: `f${index}.pdf`, status: 'pending' as const, ...over });

  scenario('jobs: create / find / list (project, status, limit) / update / delete; nested config round-trip', async (db, { tenantId }) => {
    const made = [];
    for (const over of [{ name: 'a', structuredSchema: { type: 'object', properties: { x: { type: 'array', items: { type: 'string' } } } }, features: ['tables'], callbackEvents: ['item.succeeded'], metadata: { z: [1] } }, { name: 'b', status: 'paused' }, { name: 'c', projectId: 'proj-2' }, { name: 'd', status: 'archived' }] as Array<Record<string, unknown>>) { made.push(await db.createOcrJob(ocrJob(tenantId, over) as never)); await tick(); }
    const upd = await db.updateOcrJob(String(made[1]._id), { status: 'active', itemsTotal: 3_000_000_000, language: 'tr', lastItemAt: new Date('2026-05-05T05:05:05.005Z') });
    const l = async (f?: Parameters<DatabaseProvider['listOcrJobs']>[1]) => (await db.listOcrJobs(tenantId, f)).map((j) => j.name);
    return { a: lean(made[0]), upd: lean(upd), byId: (await db.findOcrJobById(String(made[0]._id)))?.name, all: await l(), p1: await l({ projectId: 'proj-1' }), paused: await l({ status: 'paused' }), limited: await l({ limit: 2 }), foreign: await db.listOcrJobs('someone-else'), missing: await db.updateOcrJob(phantomIds(1)[0], { status: 'paused' }), del: [await db.deleteOcrJob(String(made[3]._id)), await db.deleteOcrJob(String(made[3]._id))] };
  }, { keepDates: true, ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('aggregates: 20 concurrent increments lose nothing; the post-increment job is returned; completion is seen exactly once', async (db, { tenantId }) => {
    const j = await db.createOcrJob(ocrJob(tenantId, { itemsTotal: 20 }) as never);
    const posts = await Promise.all(Array.from({ length: 20 }, (_, i) => db.incrementOcrJobAggregates(String(j._id), i % 5 === 0 ? { itemsFailed: 1 } : { itemsProcessed: 1, usageInputTokens: 10, usageOutputTokens: 2, usageTotalTokens: 12, usagePages: 1, costOcr: 0.01, costLlm: 0.002, costTotal: 0.012 }, { costCurrency: 'USD', lastItemAt: new Date('2026-05-05T05:05:05.005Z') })));
    const done = posts.filter((p) => p && (p.itemsProcessed ?? 0) + (p.itemsFailed ?? 0) === p.itemsTotal).length;
    const final = await db.findOcrJobById(String(j._id));
    return { done, final: lean(final), cost: String(final?.costTotal), missing: await db.incrementOcrJobAggregates(phantomIds(1)[0], { itemsProcessed: 1 }), emptyDelta: (await db.incrementOcrJobAggregates(String(j._id), {}))?.itemsProcessed, types: typesOf({ p: final?.itemsProcessed, t: final?.usageTotalTokens, c: final?.costTotal }) };
  }, { keepDates: true, ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('items: bulk create keeps order and indexes, list by job with status filter, paging, nested result round-trip', async (db, { tenantId }) => {
    const j = await db.createOcrJob(ocrJob(tenantId) as never);
    const jid = String(j._id);
    const created = await db.createOcrJobItems(Array.from({ length: 7 }, (_, i) => item(tenantId, jid, i, i === 2 ? { source: { kind: 'inline', data: 'QUJD', fileName: 'x.png', contentType: 'image/png' } } : i === 3 ? { source: { kind: 'url', url: 'https://x/y.pdf' } } : {})) as never);
    await db.createOcrJobItem(item(tenantId, 'other-job', 0) as never);
    await db.updateOcrJobItem(String(created[1]._id), { status: 'succeeded', startedAt: new Date('2026-05-05T05:05:05.005Z'), endedAt: new Date('2026-05-05T05:05:06.006Z'), result: { fullText: 'İş ışık', pages: [{ index: 0, text: 'x' }] } as never, usage: { inputTokens: 5, ocr: { pages: 2 } }, costTotal: 0.5, costCurrency: 'USD', callbackStatus: 'delivered' });
    await db.updateOcrJobItem(String(created[4]._id), { status: 'failed', errorMessage: 'boom' });
    const l = async (o?: Parameters<DatabaseProvider['listOcrJobItems']>[1]) => (await db.listOcrJobItems(jid, o)).map((i) => `${i.index}:${i.status}`);
    return {
      created: created.map((c) => c.index), all: await l(), succeeded: await l({ status: 'succeeded' }), failed: await l({ status: 'failed' }), pending: await l({ status: 'pending' }), page: await l({ limit: 2, skip: 2 }), one: lean(await db.findOcrJobItemById(String(created[1]._id))), sources: (await db.listOcrJobItems(jid)).map((i) => i.source.kind), missing: await db.updateOcrJobItem(phantomIds(1)[0], { status: 'failed' }), emptyBulk: await db.createOcrJobItems([]), other: (await db.listOcrJobItems('other-job')).length,
    };
  }, { keepDates: true, ignoreKeys: ['createdAt', 'updatedAt'] });
});

// ── Batch ────────────────────────────────────────────────────────────────────

describeDifferential('Batch jobs and items', (scenario) => {
  const batch = (tenantId: string, over: Record<string, unknown> = {}) => ({ tenantId, projectId: 'proj-1', endpoint: '/v1/chat/completions' as const, status: 'validating' as const, itemsTotal: 0, itemsSucceeded: 0, itemsFailed: 0, itemsCancelled: 0, usageInputTokens: 0, usageOutputTokens: 0, usageTotalTokens: 0, createdBy: 'u1', ...over });
  const item = (tenantId: string, batchId: string, index: number, over: Record<string, unknown> = {}) => ({ tenantId, batchId, index, customId: `c-${index}`, requestBody: { model: 'm', messages: [{ role: 'user', content: `hi ${index} İş` }] }, status: 'pending' as const, ...over });

  scenario('jobs: create / find / list (project, status, limit) newest first / lifecycle updates with dates', async (db, { tenantId }) => {
    const made = [];
    for (const over of [{ inputFile: { bucketKey: 'docs', objectKey: 'in.jsonl' }, completionWindow: '24h', metadata: { a: { b: [1] } } }, { status: 'in_progress' }, { projectId: 'proj-2', endpoint: '/v1/embeddings' }, { status: 'completed' }] as Array<Record<string, unknown>>) { made.push(await db.createBatchJob(batch(tenantId, over) as never)); await tick(); }
    const started = await db.updateBatchJob(String(made[0]._id), { status: 'in_progress', startedAt: new Date('2026-05-05T05:05:05.005Z'), itemsTotal: 3 });
    const finished = await db.updateBatchJob(String(made[0]._id), { status: 'completed', completedAt: new Date('2026-05-05T06:00:00.000Z'), outputFile: { bucketKey: 'docs', objectKey: 'out.jsonl' }, errorMessage: undefined });
    const l = async (f?: Parameters<DatabaseProvider['listBatchJobs']>[1]) => (await db.listBatchJobs(tenantId, f)).map((j) => `${j.endpoint}:${j.status}`);
    return { first: lean(made[0]), started: started?.status, finished: lean(finished), byId: (await db.findBatchJobById(String(made[0]._id)))?.status, all: await l(), p1: await l({ projectId: 'proj-1' }), st: await l({ status: 'in_progress' }), limited: await l({ limit: 2 }), foreign: await db.listBatchJobs('someone-else'), missing: await db.updateBatchJob(phantomIds(1)[0], { status: 'failed' }) };
  }, { keepDates: true, ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('aggregates: 30 concurrent increments lose nothing, post-increment job returned, completion visible exactly once', async (db, { tenantId }) => {
    const j = await db.createBatchJob(batch(tenantId, { itemsTotal: 30, status: 'in_progress' }) as never);
    const posts = await Promise.all(Array.from({ length: 30 }, (_, i) => db.incrementBatchJobAggregates(String(j._id), i % 3 === 0 ? { itemsFailed: 1 } : i % 7 === 0 ? { itemsCancelled: 1 } : { itemsSucceeded: 1, usageInputTokens: 100, usageOutputTokens: 20, usageTotalTokens: 120 })));
    const finished = posts.filter((p) => p && p.itemsSucceeded + p.itemsFailed + p.itemsCancelled === p.itemsTotal).length;
    const final = await db.findBatchJobById(String(j._id));
    return { finished, counters: [final?.itemsSucceeded, final?.itemsFailed, final?.itemsCancelled, final?.usageTotalTokens], types: typesOf([final?.itemsSucceeded, final?.usageTotalTokens]), missing: await db.incrementBatchJobAggregates(phantomIds(1)[0], { itemsSucceeded: 1 }), bigTokens: (await db.incrementBatchJobAggregates(String(j._id), { usageTotalTokens: 3_000_000_000 }))?.usageTotalTokens };
  });

  scenario('items: bulk create, list by status with paging, per-item transitions, usage and nested bodies round-trip', async (db, { tenantId }) => {
    const j = await db.createBatchJob(batch(tenantId, { itemsTotal: 6 }) as never);
    const bid = String(j._id);
    const created = await db.createBatchJobItems(Array.from({ length: 6 }, (_, i) => item(tenantId, bid, i)) as never);
    await db.createBatchJobItems([item(tenantId, 'other-batch', 0)] as never);
    await db.updateBatchJobItem(String(created[0]._id), { status: 'running', startedAt: new Date('2026-05-05T05:05:05.005Z') });
    await db.updateBatchJobItem(String(created[0]._id), { status: 'succeeded', endedAt: new Date('2026-05-05T05:05:06.006Z'), responseStatusCode: 200, responseBody: { choices: [{ message: { content: 'selam' } }], nested: { a: [1, { b: null }] } }, finishReason: 'stop', truncated: false, usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12, cachedInputTokens: 1 } });
    await db.updateBatchJobItem(String(created[1]._id), { status: 'failed', errorMessage: 'rate limit', responseStatusCode: 429 });
    await db.updateBatchJobItem(String(created[2]._id), { status: 'cancelled' });
    const l = async (o?: Parameters<DatabaseProvider['listBatchJobItems']>[1]) => (await db.listBatchJobItems(bid, o)).map((i) => `${i.index}:${i.status}`);
    return {
      created: created.map((c) => c.index), all: await l(), succeeded: await l({ status: 'succeeded' }), failed: await l({ status: 'failed' }), pending: await l({ status: 'pending' }), page: await l({ limit: 2, skip: 1 }), beyond: await l({ limit: 5, skip: 100 }),
      one: lean(await db.findBatchJobItemById(String(created[0]._id))), missing: await db.updateBatchJobItem(phantomIds(1)[0], { status: 'failed' }), emptyBulk: await db.createBatchJobItems([]), other: (await db.listBatchJobItems('other-batch')).length,
    };
  }, { keepDates: true, ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('a batch of 1500 items is created and listed in index order', async (db, { tenantId }) => {
    const j = await db.createBatchJob(batch(tenantId, { itemsTotal: 1500 }) as never);
    const bid = String(j._id);
    const created = await db.createBatchJobItems(Array.from({ length: 1500 }, (_, i) => item(tenantId, bid, i)) as never);
    const all = await db.listBatchJobItems(bid);
    const tail = await db.listBatchJobItems(bid, { limit: 5, skip: 1495 });
    return { created: created.length, all: all.length, ordered: all.every((r, i) => r.index === i), tail: tail.map((r) => r.index) };
  }, { timeout: 60_000 });
});

// ── Browser ──────────────────────────────────────────────────────────────────

describeDifferential('Browsers, sessions, events, flows and runs', (scenario) => {
  const browser = (tenantId: string, key: string, over: Record<string, unknown> = {}) => ({ tenantId, projectId: 'proj-1', key, name: key, status: 'active' as const, createdBy: 'u1', ...over });
  const sessionOf = (tenantId: string, browserId: string, sessionKey: string, over: Record<string, unknown> = {}) => ({ tenantId, projectId: 'proj-1', browserId, sessionKey, status: 'running' as const, config: { headless: true, viewport: { width: 1280, height: 720 }, timezoneId: 'Europe/Istanbul' }, createdBy: 'u1', ...over });

  scenario('browsers: create / find / list filters and search / update / delete, nested defaults round-trip', async (db, { tenantId }) => {
    const made = [];
    for (const [key, over] of [['b1', { name: 'Tarayıcı İş', defaultSessionConfig: { headless: false, viewport: { width: 800, height: 600 } }, defaultRunOptions: { maxSteps: 5, temperature: 0.2 }, storageStateEnc: null, metadata: { a: [1] } }], ['b2', { name: 'plain', status: 'disabled' }], ['b3', { name: '100% b', projectId: 'proj-2' }], ['b4', { name: 'under_score' }], ['b5', { name: 'underXscore' }]] as Array<[string, Record<string, unknown>]>) { made.push(await db.createBrowser(browser(tenantId, key, over) as never)); await tick(); }
    const upd = await db.updateBrowser(String(made[0]._id), { name: 'B1', description: 'd', updatedBy: 'x' });
    const l = async (f?: Parameters<DatabaseProvider['listBrowsers']>[1]) => (await db.listBrowsers(tenantId, f)).map((b) => b.key);
    return {
      first: lean(made[0]), upd: lean(upd), byId: (await db.findBrowserById(String(made[0]._id)))?.key, byKey: (await db.findBrowserByKey(tenantId, 'b1', 'proj-1'))?.key, wrong: await db.findBrowserByKey(tenantId, 'b1', 'proj-2'), bare: (await db.findBrowserByKey(tenantId, 'b1'))?.key ?? null,
      all: await l(), p1: await l({ projectId: 'proj-1' }), disabled: await l({ status: 'disabled' }), search: await l({ search: 'PLAIN' }), pct: await l({ search: '%' }), us: await l({ search: '_' }),
      missing: await db.updateBrowser(phantomIds(1)[0], { name: 'z' }), del: [await db.deleteBrowser(String(made[1]._id)), await db.deleteBrowser(String(made[1]._id))],
    };
  }, { keepDates: true, ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('browser search folds Turkish upper case', async (db, { tenantId }) => {
    await db.createBrowser(browser(tenantId, 'a', { name: 'Şirket Tarayıcı' }) as never);
    await db.createBrowser(browser(tenantId, 'b', { name: 'ŞİRKET' }) as never);
    return (await db.listBrowsers(tenantId, { search: 'şirket' })).map((b) => b.key).sort();
  }, { knownDiff: { postgres: 'accepted: PostgreSQL folds the dotted İ of ŞİRKET to i (builtin C.UTF-8); MongoDB regex /i does not', sqlite: 'SQLite LIKE folds only ASCII case: şirket does not find ŞİRKET / Şirket; MongoDB regex /i does' } });

  scenario('sessions: create / find by id and key / list filters (browser, agent, status, search, created window, limit), newest first', async (db, { tenantId }) => {
    const b1 = String((await db.createBrowser(browser(tenantId, 'b1') as never))._id);
    const b2 = String((await db.createBrowser(browser(tenantId, 'b2') as never))._id);
    const specs: Array<[string, string, string, Record<string, unknown>]> = [
      ['2026-04-01T10:00:00.000Z', b1, 's-a', { name: 'Alışveriş İş', agentId: 'ag1', status: 'running' }], ['2026-04-02T10:00:00.000Z', b1, 's-b', { status: 'closed', endedAt: new Date('2026-04-02T11:00:00.000Z'), eventCount: 4 }],
      ['2026-04-03T10:00:00.000Z', b2, 's-c', { name: '100% session', agentId: 'ag2', status: 'errored', errorMessage: 'bad' }], ['2026-04-04T10:00:00.000Z', b1, 's-d', { name: 'under_score', projectId: 'proj-2' }], ['2026-04-05T10:00:00.000Z', b1, 's-e', { name: 'underXscore', status: 'idle' }],
    ];
    const made = [];
    for (const [iso, bid, key, over] of specs) made.push(await at(iso, () => db.createBrowserSession(sessionOf(tenantId, bid, key, over) as never)));
    const upd = await db.updateBrowserSession(String(made[0]._id), { status: 'idle', currentUrl: 'https://x', pageTitle: 'T', lastActivityAt: new Date('2026-04-01T10:05:00.000Z'), ownerNode: 'node-1', metadata: { a: 1 } });
    const l = async (f?: Parameters<DatabaseProvider['listBrowserSessions']>[1]) => (await db.listBrowserSessions(tenantId, f)).map((s) => s.sessionKey);
    return {
      first: lean(made[0]), upd: lean(upd), byId: (await db.findBrowserSessionById(String(made[0]._id)))?.sessionKey, byKey: (await db.findBrowserSessionByKey(tenantId, 's-a', 'proj-1'))?.browserId === b1, wrong: await db.findBrowserSessionByKey(tenantId, 's-a', 'proj-2'),
      all: await l(), p1: await l({ projectId: 'proj-1' }), b2: await l({ browserId: b2 }), agent: await l({ agentId: 'ag1' }), status: await l({ status: 'closed' }), search: await l({ search: 'SESSION' }), pct: await l({ search: '%' }), us: await l({ search: '_' }),
      window: await l({ createdFrom: new Date('2026-04-02T10:00:00.000Z'), createdTo: new Date('2026-04-04T10:00:00.000Z') }), from: await l({ createdFrom: new Date('2026-04-04T00:00:00Z') }), limited: await l({ limit: 2 }),
      missing: await db.updateBrowserSession(phantomIds(1)[0], { status: 'closed' }), del: [await db.deleteBrowserSession(String(made[4]._id)), await db.deleteBrowserSession(String(made[4]._id))],
    };
  }, { keepDates: true, ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('a duplicate browser session key in one project', async (db, { tenantId }) => {
    const b = String((await db.createBrowser(browser(tenantId, 'b1') as never))._id);
    await db.createBrowserSession(sessionOf(tenantId, b, 'dup') as never);
    return { second: await attempt(() => db.createBrowserSession(sessionOf(tenantId, b, 'dup') as never)), count: (await db.listBrowserSessions(tenantId)).length };
  }, { knownDiff: { postgres: 'accepted (hub Q2): PostgreSQL enforces this natural key with a conflict error; MongoDB stores the duplicate (the pre-migration duplicate scan reports them)', sqlite: 'a second session with an existing key in one project: MongoDB accepts it (no unique index), SQLite throws a unique violation' } });

  scenario('session search folds Turkish upper case', async (db, { tenantId }) => {
    const b = String((await db.createBrowser(browser(tenantId, 'b1') as never))._id);
    await db.createBrowserSession(sessionOf(tenantId, b, 's1', { name: 'Şehir Gezisi' }) as never);
    await db.createBrowserSession(sessionOf(tenantId, b, 's2', { name: 'ŞEHİR' }) as never);
    return (await db.listBrowserSessions(tenantId, { search: 'şehir' })).map((s) => s.sessionKey).sort();
  }, { knownDiff: { postgres: 'accepted: PostgreSQL folds the dotted İ of ŞEHİR to i (builtin C.UTF-8); MongoDB regex /i does not', sqlite: 'SQLite LIKE folds only ASCII case: şehir does not find ŞEHİR / Şehir; MongoDB regex /i does' } });

  scenario('session events: appended in sequence, listed in order with paging, counted as a number, data round-trip', async (db, { tenantId }) => {
    const b = String((await db.createBrowser(browser(tenantId, 'b1') as never))._id);
    const s = String((await db.createBrowserSession(sessionOf(tenantId, b, 's1') as never))._id);
    for (let i = 0; i < 12; i += 1) {
      await tick();
      await db.createBrowserSessionEvent({ tenantId, projectId: 'proj-1', sessionId: s, sequence: i, type: i === 0 ? 'create' : i % 2 ? 'goto' : 'click', status: i === 5 ? 'error' : 'success', url: `https://x/${i}`, durationMs: i * 10, data: { nested: { a: [i, { b: null }] }, tr: 'İş' }, errorMessage: i === 5 ? 'boom' : undefined, artifact: i === 3 ? { bucketKey: 'b', fileId: 'f', objectKey: 'o', contentType: 'image/png' } : undefined } as never);
    }
    await db.createBrowserSessionEvent({ tenantId, projectId: 'proj-1', sessionId: 'other', sequence: 0, type: 'create' } as never);
    const seqs = async (o?: { limit?: number; skip?: number }) => (await db.listBrowserSessionEvents(s, o)).map((e) => e.sequence);
    const count = await db.countBrowserSessionEvents(s);
    return { all: await seqs(), page: await seqs({ limit: 5, skip: 5 }), beyond: await seqs({ limit: 5, skip: 50 }), count, countType: typeof count, none: await db.countBrowserSessionEvents('nope'), sample: lean((await db.listBrowserSessionEvents(s, { limit: 1, skip: 3 }))[0]), errored: lean((await db.listBrowserSessionEvents(s, { limit: 1, skip: 5 }))[0]) };
  }, { ignoreKeys: ['createdAt'] });

  scenario('flows: create / find / list filters and search / update steps and lastRun / delete', async (db, { tenantId }) => {
    const bId = String((await db.createBrowser(browser(tenantId, 'b1') as never))._id);
    const flow = (key: string, over: Record<string, unknown> = {}) => ({ tenantId, projectId: 'proj-1', key, name: key, status: 'draft' as const, browserId: bId, version: 1, steps: [{ id: 's1', label: 'Open', action: { type: 'goto', url: 'https://x' } }], inputs: [{ name: 'q', type: 'string', required: true }], createdBy: 'u1', ...over });
    const made = [];
    for (const [key, over] of [['f1', { name: 'Akış İş' }], ['f2', { name: 'plain', status: 'active' }], ['f3', { name: '100% flow', projectId: 'proj-2' }], ['f4', { name: 'under_score', browserId: 'other-browser' }]] as Array<[string, Record<string, unknown>]>) { made.push(await db.createBrowserFlow(flow(key, over) as never)); await tick(); }
    const upd = await db.updateBrowserFlow(String(made[0]._id), { version: 2, status: 'active', steps: [{ id: 's1', action: { type: 'goto', url: 'https://y' } }, { id: 's2', action: { type: 'click', selector: '#go' } }] as never, updatedBy: 'x' });
    const l = async (f?: Parameters<DatabaseProvider['listBrowserFlows']>[1]) => (await db.listBrowserFlows(tenantId, f)).map((x) => x.key);
    return {
      first: lean(made[0]), upd: lean(upd), byId: (await db.findBrowserFlowById(String(made[0]._id)))?.key, byKey: (await db.findBrowserFlowByKey(tenantId, 'f1', 'proj-1'))?.key, wrong: await db.findBrowserFlowByKey(tenantId, 'f1', 'proj-2'),
      all: await l(), p1: await l({ projectId: 'proj-1' }), active: await l({ status: 'active' }), browser: await l({ browserId: bId }), search: await l({ search: 'PLAIN' }), pct: await l({ search: '%' }), us: await l({ search: '_' }),
      missing: await db.updateBrowserFlow(phantomIds(1)[0], { version: 3 }), del: [await db.deleteBrowserFlow(String(made[1]._id)), await db.deleteBrowserFlow(String(made[1]._id))],
    };
  }, { keepDates: true, ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('flow runs: create / update / find / list by flow, status, project, newest first with paging', async (db, { tenantId }) => {
    const run = (flowId: string, over: Record<string, unknown> = {}) => ({ tenantId, projectId: 'proj-1', flowId, flowKey: 'f1', flowVersion: 1, status: 'pending' as const, trigger: 'manual' as const, createdBy: 'u1', ...over });
    const made = [];
    for (const [flowId, over] of [['fl1', {}], ['fl1', { status: 'running' }], ['fl2', {}], ['fl1', { projectId: 'proj-2' }], ['fl1', { trigger: 'api', inputs: { q: 'İş' } }]] as Array<[string, Record<string, unknown>]>) { made.push(await db.createBrowserFlowRun(run(flowId, over) as never)); await tick(); }
    const upd = await db.updateBrowserFlowRun(String(made[0]._id), { status: 'failed', startedAt: new Date('2026-05-05T05:05:05.005Z'), endedAt: new Date('2026-05-05T05:05:06.006Z'), durationMs: 1001, failedStepIndex: 1, errorMessage: 'step failed', stepResults: [{ stepId: 's1', status: 'succeeded' }, { stepId: 's2', status: 'failed', error: 'nope' }] as never, outputs: { a: { b: [1] } }, captures: { c: 'd' } });
    const l = async (f?: Parameters<DatabaseProvider['listBrowserFlowRuns']>[1]) => (await db.listBrowserFlowRuns(tenantId, f)).map((r) => `${r.flowId}:${r.status}:${r.projectId}`);
    return { upd: lean(upd), byId: (await db.findBrowserFlowRunById(String(made[0]._id)))?.status, all: await l(), flow: await l({ flowId: 'fl1' }), status: await l({ status: 'running' }), p1: await l({ projectId: 'proj-1' }), page: await l({ limit: 2, skip: 1 }), beyond: await l({ skip: 30 }), missing: await db.updateBrowserFlowRun(phantomIds(1)[0], { status: 'failed' }), none: await db.findBrowserFlowRunById(phantomIds(1)[0]) };
  }, { keepDates: true, ignoreKeys: ['createdAt', 'updatedAt'] });
});

// ── Paging options and regex-unsafe search text ────────────────────────────

describeDifferential('Nested dates and search fields', (scenario) => {
  scenario('Dates nested inside JSON columns (browser storage state, session screenshot, flow last run) read back as Dates', async (db, { tenantId }) => {
    const mk = { tenantId, projectId: 'proj-1', createdBy: 'u' };
    const b = await db.createBrowser({ ...mk, key: 'b', name: 'b', status: 'active' } as never);
    const upB = await db.updateBrowser(String(b._id), { storageStateMeta: { uploadedAt: new Date('2026-05-05T05:05:05.005Z'), cookieCount: 2, origins: ['https://a'], earliestExpiry: new Date('2027-01-01T00:00:00.000Z') } });
    const s = await db.createBrowserSession({ ...mk, browserId: String(b._id), sessionKey: 's', status: 'running', config: {} } as never);
    const upS = await db.updateBrowserSession(String(s._id), { lastScreenshot: { bucketKey: 'b', fileId: 'f', objectKey: 'o', capturedAt: new Date('2026-04-01T10:04:00.000Z') } });
    const f = await db.createBrowserFlow({ ...mk, key: 'f', name: 'f', status: 'draft', browserId: String(b._id), version: 1, steps: [] } as never);
    const upF = await db.updateBrowserFlow(String(f._id), { lastRun: { runId: 'r', status: 'succeeded', startedAt: new Date('2026-05-05T05:05:05.005Z'), durationMs: 9 } });
    const refetch = await db.findBrowserById(String(b._id));
    return {
      browser: upB?.storageStateMeta?.uploadedAt instanceof Date, browserExpiry: upB?.storageStateMeta?.earliestExpiry instanceof Date, browserRead: refetch?.storageStateMeta?.uploadedAt instanceof Date,
      session: upS?.lastScreenshot?.capturedAt instanceof Date, flow: upF?.lastRun?.startedAt instanceof Date,
    };
  }, { knownDiff: { sqlite: 'Date values nested in JSON columns (storageStateMeta.uploadedAt, lastScreenshot.capturedAt, lastRun.startedAt) come back from SQLite as ISO strings; MongoDB returns Date objects' } });

  scenario('search matches the name only (not the key): crawlers, browsers, flows, sessions', async (db, { tenantId }) => {
    const mk = { tenantId, projectId: 'proj-1', createdBy: 'u' };
    const b = await db.createBrowser({ ...mk, key: 'needle-browser', name: 'plain browser', status: 'active' } as never);
    await db.createCrawler({ ...mk, key: 'needle-crawler', name: 'plain crawler', status: 'active', seeds: [], engine: 'axios', maxDepth: 1, maxPages: 1, autoCrawl: false, scope: { sameDomainOnly: true, includeSubdomains: false }, http: {} } as never);
    await db.createBrowserFlow({ ...mk, key: 'needle-flow', name: 'plain flow', status: 'draft', browserId: String(b._id), version: 1, steps: [] } as never);
    await db.createBrowserSession({ ...mk, browserId: String(b._id), sessionKey: 'needle-session', name: 'plain session', status: 'running', config: {} } as never);
    return {
      crawlers: (await db.listCrawlers(tenantId, { search: 'needle' })).length, browsers: (await db.listBrowsers(tenantId, { search: 'needle' })).length,
      flows: (await db.listBrowserFlows(tenantId, { search: 'needle' })).length, sessions: (await db.listBrowserSessions(tenantId, { search: 'needle' })).length,
    };
  }, { knownDiff: { sqlite: 'the list search also matches the key (crawlers, sessions at least); MongoDB matches the name only (crawler.mixin.ts:105, browser.mixin.ts:97/207/351)' } });
});

describeDifferential('Offset without a limit', (scenario) => {
  scenario('OCR items, batch items and session events accept skip with no limit (the rest after the offset)', async (db, { tenantId }) => {
    const ocr = await db.createOcrJob({ tenantId, projectId: 'proj-1', status: 'active', bucketKey: 'docs', ocrModelKey: 'o', outputs: ['full_text'], itemsTotal: 0, itemsProcessed: 0, itemsFailed: 0, createdBy: 'u' } as never);
    await db.createOcrJobItems(Array.from({ length: 6 }, (_, i) => ({ tenantId, jobId: String(ocr._id), index: i, source: { kind: 'url', url: `https://x/${i}` }, status: 'pending' })) as never);
    const batch = await db.createBatchJob({ tenantId, endpoint: '/v1/embeddings', status: 'validating', itemsTotal: 6, itemsSucceeded: 0, itemsFailed: 0, itemsCancelled: 0, usageInputTokens: 0, usageOutputTokens: 0, usageTotalTokens: 0, createdBy: 'u' } as never);
    await db.createBatchJobItems(Array.from({ length: 6 }, (_, i) => ({ tenantId, batchId: String(batch._id), index: i, requestBody: {}, status: 'pending' })) as never);
    for (let i = 0; i < 6; i += 1) await db.createBrowserSessionEvent({ tenantId, sessionId: 'sess', sequence: i, type: 'goto' } as never);
    return {
      ocr: (await db.listOcrJobItems(String(ocr._id), { skip: 4 })).map((r) => r.index),
      batch: (await db.listBatchJobItems(String(batch._id), { skip: 4 })).map((r) => r.index),
      events: (await db.listBrowserSessionEvents('sess', { skip: 4 })).map((r) => r.sequence),
    };
  });
});

describeDifferential('Search text with regex metacharacters', (scenario) => {
  const q = async (fn: () => Promise<Array<{ key?: string; sessionKey?: string }>>) => {
    try { return (await fn()).map((r) => r.key ?? r.sessionKey).sort(); } catch { return 'threw'; }
  };
  const seed = async (db: DatabaseProvider, tenantId: string) => {
    const mk = { tenantId, projectId: 'proj-1', status: 'active', createdBy: 'u' };
    const names = ['v1.2 release', 'v1x2 release', 'f(x) plot', 'back\\slash', 'a[b]'];
    const browsers: string[] = [];
    for (const [i, name] of names.entries()) {
      const b = await db.createBrowser({ ...mk, key: `b${i}`, name } as never);
      browsers.push(String(b._id));
      await db.createCrawler({ ...mk, key: `c${i}`, name, seeds: [], engine: 'axios', maxDepth: 1, maxPages: 1, autoCrawl: false, scope: { sameDomainOnly: true, includeSubdomains: false }, http: {} } as never);
      await db.createBrowserFlow({ ...mk, key: `f${i}`, name, status: 'draft', browserId: browsers[0], version: 1, steps: [] } as never);
      await db.createBrowserSession({ ...mk, browserId: browsers[0], sessionKey: `s${i}`, name, status: 'running', config: {} } as never);
    }
  };
  const terms = ['1.2', 'f(x', '\\', '[', '*', '+', '?'];

  scenario('browsers, crawlers, flows and sessions: a search with ( . \\ [ * + ? is literal text, not a regular expression', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const out: Record<string, unknown> = {};
    for (const term of terms) {
      out[term] = {
        browsers: await q(() => db.listBrowsers(tenantId, { search: term })),
        crawlers: await q(() => db.listCrawlers(tenantId, { search: term })),
        flows: await q(() => db.listBrowserFlows(tenantId, { search: term })),
        sessions: await q(() => db.listBrowserSessions(tenantId, { search: term })),
      };
    }
    return out;
  });
});

// ── Invariants that are not comparisons ──────────────────────────────────────

describeForEachProvider('Paging over tied timestamps in files, crawl results and batch items', (getDb) => {
  const newTenant = async (db: DatabaseProvider, tag: string) => {
    const slug = `${tag}-${Math.random().toString(36).slice(2, 8)}`;
    const tenant = await db.createTenant({ companyName: 'Ties', slug, dbName: `tenant_${slug.replace(/-/g, '_')}`, licenseType: 'FREE', ownerId: 'o' });
    await db.switchToTenant(tenant.dbName);
    return String(tenant._id);
  };

  it('crawl result pages hold every row exactly once', async () => {
    const db = getDb();
    const tenantId = await newTenant(db, 'crties');
    await Promise.all(Array.from({ length: 40 }, (_, i) => db.createCrawlResult({ tenantId, jobId: 'j', url: `https://e.com/${i}`, depth: 0, type: 'html' } as never)));
    const seen: string[] = [];
    for (let skip = 0; skip < 40; skip += 7) seen.push(...(await db.listCrawlResults('j', { skip, limit: 7 })).map((r) => r.url));
    expect(seen).toHaveLength(40);
    expect(new Set(seen).size).toBe(40);
  });

  it('session events written in one burst are listed in sequence order', async () => {
    const db = getDb();
    const tenantId = await newTenant(db, 'evties');
    await Promise.all(Array.from({ length: 30 }, (_, i) => db.createBrowserSessionEvent({ tenantId, sessionId: 'sess', sequence: i, type: 'goto' } as never)));
    expect((await db.listBrowserSessionEvents('sess')).map((e) => e.sequence)).toEqual(Array.from({ length: 30 }, (_, i) => i));
  });

  it('batch items created in one burst are listed in index order, repeatedly', async (ctx) => {
    const db = getDb();
    if (parityKindOf(db) === 'mongodb') ctx.skip(); // pre-existing on MongoDB: a burst of rows written in one millisecond has no tie-breaker
    const tenantId = await newTenant(db, 'bjties');
    const batch = await db.createBatchJob({ tenantId, endpoint: '/v1/embeddings', status: 'validating', itemsTotal: 30, itemsSucceeded: 0, itemsFailed: 0, itemsCancelled: 0, usageInputTokens: 0, usageOutputTokens: 0, usageTotalTokens: 0, createdBy: 'u' } as never);
    await db.createBatchJobItems(Array.from({ length: 30 }, (_, i) => ({ tenantId, batchId: String(batch._id), index: i, requestBody: {}, status: 'pending' })) as never);
    const first = (await db.listBatchJobItems(String(batch._id))).map((r) => r.index);
    const second = (await db.listBatchJobItems(String(batch._id))).map((r) => r.index);
    expect(first).toEqual(Array.from({ length: 30 }, (_, i) => i));
    expect(second).toEqual(first);
  });
});
