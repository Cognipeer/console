/**
 * The rows of a sheet as the records of a Knowledge Engine table document.
 *
 * A record is one data row: its key (the key column's value, or a hash of the row when the table has no key column),
 * its typed values, the values its vector carries for filters, and its text. The text starts with the table's title
 * and key and lists the kept columns as "Column: value" lines, so a record is understood on its own: a spreadsheet
 * row without its header ("| 189.9 | 0 |") means nothing to a model. Only the searched columns are embedded; the
 * filter and display columns are in the text the model reads with a match.
 *
 * A row too long for one embedding is split into parts, each starting with the title line. The hash covers what is
 * written for the record (its parts and filter values), so an import embeds again exactly the rows that changed.
 */

import { createHash } from 'node:crypto';
import type { IRagChunk, IRagTableColumn } from '@/lib/database';
import type { TableCell } from './tableSheet';
import {
  TABLE_KEY_MAX_CHARS,
  TABLE_MAX_DATA_ROWS,
  TableSchemaError,
  booleanOf,
  cellText,
  dateOf,
  headerNames,
  isFilterRole,
  isSearchRole,
  numberOf,
  sheetWidth,
  type TableSchemaInput,
} from './tableSchema';

/** Characters of one part of a record at most (its title line included). */
export const TABLE_PART_MAX_CHARS = 6_000;
/** Parts of one record at most; a row longer than that is cut at the end. */
export const TABLE_MAX_PARTS = 8;
/** Row errors kept to show the person who imported the table. */
export const TABLE_MAX_REPORTED_ERRORS = 50;

export type TableValue = string | number | boolean;

export interface TableRecordPart {
  /** 0-based. */
  index: number;
  /** What the model reads with a match: the title line and every kept column of this part. */
  content: string;
  /** What is embedded: the title line and the searched columns of this part. Empty: the part is not embedded. */
  embedText: string;
}

export interface TableRecord {
  key: string;
  /** 1-based row of the sheet. */
  rowNumber: number;
  /** sha256 of what is written for the record. */
  hash: string;
  /** The kept columns' values by metadata key (empty cells absent). Dates are ISO strings. */
  fields: Record<string, TableValue>;
  /** The values the record's vectors carry for filters (key and filter columns, empty cells absent). */
  filters: Record<string, TableValue>;
  parts: TableRecordPart[];
}

export interface TableRowError {
  row: number;
  message: string;
}

export interface TableBuildResult {
  records: TableRecord[];
  /** Data rows read (blank rows not counted). */
  rows: number;
  /** Rows that are not records, and the first of their reasons. */
  failed: number;
  errors: TableRowError[];
}

/** The table has more data rows than one table may hold. */
export class TableTooLargeError extends Error {
  readonly code = 'table_too_large';
  readonly statusCode = 413;
  constructor(readonly rows: number) {
    super(`The table has more than ${TABLE_MAX_DATA_ROWS.toLocaleString('en-US')} data rows. Split it into smaller files.`);
    this.name = 'TableTooLargeError';
  }
}

type Normalized = { value: TableValue | null } | { error: string };

/** One cell read as its column's type: null for an empty cell, or why it is not of that type. */
export function normalizeTableCell(cell: TableCell, column: Pick<IRagTableColumn, 'name' | 'type'>): Normalized {
  const text = cellText(cell);
  if (text === '') return { value: null };
  switch (column.type) {
    case 'number': {
      const value = numberOf(cell);
      return value === undefined ? { error: `${column.name}: "${clip(text)}" is not a number` } : { value };
    }
    case 'date': {
      const value = dateOf(cell);
      return value === undefined ? { error: `${column.name}: "${clip(text)}" is not a date` } : { value };
    }
    case 'boolean': {
      const value = booleanOf(cell);
      return value === undefined ? { error: `${column.name}: "${clip(text)}" is not yes or no` } : { value };
    }
    default:
      return { value: text };
  }
}

function clip(text: string): string {
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

function valueText(value: TableValue): string {
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  return String(value);
}

/** The id of one part of a record, written on its chunk row and its vector. */
export function recordVectorId(ragModuleKey: string, documentId: string, key: string, part: number): string {
  const digest = createHash('sha256').update(key, 'utf-8').digest('hex').slice(0, 24);
  return `${ragModuleKey}:${documentId}:r:${digest}:${part}`;
}

/** Where a part sits in the document's chunk order: by sheet row, then by part. */
export function recordChunkIndex(rowNumber: number, part: number): number {
  return rowNumber * 100 + part;
}

interface Line {
  text: string;
  embed: boolean;
}

/** A line cut at whitespace into pieces of at most `max` characters. */
function cutLine(text: string, max: number): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf(' ', max);
    if (cut < max / 2) cut = max;
    pieces.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

/** The parts of a record: its lines packed under the title line, each part at most TABLE_PART_MAX_CHARS. */
function packParts(title: string, lines: Line[]): TableRecordPart[] {
  const room = Math.max(200, TABLE_PART_MAX_CHARS - title.length - 1);
  const pieces: Line[] = lines.flatMap((line) => cutLine(line.text, room).map((text) => ({ text, embed: line.embed })));
  const groups: Line[][] = [];
  let current: Line[] = [];
  let size = 0;
  for (const piece of pieces) {
    if (current.length > 0 && size + piece.text.length + 1 > room) {
      groups.push(current);
      current = [];
      size = 0;
    }
    current.push(piece);
    size += piece.text.length + 1;
  }
  if (current.length > 0 || groups.length === 0) groups.push(current);
  return groups.slice(0, TABLE_MAX_PARTS).map((group, index) => {
    const content = [title, ...group.map((line) => line.text)].join('\n');
    const searched = group.filter((line) => line.embed).map((line) => line.text);
    // Only searched columns are embedded. The first part always has its title line (the record's key reads as its name);
    // a later part with no searched line holds shown-only or filter-only text for the reader and is not embedded
    // (embedText ''): no vector, so that text never influences which records match.
    const embedText = searched.length > 0 || index === 0 ? [title, ...searched].join('\n') : '';
    return { index, content, embedText };
  });
}

function recordHash(parts: TableRecordPart[], filters: Record<string, TableValue>): string {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part.embedText).update('\u0000').update(part.content).update('\u0001');
  hash.update(JSON.stringify(Object.entries(filters).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
  return hash.digest('hex');
}

/** The column names of a sheet's header row, as the schema must name them. */
export function sheetHeader(rows: TableCell[][], headerRow: number): string[] {
  return headerNames(rows[headerRow - 1], sheetWidth(rows, headerRow));
}

/**
 * The records of a sheet under a schema. Every schema column must be a column of the sheet's header row (TableSchemaError
 * otherwise); columns of the sheet the schema does not list are not read. A row with a value that is not of its
 * column's type, without a key, or with a key an earlier row has, is not a record: it is counted in `failed` and the
 * first TABLE_MAX_REPORTED_ERRORS reasons are kept. Blank rows are skipped. More than TABLE_MAX_DATA_ROWS data rows
 * throw TableTooLargeError.
 */
export function buildTableRecords(schema: TableSchemaInput, rows: TableCell[][]): TableBuildResult {
  const header = sheetHeader(rows, schema.headerRow);
  const indexOf = new Map(header.map((name, index) => [name, index]));
  const missing = schema.columns.filter((column) => column.role !== 'ignore' && !indexOf.has(column.name));
  if (missing.length > 0) {
    throw new TableSchemaError(
      `The sheet has no column ${missing.map((column) => `"${column.name}"`).join(', ')} in row ${schema.headerRow}.`,
    );
  }
  const kept = schema.columns.filter((column) => column.role !== 'ignore');
  const keyColumn = kept.find((column) => column.role === 'key');

  const records: TableRecord[] = [];
  const errors: TableRowError[] = [];
  const firstRowOfKey = new Map<string, number>();
  let dataRows = 0;
  let failed = 0;
  const fail = (row: number, message: string) => {
    failed += 1;
    if (errors.length < TABLE_MAX_REPORTED_ERRORS) errors.push({ row, message });
  };

  for (let r = schema.headerRow; r < rows.length; r += 1) {
    const row = rows[r] ?? [];
    const rowNumber = r + 1;
    if (row.every((cell) => cellText(cell) === '')) continue;
    dataRows += 1;
    if (dataRows > TABLE_MAX_DATA_ROWS) throw new TableTooLargeError(dataRows);

    const fields: Record<string, TableValue> = {};
    const filters: Record<string, TableValue> = {};
    const lines: Line[] = [];
    let rowError: string | undefined;
    for (const column of kept) {
      const normalized = normalizeTableCell(row[indexOf.get(column.name)!] ?? null, column);
      if ('error' in normalized) {
        rowError ??= normalized.error;
        continue;
      }
      if (normalized.value === null) continue;
      fields[column.field] = normalized.value;
      if (isFilterRole(column.role)) filters[column.field] = normalized.value;
      if (column.role !== 'key') {
        lines.push({ text: `${column.name}: ${valueText(normalized.value)}`, embed: isSearchRole(column.role) });
      }
    }
    if (rowError) {
      fail(rowNumber, rowError);
      continue;
    }

    let key: string;
    if (keyColumn) {
      const value = fields[keyColumn.field];
      if (value === undefined) {
        fail(rowNumber, `${keyColumn.name}: the key is empty`);
        continue;
      }
      key = valueText(value);
      if (key.length > TABLE_KEY_MAX_CHARS) {
        fail(rowNumber, `${keyColumn.name}: the key is longer than ${TABLE_KEY_MAX_CHARS} characters`);
        continue;
      }
    } else {
      // No key column: the row is its own identity, so a changed row is a new record and the old one goes.
      key = `row:${createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 32)}`;
    }
    const earlier = firstRowOfKey.get(key);
    if (earlier !== undefined) {
      fail(rowNumber, keyColumn
        ? `${keyColumn.name}: "${clip(key)}" is also the key of row ${earlier}`
        : `the same as row ${earlier}`);
      continue;
    }
    firstRowOfKey.set(key, rowNumber);

    const title = keyColumn ? `${schema.title} · ${key}` : schema.title;
    const parts = packParts(title, lines);
    records.push({ key, rowNumber, hash: recordHash(parts, filters), fields, filters, parts });
  }

  return { records, rows: dataRows, failed, errors };
}

/* ── Chunk rows ──────────────────────────────────────────────────────── */

/**
 * A table document keeps its records in `rag_chunks`, one row per part, under the part's own vector id
 * (`recordVectorId`): a record keeps its ids from one import to the next, so an import replaces exactly the vectors of
 * the rows that changed. An import writes a new or changed part as a PENDING row, under its id with PENDING_SUFFIX,
 * which no vector has; the ingest job embeds it, writes its vector, and writes the row again under its own id. Until
 * then the record's earlier version keeps answering.
 */
export const PENDING_SUFFIX = ':pending';

/** Chunk-row metadata of one part of a record. */
export interface TableRowMetadata {
  _recordKey: string;
  _recordHash: string;
  /** 1-based row of the sheet. */
  _row: number;
  _part: number;
  _parts: number;
  /** The values the part's vector carries for filters. */
  _filters: Record<string, TableValue>;
  /** What is embedded, when it is not the row's content (the record has display columns). */
  _embedText?: string;
  /** The record's values: on its first part only (what the records view shows). */
  _fields?: Record<string, TableValue>;
  /** Written by an import and not embedded yet. */
  _pending?: true;
}

type ChunkRow = Omit<IRagChunk, '_id' | 'createdAt'>;

function rowMetadata(row: Pick<IRagChunk, 'metadata'> | undefined): Partial<TableRowMetadata> {
  return (row?.metadata ?? {}) as Partial<TableRowMetadata>;
}

/** Whether a chunk row is a part of a table record. */
export function isTableRecordRow(row: Pick<IRagChunk, 'metadata'> | undefined): boolean {
  return typeof rowMetadata(row)._recordKey === 'string';
}

/** Whether a record row was written by an import and is still to be embedded. */
export function isPendingRecordRow(row: Pick<IRagChunk, 'metadata'>): boolean {
  return rowMetadata(row)._pending === true;
}

/** The vector id of a record row once it is embedded (a pending row's id without PENDING_SUFFIX). */
export function indexedVectorIdOf(row: Pick<IRagChunk, 'vectorId'>): string {
  return row.vectorId.endsWith(PENDING_SUFFIX) ? row.vectorId.slice(0, -PENDING_SUFFIX.length) : row.vectorId;
}

export function recordKeyOf(row: Pick<IRagChunk, 'metadata'>): string {
  return String(rowMetadata(row)._recordKey);
}

export function recordPartOf(row: Pick<IRagChunk, 'metadata'>): number {
  return Number(rowMetadata(row)._part ?? 0);
}

export function recordHashOf(row: Pick<IRagChunk, 'metadata'>): string | undefined {
  return rowMetadata(row)._recordHash;
}

/** What a record row's vector is made of. */
export function embedTextOf(row: Pick<IRagChunk, 'content' | 'metadata'>): string {
  const embedText = rowMetadata(row)._embedText;
  return typeof embedText === 'string' ? embedText : row.content;
}

/**
 * The vector ids of every part of the record a row belongs to (its own included), by the row's part count. They are
 * looked up as rows and filtered to the row's own version (`recordPartsText`).
 */
export function recordPartVectorIds(row: Pick<IRagChunk, 'ragModuleKey' | 'documentId' | 'metadata'>): string[] {
  const parts = Math.max(1, Number(rowMetadata(row)._parts ?? 1));
  return Array.from({ length: parts }, (_, part) => recordVectorId(row.ragModuleKey, row.documentId, recordKeyOf(row), part));
}

/**
 * What a reader gets when a record matches: all its parts of the matched row's version, in order. Every part after the
 * first starts with the title line the first one has, which is dropped. Shown-only text sits in parts that have no
 * vector, so this is the only way it reaches the reader. `parts` may hold the parts of other matches (other documents,
 * other modules, the same key): only the matched row's own record is taken.
 */
export function recordPartsText(matched: IRagChunk, parts: IRagChunk[]): string {
  const hash = recordHashOf(matched);
  const sameRecord = (part: IRagChunk) =>
    String(part.documentId) === String(matched.documentId)
    && part.ragModuleKey === matched.ragModuleKey
    && recordKeyOf(part) === recordKeyOf(matched)
    && recordHashOf(part) === hash;
  const whole = parts
    .filter((part) => !isPendingRecordRow(part) && sameRecord(part))
    .sort((a, b) => recordPartOf(a) - recordPartOf(b));
  if (whole.length <= 1) return matched.content;
  return whole.map((part, i) => (i === 0 ? part.content : part.content.slice(part.content.indexOf('\n') + 1))).join('\n');
}

/** Whether a record row has a vector: a part of shown-only or filter-only text has none (see packParts). */
export function isEmbeddedRecordRow(row: Pick<IRagChunk, 'content' | 'metadata'>): boolean {
  return embedTextOf(row) !== '';
}

/**
 * The metadata of a record row's vector: the record's filter values, then the keys every Knowledge Engine vector
 * carries (last, so a column never stands in for them; a field key cannot start with "_" anyway).
 */
export function recordVectorMetadata(
  row: Pick<IRagChunk, 'chunkIndex' | 'metadata'>,
  owner: { ragModuleKey: string; documentId: string; fileName: string },
): Record<string, unknown> {
  const meta = rowMetadata(row);
  return {
    ...(meta._filters ?? {}),
    _ragModule: owner.ragModuleKey,
    _documentId: owner.documentId,
    _fileName: owner.fileName,
    _chunkIndex: row.chunkIndex,
    _recordKey: meta._recordKey,
  };
}

/** The pending rows an import writes for a record: one per part. */
export function pendingRecordRows(
  owner: { tenantId: string; projectId?: string; ragModuleKey: string; documentId: string },
  record: TableRecord,
): ChunkRow[] {
  return record.parts.map((part) => {
    const metadata: TableRowMetadata = {
      _recordKey: record.key,
      _recordHash: record.hash,
      _row: record.rowNumber,
      _part: part.index,
      _parts: record.parts.length,
      _filters: record.filters,
      ...(part.embedText !== part.content ? { _embedText: part.embedText } : {}),
      ...(part.index === 0 ? { _fields: record.fields } : {}),
      _pending: true,
    };
    return {
      tenantId: owner.tenantId,
      ...(owner.projectId ? { projectId: owner.projectId } : {}),
      ragModuleKey: owner.ragModuleKey,
      documentId: owner.documentId,
      chunkIndex: recordChunkIndex(record.rowNumber, part.index),
      vectorId: `${recordVectorId(owner.ragModuleKey, owner.documentId, record.key, part.index)}${PENDING_SUFFIX}`,
      content: part.content,
      charStart: 0,
      charEnd: part.content.length,
      metadata: metadata as unknown as Record<string, unknown>,
    };
  });
}

/** A pending row as it is written once its vector is: under its own id, no longer pending. */
export function indexedRecordRow(row: IRagChunk): ChunkRow {
  const metadata: Partial<TableRowMetadata> = { ...rowMetadata(row) };
  delete metadata._pending;
  const indexed: IRagChunk = { ...row, vectorId: indexedVectorIdOf(row), metadata: metadata as Record<string, unknown> };
  // A new row: the provider gives it its own id and time.
  delete indexed._id;
  delete indexed.createdAt;
  return indexed;
}

/** One record as the records view lists it. */
export interface TableRecordView {
  key: string;
  row: number;
  part: number;
  parts: number;
  pending: boolean;
  /** The record's values (first part only). */
  fields?: Record<string, TableValue>;
  content: string;
}

export function recordViewOf(row: IRagChunk): TableRecordView {
  const meta = rowMetadata(row);
  return {
    key: String(meta._recordKey),
    row: Number(meta._row ?? 0),
    part: Number(meta._part ?? 0),
    parts: Number(meta._parts ?? 1),
    pending: meta._pending === true,
    ...(meta._fields ? { fields: meta._fields } : {}),
    content: row.content,
  };
}

/** Characters of a table document's text at most, as a reader gets it whole. */
export const TABLE_TEXT_MAX_CHARS = 2_000_000;

/**
 * A table document's text, for the reads that hand a document's text over (agent tools, MCP): its records in sheet
 * order, one block each, the indexed version of each (a pending row is the next version, not embedded yet).
 */
export function tableDocumentText(rows: IRagChunk[]): string {
  const indexed = rows
    .filter((row) => isTableRecordRow(row) && !isPendingRecordRow(row))
    .sort((a, b) => a.chunkIndex - b.chunkIndex);
  const blocks: string[] = [];
  let size = 0;
  for (const row of indexed) {
    if (size + row.content.length + 2 > TABLE_TEXT_MAX_CHARS) {
      blocks.push('…');
      break;
    }
    blocks.push(row.content);
    size += row.content.length + 2;
  }
  return blocks.join('\n\n');
}
