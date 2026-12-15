/**
 * Knowledge Engine table documents: a spreadsheet (Excel, CSV) imported so that each data row is one record.
 *
 * The request side lives here: reading the file, proposing a schema (preview), and writing an import. An import writes
 * the new and changed records as pending chunk rows, removes the records that left the file, and queues the document's
 * ingest job, which embeds the pending rows (table/tableIndex.ts, through ragService's indexPendingRagDocument). A
 * re-import of the same file embeds nothing again: a record is found by its key, and only a changed hash is embedded.
 *
 * Phase 1 limits: a module that screens what it indexes takes no tables; a table is not part of a module export; at most
 * TABLE_MAX_DATA_ROWS rows; the original file is not kept (importing it again is how a table changes).
 */

import { assertServiceEnabled } from '@/lib/services/availability/serviceAvailability';
import { enforceServiceQuota } from '@/lib/quota/serviceQuota';
import { createLogger } from '@/lib/core/logger';
import {
  runWithTenantScope,
  type DatabaseProvider,
  type IRagChunk,
  type IRagDocument,
  type IRagModule,
  type IRagTableImport,
  type IRagTableSchema,
} from '@/lib/database';
import type { RagAccessScope } from './access';
import {
  commitRagDocumentPlacement,
  hasRagPlacement,
  prepareRagDocumentPlacement,
  ragPlacementRowFields,
  type PreparedRagPlacement,
  type RagDocumentPlacementInput,
} from './ragAccessService';
import { RagDocumentGoneError, RagModuleInactiveError, RagTableError } from './errors';
import { publishRagIngestJob } from './ragIngestJob';
import { assertTablesAllowed, idsRemoved, removeVectors, writeDocumentLifecycle } from './ragService';
import { mergeFieldGuide, tableFieldGuide } from './table/fieldGuide';
import { tableRunActive } from './table/tableIndex';
import {
  buildTableRecords,
  isPendingRecordRow,
  isTableRecordRow,
  pendingRecordRows,
  recordHashOf,
  recordKeyOf,
  recordViewOf,
  sheetHeader,
  TableTooLargeError,
  type TableBuildResult,
  type TableRecord,
  type TableRecordView,
  type TableRowError,
} from './table/tableRecords';
import {
  TABLE_MAX_DATA_ROWS,
  TableSchemaError,
  cellText,
  proposeTableColumns,
  sheetWidth,
  validateTableSchema,
  type TableSchemaInput,
} from './table/tableSchema';
import { TableFileError, readTableWorkbook, type TableSheet, type TableWorkbook } from './table/tableSheet';

const logger = createLogger('rag:tables');

/** Rows written in one insert. */
const ROW_WRITE_BATCH = 1_000;
/** Data rows a preview shows. */
const PREVIEW_SAMPLE_ROWS = 10;
/** Records a preview shows as the model will read them. */
const PREVIEW_RECORDS = 5;
/** The header row is looked for in the first rows of a sheet. */
const HEADER_SEARCH_ROWS = 20;

export const TABLE_RECORDS_PAGE_DEFAULT = 50;
export const TABLE_RECORDS_PAGE_MAX = 200;

/* ── Reading the file ────────────────────────────────────────────────── */

function pickSheet(workbook: TableWorkbook, name: string | undefined): TableSheet {
  if (workbook.sheets.length === 0) throw new TableFileError('The workbook has no sheet.');
  if (name !== undefined) {
    const named = workbook.sheets.find((sheet) => sheet.name === name);
    if (named) return named;
    // A CSV is one sheet named after its file: importing it again under another file name still finds it.
    if (workbook.format === 'csv' || workbook.sheets.length === 1) return workbook.sheets[0];
    throw new TableFileError(`The workbook has no sheet named "${name}".`);
  }
  return workbook.sheets.find((sheet) => sheet.rows.some((row) => row.some((cell) => cellText(cell) !== ''))) ?? workbook.sheets[0];
}

/** The first row with at least two filled cells (or one, for a one-column sheet) among the first rows. */
function guessHeaderRow(rows: TableSheet['rows']): number {
  let fallback = 0;
  for (let i = 0; i < Math.min(rows.length, HEADER_SEARCH_ROWS); i += 1) {
    const filled = (rows[i] ?? []).filter((cell) => cellText(cell) !== '').length;
    if (filled >= 2) return i + 1;
    if (filled === 1 && fallback === 0) fallback = i + 1;
  }
  return fallback || 1;
}

function dataRowsAfter(rows: TableSheet['rows'], headerRow: number): TableSheet['rows'] {
  return rows.slice(headerRow).filter((row) => row.some((cell) => cellText(cell) !== ''));
}

/** A row's text with its trailing empty cells dropped, so rows of different widths compare by what they hold. */
function rowSignature(row: TableSheet['rows'][number]): string {
  const texts = row.map((cell) => cellText(cell));
  while (texts.length > 0 && texts[texts.length - 1] === '') texts.pop();
  return JSON.stringify(texts);
}

/**
 * Why a sheet is not a table, if it is not: `empty` (no data row under its header), or `repeated` (every data row is
 * the same as the header row): a block of text in one merged cell, which exceljs reads into every cell the merge
 * covers. Data rows that repeat one another under a different header are a table with duplicate rows.
 */
export function sheetNotTable(sheet: TableSheet): 'empty' | 'repeated' | undefined {
  const headerRow = guessHeaderRow(sheet.rows);
  const dataRows = dataRowsAfter(sheet.rows, headerRow);
  if (dataRows.length === 0) return 'empty';
  const header = rowSignature(sheet.rows[headerRow - 1] ?? []);
  return dataRows.every((row) => rowSignature(row) === header) ? 'repeated' : undefined;
}

/** Characters of a sheet's text a preview carries at most (see sheetText). */
export const SHEET_TEXT_MAX_CHARS = 500_000;

/**
 * What a sheet that is not a table says, as plain text, so its content can be kept as a text document: each row's
 * distinct cell texts in order, joined with " | ", and each distinct row once (a merged cell repeats its text in every
 * cell and row it covers). Empty when the sheet holds nothing.
 */
export function sheetText(sheet: TableSheet): string {
  const lines = new Set<string>();
  for (const row of sheet.rows) {
    const texts = [...new Set(row.map((cell) => cellText(cell).trim()).filter((text) => text !== ''))];
    if (texts.length > 0) lines.add(texts.join(' | '));
  }
  return [...lines].join('\n').slice(0, SHEET_TEXT_MAX_CHARS);
}

function defaultTitle(fileName: string, workbook: TableWorkbook, sheet: TableSheet): string {
  const base = fileName.replace(/\.[^.]+$/, '').trim() || sheet.name;
  return (workbook.sheets.length > 1 ? `${base} - ${sheet.name}` : base).slice(0, 120);
}

function assertNotTruncated(sheet: TableSheet): void {
  if (sheet.truncated) throw new TableTooLargeError(TABLE_MAX_DATA_ROWS + 1);
}

/* ── Preview ─────────────────────────────────────────────────────────── */

export interface TablePreviewInput {
  fileName: string;
  data: Buffer;
  sheet?: string;
  headerRow?: number;
  /** A schema to show the records of (the wizard's columns as the person set them); absent: the proposed one. */
  schema?: unknown;
}

export interface TablePreview {
  format: TableWorkbook['format'];
  /**
   * Every sheet of the workbook; `notTable` says why a sheet would not make a table (see sheetNotTable), and `text` is
   * what such a sheet says, when it says anything (see sheetText).
   */
  sheets: Array<{ name: string; rows: number; truncated: boolean; notTable?: 'empty' | 'repeated'; text?: string }>;
  /** The schema the records below are built with: the one sent, or the one proposed for the sheet. */
  schema: TableSchemaInput;
  /** The header row's column names. */
  header: string[];
  /** The first data rows as text, in header order. */
  sample: string[][];
  /** Data rows of the sheet (blank rows not counted). */
  dataRows: number;
  /** More data rows than a table may hold. */
  tooLarge: boolean;
  /** The first records as they are written: what the model reads, and what is embedded. */
  records: Array<{ key: string; row: number; content: string; embedText: string }>;
  /** Rows that would not become records, and the first reasons. */
  failed: number;
  errors: TableRowError[];
}

/** What a file would import as: its sheets, a proposed schema, and its first records. Nothing is stored. */
export async function previewTableImport(input: TablePreviewInput): Promise<TablePreview> {
  const workbook = await readTableWorkbook(input.fileName, input.data);
  const sheet = pickSheet(workbook, input.sheet);
  const headerRow = input.headerRow ?? guessHeaderRow(sheet.rows);
  const header = sheetHeader(sheet.rows, headerRow);
  const dataRows = dataRowsAfter(sheet.rows, headerRow);
  const schema: TableSchemaInput = input.schema !== undefined
    ? validateTableSchema(input.schema)
    : {
      title: defaultTitle(input.fileName, workbook, sheet),
      sheet: sheet.name,
      headerRow,
      columns: proposeTableColumns(header, dataRows),
    };

  let built: TableBuildResult | undefined;
  let tooLarge = sheet.truncated;
  try {
    if (!tooLarge) built = buildTableRecords(schema, sheet.rows);
  } catch (error) {
    if (!(error instanceof TableTooLargeError)) throw error;
    tooLarge = true;
  }
  const width = sheetWidth(sheet.rows, headerRow);
  return {
    format: workbook.format,
    sheets: workbook.sheets.map((s) => {
      const notTable = sheetNotTable(s);
      const text = notTable ? sheetText(s) : '';
      return { name: s.name, rows: s.rows.length, truncated: s.truncated, ...(notTable ? { notTable } : {}), ...(text ? { text } : {}) };
    }),
    schema,
    header,
    sample: dataRows.slice(0, PREVIEW_SAMPLE_ROWS).map((row) => Array.from({ length: width }, (_, i) => cellText(row[i] ?? null))),
    dataRows: dataRows.length,
    tooLarge,
    records: (built?.records ?? []).slice(0, PREVIEW_RECORDS).map((record) => ({
      key: record.key,
      row: record.rowNumber,
      content: record.parts.map((part) => part.content).join('\n\n'),
      embedText: record.parts.map((part) => part.embedText).filter((text) => text !== '').join('\n\n'),
    })),
    failed: built?.failed ?? 0,
    errors: built?.errors ?? [],
  };
}

/* ── Import ──────────────────────────────────────────────────────────── */

export interface TableImportFilters {
  /** The table's filterable keys (its key and filter columns). */
  fields: string[];
  /** Whether they were added to the module's filterable fields, so agents and MCP clients may filter on them. */
  exposed: boolean;
  /**
   * Why they were not: the module lists no filterable fields and holds other documents, so project callers filter on
   * any key today, and a list would stop that. An admin lists the fields in the module settings.
   */
  note?: 'module_accepts_any_key';
}

export interface TableImportResult {
  document: IRagDocument;
  import: IRagTableImport;
  filters: TableImportFilters;
}

export interface CreateTableInput {
  ragModuleKey: string;
  fileName: string;
  contentType?: string;
  data: Buffer;
  /** Validated here (validateTableSchema). */
  schema: unknown;
  /** Add the table's filterable keys to the module's filterable fields. Default true. */
  exposeFilters?: boolean;
  createdBy: string;
  /** The caller's access scope, for a knowledge base with access control. */
  access?: RagAccessScope;
  placement?: RagDocumentPlacementInput;
}

export interface ReimportTableInput {
  ragModuleKey: string;
  documentId: string;
  fileName: string;
  contentType?: string;
  data: Buffer;
  /** A changed schema; absent: the table's own. */
  schema?: unknown;
  exposeFilters?: boolean;
  updatedBy: string;
}

function readRecords(schema: TableSchemaInput, sheet: TableSheet): TableBuildResult {
  assertNotTruncated(sheet);
  const built = buildTableRecords(schema, sheet.rows);
  if (built.records.length === 0) {
    const first = built.errors[0];
    throw new RagTableError(
      'table_no_records',
      first ? `No row became a record. Row ${first.row}: ${first.message}` : 'The sheet has no data rows under its header row.',
    );
  }
  return built;
}

async function loadActiveModule(db: DatabaseProvider, ragModuleKey: string, projectId: string | undefined): Promise<IRagModule> {
  const ragModule = await db.findRagModuleByKey(ragModuleKey, projectId);
  if (!ragModule) throw new Error(`Knowledge Engine module "${ragModuleKey}" not found`);
  if (ragModule.status !== 'active') throw new RagModuleInactiveError();
  assertTablesAllowed(ragModule);
  return ragModule;
}

/** Writes rows in batches; between batches the document's `updatedAt` is stamped (the import's heartbeat). */
async function writeRows(db: DatabaseProvider, documentId: string, rows: Array<Omit<IRagChunk, '_id' | 'createdAt'>>): Promise<void> {
  for (let i = 0; i < rows.length; i += ROW_WRITE_BATCH) {
    if (i > 0 && !(await db.updateRagDocument(documentId, {}))) throw new RagDocumentGoneError();
    await db.bulkInsertRagChunks(rows.slice(i, i + ROW_WRITE_BATCH) as IRagChunk[]);
  }
}

/**
 * The module's guide gets the table's keys; with `exposeFilters`, its filterable fields too (see TableImportFilters).
 * Best effort, after the import is stored: a failure here costs the agents' description of the keys, not the import.
 */
async function applyTableFields(
  db: DatabaseProvider,
  ragModule: IRagModule,
  schema: TableSchemaInput,
  records: TableRecord[],
  exposeFilters: boolean,
): Promise<TableImportFilters> {
  const guide = tableFieldGuide(schema, records);
  const fields = Object.keys(guide);
  try {
    return await writeTableFields(db, ragModule, guide, fields, exposeFilters);
  } catch (error) {
    logger.warn('Failed to record the filterable keys of a table on its module', {
      ragModuleKey: ragModule.key,
      error: error instanceof Error ? error.message : error,
    });
    return { fields, exposed: false };
  }
}

async function writeTableFields(
  db: DatabaseProvider,
  ragModule: IRagModule,
  guide: ReturnType<typeof tableFieldGuide>,
  fields: string[],
  exposeFilters: boolean,
): Promise<TableImportFilters> {
  const updates: Partial<IRagModule> = { fieldGuide: mergeFieldGuide(ragModule.fieldGuide ?? undefined, guide) };
  let exposed = false;
  let note: TableImportFilters['note'];
  if (exposeFilters && fields.length > 0) {
    const current = ragModule.filterableFields ?? [];
    if (current.length > 0) {
      const merged = [...new Set([...current, ...fields])];
      if (merged.length !== current.length) updates.filterableFields = merged;
      exposed = true;
    } else if ((await db.countRagDocuments(ragModule.key, ragModule.projectId)) <= 1) {
      // The module's first document: nothing filters on other keys yet.
      updates.filterableFields = fields;
      exposed = true;
    } else {
      note = 'module_accepts_any_key';
    }
  }
  await db.updateRagModule(String(ragModule._id), updates);
  return { fields, exposed, ...(note ? { note } : {}) };
}

function storedSchema(schema: TableSchemaInput, sheetName: string, lastImport: IRagTableImport): IRagTableSchema {
  return {
    version: 1,
    title: schema.title,
    sheet: sheetName,
    headerRow: schema.headerRow,
    columns: schema.columns,
    lastImport,
  };
}

function importSummary(fileName: string, built: TableBuildResult, counts: Pick<IRagTableImport, 'added' | 'updated' | 'unchanged' | 'removed'>): IRagTableImport {
  return {
    at: new Date().toISOString(),
    fileName,
    rows: built.rows,
    ...counts,
    failed: built.failed,
    ...(built.errors.length > 0 ? { errors: built.errors } : {}),
  };
}

/**
 * A new table document from a spreadsheet: one sheet, under a schema the caller confirmed (see previewTableImport). The
 * document is answered `pending`; the ingest job embeds its records.
 */
export async function createTableDocument(
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  input: CreateTableInput,
): Promise<TableImportResult> {
  await assertServiceEnabled({ tenantDbName, tenantId }, 'rag');
  await enforceServiceQuota(
    { tenantDbName, tenantId, projectId },
    { domain: 'rag', resourceKey: input.ragModuleKey, cost: { requests: 1, units: 1 } },
  );
  const schema = validateTableSchema(input.schema);
  const workbook = await readTableWorkbook(input.fileName, input.data);
  const sheet = pickSheet(workbook, schema.sheet);
  const built = readRecords(schema, sheet);

  return runWithTenantScope(tenantDbName, async (db) => {
    const ragModule = await loadActiveModule(db, input.ragModuleKey, projectId);

    const placementCtx = { tenantDbName, tenantId, projectId, actor: input.createdBy };
    const callerScope = input.access ?? input.placement?.scope;
    const placement: PreparedRagPlacement | undefined = hasRagPlacement(input.placement)
      ? await prepareRagDocumentPlacement(db, placementCtx, ragModule, input.placement!, callerScope)
      : undefined;

    const lastImport = importSummary(input.fileName, built, {
      added: built.records.length,
      updated: 0,
      unchanged: 0,
      removed: 0,
    });
    const document = await db.createRagDocument({
      tenantId,
      projectId,
      ragModuleKey: ragModule.key,
      fileName: input.fileName,
      contentType: input.contentType,
      size: input.data.length,
      status: 'pending',
      tableSchema: storedSchema(schema, sheet.name, lastImport),
      metadata: {},
      createdBy: input.createdBy,
      // An own ACL starts closed: nobody reads the row until its entries are written just below.
      ...(placement ? ragPlacementRowFields(placement) : {}),
    });
    const documentId = String(document._id);

    try {
      if (placement) await commitRagDocumentPlacement(db, placementCtx, ragModule, document, placement);
      const owner = { tenantId, projectId, ragModuleKey: ragModule.key, documentId };
      await writeRows(db, documentId, built.records.flatMap((record) => pendingRecordRows(owner, record)));
    } catch (error) {
      await writeDocumentLifecycle(db, ragModule, documentId, {
        status: 'failed',
        errorMessage: error instanceof Error ? error.message : 'The table could not be stored',
      }).catch(() => undefined);
      throw error;
    }

    await publishRagIngestJob({ tenantDbName, tenantId, projectId, ragModuleKey: ragModule.key, documentId });
    const filters = await applyTableFields(db, ragModule, schema, built.records, input.exposeFilters !== false);
    logger.info('Table imported', { ragModuleKey: ragModule.key, documentId, records: built.records.length, failed: built.failed });
    return { document, import: lastImport, filters };
  });
}

interface StoredRecord {
  indexed: IRagChunk[];
  pending: IRagChunk[];
}

/**
 * A table document's records replaced by those of a new version of its file. Records are matched by key: an unchanged
 * one is left as it is, a changed one is written pending (its earlier version answers until the job embeds it), a new
 * one is written pending, and one that left the file goes with its vectors. Refused while another import or an
 * indexing run works on the table (`table_busy`).
 */
export async function reimportTableDocument(
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  input: ReimportTableInput,
): Promise<TableImportResult> {
  await assertServiceEnabled({ tenantDbName, tenantId }, 'rag');
  await enforceServiceQuota(
    { tenantDbName, tenantId, projectId },
    { domain: 'rag', resourceKey: input.ragModuleKey, cost: { requests: 1, units: 1 } },
  );
  const workbook = await readTableWorkbook(input.fileName, input.data);

  return runWithTenantScope(tenantDbName, async (db) => {
    const ragModule = await loadActiveModule(db, input.ragModuleKey, projectId);
    const current = await db.findRagDocumentById(input.documentId);
    if (!current || current.ragModuleKey !== ragModule.key) throw new RagDocumentGoneError();
    if (!current.tableSchema) throw new RagTableError('not_a_table', 'This document is not a table.');

    const schema = input.schema !== undefined
      ? validateTableSchema(input.schema)
      : { title: current.tableSchema.title, sheet: current.tableSchema.sheet, headerRow: current.tableSchema.headerRow, columns: current.tableSchema.columns };
    const sheet = pickSheet(workbook, schema.sheet);
    const built = readRecords(schema, sheet);
    // A row that is not a record (a value of the wrong type, no key, a repeated key) is not in `records`, and a stored
    // record without a row here is read as one that left the file and is deleted. A mistake in a cell must not delete
    // data, so a re-import with such rows changes nothing: the file is corrected and sent again.
    if (built.failed > 0) {
      const shown = built.errors.slice(0, 3).map((error) => `row ${error.row}: ${error.message}`).join('; ');
      throw new RagTableError(
        'table_rows_rejected',
        `${built.failed} row${built.failed === 1 ? '' : 's'} of the file ${built.failed === 1 ? 'is' : 'are'} not valid records, so nothing was changed `
        + `(an invalid row would otherwise delete its record). Correct the file and import it again. ${shown}`,
      );
    }

    // The table is this import's from here: another one, or an indexing run still alive, refuses it.
    const before = await writeDocumentLifecycle(db, ragModule, input.documentId, {
      status: 'processing',
      errorMessage: null as unknown as undefined, // clears the last error on every provider
      updatedBy: input.updatedBy,
    });
    if (!before) throw new RagDocumentGoneError();
    if (tableRunActive(before)) {
      throw new RagTableError('table_busy', 'This table is being imported or indexed. Try again when it is done.');
    }

    let counts: Pick<IRagTableImport, 'added' | 'updated' | 'unchanged' | 'removed'>;
    let toEmbed: number;
    try {
      ({ counts, toEmbed } = await applyImport(db, tenantDbName, tenantId, projectId, ragModule, input.documentId, built.records));
    } catch (error) {
      await writeDocumentLifecycle(db, ragModule, input.documentId, {
        status: 'failed',
        errorMessage: error instanceof Error ? error.message : 'The import failed',
      }).catch(() => undefined);
      throw error;
    }

    const lastImport = importSummary(input.fileName, built, counts);
    const common = {
      fileName: input.fileName,
      ...(input.contentType ? { contentType: input.contentType } : {}),
      size: input.data.length,
      tableSchema: storedSchema(schema, sheet.name, lastImport),
      updatedBy: input.updatedBy,
    };
    let document: IRagDocument | null;
    if (toEmbed > 0) {
      document = await writeDocumentLifecycle(db, ragModule, input.documentId, { status: 'pending', ...common });
      if (document) {
        await publishRagIngestJob({ tenantDbName, tenantId, projectId, ragModuleKey: ragModule.key, documentId: input.documentId });
      }
    } else {
      // Nothing to embed: the table is indexed as it stands.
      const { total } = await db.findRagChunksPageByDocumentId(input.documentId, { limit: 1, offset: 0 });
      document = await writeDocumentLifecycle(db, ragModule, input.documentId, {
        status: 'indexed',
        chunkCount: total,
        lastIndexedAt: new Date(),
        ...common,
      });
    }
    if (!document) throw new RagDocumentGoneError();

    const filters = await applyTableFields(db, ragModule, schema, built.records, input.exposeFilters !== false);
    logger.info('Table re-imported', { ragModuleKey: ragModule.key, documentId: input.documentId, ...counts, toEmbed });
    const updated = await db.findRagDocumentById(input.documentId);
    return { document: updated ?? document, import: lastImport, filters };
  });
}

/** The writes of a re-import (see reimportTableDocument). Answers the counts, and how many rows the job is to embed. */
async function applyImport(
  db: DatabaseProvider,
  tenantDbName: string,
  tenantId: string,
  projectId: string | undefined,
  ragModule: IRagModule,
  documentId: string,
  records: TableRecord[],
): Promise<{ counts: Pick<IRagTableImport, 'added' | 'updated' | 'unchanged' | 'removed'>; toEmbed: number }> {
  const stored = new Map<string, StoredRecord>();
  for (const row of await db.findRagChunksByDocumentId(documentId)) {
    if (!isTableRecordRow(row)) continue;
    const key = recordKeyOf(row);
    const entry = stored.get(key) ?? { indexed: [], pending: [] };
    (isPendingRecordRow(row) ? entry.pending : entry.indexed).push(row);
    stored.set(key, entry);
  }

  const counts = { added: 0, updated: 0, unchanged: 0, removed: 0 };
  const toWrite: TableRecord[] = [];
  /** Indexed rows whose vectors go now: of records that left the file. */
  const vectorsToRemove: string[] = [];
  /** Pending rows a newer version replaces (they have no vector). */
  const pendingToDelete: string[] = [];
  let pendingKept = 0;

  for (const record of records) {
    const entry = stored.get(record.key);
    if (!entry) {
      counts.added += 1;
      toWrite.push(record);
      continue;
    }
    // Waiting to be embedded with this very content: it stays.
    if (entry.pending.length > 0 && recordHashOf(entry.pending[0]) === record.hash) {
      counts[entry.indexed.length > 0 ? 'updated' : 'added'] += 1;
      pendingKept += entry.pending.length;
      continue;
    }
    pendingToDelete.push(...entry.pending.map((row) => row.vectorId));
    if (entry.indexed.length > 0 && recordHashOf(entry.indexed[0]) === record.hash) {
      counts.unchanged += 1;
      continue;
    }
    counts[entry.indexed.length > 0 ? 'updated' : 'added'] += 1;
    // The record's vectors keep their ids. Parts beyond its new length are not overwritten and stay answering with
    // the earlier version; the indexing run removes them once the new version is whole (tableIndex.ts).
    toWrite.push(record);
  }
  const keys = new Set(records.map((record) => record.key));
  for (const [key, entry] of stored) {
    if (keys.has(key)) continue;
    counts.removed += 1;
    vectorsToRemove.push(...entry.indexed.map((row) => row.vectorId));
    pendingToDelete.push(...entry.pending.map((row) => row.vectorId));
  }

  if (vectorsToRemove.length > 0) {
    const failed = await removeVectors(tenantDbName, tenantId, projectId, ragModule, vectorsToRemove, `re-import of table ${documentId}`);
    // A row whose vector could not be deleted stays: it names the vector, and the next import tries again.
    await db.deleteRagChunksByVectorIds(documentId, idsRemoved(vectorsToRemove, failed));
  }
  if (pendingToDelete.length > 0) await db.deleteRagChunksByVectorIds(documentId, pendingToDelete);

  const owner = { tenantId, projectId, ragModuleKey: ragModule.key, documentId };
  const rows = toWrite.flatMap((record) => pendingRecordRows(owner, record));
  await writeRows(db, documentId, rows);
  return { counts, toEmbed: rows.length + pendingKept };
}

/* ── Records view ────────────────────────────────────────────────────── */

export interface TableRecordPage {
  records: TableRecordView[];
  /** Record rows (parts) of the document, pending ones included. */
  total: number;
  limit: number;
  offset: number;
}

/** One page of a table document's record rows, in sheet order. */
export async function listTableRecords(
  tenantDbName: string,
  document: IRagDocument,
  page: { limit?: number; offset?: number } = {},
): Promise<TableRecordPage> {
  if (!document.tableSchema) throw new RagTableError('not_a_table', 'This document is not a table.');
  const limit = Math.min(Math.max(1, Math.floor(page.limit ?? TABLE_RECORDS_PAGE_DEFAULT)), TABLE_RECORDS_PAGE_MAX);
  const offset = Math.max(0, Math.floor(page.offset ?? 0));
  return runWithTenantScope(tenantDbName, async (db) => {
    const { chunks, total } = await db.findRagChunksPageByDocumentId(String(document._id), { limit, offset });
    return { records: chunks.filter(isTableRecordRow).map(recordViewOf), total, limit, offset };
  });
}

/** Whether an error is a table request's refusal (file, schema, size or state), with the status and code to answer. */
export function tableRefusalOf(error: unknown): { statusCode: number; code: string; message: string } | undefined {
  if (
    error instanceof TableFileError
    || error instanceof TableSchemaError
    || error instanceof TableTooLargeError
    || error instanceof RagTableError
  ) {
    return { statusCode: error.statusCode, code: error.code, message: error.message };
  }
  return undefined;
}
