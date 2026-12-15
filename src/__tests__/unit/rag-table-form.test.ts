import { describe, expect, it } from 'vitest';
import {
  applyQaPreset,
  editableSchema,
  filterFields,
  mergeColumns,
  normaliseFieldKey,
  otherSheetPlan,
  schemaProblems,
  schemaSignature,
  searchedColumns,
  sheetTextFileName,
  tableSheetLabel,
} from '@/components/rag/tables/tableForm';
import type { RagTableColumnView } from '@/lib/api/queries/ragTables';

const col = (name: string, field: string, role: RagTableColumnView['role'], type: RagTableColumnView['type'] = 'text'): RagTableColumnView => ({
  name,
  field,
  type,
  role,
});

describe('table import form: what it refuses before asking the server', () => {
  it('accepts a table with a title, one key and a searched column', () => {
    expect(schemaProblems('Products', [col('SKU', 'sku', 'key'), col('Name', 'name', 'text')])).toEqual([]);
  });

  it('names every rule a schema breaks, in the order the form shows them', () => {
    const columns = [col('A', 'a', 'key'), col('B', 'a', 'key'), col('C', '_c', 'display')];
    expect(schemaProblems(' ', columns)).toEqual(['noTitle', 'oneKey', 'noSearch', 'badField', 'duplicateField']);
  });

  it('counts the key column among the at most 20 filterable columns', () => {
    const columns = [
      col('Key', 'key', 'key'),
      col('Text', 'text', 'text'),
      ...Array.from({ length: 20 }, (_, i) => col(`F${i}`, `f${i}`, 'filter', 'number')),
    ];
    expect(schemaProblems('T', columns)).toEqual(['tooManyFilters']);
    expect(schemaProblems('T', columns.slice(0, 21))).toEqual([]);
  });

  it('lists the filterable keys and the searched columns', () => {
    const columns = [col('SKU', 'sku', 'key'), col('Name', 'name', 'filter_text'), col('Price', 'price', 'filter', 'number'), col('Note', 'note', 'display')];
    expect(filterFields(columns)).toEqual(['sku', 'name', 'price']);
    expect(searchedColumns(columns)).toEqual(['Name']);
  });

  it('turns a typed metadata key into one the server accepts', () => {
    expect(normaliseFieldKey('Fiyat (TL)')).toBe('fiyat_tl_');
    expect(normaliseFieldKey('__x')).toBe('x');
    expect(normaliseFieldKey('a'.repeat(60))).toHaveLength(48);
  });
});

describe('table import form: the Q&A preset', () => {
  it('searches the question and answer columns and only shows the others', () => {
    const columns = [
      col('Id', 'id', 'key'),
      col('Soru', 'soru', 'filter_text'),
      col('Cevap', 'cevap', 'display'),
      col('Kategori', 'kategori', 'filter', 'enum'),
      col('Internal', 'internal', 'ignore'),
    ];
    expect(applyQaPreset(columns).map((column) => column.role)).toEqual(['key', 'text', 'text', 'display', 'ignore']);
  });

  it('takes the first two text columns when no column is named like a question or an answer', () => {
    const columns = [col('Title', 'title', 'filter_text'), col('Body', 'body', 'text'), col('Extra', 'extra', 'text'), col('Year', 'year', 'filter', 'number')];
    expect(applyQaPreset(columns).map((column) => column.role)).toEqual(['text', 'text', 'display', 'display']);
  });

  it('does not take a column whose name only contains the letters q or a', () => {
    const columns = [col('Quantity', 'quantity', 'filter', 'number'), col('Question', 'question', 'text'), col('Answer', 'answer', 'text')];
    expect(applyQaPreset(columns).map((column) => column.role)).toEqual(['display', 'text', 'text']);
  });
});

describe('table import form: a new version meets the table\'s columns', () => {
  const previous = [
    { ...col('SKU', 'sku', 'key'), description: 'Stock code' },
    col('Name', 'name', 'text'),
    col('Price', 'price', 'filter', 'number'),
  ];

  it('keeps the settings of the columns the file still has, and reports no change', () => {
    const proposed = [col('SKU', 'sku', 'text'), col('Name', 'name', 'display'), col('Price', 'price', 'text')];
    expect(mergeColumns(previous, proposed)).toEqual({ columns: previous, changed: false });
  });

  it('takes a new column as proposed, with a key no other column uses, and drops a column the file lost', () => {
    const proposed = [col('SKU', 'sku', 'text'), col('Name', 'name', 'text'), col('Sku (old)', 'sku', 'display'), col('Price 2', 'price', 'filter', 'number')];
    const merged = mergeColumns(previous, proposed);
    expect(merged.changed).toBe(true);
    // "sku" is the kept SKU column's key; "price" is free again, since the Price column is gone.
    expect(merged.columns.map((column) => [column.name, column.field, column.role])).toEqual([
      ['SKU', 'sku', 'key'],
      ['Name', 'name', 'text'],
      ['Sku (old)', 'sku_2', 'display'],
      ['Price 2', 'price', 'filter'],
    ]);
  });

  it('reports a change when only the order of the columns differs', () => {
    const proposed = [col('Name', 'name', 'text'), col('SKU', 'sku', 'key'), col('Price', 'price', 'filter', 'number')];
    expect(mergeColumns(previous, proposed).changed).toBe(true);
  });

  it('edits a stored schema without its version and last import', () => {
    const schema = editableSchema({
      version: 1,
      title: 'Products',
      sheet: 'Sheet1',
      headerRow: 2,
      columns: previous,
      lastImport: { at: '2026-12-03T10:00:00.000Z', fileName: 'p.xlsx', rows: 3, added: 3, updated: 0, unchanged: 0, removed: 0, failed: 0 },
    });
    expect(schema).toEqual({ title: 'Products', sheet: 'Sheet1', headerRow: 2, columns: previous });
    expect(schema.columns[0]).not.toBe(previous[0]);
  });

  it('sees a change of any setting that changes the records, and not a blank description', () => {
    const base = { title: 'Products', headerRow: 1, columns: [col('Name', 'name', 'text')] };
    expect(schemaSignature(base)).toBe(schemaSignature({ ...base, title: ' Products ', columns: [{ ...base.columns[0], description: '  ' }] }));
    expect(schemaSignature(base)).not.toBe(schemaSignature({ ...base, columns: [col('Name', 'name', 'filter_text')] }));
    expect(schemaSignature(base)).not.toBe(schemaSignature({ ...base, headerRow: 2 }));
  });
});

describe('table import form: the other sheets of a workbook', () => {
  it('imports the other tables, keeps a sheet that is not a table as text, and skips only an empty or a too large one', () => {
    const sheets = [
      { name: 'Marks', rows: 401, truncated: false },
      { name: 'Explanation', rows: 181, truncated: false, notTable: 'repeated' as const, text: 'Dear all' },
      { name: 'Grades 2', rows: 50, truncated: false },
      { name: 'Notes', rows: 1, truncated: false, notTable: 'empty' as const, text: 'Updated weekly' },
      { name: 'Empty', rows: 0, truncated: false, notTable: 'empty' as const },
      { name: 'Huge', rows: 50_010, truncated: true },
      // Cut at the row limit, so its text is only a part: skipped as too large, never imported as text.
      { name: 'Long notes', rows: 50_010, truncated: true, notTable: 'repeated' as const, text: 'The first part only' },
    ];
    expect(otherSheetPlan(sheets, 'Marks')).toEqual({
      tables: ['Grades 2'],
      texts: [{ name: 'Explanation', text: 'Dear all' }, { name: 'Notes', text: 'Updated weekly' }],
      skipped: [{ name: 'Empty', reason: 'empty' }, { name: 'Huge', reason: 'tooLarge' }, { name: 'Long notes', reason: 'tooLarge' }],
    });
    expect(otherSheetPlan(sheets.slice(0, 1), 'Marks')).toEqual({ tables: [], texts: [], skipped: [] });
  });

  it('tells the tables of one workbook apart by their sheet, but not a CSV by its own name', () => {
    expect(tableSheetLabel('KocSistem_SurveyJS_Efor.xlsx', { sheet: 'Efor' })).toBe('Efor');
    expect(tableSheetLabel('KocSistem_SurveyJS_Efor.xlsx', { sheet: 'Değişiklikler' })).toBe('Değişiklikler');
    expect(tableSheetLabel('katalog.csv', { sheet: 'katalog' })).toBeUndefined();
    expect(tableSheetLabel('katalog.xlsx', {})).toBeUndefined();
    expect(tableSheetLabel('notes.txt', undefined)).toBeUndefined();
  });

  it('names a sheet\'s text document after the file and the sheet', () => {
    expect(sheetTextFileName('BUS102 - Final Grade.xlsx', 'Explanation')).toBe('BUS102 - Final Grade - Explanation.txt');
  });
});
