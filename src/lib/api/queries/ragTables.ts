'use client';

/**
 * React Query hooks of Knowledge Engine tables: a spreadsheet (Excel, CSV) imported so that each data row is one
 * record. The routes are the dashboard's `/api/rag/modules/:key/tables` plugin (server/api/plugins/rag-tables.ts).
 *
 * A preview stores nothing, so it is a mutation the wizard calls whenever the file, sheet or columns change; an
 * import adds or changes a document, so it rereads the module's documents and counters like any ingest.
 */

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiGet, apiPost } from '@/lib/api/client';
import type {
  IRagTableColumn,
  IRagTableImport,
  RagTableColumnRole,
  RagTableColumnType,
} from '@/lib/database/provider/types.domain';
import { retryUnlessClientError } from './errors';
import { ragKeys, ragModulePath, type RagDocumentView } from './rag';
import { useProjectScope, useResourceKey } from './projectScope';

/* ── Types ───────────────────────────────────────────────────────────────── */

export type RagTableColumnView = IRagTableColumn;
export type { RagTableColumnRole, RagTableColumnType };

/** A table's schema as the wizard edits it and the server validates it. */
export interface RagTableSchemaInput {
  title: string;
  sheet?: string;
  headerRow: number;
  columns: RagTableColumnView[];
}

export interface RagTableRowError {
  row: number;
  message: string;
}

/** What a file would import as (POST …/tables/preview). Nothing is stored. */
export interface RagTablePreview {
  format: 'xlsx' | 'xls' | 'csv';
  /**
   * `notTable`: the sheet would not make a table (no data row, or every row the same, like a merged block of text);
   * `text`: what such a sheet says, each distinct row once, to keep it as a text document.
   */
  sheets: Array<{ name: string; rows: number; truncated: boolean; notTable?: 'empty' | 'repeated'; text?: string }>;
  /** The schema the records are built with: the one sent, or the one proposed for the sheet. */
  schema: RagTableSchemaInput;
  header: string[];
  sample: string[][];
  dataRows: number;
  tooLarge: boolean;
  records: Array<{ key: string; row: number; content: string; embedText: string }>;
  failed: number;
  errors: RagTableRowError[];
}

export interface RagTableImportFilters {
  fields: string[];
  exposed: boolean;
  note?: 'module_accepts_any_key';
}

export interface RagTableImportResult {
  document: RagDocumentView;
  import: IRagTableImport;
  filters: RagTableImportFilters;
}

export type RagTableValue = string | number | boolean;

/** One record row (a part of a record) of a table document. */
export interface RagTableRecordView {
  key: string;
  row: number;
  part: number;
  parts: number;
  /** Written by an import, not embedded yet: the earlier version answers queries until it is. */
  pending: boolean;
  /** The record's values, on its first part. */
  fields?: Record<string, RagTableValue>;
  content: string;
}

export interface RagTableRecordPage {
  records: RagTableRecordView[];
  total: number;
  limit: number;
  offset: number;
}

/** The uploaded file of a request: its name and its bytes as a data: URL or base64. */
export interface RagTableFileInput {
  fileName: string;
  data: string;
  contentType?: string;
}

export interface RagTablePreviewInput extends RagTableFileInput {
  sheet?: string;
  headerRow?: number;
  schema?: RagTableSchemaInput;
}

export interface RagTableCreateInput extends RagTableFileInput {
  schema: RagTableSchemaInput;
  exposeFilters: boolean;
  /** The library folder to put the table in; absent = the top level. */
  folderId?: string;
}

export interface RagTableReimportInput extends RagTableFileInput {
  documentId: string;
  schema?: RagTableSchemaInput;
  exposeFilters: boolean;
}

/* ── Keys and routes ─────────────────────────────────────────────────────── */

const tablesPath = (moduleKey: string) => `${ragModulePath(moduleKey)}/tables`;

export const ragTableKeys = {
  /** Under the module's documents, so whatever rereads the documents rereads the records too. */
  records: (project: string, moduleKey: string, documentId: string, page: { limit: number; offset: number }) =>
    [...ragKeys.documents(project, moduleKey), 'table-records', documentId, page] as const,
};

/* ── Hooks ───────────────────────────────────────────────────────────────── */

function useInvalidateTables(moduleKey: string) {
  const queryClient = useQueryClient();
  const project = useProjectScope();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ragKeys.documents(project, moduleKey) }),
      queryClient.invalidateQueries({ queryKey: ragKeys.detail(project, moduleKey) }),
      queryClient.invalidateQueries({ queryKey: ragKeys.list(project) }),
    ]);
}

export function usePreviewRagTable(moduleKey: string) {
  return useMutation({
    mutationFn: async (input: RagTablePreviewInput) =>
      (await apiPost<{ preview: RagTablePreview }>(`${tablesPath(moduleKey)}/preview`, input)).preview,
  });
}

export function useCreateRagTable(moduleKey: string) {
  const invalidate = useInvalidateTables(moduleKey);
  return useMutation({
    mutationFn: (input: RagTableCreateInput) => apiPost<RagTableImportResult>(tablesPath(moduleKey), input),
    onSuccess: invalidate,
  });
}

export function useReimportRagTable(moduleKey: string) {
  const invalidate = useInvalidateTables(moduleKey);
  return useMutation({
    mutationFn: ({ documentId, ...input }: RagTableReimportInput) =>
      apiPost<RagTableImportResult>(`${tablesPath(moduleKey)}/${encodeURIComponent(documentId)}/imports`, input),
    onSuccess: invalidate,
  });
}

/** A page of a table's records; `documentId` null reads nothing (the view is closed). */
export function useRagTableRecords(
  moduleKey: string,
  documentId: string | null,
  page: { limit: number; offset: number },
  options: { refetchInterval?: number | false } = {},
) {
  const [, project] = useResourceKey('rag');
  return useQuery({
    queryKey: ragTableKeys.records(project, moduleKey, documentId ?? '', page),
    queryFn: ({ signal }) =>
      apiGet<RagTableRecordPage>(
        `${tablesPath(moduleKey)}/${encodeURIComponent(documentId ?? '')}/records?limit=${page.limit}&offset=${page.offset}`,
        { signal },
      ),
    enabled: Boolean(documentId),
    placeholderData: keepPreviousData,
    retry: retryUnlessClientError,
    refetchInterval: options.refetchInterval ?? false,
  });
}
