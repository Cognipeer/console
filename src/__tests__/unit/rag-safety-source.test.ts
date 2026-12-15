/**
 * Regression tests — what ingest screening removed must not come back from the document's stored original.
 *
 * Ingest screening rewrites the text before it is chunked, so the chunk rows' offsets refer to the screened text,
 * not to the stored original. A parent window cut from the original with those offsets returned the wrong span, and
 * text screening had removed. The same holds for the "read the document" tools agents and MCP
 * clients use. Real chunking, a length-changing redaction (long e-mail addresses become a short label), mocked
 * embeddings / vectors / database.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockDb } from '../helpers/db.mock';
import type { IRagChunk } from '@/lib/database';

vi.mock('@/lib/database', () => {
  const getDatabase = vi.fn();
  return { getDatabase, runWithTenantScope: vi.fn(async (_name: string, fn: (db: unknown) => unknown) => fn(await getDatabase())) };
});
vi.mock('@cognipeer/to-markdown', () => ({ convertToMarkdown: vi.fn() }));
vi.mock('@/lib/services/models/inferenceService', () => ({
  handleEmbeddingRequest: vi.fn(async ({ body }: { body: { input: string[] } }) => ({
    response: { data: (Array.isArray(body.input) ? body.input : [body.input]).map(() => ({ embedding: [0.1, 0.2, 0.3] })) },
  })),
  handleChatCompletion: vi.fn(),
}));
vi.mock('@/lib/services/vector/vectorService', () => ({
  upsertVectors: vi.fn().mockResolvedValue({ upserted: 1 }),
  queryVectorIndex: vi.fn().mockResolvedValue({ matches: [] }),
  deleteVectors: vi.fn().mockResolvedValue({ deleted: 1 }),
}));
vi.mock('@/lib/services/reranker', () => ({ runReranker: vi.fn() }));
vi.mock('@/lib/services/rag/ragIngestJob', () => ({ publishRagIngestJob: vi.fn() }));
vi.mock('@/lib/services/files/fileService', () => ({ uploadFile: vi.fn(), downloadFile: vi.fn(), deleteFile: vi.fn() }));

const EMAIL = /[\w.]+@example\.com/g;
// A context-dependent pattern over two lines, as a custom pattern of a policy can be: found only with its heading.
const CUSTOMER = /INTERNAL CUSTOMER RECORD\nCUS-\d{5}/g;
// A length-changing redaction, as the PII engine's: every address becomes a label much shorter than itself.
const scanWithPolicy = vi.fn(async ({ text, actionOverride }: { text: string; actionOverride: string }) => {
  const found = (pattern: RegExp, category: string) =>
    [...text.matchAll(pattern)].map((m) => ({ category, value: m[0], start: m.index!, end: m.index! + m[0].length }));
  const findings = [...found(EMAIL, 'email'), ...found(CUSTOMER, 'customer')];
  return {
    findings,
    action: actionOverride,
    hasBlocking: false,
    outputText: actionOverride === 'redact' ? text.replace(EMAIL, '[EMAIL]').replace(CUSTOMER, '[CUSTOMER]') : text,
  };
});
vi.mock('@/lib/services/pii/piiService', () => ({ scanWithPolicy: (...args: unknown[]) => scanWithPolicy(...(args as [never])) }));
vi.mock('@/lib/services/guardrail/guardrailService', () => ({ evaluateGuardrail: vi.fn() }));
const recordAuditLog = vi.fn(async () => undefined);
vi.mock('@/lib/services/audit/auditService', () => ({ recordAuditLog: (...args: unknown[]) => recordAuditLog(...(args as [])) }));

import { getDatabase } from '@/lib/database';
import { queryVectorIndex } from '@/lib/services/vector/vectorService';
import { clearScreenedTextCache, getRagDocumentFullText, getRagDocumentTextLines, ingestDocument, queryRag } from '@/lib/services/rag/ragService';
import { resolveParentWindowFromChunks } from '@/lib/services/rag/chunking';
import { drainPendingTasks } from '@/lib/core/asyncTask';
import { runWithRequestContext } from '@/lib/core/requestContext';

const DB_NAME = 'tenant_acme';
const TENANT_ID = 'tenant-1';
const PROJECT_ID = 'proj-1';

// 24 long addresses, then the sentence a question is about.
const ADDRESSES = Array.from({ length: 24 }, (_, i) => `employee.number.${i}.with.a.long.address@example.com`).join('\n');
const HANDBOOK = 'The handbook says every employee has thirty days of paid leave each year.';
const ORIGINAL = `${ADDRESSES}\n\n${HANDBOOK}\n\nQuestions go to the people team.`;

function moduleWith(safety: Record<string, unknown>) {
  return {
    _id: 'ragmod-1', key: 'kb', name: 'KB', tenantId: TENANT_ID, projectId: PROJECT_ID, status: 'active' as const,
    embeddingModelKey: 'emb', vectorProviderKey: 'vec', vectorIndexKey: 'idx',
    chunkConfig: { strategy: 'recursive_character' as const, chunkSize: 120, chunkOverlap: 0, parentWindowSize: 400 },
    totalDocuments: 0, totalChunks: 0, createdBy: 'user-1', safety,
  };
}

const document = {
  _id: 'doc-1', ragModuleKey: 'kb', tenantId: TENANT_ID, projectId: PROJECT_ID, fileName: 'handbook.txt',
  contentType: 'text/plain', size: ORIGINAL.length, status: 'indexed' as const, chunkCount: 0, createdBy: 'user-1',
  sourceText: ORIGINAL,
};

describe('ingest screening and the stored original', () => {
  let db: ReturnType<typeof createMockDb>;
  let rows: IRagChunk[];

  async function ingestWith(safety: Record<string, unknown>) {
    const ragModule = moduleWith(safety);
    db.findRagModuleByKey.mockResolvedValue(ragModule);
    db.createRagDocument.mockResolvedValue({ ...document, status: 'processing' });
    db.updateRagDocument.mockImplementation(async (id: string, patch: object) => ({ ...document, _id: id, ...patch }));
    db.findRagDocumentById.mockResolvedValue(document);
    db.bulkInsertRagChunks.mockImplementation(async (written: IRagChunk[]) => { rows = written; });
    await ingestDocument(DB_NAME, TENANT_ID, PROJECT_ID, {
      ragModuleKey: 'kb', fileName: 'handbook.txt', content: ORIGINAL, createdBy: 'user-1',
    });
    db.findRagChunksByDocumentId.mockImplementation(async () => rows);
    return ragModule;
  }

  async function askAboutTheHandbook() {
    // The chunker cuts the sentence in two: the match holds its end only, and the window gives it back whole.
    const hit = rows.find((row) => row.content.includes('paid leave'))!;
    db.findRagChunksByDocumentId.mockClear();
    (queryVectorIndex as ReturnType<typeof vi.fn>).mockResolvedValue({
      matches: [{ id: hit.vectorId, score: 0.9, metadata: { _documentId: 'doc-1', _fileName: 'handbook.txt', _chunkIndex: hit.chunkIndex } }],
    });
    db.findRagChunksByVectorIds.mockResolvedValue([hit]);
    return queryRag(DB_NAME, TENANT_ID, PROJECT_ID, { ragModuleKey: 'kb', query: 'how much leave do I get?', topK: 1 });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    rows = [];
    db = createMockDb();
    (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  });

  it('indexes the screened text and marks its rows (on the row only, not on the vectors)', async () => {
    await ingestWith({ ingest: { piiPolicyKey: 'kvkk' } });
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.some((row) => row.content.includes('@example.com'))).toBe(false);
    expect(rows.every((row) => row.metadata?._screenedText === true)).toBe(true);
  });

  it.each([
    ['without retrieval screening', { ingest: { piiPolicyKey: 'kvkk' } }],
    ['with retrieval screening', { ingest: { piiPolicyKey: 'kvkk' }, retrieval: { piiPolicyKey: 'kvkk' } }],
  ])('windows a match from the screened rows, %s: the right span, nothing screening removed', async (_label, safety) => {
    await ingestWith(safety);
    const result = await askAboutTheHandbook();
    const content = result.matches[0].content ?? '';
    expect(content).toContain(HANDBOOK);
    expect(content).not.toContain('@example.com');
    // The line breaks the chunker trimmed between two rows come back, not spaces in their place.
    expect(content).not.toContain('[EMAIL] [EMAIL]');
    // Wider than the chunk: the window really is a window.
    expect(rows.find((row) => row.content.includes('paid leave'))!.content).not.toContain(HANDBOOK);
  });

  it('still windows an unscreened document from its stored source', async () => {
    await ingestWith({});
    expect(rows.every((row) => row.metadata?._screenedText === undefined)).toBe(true);
    const result = await askAboutTheHandbook();
    expect(result.matches[0].content).toContain(HANDBOOK);
    expect(db.findRagChunksByDocumentId).not.toHaveBeenCalled();
  });

  it('screens what the read-the-document tools return the way the index was screened', async () => {
    await ingestWith({ ingest: { piiPolicyKey: 'kvkk' } });
    const full = await getRagDocumentFullText(DB_NAME, TENANT_ID, PROJECT_ID, document as never);
    expect(full?.text).toContain(HANDBOOK);
    expect(full?.text).not.toContain('@example.com');
    const lines = await getRagDocumentTextLines(DB_NAME, TENANT_ID, PROJECT_ID, document as never, { offset: 1, limit: 3 });
    expect(lines?.lines).toBe('1\t[EMAIL]\n2\t[EMAIL]\n3\t[EMAIL]');
  });

  it('leaves the read-the-document tools alone for a module that screens nothing', async () => {
    await ingestWith({});
    const full = await getRagDocumentFullText(DB_NAME, TENANT_ID, PROJECT_ID, document as never);
    expect(full?.text).toBe(ORIGINAL);
  });
});

describe('a long whitespace gap between two screened chunks', () => {
  let db: ReturnType<typeof createMockDb>;
  let rows: IRagChunk[];

  beforeEach(() => {
    vi.clearAllMocks();
    rows = [];
    db = createMockDb();
    (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  });

  it('is recorded at ingest and put back in the window, newlines included (real chunking)', async () => {
    const code = `owner.of.this.file.with.a.long.address@example.com\n// comment${'\n'.repeat(81)}doWork();\nmore();`;
    const ragModule = { ...moduleWith({ ingest: { piiPolicyKey: 'kvkk' } }), chunkConfig: { strategy: 'recursive_character' as const, chunkSize: 24, chunkOverlap: 0, parentWindowSize: 400 } };
    const codeDocument = { ...document, _id: 'doc-3', sourceText: code, size: code.length };
    db.findRagModuleByKey.mockResolvedValue(ragModule);
    db.createRagDocument.mockResolvedValue({ ...codeDocument, status: 'processing' });
    db.updateRagDocument.mockImplementation(async (id: string, patch: object) => ({ ...codeDocument, _id: id, ...patch }));
    db.findRagDocumentById.mockResolvedValue(codeDocument);
    db.bulkInsertRagChunks.mockImplementation(async (written: IRagChunk[]) => { rows = written; });
    await ingestDocument(DB_NAME, TENANT_ID, PROJECT_ID, { ragModuleKey: 'kb', fileName: 'code.ts', content: code, createdBy: 'user-1' });
    db.findRagChunksByDocumentId.mockImplementation(async () => rows);

    const hit = rows.find((row) => row.content.startsWith('doWork'))!;
    expect(hit).toBeDefined();
    (queryVectorIndex as ReturnType<typeof vi.fn>).mockResolvedValue({
      matches: [{ id: hit.vectorId, score: 0.9, metadata: { _documentId: 'doc-3', _fileName: 'code.ts', _chunkIndex: hit.chunkIndex } }],
    });
    db.findRagChunksByVectorIds.mockResolvedValue([hit]);
    const result = await queryRag(DB_NAME, TENANT_ID, PROJECT_ID, { ragModuleKey: 'kb', query: 'what does it do?', topK: 1 });
    const content = result.matches[0].content ?? '';
    expect(content).toContain(`// comment${'\n'.repeat(81)}doWork();`);
    expect(content).not.toContain('@example.com');
  });
});

describe('screening keys in a caller\'s metadata', () => {
  let db: ReturnType<typeof createMockDb>;
  let rows: IRagChunk[];

  beforeEach(() => {
    vi.clearAllMocks();
    rows = [];
    db = createMockDb();
    (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  });

  it('never reach a row, and an oversized one cannot break a query (ingest to query)', async () => {
    const ragModule = moduleWith({ ingest: { piiPolicyKey: 'kvkk' } });
    db.findRagModuleByKey.mockResolvedValue(ragModule);
    db.createRagDocument.mockResolvedValue({ ...document, status: 'processing' });
    db.updateRagDocument.mockImplementation(async (id: string, patch: object) => ({ ...document, _id: id, ...patch }));
    db.findRagDocumentById.mockResolvedValue(document);
    db.bulkInsertRagChunks.mockImplementation(async (written: IRagChunk[]) => { rows = written; });
    await ingestDocument(DB_NAME, TENANT_ID, PROJECT_ID, {
      ragModuleKey: 'kb', fileName: 'handbook.txt', content: ORIGINAL, createdBy: 'user-1',
      metadata: { team: 'people', _gapBefore: [[' ', 2 ** 30]], _screenedText: 'yes' },
    });
    db.findRagChunksByDocumentId.mockImplementation(async () => rows);

    expect(rows.every((row) => row.metadata?.team === 'people')).toBe(true);
    expect(rows.every((row) => row.metadata?._screenedText === true)).toBe(true);
    for (const row of rows) {
      const gap = row.metadata?._gapBefore;
      expect(gap === undefined || (typeof gap === 'string' && /^\s+$/.test(gap)), `row ${row.chunkIndex}`).toBe(true);
    }

    const hit = rows.find((row) => row.content.includes('paid leave'))!;
    (queryVectorIndex as ReturnType<typeof vi.fn>).mockResolvedValue({
      matches: [{ id: hit.vectorId, score: 0.9, metadata: { _documentId: 'doc-1', _fileName: 'handbook.txt', _chunkIndex: hit.chunkIndex } }],
    });
    db.findRagChunksByVectorIds.mockResolvedValue([hit]);
    const result = await queryRag(DB_NAME, TENANT_ID, PROJECT_ID, { ragModuleKey: 'kb', query: 'how much leave?', topK: 1 });
    expect(result.matches[0].content).toContain(HANDBOOK);
  });
});

describe('reading a screened document in parts', () => {
  // Four lines; the record over lines 2-3 is found only with its heading, and becomes one line once screened.
  const RECORD_ORIGINAL = 'Public introduction.\nINTERNAL CUSTOMER RECORD\nCUS-12345\nPublic closing line.';
  const RECORD_SCREENED = 'Public introduction.\n[CUSTOMER]\nPublic closing line.';
  const recordDocument = { ...document, _id: 'doc-2', sourceText: RECORD_ORIGINAL, size: RECORD_ORIGINAL.length };
  let db: ReturnType<typeof createMockDb>;

  beforeEach(() => {
    vi.clearAllMocks();
    clearScreenedTextCache();
    db = createMockDb();
    (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
    db.findRagModuleByKey.mockResolvedValue(moduleWith({ ingest: { piiPolicyKey: 'kvkk' } }));
  });

  it('screens the whole document, so no line range can cut a pattern off its context', async () => {
    for (let offset = 1; offset <= 4; offset++) {
      for (const limit of [1, 2]) {
        const page = await getRagDocumentTextLines(DB_NAME, TENANT_ID, PROJECT_ID, recordDocument as never, { offset, limit });
        expect(page?.lines ?? '', `offset ${offset} limit ${limit}`).not.toContain('CUS-12345');
      }
    }
    const full = await getRagDocumentFullText(DB_NAME, TENANT_ID, PROJECT_ID, recordDocument as never);
    expect(full).toMatchObject({ text: RECORD_SCREENED, totalChars: RECORD_SCREENED.length, totalLines: 3, truncated: false });
  });

  it('numbers, counts and continues in the screened text: paging reads it exactly once', async () => {
    const first = await getRagDocumentTextLines(DB_NAME, TENANT_ID, PROJECT_ID, recordDocument as never, { offset: 1, limit: 2 });
    expect(first).toMatchObject({ totalLines: 3, startLine: 1, endLine: 2, hasMore: true, lines: '1\tPublic introduction.\n2\t[CUSTOMER]' });
    const next = await getRagDocumentTextLines(DB_NAME, TENANT_ID, PROJECT_ID, recordDocument as never, { offset: first!.endLine + 1, limit: 2 });
    expect(next).toMatchObject({ totalLines: 3, startLine: 3, endLine: 3, hasMore: false, lines: '3\tPublic closing line.' });
    const all = await getRagDocumentTextLines(DB_NAME, TENANT_ID, PROJECT_ID, recordDocument as never, { offset: 1, limit: 3 });
    expect(all).toMatchObject({ endLine: 3, hasMore: false });
    // Paging does not screen the document again for every page.
    expect(scanWithPolicy).toHaveBeenCalledTimes(1);
  });

  it('gives a person in the dashboard the stored text, as the document viewer and the file do', async () => {
    const full = await getRagDocumentFullText(DB_NAME, TENANT_ID, PROJECT_ID, recordDocument as never, { screened: false });
    expect(full?.text).toBe(RECORD_ORIGINAL);
    const lines = await getRagDocumentTextLines(DB_NAME, TENANT_ID, PROJECT_ID, recordDocument as never, { offset: 3, limit: 1, screened: false });
    expect(lines?.lines).toBe('3\tCUS-12345');
    expect(scanWithPolicy).not.toHaveBeenCalled();
  });
});

describe('a refused question', () => {
  let db: ReturnType<typeof createMockDb>;

  beforeEach(() => {
    vi.clearAllMocks();
    db = createMockDb();
    (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
    db.findRagModuleByKey.mockResolvedValue(moduleWith({ query: { piiPolicyKey: 'kvkk', piiAction: 'block' } }));
  });

  it('answers 422 and goes to the audit log, masked, never to the query log', async () => {
    const asked = 'Who is employee.number.3.with.a.long.address@example.com reporting to?';
    const error = await runWithRequestContext({ userId: 'user-7', actorType: 'user', requestId: 'req-1' }, () =>
      queryRag(DB_NAME, TENANT_ID, PROJECT_ID, { ragModuleKey: 'kb', query: asked, topK: 3 })).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'RagSafetyBlockedError', statusCode: 422, stage: 'query' });
    expect((error as Error).message).not.toContain('@example.com');
    await drainPendingTasks();

    expect(queryVectorIndex).not.toHaveBeenCalled();
    expect(db.createRagQueryLog).not.toHaveBeenCalled();
    expect(recordAuditLog).toHaveBeenCalledTimes(1);
    expect(recordAuditLog).toHaveBeenCalledWith(
      { tenantDbName: DB_NAME, tenantId: TENANT_ID },
      expect.objectContaining({
        projectId: PROJECT_ID,
        requestId: 'req-1',
        actorType: 'user',
        actorUserId: 'user-7',
        service: 'rag',
        action: 'security',
        event: 'rag.query.refused',
        outcome: 'denied',
        resourceType: 'rag_module',
        resourceId: 'kb',
        metadata: {
          stage: 'query',
          reason: 'pii',
          policyKey: 'kvkk',
          query: 'Who is [REDACTED:email] reporting to?',
        },
      }),
    );
  });
});

describe('a question the PII policy could not scan in full', () => {
  let db: ReturnType<typeof createMockDb>;

  beforeEach(() => {
    vi.clearAllMocks();
    db = createMockDb();
    (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
    db.findRagModuleByKey.mockResolvedValue(moduleWith({ query: { piiPolicyKey: 'kvkk' } }));
  });

  it('is audited without any of its text, even when the scan found nothing', async () => {
    scanWithPolicy.mockImplementationOnce(async ({ text, actionOverride }: { text: string; actionOverride: string }) => ({
      findings: [], action: actionOverride, hasBlocking: false, outputText: text,
      degraded: ['ner[all] @0: input clipped to the 50000-char NER scan limit'],
    }));
    const asked = 'Customer CUS-12345 lives at 1 Example Street';
    const error = await queryRag(DB_NAME, TENANT_ID, PROJECT_ID, { ragModuleKey: 'kb', query: asked, topK: 3 }).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'RagSafetyBlockedError', stage: 'query', maskedText: undefined });
    await drainPendingTasks();

    expect(recordAuditLog).toHaveBeenCalledTimes(1);
    const [, row] = recordAuditLog.mock.calls[0] as unknown as [unknown, { metadata: Record<string, unknown> }];
    expect(row.metadata).toEqual({
      stage: 'query',
      reason: 'pii',
      policyKey: 'kvkk',
      incomplete: 'ner[all] @0: input clipped to the 50000-char NER scan limit',
      queryOmitted: true,
      queryChars: asked.length,
    });
    expect(JSON.stringify(recordAuditLog.mock.calls)).not.toContain('CUS-12345');
  });
});

describe('resolveParentWindowFromChunks', () => {
  const text = 'aaaa bbbb cccc dddd eeee ffff';
  const row = (start: number, end: number, content = text.slice(start, end), metadata?: Record<string, unknown>) =>
    ({ content, charStart: start, charEnd: end, metadata });

  it('stitches overlapping rows, fills trimmed gaps, and keeps the offsets', () => {
    const rows = [row(0, 9), row(5, 14), row(15, 24), row(25, 29)];
    expect(resolveParentWindowFromChunks(rows, { charStart: 15, charEnd: 19 }, 100)).toBe('aaaa bbbb cccc dddd eeee ffff');
    expect(resolveParentWindowFromChunks(rows, { charStart: 15, charEnd: 19 }, 10)).toBe('cccc dddd eeee');
  });

  it('reads past a contextual header, and leaves out rows whose text does not fit their offsets', () => {
    const rows = [
      row(0, 9, 'About the file\n\naaaa bbbb', { contextualHeader: 'About the file' }),
      row(10, 19, 'something else entirely'),
      row(20, 29),
    ];
    // The dropped row's span is a gap: filled with spaces, so 'eeee ffff' stays at its offsets.
    expect(resolveParentWindowFromChunks(rows, { charStart: 20, charEnd: 24 }, 100)).toBe(`aaaa bbbb${' '.repeat(11)}eeee ffff`);
  });

  it('puts back the whitespace ingest recorded for a gap, and spaces only when none was recorded', () => {
    const code = '// comment\ndoWork();';
    const rows = [row(0, 10, '// comment'), row(11, 20, 'doWork();', { _gapBefore: '\n' })];
    expect(resolveParentWindowFromChunks(rows, { charStart: 11, charEnd: 20 }, 100)).toBe(code);
    const unrecorded = [row(0, 10, '// comment'), row(11, 20, 'doWork();')];
    expect(resolveParentWindowFromChunks(unrecorded, { charStart: 11, charEnd: 20 }, 100)).toBe('// comment doWork();');
  });

  it('decodes a long gap recorded as runs, losslessly', () => {
    const gap = `\n${' '.repeat(80)}`;
    const rows = [row(0, 10, '// comment'), row(91, 100, 'doWork();', { _gapBefore: [['\n', 1], [' ', 80]] })];
    expect(resolveParentWindowFromChunks(rows, { charStart: 91, charEnd: 100 }, 400)).toBe(`// comment${gap}doWork();`);
    // A malformed record is not trusted: spaces, as when nothing was recorded.
    const malformed = [row(0, 10, '// comment'), row(91, 100, 'doWork();', { _gapBefore: [['ab', 1]] })];
    expect(resolveParentWindowFromChunks(malformed, { charStart: 91, charEnd: 100 }, 400)).toBe(`// comment${' '.repeat(81)}doWork();`);
  });

  it('refuses a recorded gap that is oversized, not whitespace, or not the gap, without allocating it', () => {
    const at = (gapBefore: unknown) => resolveParentWindowFromChunks(
      [row(0, 10, '// comment'), row(11, 20, 'doWork();', { _gapBefore: gapBefore })], { charStart: 11, charEnd: 20 }, 100,
    );
    expect(at([[' ', 2 ** 30]])).toBe('// comment doWork();');
    expect(at([[' ', 1], [' ', Number.MAX_SAFE_INTEGER]])).toBe('// comment doWork();');
    expect(at([['x', 1]])).toBe('// comment doWork();');
    expect(at('x')).toBe('// comment doWork();');
    expect(at('\n\n')).toBe('// comment doWork();');
    expect(at([['\n', 1]])).toBe('// comment\ndoWork();');
  });

  it('has no window when the chunk itself cannot be placed', () => {
    expect(resolveParentWindowFromChunks([row(0, 9)], { charStart: 15, charEnd: 19 }, 100)).toBeUndefined();
    expect(resolveParentWindowFromChunks([row(0, 9)], {}, 100)).toBeUndefined();
  });
});
