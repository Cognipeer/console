/**
 * Reads the sheets of an uploaded spreadsheet (Excel .xlsx / .xlsm, legacy .xls, CSV / TSV) into rows of typed cells,
 * on the server, for the Knowledge Engine's table documents.
 *
 * The format is named from the bytes, not the file name (an export tool's ".xls" is often an .xlsx, or a CSV). An
 * Excel workbook is a ZIP container: what it unpacks to is measured first (files/zipGuard), as for every other
 * container the product opens, so a small file that inflates to gigabytes is turned away before a reader opens it.
 *
 * Cells keep their type: text, number, boolean, date (a JS Date) or null for an empty or error cell. A formula
 * reads as its result, rich text and hyperlinks as their text.
 */

import ExcelJS from 'exceljs';
import { readXls, XlsError, CellError, type Cell as XlsCell } from 'xls-reader';
import { inspectZip, startsLikeZip, type ZipLimits } from '@/lib/services/files/zipGuard';

export type TableCell = string | number | boolean | Date | null;

export interface TableSheet {
  name: string;
  /** The sheet's rows as they are, header row included, from the first row of the sheet. */
  rows: TableCell[][];
  /** More rows than were read (see `maxRows`). */
  truncated: boolean;
}

export interface TableWorkbook {
  format: 'xlsx' | 'xls' | 'csv';
  sheets: TableSheet[];
}

/** Rows read from one sheet at most, header rows included; the import's own limit is checked on the data rows. */
export const TABLE_SHEET_MAX_ROWS = 50_010;
/** Columns read from one sheet at most. */
export const TABLE_SHEET_MAX_COLUMNS = 200;

/** The file is not a spreadsheet this reader can open. The message is written for the person who uploaded it. */
export class TableFileError extends Error {
  readonly code = 'table_file_unreadable';
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'TableFileError';
  }
}

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

function sniff(data: Buffer): 'zip' | 'ole2' | 'html' | 'text' {
  if (startsLikeZip(data)) return 'zip';
  if (data.subarray(0, OLE2_MAGIC.length).equals(OLE2_MAGIC)) return 'ole2';
  const head = data.subarray(0, 512).toString('latin1');
  if (/^\s*(<!doctype|<html|<\?xml|<table|<meta|<body)/i.test(head)) return 'html';
  return 'text';
}

/* ── Cells ───────────────────────────────────────────────────────────── */

/** One exceljs cell value as a typed cell: rich text, formulas, hyperlinks and errors are unwrapped. */
function excelCell(value: unknown, depth = 0): TableCell {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (depth > 3 || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  if (Array.isArray(obj.richText)) {
    return obj.richText.map((part) => {
      const text = (part as Record<string, unknown> | null)?.text;
      return typeof text === 'string' ? text : '';
    }).join('');
  }
  if ('error' in obj) return null;
  if ('result' in obj) return excelCell(obj.result, depth + 1);
  // A formula that was never calculated has no result: nothing to read.
  if ('formula' in obj || 'sharedFormula' in obj) return null;
  if ('text' in obj) return excelCell(obj.text, depth + 1);
  return null;
}

function xlsCell(value: XlsCell): TableCell {
  if (value === null || value === undefined) return null;
  if (value instanceof CellError) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  return value;
}

/* ── Readers ─────────────────────────────────────────────────────────── */

async function readOoxml(data: Buffer, maxRows: number): Promise<TableSheet[]> {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(data as unknown as ArrayBuffer);
  } catch (error) {
    throw new TableFileError(
      `The Excel file could not be read (${error instanceof Error ? error.message : 'unknown error'}). `
      + 'Open it in Excel and save it again as .xlsx, or export it as .csv.',
    );
  }
  const visible = workbook.worksheets.filter((sheet) => sheet.state === undefined || sheet.state === 'visible');
  const sheets = visible.length > 0 ? visible : workbook.worksheets;
  return sheets.map((sheet) => {
    const width = Math.min(sheet.columnCount, TABLE_SHEET_MAX_COLUMNS);
    const last = Math.min(sheet.rowCount, maxRows);
    const rows: TableCell[][] = [];
    for (let r = 1; r <= last; r += 1) {
      const row = sheet.getRow(r);
      const cells: TableCell[] = [];
      for (let c = 1; c <= width; c += 1) {
        const cell = row.getCell(c);
        // exceljs leaves a falsy result (0, false, '') out of a formula's `value`; `result` keeps it.
        cells.push(excelCell(cell.type === ExcelJS.ValueType.Formula ? { result: cell.result } : cell.value));
      }
      rows.push(cells);
    }
    return { name: sheet.name, rows, truncated: sheet.rowCount > maxRows };
  });
}

function readLegacyXls(data: Buffer, maxRows: number): TableSheet[] {
  let parsed;
  try {
    parsed = readXls(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  } catch (error) {
    if (error instanceof XlsError) {
      throw new TableFileError(
        'This Excel file could not be read. It is either damaged or saved in a format older than Excel 97. '
        + 'Open it in Excel and save it again as .xlsx.',
      );
    }
    throw error;
  }
  const visible = parsed.sheets.filter((sheet) => sheet.visibility === 'visible');
  return (visible.length > 0 ? visible : parsed.sheets).map((sheet) => ({
    name: sheet.name,
    rows: sheet.rows.slice(0, maxRows).map((row) => row.slice(0, TABLE_SHEET_MAX_COLUMNS).map(xlsCell)),
    truncated: sheet.rows.length > maxRows,
  }));
}

/** UTF-8 when the bytes are UTF-8 (a BOM is dropped); otherwise Windows-1254, what Excel in Turkish saves a CSV as. */
export function decodeTableText(data: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(data);
  } catch {
    try {
      return new TextDecoder('windows-1254').decode(data);
    } catch {
      return data.toString('latin1');
    }
  }
}

const DELIMITERS = [',', ';', '\t', '|'] as const;

/** The delimiter of a delimited text: the candidate found most often outside quotes in its first line. */
export function detectDelimiter(text: string, fileName: string): string {
  if (/\.tsv$/i.test(fileName)) return '\t';
  let line = '';
  let quoted = false;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    if (!quoted && (char === '\n' || char === '\r')) break;
    line += quoted ? '' : char;
  }
  let best: string = ',';
  let bestCount = 0;
  for (const candidate of DELIMITERS) {
    const count = line.split(candidate).length - 1;
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

/** RFC 4180 rows of a delimited text: quoted fields may hold the delimiter, line breaks and doubled quotes. */
export function parseDelimited(text: string, delimiter: string, maxRows: number): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const pushRow = () => {
    row.push(field);
    field = '';
    rows.push(row.length > TABLE_SHEET_MAX_COLUMNS ? row.slice(0, TABLE_SHEET_MAX_COLUMNS) : row);
    row = [];
  };
  while (i < source.length) {
    const char = source[i];
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      field += char;
      i += 1;
      continue;
    }
    if (char === '"' && field === '') {
      quoted = true;
      i += 1;
      continue;
    }
    if (char === delimiter) {
      row.push(field);
      field = '';
      i += 1;
      continue;
    }
    if (char === '\r' || char === '\n') {
      pushRow();
      if (rows.length >= maxRows) {
        const rest = source.slice(i).replace(/^\r?\n/, '');
        return { rows, truncated: rest.trim().length > 0 };
      }
      i += char === '\r' && source[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    field += char;
    i += 1;
  }
  if (field !== '' || row.length > 0) pushRow();
  return { rows, truncated: false };
}

/**
 * The sheets of a spreadsheet file. A CSV is one sheet named after the file. Throws TableFileError, with a sentence
 * for people, for a file that is not a readable spreadsheet or that unpacks to more than the limits allow.
 */
export async function readTableWorkbook(
  fileName: string,
  data: Buffer,
  options: { maxRows?: number; zipLimits?: ZipLimits } = {},
): Promise<TableWorkbook> {
  const maxRows = options.maxRows ?? TABLE_SHEET_MAX_ROWS;
  if (data.length === 0) throw new TableFileError('The file is empty.');
  switch (sniff(data)) {
    case 'zip': {
      const verdict = await inspectZip(data, options.zipLimits);
      if (verdict.kind === 'too_large') {
        throw new TableFileError(`The workbook unpacks to more than ${Math.round(verdict.limitBytes / (1024 * 1024))} MB, so it was not read.`);
      }
      if (verdict.kind === 'too_many_entries') {
        throw new TableFileError(`The workbook is made of more than ${verdict.limit} parts, so it was not read.`);
      }
      if (verdict.kind === 'unreadable') {
        throw new TableFileError(`The workbook could not be checked before reading (${verdict.reason}), so it was not read.`);
      }
      return { format: 'xlsx', sheets: await readOoxml(data, maxRows) };
    }
    case 'ole2':
      return { format: 'xls', sheets: readLegacyXls(data, maxRows) };
    case 'html':
      throw new TableFileError(
        'This file is an HTML table saved with a spreadsheet extension. Open it in Excel and save it as .xlsx or .csv.',
      );
    default: {
      if (data.includes(0)) {
        throw new TableFileError('This file is not a readable spreadsheet. Save it as .xlsx or .csv and upload it again.');
      }
      const text = decodeTableText(data);
      const { rows, truncated } = parseDelimited(text, detectDelimiter(text, fileName), maxRows);
      const name = fileName.replace(/\.[^.]+$/, '') || 'Sheet1';
      return { format: 'csv', sheets: [{ name, rows, truncated }] };
    }
  }
}
