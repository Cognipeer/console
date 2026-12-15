/**
 * The pure rules of the table import form: what a column's role means, what the form refuses before asking the
 * server, the Q&A preset, and how a new file's columns meet a table's existing ones. The server checks the same rules
 * again (lib/services/rag/table/tableSchema.ts); these exist so the form can say what is wrong while it is edited.
 */

import type { RagTableColumnRole, RagTableColumnView, RagTablePreview, RagTableSchemaInput } from '@/lib/api/queries/ragTables';
import type { IRagTableSchema } from '@/lib/database/provider/types.domain';

/** What the file picker offers. */
export const TABLE_FILE_ACCEPT = '.xlsx,.xls,.csv';
/** Filterable columns of a table at most (the key column counts). */
export const TABLE_FORM_MAX_FILTERS = 20;
/** A column's metadata key: what the server accepts. */
export const FIELD_KEY_PATTERN = /^[a-z0-9][a-z0-9_]{0,47}$/;

export const COLUMN_TYPES = ['text', 'number', 'date', 'boolean', 'enum'] as const;
export const COLUMN_ROLES: readonly RagTableColumnRole[] = ['key', 'text', 'filter_text', 'filter', 'display', 'ignore'];

/** The role makes the column part of the embedded text. */
export function isSearchedRole(role: RagTableColumnRole): boolean {
  return role === 'text' || role === 'filter_text';
}

/** The role makes the column a metadata key filters can use. */
export function isFilterRole(role: RagTableColumnRole): boolean {
  return role === 'key' || role === 'filter' || role === 'filter_text';
}

export type SchemaProblem = 'noTitle' | 'oneKey' | 'noSearch' | 'tooManyFilters' | 'badField' | 'duplicateField';

/** What keeps a schema from being imported, in the order the form shows it; empty = nothing. */
export function schemaProblems(title: string, columns: RagTableColumnView[]): SchemaProblem[] {
  const problems: SchemaProblem[] = [];
  if (title.trim() === '') problems.push('noTitle');
  if (columns.filter((column) => column.role === 'key').length > 1) problems.push('oneKey');
  if (!columns.some((column) => isSearchedRole(column.role))) problems.push('noSearch');
  if (columns.filter((column) => isFilterRole(column.role)).length > TABLE_FORM_MAX_FILTERS) problems.push('tooManyFilters');
  if (columns.some((column) => !FIELD_KEY_PATTERN.test(column.field))) problems.push('badField');
  if (duplicateFields(columns).size > 0) problems.push('duplicateField');
  return problems;
}

/** Metadata keys used by more than one column. */
export function duplicateFields(columns: RagTableColumnView[]): Set<string> {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const column of columns) {
    if (seen.has(column.field)) twice.add(column.field);
    seen.add(column.field);
  }
  return twice;
}

/** The table's filterable keys: its key column and its filter columns. */
export function filterFields(columns: RagTableColumnView[]): string[] {
  return columns.filter((column) => isFilterRole(column.role)).map((column) => column.field);
}

export function searchedColumns(columns: RagTableColumnView[]): string[] {
  return columns.filter((column) => isSearchedRole(column.role)).map((column) => column.name);
}

/** A metadata key typed by a person, made into one the server accepts as far as it can be. */
export function normaliseFieldKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+/, '')
    .slice(0, 48);
}

const QA_COLUMN = /(^|[^\p{L}])(question|answer|soru|sorusu|cevap|cevab[ıi]|yan[ıi]t|q|a)($|[^\p{L}])/iu;

/**
 * The Q&A preset: the question and answer columns are searched and every other kept column is only shown (an FAQ
 * sheet is asked about in words, rarely filtered). Without a column named like a question or an answer, the first two
 * text columns are taken. The key column stays the key; ignored columns stay ignored.
 */
export function applyQaPreset(columns: RagTableColumnView[]): RagTableColumnView[] {
  const named = columns.filter((column) => column.role !== 'ignore' && column.role !== 'key' && QA_COLUMN.test(column.name));
  const chosen = named.length > 0
    ? named
    : columns.filter((column) => column.role !== 'ignore' && column.role !== 'key' && column.type === 'text').slice(0, 2);
  const searched = new Set(chosen.map((column) => column.name));
  return columns.map((column) => {
    if (column.role === 'ignore' || column.role === 'key') return column;
    return { ...column, role: searched.has(column.name) ? 'text' : 'display' };
  });
}

/**
 * A new file's columns against the table's: a column the table already has keeps its settings; a new one is taken as
 * proposed (with a metadata key no other column uses); a column the file no longer has is dropped. `changed` says
 * whether the columns differ, so the form can ask the person to look at them.
 */
export function mergeColumns(
  previous: RagTableColumnView[],
  proposed: RagTableColumnView[],
): { columns: RagTableColumnView[]; changed: boolean } {
  const byName = new Map(previous.map((column) => [column.name, column]));
  const taken = new Set(proposed.filter((column) => byName.has(column.name)).map((column) => byName.get(column.name)!.field));
  let changed = proposed.length !== previous.length;
  const columns = proposed.map((column) => {
    const kept = byName.get(column.name);
    if (kept) return kept;
    changed = true;
    let field = column.field;
    for (let n = 2; taken.has(field); n += 1) field = `${column.field.slice(0, 44)}_${n}`;
    taken.add(field);
    return { ...column, field };
  });
  if (!changed) changed = previous.some((column, index) => columns[index]?.name !== column.name);
  return { columns, changed };
}

export type OtherSheetSkip = 'empty' | 'tooLarge';

export interface OtherSheetPlan {
  /** Imported as tables of their own, with the columns proposed for them. */
  tables: string[];
  /** Not tables (see the preview's `notTable`): what they say is kept as a text document. */
  texts: Array<{ name: string; text: string }>;
  /** Not imported: nothing in it, or more rows than a table holds. */
  skipped: Array<{ name: string; reason: OtherSheetSkip }>;
}

/** The workbook's sheets other than the chosen one, and what importing them does with each. */
export function otherSheetPlan(sheets: RagTablePreview['sheets'], chosen: string | undefined): OtherSheetPlan {
  const plan: OtherSheetPlan = { tables: [], texts: [], skipped: [] };
  for (const sheet of sheets) {
    if (sheet.name === chosen) continue;
    // A sheet cut at the row limit is read only in part: neither as a table nor as text would it be whole.
    if (sheet.truncated) plan.skipped.push({ name: sheet.name, reason: 'tooLarge' });
    else if (sheet.notTable && sheet.text) plan.texts.push({ name: sheet.name, text: sheet.text });
    else if (sheet.notTable) plan.skipped.push({ name: sheet.name, reason: 'empty' });
    else plan.tables.push(sheet.name);
  }
  return plan;
}

/**
 * The sheet a table document was imported from, to tell apart the tables of one workbook in a list; undefined when it
 * says nothing the file name does not (a CSV's one sheet is named after the file).
 */
export function tableSheetLabel(fileName: string, schema: Pick<IRagTableSchema, 'sheet'> | undefined): string | undefined {
  const sheet = schema?.sheet?.trim();
  if (!sheet || sheet === fileName.replace(/\.[^.]+$/, '').trim()) return undefined;
  return sheet;
}

/** The name of the text document a sheet that is not a table is kept as: the file's name and the sheet's. */
export function sheetTextFileName(fileName: string, sheet: string): string {
  const base = fileName.replace(/\.[^.]+$/, '').trim() || 'sheet';
  return `${base} - ${sheet}.txt`;
}

/** A stored table's schema as the form edits it (its version and last import are the server's). */
export function editableSchema(schema: IRagTableSchema): RagTableSchemaInput {
  return {
    title: schema.title,
    ...(schema.sheet ? { sheet: schema.sheet } : {}),
    headerRow: schema.headerRow,
    columns: schema.columns.map((column) => ({ ...column })),
  };
}

/** Whether two schemas build the same records: the preview is current while they do. */
export function schemaSignature(schema: RagTableSchemaInput): string {
  return JSON.stringify({
    title: schema.title.trim(),
    sheet: schema.sheet ?? null,
    headerRow: schema.headerRow,
    columns: schema.columns.map((column) => [
      column.name,
      column.field,
      column.type,
      column.role,
      column.description?.trim() ?? '',
    ]),
  });
}

/** A file as a data: URL, as the routes take it. */
export function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('The file could not be read.'));
    reader.readAsDataURL(file);
  });
}
