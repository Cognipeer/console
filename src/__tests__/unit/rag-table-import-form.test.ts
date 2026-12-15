// @vitest-environment jsdom
/**
 * The table import form (a full-screen FormShell): choosing a file asks for a preview and shows its proposed columns
 * and first records; importing sends the file with the schema as shown; a new version starts from the table's own
 * columns, merges a new file's columns into them and says that they changed; a filter the module could not take is
 * reported. Also the records view of a table: its values, its last import and its pages.
 */
import { createElement } from 'react';
import { act } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { notifications } from '@mantine/notifications';
import {
  buttonByText,
  click,
  installApiMock,
  installDomStubs,
  q,
  settle,
  text,
  type ApiMock,
  type Mounted,
} from '../helpers/iamCenterUi';
import { renderWithQuery } from '../helpers/renderWithQuery';
import RagTableImportForm, { type RagTableImportFlow } from '@/components/rag/tables/RagTableImportForm';
import RagTableRecordsModal from '@/components/rag/tables/RagTableRecordsModal';
import type { RagDocumentView } from '@/lib/api/queries/rag';
import type { RagTableColumnView, RagTablePreview } from '@/lib/api/queries/ragTables';

let mounted: Mounted;
let api: ApiMock;

beforeAll(() => installDomStubs());
afterEach(async () => {
  await mounted?.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const BASE = '/api/rag/modules/kb/tables';

const COLUMNS = [
  { name: 'SKU', field: 'sku', type: 'text' as const, role: 'key' as const },
  { name: 'Name', field: 'name', type: 'text' as const, role: 'text' as const },
  { name: 'Price', field: 'price', type: 'number' as const, role: 'filter' as const },
];

function previewOf(columns: RagTableColumnView[] = COLUMNS, overrides: Partial<RagTablePreview> = {}): { preview: RagTablePreview } {
  return {
    preview: {
      format: 'csv',
      sheets: [{ name: 'products', rows: 3, truncated: false }],
      schema: { title: 'products', sheet: 'products', headerRow: 1, columns },
      header: columns.map((column) => column.name),
      sample: [columns.map((column) => `${column.name}-1`)],
      dataRows: 2,
      tooLarge: false,
      records: [{ key: 'A1', row: 2, content: 'products · A1\nName: Cable', embedText: 'products · A1 · Cable' }],
      failed: 1,
      errors: [{ row: 4, message: 'Price is not a number' }],
      ...overrides,
    },
  };
}

const IMPORT = { at: '2026-12-03T10:00:00.000Z', fileName: 'products.csv', rows: 2, added: 2, updated: 0, unchanged: 0, removed: 0, failed: 1 };

async function render(flow: RagTableImportFlow, handlers: { onClose?: () => void; onImported?: () => void } = {}) {
  mounted = await renderWithQuery(createElement(RagTableImportForm, {
    flow,
    moduleKey: 'kb',
    moduleName: 'Products KB',
    onClose: handlers.onClose ?? vi.fn(),
    onImported: handlers.onImported ?? vi.fn(),
  }), { locale: 'en' });
  await settle(50);
}

/** The FormShell primary is off: natively, or marked (one that says why on hover keeps its hover). */
function isOff(button: HTMLButtonElement | undefined): boolean {
  if (!button) throw new Error('button not found');
  return button.disabled || button.getAttribute('aria-disabled') === 'true';
}

async function chooseFile(name = 'products.csv', content = 'SKU,Name,Price\nA1,Cable,120\n') {
  const input = q<HTMLInputElement>('input[type="file"]');
  if (!input) throw new Error('no file input');
  const file = new File([content], name, { type: 'text/csv' });
  await act(async () => {
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await settle(200);
}

/** A workbook whose chosen sheet is a table, with another table and a block of text beside it. */
function workbookPreview(body: unknown): { preview: RagTablePreview } {
  const sheet = (body as { sheet?: string }).sheet ?? 'Marks';
  return previewOf(COLUMNS, {
    format: 'xlsx',
    sheets: [
      { name: 'Marks', rows: 3, truncated: false },
      { name: 'Explanation', rows: 181, truncated: false, notTable: 'repeated', text: 'Dear all, the columns mean the following.' },
      { name: 'Empty', rows: 0, truncated: false, notTable: 'empty' },
      { name: 'Grades 2', rows: 3, truncated: false },
    ],
    schema: { title: `grades - ${sheet}`, sheet, headerRow: 1, columns: COLUMNS },
    failed: 0,
    errors: [],
  });
}

const DOCUMENTS = '/api/rag/modules/kb/documents';
const ingested = () => ({ document: { _id: 'doc-text', ragModuleKey: 'kb', fileName: 'grades - Explanation.txt', status: 'pending' } });

const created = (body: unknown) => ({
  document: { _id: `d-${(body as { schema: { sheet: string } }).schema.sheet}`, ragModuleKey: 'kb', fileName: 'grades.xlsx', status: 'pending' },
  import: IMPORT,
  filters: { fields: ['sku', 'price'], exposed: true },
});

function otherSheetsSwitch(): HTMLInputElement {
  const input = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
    .find((el) => el.closest('.mantine-Switch-root')?.textContent?.includes('Import the other sheets'));
  if (!input) throw new Error('no other-sheets switch');
  return input;
}

describe('table import form: the other sheets of a workbook', () => {
  it('imports the other tables as tables of their own and keeps a sheet that is not a table as text', async () => {
    api = installApiMock([
      ['POST', `${BASE}/preview`, (call) => workbookPreview(call.body)],
      ['POST', BASE, (call) => created(call.body)],
      ['POST', DOCUMENTS, ingested],
    ]);
    const show = vi.spyOn(notifications, 'show');
    const onImported = vi.fn();
    await render({ kind: 'new', folderId: 'f1' }, { onImported });
    await chooseFile('grades.xlsx');

    expect(otherSheetsSwitch().checked).toBe(true);
    expect(text()).toContain('with the columns proposed for each: Grades 2.');
    expect(text()).toContain('Not tables, so added as text documents: Explanation.');
    expect(text()).toContain('Not imported: Empty (nothing in it).');

    await click(buttonByText('Import table'));
    await settle(300);
    const creates = api.to('POST', BASE);
    expect(creates.map((call) => (call.body as { schema: { sheet: string } }).schema.sheet)).toEqual(['Marks', 'Grades 2']);
    expect(creates[1].body).toMatchObject({ fileName: 'grades.xlsx', folderId: 'f1', exposeFilters: true, schema: { title: 'grades - Grades 2' } });
    expect(api.to('POST', `${BASE}/preview`).at(-1)?.body).toMatchObject({ sheet: 'Grades 2' });
    const [textCall] = api.to('POST', DOCUMENTS);
    expect(textCall.body).toEqual({
      fileName: 'grades - Explanation.txt',
      content: 'Dear all, the columns mean the following.',
      contentType: 'text/plain',
      folderId: 'f1',
    });
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ title: 'Other sheets imported', message: 'Also imported: Grades 2, Explanation (as text).' }));
  });

  it('imports only the chosen sheet when the switch is off', async () => {
    api = installApiMock([
      ['POST', `${BASE}/preview`, (call) => workbookPreview(call.body)],
      ['POST', BASE, (call) => created(call.body)],
    ]);
    await render({ kind: 'new' });
    await chooseFile('grades.xlsx');
    await click(otherSheetsSwitch());
    await click(buttonByText('Import table'));
    await settle(300);
    expect(api.to('POST', BASE)).toHaveLength(1);
    expect(api.to('POST', DOCUMENTS)).toHaveLength(0);
  });

  it('keeps the chosen sheet\'s table and reports another sheet that fails', async () => {
    api = installApiMock([
      ['POST', `${BASE}/preview`, (call) => workbookPreview(call.body)],
      ['POST', BASE, (call) => ((call.body as { schema: { sheet: string } }).schema.sheet === 'Marks'
        ? created(call.body)
        : new Response(JSON.stringify({ error: 'No row became a record.', code: 'table_no_records' }), { status: 400, headers: { 'Content-Type': 'application/json' } }))],
      ['POST', DOCUMENTS, ingested],
    ]);
    const show = vi.spyOn(notifications, 'show');
    const onClose = vi.fn();
    await render({ kind: 'new' }, { onClose });
    await chooseFile('grades.xlsx');
    await click(buttonByText('Import table'));
    await settle(300);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ title: 'Table imported' }));
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ title: 'Some sheets were not imported', message: 'Grades 2: No row became a record.' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a new version of a table imports only its own sheet', async () => {
    api = installApiMock([
      ['POST', `${BASE}/preview`, (call) => workbookPreview(call.body)],
      ['POST', `${BASE}/d1/imports`, () => created({ schema: { sheet: 'Marks' } })],
    ]);
    const document = {
      _id: 'd1', ragModuleKey: 'kb', fileName: 'grades.xlsx', status: 'indexed',
      tableSchema: { version: 1, title: 'grades - Marks', sheet: 'Marks', headerRow: 1, columns: COLUMNS },
    } as unknown as RagDocumentView;
    await render({ kind: 'reimport', document });
    await chooseFile('grades.xlsx');
    expect(text()).not.toContain('Import the other sheets');
  });
});

describe('table import form: a new table', () => {
  it('previews the chosen file, then imports it with the schema shown', async () => {
    api = installApiMock([
      ['POST', `${BASE}/preview`, () => previewOf()],
      ['POST', BASE, () => ({
        document: { _id: 'd1', ragModuleKey: 'kb', fileName: 'products.csv', status: 'pending' },
        import: IMPORT,
        filters: { fields: ['sku', 'price'], exposed: true },
      })],
    ]);
    const show = vi.spyOn(notifications, 'show');
    const onClose = vi.fn();
    const onImported = vi.fn();
    await render({ kind: 'new', folderId: 'f1' }, { onClose, onImported });

    await chooseFile();
    const [previewCall] = api.to('POST', `${BASE}/preview`);
    expect(previewCall.body).toMatchObject({ fileName: 'products.csv' });
    expect(String((previewCall.body as { data: string }).data)).toMatch(/^data:text\/csv;base64,/);
    expect(previewCall.body).not.toHaveProperty('schema');

    expect(text()).toContain('2 data rows');
    expect(text()).toContain('Example: Price-1');
    expect(text()).toContain('products · A1');
    expect(text()).toContain('1 rows will be skipped');
    expect(text()).toContain('Row 4: Price is not a number');
    expect(text()).toContain('Adds sku, price to the module');

    await click(buttonByText('Import table'));
    await settle(200);
    const [createCall] = api.to('POST', BASE);
    expect(createCall.body).toMatchObject({
      fileName: 'products.csv',
      folderId: 'f1',
      exposeFilters: true,
      schema: { title: 'products', sheet: 'products', headerRow: 1, columns: COLUMNS },
    });
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ title: 'Table imported', message: '2 records are being indexed.' }));
  });

  it('says when the module could not take the filters', async () => {
    api = installApiMock([
      ['POST', `${BASE}/preview`, () => previewOf()],
      ['POST', BASE, () => ({
        document: { _id: 'd1', ragModuleKey: 'kb', fileName: 'products.csv', status: 'pending' },
        import: IMPORT,
        filters: { fields: ['sku', 'price'], exposed: false, note: 'module_accepts_any_key' },
      })],
    ]);
    const show = vi.spyOn(notifications, 'show');
    await render({ kind: 'new' });
    await chooseFile();
    await click(buttonByText('Import table'));
    await settle(200);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ title: 'Filters not added', color: 'orange' }));
    expect(api.to('POST', BASE)[0].body).not.toHaveProperty('folderId');
  });

  it('shows a refusal of the server in the form and stays open', async () => {
    api = installApiMock([
      ['POST', `${BASE}/preview`, () => new Response(JSON.stringify({ error: 'The file is not a spreadsheet.', code: 'table_file_unreadable' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      })],
    ]);
    const onClose = vi.fn();
    await render({ kind: 'new' }, { onClose });
    await chooseFile('notes.csv');
    expect(text()).toContain('The file is not a spreadsheet.');
    expect(isOff(buttonByText('Import table'))).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('applies the Q&A preset to the columns it sends', async () => {
    const faq = [
      { name: 'Question', field: 'question', type: 'text' as const, role: 'filter_text' as const },
      { name: 'Answer', field: 'answer', type: 'text' as const, role: 'text' as const },
      { name: 'Topic', field: 'topic', type: 'enum' as const, role: 'filter_text' as const },
    ];
    api = installApiMock([
      ['POST', `${BASE}/preview`, () => previewOf(faq)],
      ['POST', BASE, () => ({ document: { _id: 'd1', ragModuleKey: 'kb', fileName: 'faq.csv', status: 'pending' }, import: IMPORT, filters: { fields: [], exposed: false } })],
    ]);
    await render({ kind: 'new' });
    await chooseFile('faq.csv');
    await click(buttonByText('Q&A preset'));
    expect(text()).toContain('The columns changed since this preview.');
    await click(buttonByText('Import table'));
    await settle(200);
    const roles = (api.to('POST', BASE)[0].body as { schema: { columns: Array<{ role: string }> } }).schema.columns.map((c) => c.role);
    expect(roles).toEqual(['text', 'text', 'display']);
  });
});

describe('table import form: a new version of a table', () => {
  const document: RagDocumentView = {
    _id: 'd1',
    ragModuleKey: 'kb',
    fileName: 'products.csv',
    status: 'indexed',
    tableSchema: {
      version: 1,
      title: 'Products',
      sheet: 'products',
      headerRow: 1,
      columns: [{ ...COLUMNS[0], description: 'Stock code' }, COLUMNS[1], COLUMNS[2]],
      lastImport: IMPORT,
    },
  };

  it('keeps the table\'s columns, adds the file\'s new one, and says that the columns changed', async () => {
    const proposed = [
      { name: 'SKU', field: 'sku', type: 'text' as const, role: 'text' as const },
      { name: 'Name', field: 'name', type: 'text' as const, role: 'display' as const },
      { name: 'Price', field: 'price', type: 'number' as const, role: 'filter' as const },
      { name: 'Stock', field: 'stock', type: 'number' as const, role: 'filter' as const },
    ];
    api = installApiMock([
      ['POST', `${BASE}/preview`, (call) => {
        const schema = (call.body as { schema?: { columns: typeof proposed } }).schema;
        return previewOf(schema ? schema.columns : proposed);
      }],
      ['POST', `${BASE}/d1/imports`, () => ({
        document: { ...document, status: 'pending' },
        import: { ...IMPORT, added: 1, updated: 1, unchanged: 0, removed: 0 },
        filters: { fields: ['sku', 'price', 'stock'], exposed: true },
      })],
    ]);
    const show = vi.spyOn(notifications, 'show');
    await render({ kind: 'reimport', document });
    expect(text()).toContain('Import a new version of products.csv');

    await chooseFile('products-v2.csv');
    const previews = api.to('POST', `${BASE}/preview`);
    expect(previews).toHaveLength(2);
    expect(previews[0].body).toMatchObject({ sheet: 'products', headerRow: 1 });
    expect(previews[1].body).toMatchObject({
      schema: { title: 'Products', columns: [document.tableSchema!.columns[0], COLUMNS[1], COLUMNS[2], proposed[3]] },
    });
    expect(text()).toContain('The file\'s columns differ from this table\'s.');

    await click(buttonByText('Import new version'));
    await settle(200);
    const [call] = api.to('POST', `${BASE}/d1/imports`);
    expect(call.body).toMatchObject({ fileName: 'products-v2.csv', exposeFilters: true, schema: { title: 'Products' } });
    expect(call.body).not.toHaveProperty('documentId');
    expect(show).toHaveBeenCalledWith(expect.objectContaining({
      title: 'New version imported',
      message: '1 added, 1 changed, 0 unchanged, 0 removed.',
    }));
  });

  it('shows a table\'s records with their values, the last import and the skipped rows', async () => {
    api = installApiMock([
      ['GET', `${BASE}/d1/records`, (call) => ({
        records: [
          { key: 'A1', row: 2, part: 0, parts: 1, pending: false, fields: { sku: 'A1', name: 'Cable', price: 120 }, content: 'Products · A1\nName: Cable' },
          { key: 'B2', row: 3, part: 0, parts: 1, pending: true, fields: { sku: 'B2', name: 'Plug', price: 9.5 }, content: 'Products · B2\nName: Plug' },
        ],
        total: 51,
        limit: Number(call.query.limit),
        offset: Number(call.query.offset),
      })],
    ]);
    mounted = await renderWithQuery(createElement(RagTableRecordsModal, {
      moduleKey: 'kb',
      document: { ...document, tableSchema: { ...document.tableSchema!, lastImport: { ...IMPORT, errors: [{ row: 4, message: 'Price is not a number' }] } } },
      onClose: vi.fn(),
    }), { locale: 'en' });
    await settle(200);

    expect(api.to('GET', `${BASE}/d1/records`)[0].query).toEqual({ limit: '50', offset: '0' });
    expect(text()).toContain('Records of products.csv');
    expect(text()).toContain('products.csv: 2 added, 0 changed, 0 unchanged, 0 removed, 1 skipped');
    expect(text()).toContain('Row 4: Price is not a number');
    expect(text()).toContain('Cable');
    expect(text()).toContain('9.5');
    expect(text()).toContain('Indexing');
    expect(text()).toContain('1–50 of 51');

    await click(buttonByText('Next'));
    await settle(200);
    expect(api.to('GET', `${BASE}/d1/records`).at(-1)!.query).toEqual({ limit: '50', offset: '50' });
  });

  it('says nothing changed when the file has the table\'s columns', async () => {
    api = installApiMock([
      ['POST', `${BASE}/preview`, (call) => {
        const schema = (call.body as { schema?: { columns: typeof COLUMNS } }).schema;
        return previewOf(schema ? schema.columns : COLUMNS);
      }],
    ]);
    await render({ kind: 'reimport', document });
    await chooseFile('products-v2.csv');
    expect(text()).not.toContain('The file\'s columns differ from this table\'s.');
    expect(isOff(buttonByText('Import new version'))).toBe(false);
  });
});
