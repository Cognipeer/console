/**
 * Knowledge Engine table documents, the parts without a database: reading a spreadsheet, the proposed and validated
 * schema, rows as records, the field guide agents are told, and the indexing run (against an in-memory row store).
 */

import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import type { IRagChunk, IRagDocument, IRagModule } from '@/lib/database';
import {
  decodeTableText,
  detectDelimiter,
  parseDelimited,
  readTableWorkbook,
  TableFileError,
} from '@/lib/services/rag/table/tableSheet';
import {
  dateOf,
  fieldKeyOf,
  headerNames,
  inferColumnType,
  numberOf,
  proposeTableColumns,
  TableSchemaError,
  validateTableSchema,
  type TableSchemaInput,
} from '@/lib/services/rag/table/tableSchema';
import {
  buildTableRecords,
  indexedRecordRow,
  indexedVectorIdOf,
  isPendingRecordRow,
  pendingRecordRows,
  recordVectorId,
  tableDocumentText,
  TableTooLargeError,
} from '@/lib/services/rag/table/tableRecords';
import { describeFilterFields, mergeFieldGuide, tableFieldGuide } from '@/lib/services/rag/table/fieldGuide';
import { indexTableRows, tableRunActive, TABLE_RUN_STALE_MS } from '@/lib/services/rag/table/tableIndex';

const csv = (text: string) => Buffer.from(text, 'utf-8');

const PRODUCTS = [
  ['SKU', 'Ürün adı', 'Kategori', 'Fiyat (TL)', 'Stokta', 'Açıklama'],
  ['A-1', 'USB-C kablo', 'Kablo', 189.9, true, 'Hızlı şarj destekli, 1 metre'],
  ['A-2', 'Kulaklık', 'Ses', 1250, false, 'Kablosuz, gürültü engelleme'],
  ['A-3', 'HDMI kablo', 'Kablo', 99.5, true, '2 metre, 4K'],
  ['A-4', 'Hoparlör', 'Ses', 2400, true, 'Bluetooth 5.3'],
];

const SCHEMA: TableSchemaInput = {
  title: 'Ürün kataloğu',
  headerRow: 1,
  columns: [
    { name: 'SKU', field: 'sku', type: 'text', role: 'key' },
    { name: 'Ürün adı', field: 'urun_adi', type: 'text', role: 'text' },
    { name: 'Kategori', field: 'kategori', type: 'enum', role: 'filter_text' },
    { name: 'Fiyat (TL)', field: 'fiyat_tl', type: 'number', role: 'filter' },
    { name: 'Stokta', field: 'stokta', type: 'boolean', role: 'display' },
    { name: 'Açıklama', field: 'aciklama', type: 'text', role: 'text' },
  ],
};

describe('reading a spreadsheet', () => {
  it('reads a semicolon CSV with quoted fields, line breaks and doubled quotes', async () => {
    const workbook = await readTableWorkbook('urunler.csv', csv('Ad;Not\n"Kablo; 1m";"iki\nsatır ""tırnak"""\n'));
    expect(workbook.format).toBe('csv');
    expect(workbook.sheets[0].name).toBe('urunler');
    expect(workbook.sheets[0].rows).toEqual([['Ad', 'Not'], ['Kablo; 1m', 'iki\nsatır "tırnak"']]);
  });

  it('detects the delimiter from the first line, outside quotes', () => {
    expect(detectDelimiter('a,b;c;d\n', 'x.csv')).toBe(';');
    expect(detectDelimiter('"a;b",c\n', 'x.csv')).toBe(',');
    expect(detectDelimiter('a,b\n', 'x.tsv')).toBe('\t');
  });

  it('reads a CSV saved by Turkish Excel (Windows-1254) as Turkish text', () => {
    // "Şişli" in Windows-1254: Ş = 0xDE, i, ş = 0xFE, l, i.
    expect(decodeTableText(Buffer.from([0xde, 0x69, 0xfe, 0x6c, 0x69]))).toBe('Şişli');
  });

  it('stops at the row limit and says the sheet was cut', () => {
    const { rows, truncated } = parseDelimited('h\n1\n2\n3\n', ',', 2);
    expect(rows).toEqual([['h'], ['1']]);
    expect(truncated).toBe(true);
  });

  it('reads the visible sheets of an .xlsx with typed cells, formulas as their results', async () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Ürünler');
    sheet.addRow(['SKU', 'Fiyat', 'Tarih', 'Toplam']);
    sheet.addRow(['A-1', 10, new Date(Date.UTC(2026, 11, 3)), { formula: 'B2*2', result: 20 }]);
    book.addWorksheet('Gizli').state = 'hidden';
    const data = Buffer.from(await book.xlsx.writeBuffer());

    const workbook = await readTableWorkbook('katalog.xls', data);
    expect(workbook.format).toBe('xlsx');
    expect(workbook.sheets.map((s) => s.name)).toEqual(['Ürünler']);
    const [header, row] = workbook.sheets[0].rows;
    expect(header).toEqual(['SKU', 'Fiyat', 'Tarih', 'Toplam']);
    expect(row[0]).toBe('A-1');
    expect(row[1]).toBe(10);
    expect(row[2]).toBeInstanceOf(Date);
    expect(row[3]).toBe(20);
  });

  it('reads a formula whose result is 0 or false as that result, not as an empty cell', async () => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Notlar');
    sheet.addRow(['Ad', 'Toplam', 'Geçti', 'Not', 'Oran', 'Hesaplanmadı']);
    sheet.addRow(['A', { formula: 'B9*0', result: 0, shareType: 'shared', ref: 'B2:B3' }, { formula: 'FALSE()', result: false }, { formula: '""', result: '' }, { formula: '1/0', result: { error: '#DIV/0!' } }, { formula: 'B2+1' }]);
    sheet.addRow(['B', { sharedFormula: 'B2', result: 0 }, { formula: 'TRUE()', result: true }, { formula: '"x"', result: 'x' }, { formula: '2/1', result: 2 }, null]);
    const data = Buffer.from(await book.xlsx.writeBuffer());

    const [, first, second] = (await readTableWorkbook('notlar.xlsx', data)).sheets[0].rows;
    // An empty text result, an error and a formula never calculated are empty cells.
    expect(first.slice(1, 6)).toEqual([0, false, null, null, null]);
    expect(second.slice(1, 5)).toEqual([0, true, 'x', 2]);
  });

  it('turns away an HTML table saved as .xls, and an empty file, with a sentence for people', async () => {
    await expect(readTableWorkbook('x.xls', csv('<html><table><tr><td>1</td></tr></table></html>'))).rejects.toThrow(TableFileError);
    await expect(readTableWorkbook('x.csv', Buffer.alloc(0))).rejects.toThrow('The file is empty.');
  });
});

describe('the schema', () => {
  it('makes metadata keys of column names, Turkish letters folded, unique, never starting with a digit or _', () => {
    const taken = new Set<string>();
    expect(fieldKeyOf('Fiyat (TL)', taken)).toBe('fiyat_tl');
    expect(fieldKeyOf('Ürün Adı', taken)).toBe('urun_adi');
    expect(fieldKeyOf('IŞIK', taken)).toBe('isik');
    expect(fieldKeyOf('2026 Satış', taken)).toBe('c_2026_satis');
    expect(fieldKeyOf('Fiyat (TL)', taken)).toBe('fiyat_tl_2');
    expect(fieldKeyOf('___', taken)).toBe('column');
  });

  it('names empty and repeated header cells', () => {
    expect(headerNames(['Ad', null, 'Ad'], 3)).toEqual(['Ad', 'Column 2', 'Ad (2)']);
  });

  it('reads numbers as people type them', () => {
    expect(numberOf('1.234,56')).toBe(1234.56);
    expect(numberOf('1,234.56')).toBe(1234.56);
    expect(numberOf('12,5%')).toBe(12.5);
    expect(numberOf('₺ 189,90')).toBe(189.9);
    expect(numberOf('1.250 TL')).toBe(1250);
    expect(numberOf('1.234.567')).toBe(1234567);
    expect(numberOf('12.5')).toBe(12.5);
    expect(numberOf('on iki')).toBeUndefined();
  });

  it('reads dates written day first, ISO dates and Excel serial days', () => {
    expect(dateOf('31.12.2026')).toBe('2026-12-31');
    expect(dateOf('2026-02-30')).toBeUndefined();
    expect(dateOf('2026-12-03')).toBe('2026-12-03');
    expect(dateOf(46359)).toBe('2026-12-03');
    expect(dateOf(12)).toBeUndefined();
  });

  it('infers a list column only when its few values repeat', () => {
    expect(inferColumnType(['Kablo', 'Ses', 'Kablo', 'Ses'])).toBe('enum');
    expect(inferColumnType(['Kablo', 'Ses'])).toBe('text');
    expect(inferColumnType(['0', '1', '1'])).toBe('number');
    expect(inferColumnType(['evet', 'hayır'])).toBe('boolean');
  });

  it('proposes a key column from its name when its values are unique', () => {
    const [header, ...rows] = PRODUCTS;
    const columns = proposeTableColumns(header as string[], rows);
    expect(columns.map((c) => [c.field, c.type, c.role])).toEqual([
      ['sku', 'text', 'key'],
      ['urun_adi', 'text', 'text'],
      ['kategori', 'enum', 'filter_text'],
      ['fiyat_tl', 'number', 'filter'],
      ['stokta', 'boolean', 'filter'],
      ['aciklama', 'text', 'text'],
    ]);
  });

  it('refuses a schema with two keys, a reserved field name, or nothing to search', () => {
    expect(() => validateTableSchema({ ...SCHEMA, columns: SCHEMA.columns.map((c) => ({ ...c, role: 'key' })) }))
      .toThrow(TableSchemaError);
    expect(() => validateTableSchema({ ...SCHEMA, columns: [{ name: 'X', field: '_documentId', type: 'text', role: 'text' }] }))
      .toThrow(TableSchemaError);
    expect(() => validateTableSchema({ ...SCHEMA, columns: [{ name: 'SKU', field: 'sku', type: 'text', role: 'key' }] }))
      .toThrow(TableSchemaError);
    expect(validateTableSchema(SCHEMA).columns).toHaveLength(6);
  });
});

describe('rows as records', () => {
  it('writes each row as a record the model understands on its own, embedding only the searched columns', () => {
    const { records, rows, failed } = buildTableRecords(SCHEMA, PRODUCTS);
    expect(rows).toBe(4);
    expect(failed).toBe(0);
    const [first] = records;
    expect(first.key).toBe('A-1');
    expect(first.rowNumber).toBe(2);
    expect(first.filters).toEqual({ sku: 'A-1', kategori: 'Kablo', fiyat_tl: 189.9 });
    expect(first.parts).toHaveLength(1);
    expect(first.parts[0].content).toBe([
      'Ürün kataloğu · A-1',
      'Ürün adı: USB-C kablo',
      'Kategori: Kablo',
      'Fiyat (TL): 189.9',
      'Stokta: yes',
      'Açıklama: Hızlı şarj destekli, 1 metre',
    ].join('\n'));
    // Filter-only and display columns are read with a match, not embedded.
    expect(first.parts[0].embedText).toBe([
      'Ürün kataloğu · A-1',
      'Ürün adı: USB-C kablo',
      'Kategori: Kablo',
      'Açıklama: Hızlı şarj destekli, 1 metre',
    ].join('\n'));
  });

  it('keeps a record\'s hash while its row does not change, wherever the row moves', () => {
    const a = buildTableRecords(SCHEMA, PRODUCTS).records;
    const moved = buildTableRecords(SCHEMA, [PRODUCTS[0], PRODUCTS[2], PRODUCTS[1], PRODUCTS[3], PRODUCTS[4]]).records;
    const changed = buildTableRecords(SCHEMA, [PRODUCTS[0], ['A-1', 'USB-C kablo', 'Kablo', 179.9, true, 'Hızlı şarj destekli, 1 metre']]).records;
    expect(moved.find((r) => r.key === 'A-1')!.hash).toBe(a[0].hash);
    expect(changed[0].hash).not.toBe(a[0].hash);
  });

  it('reports rows with a value of the wrong type, an empty key or a repeated key, and keeps the others', () => {
    const result = buildTableRecords(SCHEMA, [
      PRODUCTS[0],
      PRODUCTS[1],
      ['A-5', 'Mouse', 'Kablo', 'on iki', true, ''],
      ['', 'Klavye', 'Kablo', 10, true, ''],
      ['A-1', 'Kopya', 'Kablo', 10, true, ''],
      [null, null, null, null, null, null],
    ]);
    expect(result.records.map((r) => r.key)).toEqual(['A-1']);
    expect(result.rows).toBe(4);
    expect(result.failed).toBe(3);
    expect(result.errors).toEqual([
      { row: 3, message: 'Fiyat (TL): "on iki" is not a number' },
      { row: 4, message: 'SKU: the key is empty' },
      { row: 5, message: 'SKU: "A-1" is also the key of row 2' },
    ]);
  });

  it('without a key column, a row is its own identity and an identical row is reported', () => {
    const schema = { ...SCHEMA, columns: SCHEMA.columns.map((c) => (c.role === 'key' ? { ...c, role: 'text' as const } : c)) };
    const result = buildTableRecords(schema, [PRODUCTS[0], PRODUCTS[1], PRODUCTS[1]]);
    expect(result.records).toHaveLength(1);
    expect(result.records[0].key).toMatch(/^row:[0-9a-f]{32}$/);
    expect(result.errors).toEqual([{ row: 3, message: 'the same as row 2' }]);
  });

  it('splits a long row into parts, each starting with the title line', () => {
    const long = 'kelime '.repeat(2_000).trim();
    const { records } = buildTableRecords(SCHEMA, [PRODUCTS[0], ['A-9', 'Uzun', 'Ses', 1, true, long]]);
    expect(records[0].parts.length).toBeGreaterThan(1);
    for (const part of records[0].parts) {
      expect(part.content.startsWith('Ürün kataloğu · A-9\n')).toBe(true);
      expect(part.content.length).toBeLessThanOrEqual(6_000);
    }
  });

  it('never embeds shown-only or filter-only text: a part without a searched line has no embedding text', () => {
    const long = 'kelime '.repeat(2_000).trim();
    const { records } = buildTableRecords(SCHEMA, [PRODUCTS[0], ['A-9', 'Kısa ad', 'Ses', 1, true, 'kısa']]);
    expect(records[0].parts).toHaveLength(1);

    // Stokta is a shown-only column here: a long value of it makes parts that hold nothing searched.
    const display = { ...SCHEMA, columns: SCHEMA.columns.map((c) => (c.field === 'aciklama' ? { ...c, role: 'display' as const } : c)) };
    const [record] = buildTableRecords(display, [PRODUCTS[0], ['A-9', 'Kısa ad', 'Ses', 1, true, long]]).records;
    expect(record.parts.length).toBeGreaterThan(1);
    for (const part of record.parts) expect(part.embedText).not.toContain('kelime');
    expect(record.parts[0].embedText).toContain('Kısa ad');
    expect(record.parts.slice(1).map((part) => part.embedText)).toEqual(record.parts.slice(1).map(() => ''));
    expect(record.parts.some((part) => part.content.includes('kelime'))).toBe(true);
  });

  it('refuses a schema column the header row does not have', () => {
    expect(() => buildTableRecords({ ...SCHEMA, columns: [...SCHEMA.columns, { name: 'Renk', field: 'renk', type: 'text', role: 'text' }] }, PRODUCTS))
      .toThrow('The sheet has no column "Renk" in row 1.');
  });

  it('refuses more data rows than a table may hold', () => {
    const rows = [PRODUCTS[0], ...Array.from({ length: 50_001 }, (_, i) => [`K-${i}`, 'x', 'Ses', 1, true, ''])];
    expect(() => buildTableRecords(SCHEMA, rows)).toThrow(TableTooLargeError);
  });

  it('writes a record as pending rows under its own ids, and as indexed rows once embedded', () => {
    const [record] = buildTableRecords(SCHEMA, PRODUCTS).records;
    const owner = { tenantId: 't1', projectId: 'p1', ragModuleKey: 'kb', documentId: 'd1' };
    const [pending] = pendingRecordRows(owner, record);
    expect(pending.vectorId).toBe(`${recordVectorId('kb', 'd1', 'A-1', 0)}:pending`);
    expect(pending.chunkIndex).toBe(200);
    expect(isPendingRecordRow(pending)).toBe(true);
    expect(pending.metadata).toMatchObject({ _recordKey: 'A-1', _row: 2, _part: 0, _parts: 1, _fields: record.fields });

    const indexed = indexedRecordRow(pending as IRagChunk);
    expect(indexed.vectorId).toBe(recordVectorId('kb', 'd1', 'A-1', 0));
    expect(indexedVectorIdOf(pending)).toBe(indexed.vectorId);
    expect(isPendingRecordRow(indexed)).toBe(false);
  });

  it('gives a table\'s text as its indexed records in sheet order', () => {
    const owner = { tenantId: 't1', ragModuleKey: 'kb', documentId: 'd1' };
    const rows = buildTableRecords(SCHEMA, PRODUCTS).records.flatMap((record) => pendingRecordRows(owner, record));
    const indexed = rows.map((row) => indexedRecordRow(row as IRagChunk)) as IRagChunk[];
    const text = tableDocumentText([indexed[1], indexed[0], rows[2] as IRagChunk]);
    expect(text.split('\n\n').map((block) => block.split('\n')[0])).toEqual(['Ürün kataloğu · A-1', 'Ürün kataloğu · A-2']);
  });
});

describe('the field guide', () => {
  it('describes the filterable columns, with the values of a list column', () => {
    const { records } = buildTableRecords(SCHEMA, PRODUCTS);
    const guide = tableFieldGuide(SCHEMA, records);
    expect(guide).toEqual({
      sku: { label: 'SKU', type: 'text' },
      kategori: { label: 'Kategori', type: 'enum', values: ['Kablo', 'Ses'] },
      fiyat_tl: { label: 'Fiyat (TL)', type: 'number' },
    });
    expect(describeFilterFields(['kategori', 'fiyat_tl', 'other'], guide))
      .toBe('kategori (one of: Kablo, Ses; Kategori), fiyat_tl (number; Fiyat (TL)), other');
  });

  it('lets the newest import describe a key, and keeps a bounded number of keys', () => {
    const merged = mergeFieldGuide({ a: { type: 'text' }, b: { type: 'text' } }, { a: { type: 'number' } });
    expect(Object.keys(merged)).toEqual(['b', 'a']);
    expect(merged.a.type).toBe('number');
    const many = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`k${i}`, { type: 'text' as const }]));
    expect(Object.keys(mergeFieldGuide(undefined, many))).toHaveLength(100);
  });
});

/* ── Indexing run ────────────────────────────────────────────────────── */

function memoryStore(initial: IRagChunk[]) {
  let rows = [...initial];
  let documentExists = true;
  const db = {
    findRagChunksByDocumentId: async () => rows.map((row) => ({ ...row })),
    updateRagDocument: async () => (documentExists ? ({ _id: 'd1' } as IRagDocument) : null),
    deleteRagChunksByVectorIds: async (_doc: string, ids: string[]) => {
      const gone = new Set(ids);
      rows = rows.filter((row) => !gone.has(row.vectorId));
    },
    bulkInsertRagChunks: async (inserted: IRagChunk[]) => {
      rows.push(...inserted);
    },
    deleteRagChunksByDocumentId: async () => {
      rows = [];
    },
  };
  return {
    db,
    rows: () => rows,
    deleteDocument: () => {
      documentExists = false;
    },
  };
}

const MODULE = { key: 'kb', embeddingModelKey: 'e', vectorProviderKey: 'v', vectorIndexKey: 'i' } as IRagModule;
const DOCUMENT = { _id: 'd1', fileName: 'urunler.xlsx' } as IRagDocument;

describe('the indexing run', () => {
  const owner = { tenantId: 't1', ragModuleKey: 'kb', documentId: 'd1' };
  const records = buildTableRecords(SCHEMA, PRODUCTS).records;

  it('embeds the pending rows, writes their vectors with the filter values, and writes the rows under their own ids', async () => {
    const store = memoryStore(records.flatMap((record) => pendingRecordRows(owner, record)) as IRagChunk[]);
    const upserted: Array<{ id: string; metadata: Record<string, unknown> }> = [];
    const embedded: string[] = [];
    const result = await indexTableRows({
      db: store.db as never,
      ragModule: MODULE,
      document: DOCUMENT,
      embed: async (texts) => {
        embedded.push(...texts);
        return texts.map(() => [0.1, 0.2]);
      },
      upsertVectors: async (vectors) => {
        upserted.push(...vectors);
      },
      removeVectors: async () => [],
    }, 'pending');

    expect(result).toMatchObject({ chunkCount: 4, embedded: 4 });
    expect(embedded[0]).toBe(records[0].parts[0].embedText);
    expect(upserted[0]).toMatchObject({
      id: recordVectorId('kb', 'd1', 'A-1', 0),
      metadata: { sku: 'A-1', kategori: 'Kablo', fiyat_tl: 189.9, _ragModule: 'kb', _documentId: 'd1', _fileName: 'urunler.xlsx', _recordKey: 'A-1' },
    });
    expect(store.rows().every((row) => !isPendingRecordRow(row))).toBe(true);
    expect(store.rows().map((row) => row.vectorId).sort()).toEqual(upserted.map((vector) => vector.id).sort());
  });

  it('replaces the earlier version of a changed record, and leaves the others alone', async () => {
    const indexed = records.flatMap((record) => pendingRecordRows(owner, record)).map((row) => indexedRecordRow(row as IRagChunk));
    const [changed] = buildTableRecords(SCHEMA, [PRODUCTS[0], ['A-2', 'Kulaklık', 'Ses', 999, false, 'İndirimde']]).records;
    const store = memoryStore([...indexed, ...pendingRecordRows(owner, changed)] as IRagChunk[]);
    const upserted: string[] = [];
    const result = await indexTableRows({
      db: store.db as never,
      ragModule: MODULE,
      document: DOCUMENT,
      embed: async (texts) => texts.map(() => [1]),
      upsertVectors: async (vectors) => {
        upserted.push(...vectors.map((v) => v.id));
      },
      removeVectors: async () => [],
    }, 'pending');

    expect(upserted).toEqual([recordVectorId('kb', 'd1', 'A-2', 0)]);
    expect(result?.chunkCount).toBe(4);
    const a2 = store.rows().filter((row) => row.metadata?._recordKey === 'A-2');
    expect(a2).toHaveLength(1);
    expect(a2[0].content).toContain('Fiyat (TL): 999');
  });

  it('does not embed a part without embedding text, and removes the vector an earlier version had for it', async () => {
    const display = { ...SCHEMA, columns: SCHEMA.columns.map((c) => (c.field === 'aciklama' ? { ...c, role: 'display' as const } : c)) };
    const long = 'kelime '.repeat(2_000).trim();
    const [record] = buildTableRecords(display, [PRODUCTS[0], ['A-9', 'Kısa ad', 'Ses', 1, true, long]]).records;
    const earlier = buildTableRecords(SCHEMA, [PRODUCTS[0], ['A-9', 'Kısa ad', 'Ses', 1, true, long]]).records[0];
    // The earlier version was embedded in every part (they held searched text); the new one has display-only parts.
    const indexed = pendingRecordRows(owner, earlier).map((row) => indexedRecordRow(row as IRagChunk));
    const store = memoryStore([...indexed, ...pendingRecordRows(owner, record)] as IRagChunk[]);
    const embedded: string[] = [];
    const removed: string[] = [];
    const upserted: string[] = [];
    await indexTableRows({
      db: store.db as never,
      ragModule: MODULE,
      document: DOCUMENT,
      embed: async (texts) => {
        embedded.push(...texts);
        return texts.map(() => [1]);
      },
      upsertVectors: async (vectors) => {
        upserted.push(...vectors.map((v) => v.id));
      },
      removeVectors: async (ids) => {
        removed.push(...ids);
        return [];
      },
    }, 'pending');
    expect(embedded).toHaveLength(1);
    expect(embedded[0]).not.toContain('kelime');
    expect(upserted).toEqual([recordVectorId('kb', 'd1', 'A-9', 0)]);
    expect(removed.sort()).toEqual(record.parts.slice(1).map((part) => recordVectorId('kb', 'd1', 'A-9', part.index)).sort());
    expect(store.rows().filter((row) => row.metadata?._recordKey === 'A-9')).toHaveLength(record.parts.length);
    expect(store.rows().every((row) => !isPendingRecordRow(row))).toBe(true);
  });

  it('removes the parts a record no longer has only after its new version is embedded', async () => {
    const long = 'kelime '.repeat(2_000).trim();
    const three = buildTableRecords(SCHEMA, [PRODUCTS[0], ['A-9', 'Ad', 'Ses', 1, true, long]]).records[0];
    expect(three.parts.length).toBeGreaterThanOrEqual(3);
    const one = buildTableRecords(SCHEMA, [PRODUCTS[0], ['A-9', 'Ad', 'Ses', 1, true, 'kısa']]).records[0];
    expect(one.parts).toHaveLength(1);
    const indexed = pendingRecordRows(owner, three).map((row) => indexedRecordRow(row as IRagChunk));
    const store = memoryStore([...indexed, ...pendingRecordRows(owner, one)] as IRagChunk[]);
    const removed: string[] = [];
    const deps = (embed: (texts: string[]) => Promise<number[][]>) => ({
      db: store.db as never,
      ragModule: MODULE,
      document: DOCUMENT,
      embed,
      upsertVectors: async () => undefined,
      removeVectors: async (ids: string[]) => {
        removed.push(...ids);
        return [];
      },
    });

    await expect(indexTableRows(deps(async () => {
      throw new Error('the embedding model is down');
    }), 'pending')).rejects.toThrow('down');
    expect(removed).toEqual([]);
    expect(store.rows().filter((row) => !isPendingRecordRow(row))).toHaveLength(three.parts.length);

    const result = await indexTableRows(deps(async (texts) => texts.map(() => [1])), 'pending');
    expect(removed.sort()).toEqual(three.parts.slice(1).map((part) => recordVectorId('kb', 'd1', 'A-9', part.index)).sort());
    expect(store.rows().filter((row) => row.metadata?._recordKey === 'A-9')).toHaveLength(1);
    expect(result?.chunkCount).toBe(1);
  });

  it('re-embeds every record on a re-index', async () => {
    const indexed = records.flatMap((record) => pendingRecordRows(owner, record)).map((row) => indexedRecordRow(row as IRagChunk));
    const store = memoryStore(indexed as IRagChunk[]);
    let embedded = 0;
    const result = await indexTableRows({
      db: store.db as never,
      ragModule: MODULE,
      document: DOCUMENT,
      embed: async (texts) => {
        embedded += texts.length;
        return texts.map(() => [1]);
      },
      upsertVectors: async () => undefined,
      removeVectors: async () => [],
    }, 'all');
    expect(embedded).toBe(4);
    expect(result?.chunkCount).toBe(4);
  });

  it('stops for a document deleted meanwhile, and takes back what it wrote', async () => {
    const store = memoryStore(records.flatMap((record) => pendingRecordRows(owner, record)) as IRagChunk[]);
    const removed: string[] = [];
    const result = await indexTableRows({
      db: store.db as never,
      ragModule: MODULE,
      document: DOCUMENT,
      embed: async (texts) => {
        store.deleteDocument();
        return texts.map(() => [1]);
      },
      upsertVectors: async () => {
        throw new Error('no vector is written for a deleted document');
      },
      removeVectors: async (ids) => {
        removed.push(...ids);
        return [];
      },
    }, 'pending');
    expect(result).toBeNull();
    expect(store.rows()).toEqual([]);
    expect(removed).toEqual([]);
  });

  it('tells a live run from one that died', () => {
    const now = Date.now();
    expect(tableRunActive({ status: 'processing', updatedAt: new Date(now - 1_000) }, now)).toBe(true);
    expect(tableRunActive({ status: 'processing', updatedAt: new Date(now - TABLE_RUN_STALE_MS - 1) }, now)).toBe(false);
    expect(tableRunActive({ status: 'pending', updatedAt: new Date(now) }, now)).toBe(false);
  });
});
