/**
 * The schema of a Knowledge Engine table document: its title, the sheet and header row it is read from, and per
 * column its metadata key, type and role (see IRagTableSchema). Proposed from a sheet for the upload wizard, and
 * validated as one piece whenever a caller sends one.
 */

import type {
  IRagTableColumn,
  IRagTableSchema,
  RagTableColumnRole,
  RagTableColumnType,
} from '@/lib/database';
import type { TableCell } from './tableSheet';

/** Data rows of one table at most (blank rows not counted). */
export const TABLE_MAX_DATA_ROWS = 50_000;
/** Columns of one table at most. */
export const TABLE_MAX_COLUMNS = 200;
/** Columns a filter can name (key, filter and filter + text columns together): each is metadata of every vector. */
export const TABLE_MAX_FILTER_COLUMNS = 20;
/** Distinct values a list (`enum`) column has at most. */
export const TABLE_ENUM_MAX_VALUES = 20;
/** Characters of one value of a list column at most. */
export const TABLE_ENUM_MAX_VALUE_CHARS = 60;
/** Characters of a record key at most. */
export const TABLE_KEY_MAX_CHARS = 256;
const TITLE_MAX_CHARS = 120;
const COLUMN_NAME_MAX_CHARS = 200;
const DESCRIPTION_MAX_CHARS = 300;
const HEADER_ROW_MAX = 1000;
const FIELD_KEY_MAX_CHARS = 48;

export const TABLE_COLUMN_TYPES: readonly RagTableColumnType[] = ['text', 'number', 'date', 'boolean', 'enum'];
export const TABLE_COLUMN_ROLES: readonly RagTableColumnRole[] = ['key', 'text', 'filter', 'filter_text', 'display', 'ignore'];

/** A schema a caller sent that cannot be used. The message names the field. */
export class TableSchemaError extends Error {
  readonly code = 'table_schema_invalid';
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'TableSchemaError';
  }
}

/** Roles whose value is written to the vector's metadata (and so can be filtered on). */
export function isFilterRole(role: RagTableColumnRole): boolean {
  return role === 'key' || role === 'filter' || role === 'filter_text';
}

/** Roles whose value is part of the embedded text. */
export function isSearchRole(role: RagTableColumnRole): boolean {
  return role === 'text' || role === 'filter_text';
}

/* ── Cells as text ───────────────────────────────────────────────────── */

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** A date as ISO: the day alone when it has no time of day (spreadsheet dates are UTC midnights). */
export function isoOfDate(value: Date): string {
  const day = `${value.getUTCFullYear()}-${pad2(value.getUTCMonth() + 1)}-${pad2(value.getUTCDate())}`;
  const h = value.getUTCHours();
  const m = value.getUTCMinutes();
  const s = value.getUTCSeconds();
  return h || m || s ? `${day}T${pad2(h)}:${pad2(m)}:${pad2(s)}Z` : day;
}

/** A cell as the text a person reads in the sheet. */
export function cellText(cell: TableCell): string {
  if (cell === null || cell === undefined) return '';
  if (cell instanceof Date) return isoOfDate(cell);
  if (typeof cell === 'number') return Number.isInteger(cell) ? String(cell) : String(Number(cell.toPrecision(15)));
  if (typeof cell === 'boolean') return cell ? 'true' : 'false';
  return cell.trim();
}

/** The column names of a header row: empty cells become "Column N", a repeated name gets " (2)", " (3)"… */
export function headerNames(row: TableCell[] | undefined, width: number): string[] {
  const seen = new Map<string, number>();
  const names: string[] = [];
  for (let i = 0; i < width; i += 1) {
    const base = (cellText(row?.[i] ?? null).replace(/\s+/g, ' ') || `Column ${i + 1}`).slice(0, COLUMN_NAME_MAX_CHARS);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    names.push(count === 1 ? base : `${base} (${count})`);
  }
  return names;
}

/** How many columns a sheet's rows span, from its header row down (trailing empty columns not counted). */
export function sheetWidth(rows: TableCell[][], headerRow: number): number {
  let width = 0;
  for (let r = headerRow - 1; r < rows.length; r += 1) {
    const row = rows[r] ?? [];
    for (let c = row.length - 1; c >= width; c -= 1) {
      if (cellText(row[c]) !== '') {
        width = c + 1;
        break;
      }
    }
  }
  return Math.min(width, TABLE_MAX_COLUMNS);
}

/* ── Metadata keys ───────────────────────────────────────────────────── */

/** Letters NFKD does not take apart. (Lower-cased with the Turkish rules first: "I" is "ı", "İ" is "i".) */
const FOLD: Record<string, string> = {
  'ı': 'i', 'ß': 'ss', 'æ': 'ae', 'ø': 'o', 'œ': 'oe', 'đ': 'd', 'ł': 'l',
};

/**
 * A column name as a metadata key: lower-case ASCII letters, digits and `_`, at most 48 characters, never starting
 * with `_` (those keys are reserved) and unique among `taken` (which it is added to). "Fiyat (TL)" → `fiyat_tl`.
 */
export function fieldKeyOf(name: string, taken: Set<string>): string {
  const folded = name
    .toLocaleLowerCase('tr-TR')
    .replace(/[ıßæøœđł]/g, (char) => FOLD[char] ?? char)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  let base = folded || 'column';
  if (/^[0-9]/.test(base)) base = `c_${base}`;
  base = base.slice(0, FIELD_KEY_MAX_CHARS).replace(/_+$/, '') || 'column';
  let key = base;
  for (let n = 2; taken.has(key); n += 1) {
    const suffix = `_${n}`;
    key = `${base.slice(0, FIELD_KEY_MAX_CHARS - suffix.length)}${suffix}`;
  }
  taken.add(key);
  return key;
}

const FIELD_KEY = /^[a-z0-9][a-z0-9_]{0,47}$/;

/* ── Values ──────────────────────────────────────────────────────────── */

const TRUE_WORDS = new Set(['true', 'yes', 'y', 'evet', 'e', 'var', 'doğru', 'dogru', '1', 'x', '✓', '✔']);
const FALSE_WORDS = new Set(['false', 'no', 'n', 'hayır', 'hayir', 'h', 'yok', 'yanlış', 'yanlis', '0']);

/** A cell as a boolean, or undefined when it is none. */
export function booleanOf(cell: TableCell): boolean | undefined {
  if (typeof cell === 'boolean') return cell;
  if (typeof cell === 'number') return cell === 1 ? true : cell === 0 ? false : undefined;
  if (typeof cell !== 'string') return undefined;
  const word = cell.trim().toLocaleLowerCase('tr-TR');
  if (TRUE_WORDS.has(word)) return true;
  if (FALSE_WORDS.has(word)) return false;
  return undefined;
}

const CURRENCY_AT_EDGE = /^(₺|\$|€|£|TL|TRY|USD|EUR|GBP)|(₺|\$|€|£|TL|TRY|USD|EUR|GBP)$/i;

/**
 * A cell as a number, or undefined when it is none. Text is read the way people type numbers: "1.234,56" and
 * "1,234.56", a currency sign or code, a percent sign ("12,5%" is 12.5), spaces as thousands separators.
 */
export function numberOf(cell: TableCell): number | undefined {
  if (typeof cell === 'number') return Number.isFinite(cell) ? cell : undefined;
  if (typeof cell !== 'string') return undefined;
  let text = cell.trim()
    .replace(/^(₺|\$|€|£|TL|TRY|USD|EUR|GBP)\s*/i, '')
    .replace(/\s*(₺|\$|€|£|TL|TRY|USD|EUR|GBP|%)$/i, '')
    .replace(/[\s ']/g, '');
  // An amount of money with one dot and three digits after it ("1.250 TL") is written with a thousands separator.
  if (CURRENCY_AT_EDGE.test(cell.trim()) && /^[-+]?\d{1,3}\.\d{3}$/.test(text)) text = text.replace('.', '');
  if (!/^[-+]?[0-9.,]+$/.test(text) || !/[0-9]/.test(text)) return undefined;
  const lastComma = text.lastIndexOf(',');
  const lastDot = text.lastIndexOf('.');
  if (lastComma >= 0 && lastDot >= 0) {
    // Both: the later one is the decimal separator.
    text = lastComma > lastDot ? text.replace(/\./g, '').replace(',', '.') : text.replace(/,/g, '');
  } else if (lastComma >= 0) {
    const commas = text.split(',').length - 1;
    const tail = text.length - lastComma - 1;
    // "1,234,567" and "1,234" are thousands; "12,5" and "0,125" are decimals.
    text = commas > 1 || (tail === 3 && !/^[-+]?0,/.test(text)) ? text.replace(/,/g, '') : text.replace(',', '.');
  } else if (lastDot >= 0) {
    const dots = text.split('.').length - 1;
    // "1.234.567" is thousands; "1.234" stays a decimal (what a program writes), as does "12.5".
    if (dots > 1) text = text.replace(/\./g, '');
  }
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

/** Excel's serial day numbers that read as dates between 1955 and 2119. */
const SERIAL_MIN = 20_000;
const SERIAL_MAX = 80_000;
const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30);

/** A cell as an ISO date (or date-time), or undefined when it is none. */
export function dateOf(cell: TableCell): string | undefined {
  if (cell instanceof Date) return Number.isNaN(cell.getTime()) ? undefined : isoOfDate(cell);
  if (typeof cell === 'number') {
    if (cell < SERIAL_MIN || cell > SERIAL_MAX) return undefined;
    return isoOfDate(new Date(EXCEL_EPOCH_MS + Math.round(cell * 86_400_000)));
  }
  if (typeof cell !== 'string') return undefined;
  const text = cell.trim();
  let match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(text);
  if (match) {
    const [, y, mo, d, h, mi, s, zone] = match;
    if (!h) return validDay(Number(y), Number(mo), Number(d));
    const parsed = new Date(`${y}-${mo}-${d}T${h}:${mi}:${s ?? '00'}${zone ?? 'Z'}`);
    return Number.isNaN(parsed.getTime()) ? undefined : isoOfDate(parsed);
  }
  // Day first, as written in Turkey and most of Europe: 31.12.2026, 31/12/2026, 31-12-2026.
  match = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec(text);
  if (match) return validDay(Number(match[3]), Number(match[2]), Number(match[1]));
  return undefined;
}

function validDay(year: number, month: number, day: number): string | undefined {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return isoOfDate(date);
}

/* ── Proposal ────────────────────────────────────────────────────────── */

const INFER_SAMPLE = 1000;
const KEY_NAME = /^(id|key|kod|code|sku|no|numara|number|anahtar|referans|ref|barkod|barcode)$|(_| |^)(id|kod|code|sku|no|numarası|number)$/i;

/** The type that reads every non-empty value of a column (in a sample of its rows). */
export function inferColumnType(values: TableCell[]): RagTableColumnType {
  const present = values.filter((value) => cellText(value) !== '').slice(0, INFER_SAMPLE);
  if (present.length === 0) return 'text';
  if (present.every((value) => typeof value === 'boolean')) return 'boolean';
  if (present.every((value) => value instanceof Date || (typeof value === 'string' && dateOf(value) !== undefined))) return 'date';
  // Numbers before yes/no words: a column of 0 and 1 stays a number.
  if (present.every((value) => typeof value === 'number' || numberOf(value) !== undefined)) return 'number';
  if (present.every((value) => booleanOf(value) !== undefined)) return 'boolean';
  const distinct = new Set(present.map((value) => cellText(value)));
  if (
    distinct.size <= TABLE_ENUM_MAX_VALUES
    && present.length >= distinct.size * 2
    && [...distinct].every((value) => value.length <= TABLE_ENUM_MAX_VALUE_CHARS)
  ) {
    return 'enum';
  }
  return 'text';
}

/**
 * A schema proposed for a sheet: types from the values, roles from the types (a key column when one's name says so
 * and its values are unique), metadata keys from the names. What the wizard starts from.
 */
export function proposeTableColumns(header: string[], dataRows: TableCell[][]): IRagTableColumn[] {
  const taken = new Set<string>();
  let keyChosen = false;
  let filters = 0;
  return header.map((name, index) => {
    const values = dataRows.map((row) => row[index] ?? null);
    const type = inferColumnType(values);
    let role: RagTableColumnRole;
    const texts = values.map(cellText).filter((value) => value !== '');
    if (
      !keyChosen
      && KEY_NAME.test(name.trim())
      && texts.length === values.length
      && new Set(texts).size === texts.length
      && texts.every((value) => value.length <= TABLE_KEY_MAX_CHARS)
    ) {
      role = 'key';
      keyChosen = true;
    } else if (type === 'enum') {
      role = 'filter_text';
    } else if (type === 'text') {
      role = 'text';
    } else {
      role = 'filter';
    }
    if (isFilterRole(role)) {
      filters += 1;
      if (filters > TABLE_MAX_FILTER_COLUMNS) role = role === 'filter_text' ? 'text' : 'display';
    }
    return { name, field: fieldKeyOf(name, taken), type, role };
  });
}

/* ── Validation ──────────────────────────────────────────────────────── */

function asText(value: unknown, field: string, max: number, required: boolean): string | undefined {
  if (value === undefined || value === null || value === '') {
    if (required) throw new TableSchemaError(`${field} is required.`);
    return undefined;
  }
  if (typeof value !== 'string') throw new TableSchemaError(`${field} must be a string.`);
  const text = value.trim();
  if (required && !text) throw new TableSchemaError(`${field} is required.`);
  if (text.length > max) throw new TableSchemaError(`${field} must be at most ${max} characters.`);
  return text || undefined;
}

/** The part of a schema a caller sends (lastImport is the server's). */
export type TableSchemaInput = Omit<IRagTableSchema, 'lastImport' | 'version'>;

/**
 * A schema a caller sent, checked as one piece: a title, a header row, 1–200 columns with unique names and metadata
 * keys, known types and roles, at most one key column, at most 20 filterable columns and at least one searched
 * column. Throws TableSchemaError.
 */
export function validateTableSchema(input: unknown): TableSchemaInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TableSchemaError('schema must be an object.');
  const raw = input as Record<string, unknown>;
  const title = asText(raw.title, 'schema.title', TITLE_MAX_CHARS, true)!;
  const sheet = asText(raw.sheet, 'schema.sheet', 200, false);
  const headerRow = raw.headerRow === undefined ? 1 : raw.headerRow;
  if (typeof headerRow !== 'number' || !Number.isInteger(headerRow) || headerRow < 1 || headerRow > HEADER_ROW_MAX) {
    throw new TableSchemaError(`schema.headerRow must be a whole number from 1 to ${HEADER_ROW_MAX}.`);
  }
  if (!Array.isArray(raw.columns) || raw.columns.length === 0) {
    throw new TableSchemaError('schema.columns must list the columns.');
  }
  if (raw.columns.length > TABLE_MAX_COLUMNS) {
    throw new TableSchemaError(`A table has at most ${TABLE_MAX_COLUMNS} columns.`);
  }
  const names = new Set<string>();
  const fields = new Set<string>();
  const columns: IRagTableColumn[] = raw.columns.map((entry, index) => {
    const label = `schema.columns[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new TableSchemaError(`${label} must be an object.`);
    const column = entry as Record<string, unknown>;
    const name = asText(column.name, `${label}.name`, COLUMN_NAME_MAX_CHARS, true)!;
    if (names.has(name)) throw new TableSchemaError(`The column "${name}" is listed twice.`);
    names.add(name);
    if (typeof column.field !== 'string' || !FIELD_KEY.test(column.field)) {
      throw new TableSchemaError(
        `${label}.field must be 1-48 lower-case letters, digits or "_", not starting with "_".`,
      );
    }
    if (fields.has(column.field)) throw new TableSchemaError(`The key "${column.field}" is used by two columns.`);
    fields.add(column.field);
    if (!TABLE_COLUMN_TYPES.includes(column.type as RagTableColumnType)) {
      throw new TableSchemaError(`${label}.type must be one of: ${TABLE_COLUMN_TYPES.join(', ')}.`);
    }
    if (!TABLE_COLUMN_ROLES.includes(column.role as RagTableColumnRole)) {
      throw new TableSchemaError(`${label}.role must be one of: ${TABLE_COLUMN_ROLES.join(', ')}.`);
    }
    const description = asText(column.description, `${label}.description`, DESCRIPTION_MAX_CHARS, false);
    return {
      name,
      field: column.field,
      type: column.type as RagTableColumnType,
      role: column.role as RagTableColumnRole,
      ...(description ? { description } : {}),
    };
  });
  if (columns.filter((column) => column.role === 'key').length > 1) {
    throw new TableSchemaError('Only one column can be the key.');
  }
  if (columns.filter((column) => isFilterRole(column.role)).length > TABLE_MAX_FILTER_COLUMNS) {
    throw new TableSchemaError(`At most ${TABLE_MAX_FILTER_COLUMNS} columns can be filterable (key and filter columns).`);
  }
  if (!columns.some((column) => isSearchRole(column.role))) {
    throw new TableSchemaError('At least one column must be searched (role "text" or "filter_text").');
  }
  return { title, ...(sheet ? { sheet } : {}), headerRow, columns };
}
