'use client';

/**
 * The full-screen form that imports a spreadsheet (Excel, CSV) into a knowledge base so that each data row is one
 * record: a new table, or a new version of a table already there.
 *
 * Choosing a file asks the server for a preview (nothing is stored): the sheets, a proposed column setup and the
 * first records as the model will read them. The person sets what each column is for; "Refresh preview" shows the
 * records again with those settings. A new version starts from the table's own columns: a column the file still has
 * keeps its settings, a new one is proposed, and the form says when the columns changed.
 */

import { useMemo, useRef, useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Code,
  FileInput,
  Group,
  NumberInput,
  Paper,
  ScrollArea,
  Select,
  Stack,
  Switch,
  Table,
  Text,
  TextInput,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertTriangle, IconRefresh, IconTable, IconTableImport, IconWand } from '@tabler/icons-react';
import FormShell, { Checklist, FormField, FormRow, FormSection, SummaryGroup, SummaryKV } from '@/components/common/ui/FormShell';
import { ApiError, errorMessage } from '@/lib/api/client';
import { useTranslations } from '@/lib/i18n';
import { useIngestRagDocument, type RagDocumentView } from '@/lib/api/queries/rag';
import {
  useCreateRagTable,
  usePreviewRagTable,
  useReimportRagTable,
  type RagTableColumnRole,
  type RagTableColumnType,
  type RagTableColumnView,
  type RagTableImportResult,
  type RagTablePreview,
  type RagTablePreviewInput,
  type RagTableSchemaInput,
} from '@/lib/api/queries/ragTables';
import {
  COLUMN_ROLES,
  COLUMN_TYPES,
  TABLE_FILE_ACCEPT,
  applyQaPreset,
  duplicateFields,
  editableSchema,
  filterFields,
  mergeColumns,
  normaliseFieldKey,
  otherSheetPlan,
  readFileAsDataUrl,
  schemaProblems,
  schemaSignature,
  searchedColumns,
  sheetTextFileName,
  FIELD_KEY_PATTERN,
  type OtherSheetPlan,
} from './tableForm';

/** Which import the form makes; null = the form is closed. */
export type RagTableImportFlow =
  | { kind: 'new'; folderId?: string | null }
  | { kind: 'reimport'; document: RagDocumentView };

export interface RagTableImportFormProps {
  flow: RagTableImportFlow | null;
  moduleKey: string;
  moduleName: string;
  onClose: () => void;
  /** The server accepted an import: the page reads its documents and folders again. Never throws. */
  onImported: () => Promise<void> | void;
}

/** What importing the workbook's other sheets did: the sheets imported, and those that failed, with why. */
interface OtherSheetsOutcome {
  imported: string[];
  failed: Array<{ sheet: string; message: string }>;
  results: RagTableImportResult[];
}

/** Rows of a failed import's reasons shown at most. */
const SHOWN_ROW_ERRORS = 10;

export default function RagTableImportForm({ flow, ...rest }: RagTableImportFormProps) {
  if (!flow) return null;
  // Mounted per flow, so every opening starts clean.
  return <ImportForm {...rest} flow={flow} />;
}

function codeOf(error: unknown): string | undefined {
  return error instanceof ApiError ? error.code : undefined;
}

function ImportForm({
  flow,
  moduleKey,
  moduleName,
  onClose,
  onImported,
}: Omit<RagTableImportFormProps, 'flow'> & { flow: RagTableImportFlow }) {
  const t = useTranslations('ragTables');
  const previewTable = usePreviewRagTable(moduleKey);
  const createTable = useCreateRagTable(moduleKey);
  const reimportTable = useReimportRagTable(moduleKey);
  const ingestDocument = useIngestRagDocument(moduleKey);

  const existing = flow.kind === 'reimport' && flow.document.tableSchema
    ? editableSchema(flow.document.tableSchema)
    : null;

  const [file, setFile] = useState<File | null>(null);
  const [fileData, setFileData] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [preview, setPreview] = useState<RagTablePreview | null>(null);
  const [sheet, setSheet] = useState<string | undefined>(undefined);
  const [headerRow, setHeaderRow] = useState<number>(existing?.headerRow ?? 1);
  const [headerRowDraft, setHeaderRowDraft] = useState<number | string>(existing?.headerRow ?? 1);
  const [title, setTitle] = useState(existing?.title ?? '');
  /** The title is the person's (or the table's own): a new sheet's proposal does not replace it. */
  const [titleEdited, setTitleEdited] = useState(existing !== null);
  const [columns, setColumns] = useState<RagTableColumnView[]>([]);
  const [previewedSignature, setPreviewedSignature] = useState<string | null>(null);
  const [columnsChanged, setColumnsChanged] = useState(false);
  const [exposeFilters, setExposeFilters] = useState(true);
  /** A new table also imports the workbook's other sheets: a table as a table of its own, any other as a text document. */
  const [otherSheets, setOtherSheets] = useState(true);
  const [importingSheets, setImportingSheets] = useState(false);
  const [showEmbedded, setShowEmbedded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The latest preview asked for: an answer to an older one is dropped. */
  const previewSeq = useRef(0);

  const schema: RagTableSchemaInput = useMemo(() => ({
    title: title.trim(),
    ...(sheet ? { sheet } : {}),
    headerRow,
    columns: columns.map((column) => {
      const description = column.description?.trim();
      return {
        name: column.name,
        field: column.field,
        type: column.type,
        role: column.role,
        ...(description ? { description } : {}),
      };
    }),
  }), [title, sheet, headerRow, columns]);

  const saving = createTable.isPending || reimportTable.isPending || importingSheets;
  const busy = saving || reading || previewTable.isPending;
  const problems = columns.length > 0 ? schemaProblems(title, columns) : [];
  const duplicates = useMemo(() => duplicateFields(columns), [columns]);
  const stale = preview !== null && previewedSignature !== schemaSignature(schema);
  const fields = filterFields(columns);
  const searched = searchedColumns(columns);
  const keyColumn = columns.find((column) => column.role === 'key');
  const sheetPlan = useMemo(
    () => (flow.kind === 'new' && preview ? otherSheetPlan(preview.sheets, sheet) : null),
    [flow.kind, preview, sheet],
  );
  const sampleOf = useMemo(() => {
    const index = new Map((preview?.header ?? []).map((name, i) => [name, i]));
    return (name: string) => {
      const at = index.get(name);
      if (at === undefined) return '';
      return preview?.sample.find((row) => (row[at] ?? '').trim() !== '')?.[at] ?? '';
    };
  }, [preview]);

  const askPreview = async (input: Omit<RagTablePreviewInput, 'fileName' | 'data'>, data = fileData, chosen = file) => {
    if (!data || !chosen) return null;
    const seq = ++previewSeq.current;
    const result = await previewTable.mutateAsync({ fileName: chosen.name, data, ...input });
    return seq === previewSeq.current ? result : null;
  };

  /** Shows a preview and takes its columns. */
  const takePreview = (result: RagTablePreview, opts: { columns?: RagTableColumnView[] } = {}) => {
    const nextColumns = opts.columns ?? result.schema.columns;
    // A title the person typed (or the table's own, for a new version) stays; else the one proposed for the sheet.
    const nextTitle = titleEdited && title.trim() !== '' ? title : result.schema.title;
    setPreview(result);
    setSheet(result.schema.sheet);
    setHeaderRow(result.schema.headerRow);
    setHeaderRowDraft(result.schema.headerRow);
    setColumns(nextColumns);
    setTitle(nextTitle);
    setPreviewedSignature(schemaSignature({ ...result.schema, title: nextTitle, columns: nextColumns }));
  };

  /**
   * The columns proposed for a sheet and header row; for a new version, merged with the table's own (and shown with
   * those, when they still make a valid table).
   */
  const propose = async (input: { sheet?: string; headerRow?: number }, data = fileData, chosen = file) => {
    const proposal = await askPreview(input, data, chosen);
    if (!proposal) return;
    if (!existing) {
      takePreview(proposal);
      return;
    }
    const merged = mergeColumns(existing.columns, proposal.schema.columns);
    const changed = merged.changed || proposal.schema.headerRow !== existing.headerRow;
    const candidate: RagTableSchemaInput = { ...proposal.schema, title: title.trim() || existing.title, columns: merged.columns };
    if (schemaProblems(candidate.title, candidate.columns).length > 0) {
      takePreview(proposal);
      setColumnsChanged(true);
      return;
    }
    try {
      const shown = await askPreview({ schema: candidate }, data, chosen);
      if (!shown) return;
      takePreview(shown, { columns: merged.columns });
      setColumnsChanged(changed);
    } catch (failure) {
      if (codeOf(failure) !== 'table_schema_invalid') throw failure;
      takePreview(proposal);
      setColumnsChanged(true);
    }
  };

  const chooseFile = async (chosen: File | null) => {
    setFile(chosen);
    setFileData(null);
    setPreview(null);
    setColumns([]);
    setColumnsChanged(false);
    setError(null);
    if (!chosen) return;
    setReading(true);
    try {
      const data = await readFileAsDataUrl(chosen);
      setFileData(data);
      if (existing) {
        try {
          await propose({ ...(existing.sheet ? { sheet: existing.sheet } : {}), headerRow: existing.headerRow }, data, chosen);
        } catch (failure) {
          // The table's sheet is not in this workbook: start from the first sheet, and say the columns changed.
          if (!existing.sheet || codeOf(failure) !== 'table_file_unreadable') throw failure;
          await propose({}, data, chosen);
          setColumnsChanged(true);
        }
      } else {
        await propose({}, data, chosen);
      }
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setReading(false);
    }
  };

  const changeSheet = async (value: string | null) => {
    if (!value || value === sheet) return;
    setError(null);
    try {
      await propose({ sheet: value });
    } catch (failure) {
      setError(errorMessage(failure));
    }
  };

  const commitHeaderRow = async () => {
    const value = typeof headerRowDraft === 'number' ? headerRowDraft : Number.parseInt(headerRowDraft, 10);
    if (!Number.isInteger(value) || value < 1) {
      setHeaderRowDraft(headerRow);
      return;
    }
    if (value === headerRow) return;
    setError(null);
    try {
      await propose({ ...(sheet ? { sheet } : {}), headerRow: value });
    } catch (failure) {
      setError(errorMessage(failure));
    }
  };

  const refreshPreview = async () => {
    setError(null);
    const asked = schema;
    try {
      const result = await askPreview({ schema: asked });
      if (!result) return;
      setPreview(result);
      setPreviewedSignature(schemaSignature(asked));
    } catch (failure) {
      setError(errorMessage(failure));
    }
  };

  const changeColumn = (index: number, change: Partial<RagTableColumnView>) => {
    setColumns((current) => current.map((column, i) => (i === index ? { ...column, ...change } : column)));
  };

  /**
   * The other sheets, one after the other: a table as a table of its own (with the columns proposed for it), a sheet that
   * is not a table as a text document of what it says. A sheet that fails is reported and the next one is tried: the
   * table the person set up is already stored.
   */
  const importOtherSheets = async (plan: OtherSheetPlan, chosen: File, data: string): Promise<OtherSheetsOutcome> => {
    const outcome: OtherSheetsOutcome = { imported: [], failed: [], results: [] };
    const folder = flow.kind === 'new' && flow.folderId ? { folderId: flow.folderId } : {};
    setImportingSheets(true);
    try {
      for (const name of plan.tables) {
        try {
          const proposal = await previewTable.mutateAsync({ fileName: chosen.name, data, sheet: name });
          if (proposal.tooLarge || schemaProblems(proposal.schema.title, proposal.schema.columns).length > 0) {
            outcome.failed.push({ sheet: name, message: t('notify.sheetProblem') });
            continue;
          }
          const created = await createTable.mutateAsync({
            fileName: chosen.name,
            data,
            ...(chosen.type ? { contentType: chosen.type } : {}),
            schema: proposal.schema,
            exposeFilters,
            ...folder,
          });
          outcome.imported.push(name);
          outcome.results.push(created);
        } catch (failure) {
          outcome.failed.push({ sheet: name, message: errorMessage(failure, t('notify.failed')) });
        }
      }
      for (const { name, text } of plan.texts) {
        try {
          await ingestDocument.mutateAsync({ fileName: sheetTextFileName(chosen.name, name), content: text, contentType: 'text/plain', ...folder });
          outcome.imported.push(`${name} (${t('form.asText')})`);
        } catch (failure) {
          outcome.failed.push({ sheet: name, message: errorMessage(failure, t('notify.failed')) });
        }
      }
    } finally {
      setImportingSheets(false);
    }
    return outcome;
  };

  const notifyImported = (result: RagTableImportResult, others?: OtherSheetsOutcome) => {
    if (flow.kind === 'new') {
      notifications.show({
        color: 'green',
        title: t('notify.imported'),
        message: t('notify.importedMessage', { records: result.import.added }),
      });
    } else {
      notifications.show({
        color: 'green',
        title: t('notify.reimported'),
        message: t('notify.reimportedMessage', {
          added: result.import.added,
          updated: result.import.updated,
          unchanged: result.import.unchanged,
          removed: result.import.removed,
        }),
      });
    }
    if (others && others.imported.length > 0) {
      notifications.show({
        color: 'green',
        title: t('notify.sheetsImported'),
        message: t('notify.sheetsImportedMessage', { names: others.imported.join(', ') }),
      });
    }
    if (others && others.failed.length > 0) {
      notifications.show({
        color: 'orange',
        autoClose: false,
        title: t('notify.sheetsFailed'),
        message: others.failed.map((entry) => t('notify.sheetFailed', entry)).join(' · '),
      });
    }
    const notExposed = [result, ...(others?.results ?? [])]
      .filter((entry) => !entry.filters.exposed && entry.filters.note === 'module_accepts_any_key')
      .flatMap((entry) => entry.filters.fields);
    if (exposeFilters && notExposed.length > 0) {
      notifications.show({
        color: 'orange',
        autoClose: false,
        title: t('notify.filtersNotExposed'),
        message: t('notify.filtersNotExposedMessage', { fields: [...new Set(notExposed)].join(', ') }),
      });
    }
  };

  const submit = async () => {
    if (!file || !fileData || problems.length > 0 || busy) return;
    setError(null);
    try {
      const common = {
        fileName: file.name,
        data: fileData,
        ...(file.type ? { contentType: file.type } : {}),
        schema,
        exposeFilters,
      };
      const result = flow.kind === 'new'
        ? await createTable.mutateAsync({ ...common, ...(flow.folderId ? { folderId: flow.folderId } : {}) })
        : await reimportTable.mutateAsync({ ...common, documentId: flow.document._id });
      const others = otherSheets && sheetPlan && sheetPlan.tables.length + sheetPlan.texts.length > 0
        ? await importOtherSheets(sheetPlan, file, fileData)
        : undefined;
      notifyImported(result, others);
      await onImported();
      onClose();
    } catch (failure) {
      setError(errorMessage(failure, t('notify.failed')));
    }
  };

  const blockedReason = !preview
    ? t('form.checklist.file')
    : preview.tooLarge
      ? t('form.tooLarge')
      : problems.length > 0
        ? t(`form.errors.${problems[0]}`)
        : null;

  const typeOptions = COLUMN_TYPES.map((value) => ({ value, label: t(`form.types.${value}`) }));
  const roleOptions = COLUMN_ROLES.map((value) => ({ value, label: t(`form.roles.${value}`) }));
  const sheetOptions = (preview?.sheets ?? []).map((entry) => ({ value: entry.name, label: entry.name }));
  const otherSheetNames = [
    ...(sheetPlan?.tables ?? []),
    ...(sheetPlan?.texts ?? []).map((entry) => `${entry.name} (${t('form.asText')})`),
  ];
  const skippedSheets = (sheetPlan?.skipped ?? [])
    .map((entry) => `${entry.name} (${t(`form.notTable.${entry.reason}`)})`)
    .join(', ');

  return (
    <FormShell
      open
      onClose={onClose}
      icon={<IconTableImport size={16} />}
      title={flow.kind === 'new' ? t('form.titleNew') : t('form.titleReimport', { name: flow.document.fileName })}
      subtitle={`${moduleName} · ${t('form.subtitle')}`}
      primaryAction={{
        label: flow.kind === 'new' ? t('form.primaryNew') : t('form.primaryReimport'),
        icon: <IconTableImport size={14} />,
        loading: saving,
        disabled: blockedReason !== null || busy,
        disabledReason: blockedReason ?? undefined,
        onClick: () => void submit(),
      }}
      summary={(
        <Stack gap="md">
          <SummaryGroup title={t('form.summary.title')}>
            <SummaryKV label={t('form.summary.file')} value={file?.name ?? '—'} />
            {sheet ? <SummaryKV label={t('form.summary.sheet')} value={sheet} /> : null}
            {otherSheetNames.length > 0 ? (
              <SummaryKV label={t('form.summary.otherSheets')} value={otherSheets ? otherSheetNames.join(', ') : '—'} />
            ) : null}
            <SummaryKV label={t('form.summary.rows')} value={preview ? String(preview.dataRows) : '—'} />
            <SummaryKV label={t('form.summary.key')} value={keyColumn?.name ?? t('form.summary.none')} />
            <SummaryKV label={t('form.summary.searched')} value={searched.length > 0 ? searched.join(', ') : '—'} />
            <SummaryKV label={t('form.summary.filters')} value={fields.length > 0 ? fields.join(', ') : '—'} mono />
          </SummaryGroup>
          <Checklist
            items={[
              { id: 'file', label: t('form.checklist.file'), done: preview !== null && !preview.tooLarge },
              { id: 'searched', label: t('form.checklist.searched'), done: searched.length > 0 },
              { id: 'key', label: t('form.checklist.key'), done: columns.length > 0 && !problems.includes('oneKey') },
              { id: 'preview', label: t('form.checklist.preview'), done: preview !== null && !stale },
            ]}
          />
        </Stack>
      )}
    >
      <FormSection focusOnMount number={1} title={t('form.sections.file')} description={t('form.sections.fileHint')} done={preview !== null}>
        {error ? (
          <Alert color="red" variant="light" icon={<IconAlertTriangle size={16} />}>
            {error}
          </Alert>
        ) : null}
        <FormRow cols={1}>
          <FormField label={t('form.file')} required>
            <FileInput
              aria-label={t('form.file')}
              placeholder={t('form.filePlaceholder')}
              accept={TABLE_FILE_ACCEPT}
              value={file}
              onChange={(chosen) => void chooseFile(chosen)}
              clearable
              disabled={saving}
            />
          </FormField>
        </FormRow>
        {reading ? <Text size="sm" c="dimmed">{t('form.reading')}</Text> : null}
        {preview ? (
          <>
            <FormRow cols={sheetOptions.length > 1 ? 3 : 2}>
              {sheetOptions.length > 1 ? (
                <FormField label={t('form.sheet')}>
                  <Select
                    aria-label={t('form.sheet')}
                    data={sheetOptions}
                    value={sheet ?? null}
                    onChange={(value) => void changeSheet(value)}
                    allowDeselect={false}
                    disabled={busy}
                  />
                </FormField>
              ) : null}
              <FormField label={t('form.headerRow')} hint={t('form.headerRowHint')}>
                <NumberInput
                  aria-label={t('form.headerRow')}
                  min={1}
                  max={1000}
                  allowDecimal={false}
                  value={headerRowDraft}
                  onChange={setHeaderRowDraft}
                  onBlur={() => void commitHeaderRow()}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void commitHeaderRow();
                    }
                  }}
                  disabled={busy}
                />
              </FormField>
              <FormField label={t('form.tableTitle')} hint={t('form.tableTitleHint')} required>
                <TextInput
                  aria-label={t('form.tableTitle')}
                  value={title}
                  maxLength={120}
                  onChange={(event) => {
                    setTitle(event.currentTarget.value);
                    setTitleEdited(true);
                  }}
                />
              </FormField>
            </FormRow>
            <Group gap="xs">
              <Badge variant="light" color="gray">{preview.format.toUpperCase()}</Badge>
              <Text size="sm" c="dimmed">{t('form.rowsInfo', { rows: preview.dataRows })}</Text>
            </Group>
            {preview.tooLarge ? (
              <Alert color="red" variant="light" icon={<IconAlertTriangle size={16} />}>{t('form.tooLarge')}</Alert>
            ) : null}
            {sheetPlan && otherSheetNames.length > 0 ? (
              <Switch
                checked={otherSheets}
                onChange={(event) => setOtherSheets(event.currentTarget.checked)}
                disabled={busy}
                label={t('form.otherSheets')}
                description={[
                  sheetPlan.tables.length > 0 ? t('form.otherSheetsHint', { names: sheetPlan.tables.join(', ') }) : '',
                  sheetPlan.texts.length > 0 ? t('form.otherSheetsText', { names: sheetPlan.texts.map((entry) => entry.name).join(', ') }) : '',
                  skippedSheets ? t('form.otherSheetsSkipped', { names: skippedSheets }) : '',
                ].filter(Boolean).join(' ')}
              />
            ) : sheetPlan && skippedSheets ? (
              <Text size="sm" c="dimmed">{t('form.otherSheetsNone', { names: skippedSheets })}</Text>
            ) : null}
          </>
        ) : null}
      </FormSection>

      {preview ? (
        <FormSection number={2} title={t('form.sections.columns')} description={t('form.sections.columnsHint')} done={problems.length === 0}>
          {columnsChanged ? (
            <Alert color="orange" variant="light" icon={<IconAlertTriangle size={16} />}>{t('form.columnsChanged')}</Alert>
          ) : null}
          <Group justify="space-between" wrap="nowrap">
            <Text size="xs" c="dimmed">{t('form.faqPresetHint')}</Text>
            <Button
              size="xs"
              variant="default"
              leftSection={<IconWand size={14} />}
              onClick={() => setColumns((current) => applyQaPreset(current))}
            >
              {t('form.faqPreset')}
            </Button>
          </Group>
          <ScrollArea type="auto">
            <Table verticalSpacing={6} horizontalSpacing="xs" miw={860}>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>{t('form.column')}</Table.Th>
                  <Table.Th>{t('form.key')}</Table.Th>
                  <Table.Th>{t('form.type')}</Table.Th>
                  <Table.Th>{t('form.role')}</Table.Th>
                  <Table.Th>{t('form.description')}</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {columns.map((column, index) => {
                  const sample = sampleOf(column.name);
                  const badField = !FIELD_KEY_PATTERN.test(column.field) || duplicates.has(column.field);
                  return (
                    <Table.Tr key={column.name} opacity={column.role === 'ignore' ? 0.55 : 1}>
                      <Table.Td maw={220}>
                        <Text size="sm" fw={500} lineClamp={1}>{column.name}</Text>
                        {sample ? (
                          <Text size="xs" c="dimmed" lineClamp={1}>{t('form.sample')}: {sample}</Text>
                        ) : null}
                      </Table.Td>
                      <Table.Td w={170}>
                        <TextInput
                          size="xs"
                          aria-label={`${t('form.key')}: ${column.name}`}
                          value={column.field}
                          error={badField}
                          classNames={{ input: 'ds-mono' }}
                          onChange={(event) => changeColumn(index, { field: normaliseFieldKey(event.currentTarget.value) })}
                        />
                      </Table.Td>
                      <Table.Td w={130}>
                        <Select
                          size="xs"
                          aria-label={`${t('form.type')}: ${column.name}`}
                          data={typeOptions}
                          value={column.type}
                          allowDeselect={false}
                          onChange={(value) => { if (value) changeColumn(index, { type: value as RagTableColumnType }); }}
                        />
                      </Table.Td>
                      <Table.Td w={170}>
                        <Select
                          size="xs"
                          aria-label={`${t('form.role')}: ${column.name}`}
                          data={roleOptions}
                          value={column.role}
                          allowDeselect={false}
                          onChange={(value) => { if (value) changeColumn(index, { role: value as RagTableColumnRole }); }}
                        />
                      </Table.Td>
                      <Table.Td>
                        <TextInput
                          size="xs"
                          aria-label={`${t('form.description')}: ${column.name}`}
                          placeholder={t('form.descriptionPlaceholder')}
                          maxLength={300}
                          value={column.description ?? ''}
                          onChange={(event) => changeColumn(index, { description: event.currentTarget.value })}
                        />
                      </Table.Td>
                    </Table.Tr>
                  );
                })}
              </Table.Tbody>
            </Table>
          </ScrollArea>
          {problems.length > 0 ? (
            <Alert color="red" variant="light" icon={<IconAlertTriangle size={16} />}>
              <Stack gap={2}>
                {problems.map((problem) => <Text key={problem} size="sm">{t(`form.errors.${problem}`)}</Text>)}
              </Stack>
            </Alert>
          ) : null}
        </FormSection>
      ) : null}

      {preview ? (
        <FormSection number={3} title={t('form.sections.preview')} description={t('form.sections.previewHint')} done={!stale}>
          <Group justify="space-between">
            <Switch
              size="sm"
              checked={showEmbedded}
              onChange={(event) => setShowEmbedded(event.currentTarget.checked)}
              label={t('form.showEmbedded')}
            />
            <Button
              size="xs"
              variant={stale ? 'filled' : 'default'}
              leftSection={<IconRefresh size={14} />}
              loading={previewTable.isPending}
              disabled={problems.length > 0 || reading}
              onClick={() => void refreshPreview()}
            >
              {t('form.refreshPreview')}
            </Button>
          </Group>
          {stale ? <Text size="sm" c="orange">{t('form.previewStale')}</Text> : null}
          {preview.records.length === 0 && !preview.tooLarge ? (
            <Text size="sm" c="dimmed">{t('form.noRecords')}</Text>
          ) : null}
          <Stack gap="xs">
            {preview.records.map((record) => (
              <Paper key={`${record.row}:${record.key}`} withBorder radius="md" p="sm">
                <Group gap="xs" mb={6}>
                  <IconTable size={14} />
                  <Badge size="xs" variant="light" color="gray">#{record.row}</Badge>
                  <Text size="xs" c="dimmed" lineClamp={1}>{record.key}</Text>
                </Group>
                <Code block style={{ whiteSpace: 'pre-wrap', maxHeight: 220, overflow: 'auto' }}>
                  {showEmbedded ? record.embedText : record.content}
                </Code>
              </Paper>
            ))}
          </Stack>
          {preview.failed > 0 ? (
            <Alert color="orange" variant="light" icon={<IconAlertTriangle size={16} />} title={t('form.failedRows', { count: preview.failed })}>
              <Stack gap={2}>
                {preview.errors.slice(0, SHOWN_ROW_ERRORS).map((rowError) => (
                  <Text key={rowError.row} size="xs">{t('form.rowError', { row: rowError.row, message: rowError.message })}</Text>
                ))}
              </Stack>
            </Alert>
          ) : null}
        </FormSection>
      ) : null}

      {preview ? (
        <FormSection number={4} title={t('form.sections.agents')} done>
          {fields.length > 0 ? (
            <Switch
              checked={exposeFilters}
              onChange={(event) => setExposeFilters(event.currentTarget.checked)}
              label={t('form.exposeFilters')}
              description={t('form.exposeFiltersHint', { fields: fields.join(', ') })}
            />
          ) : (
            <Text size="sm" c="dimmed">{t('form.exposeFiltersNone')}</Text>
          )}
        </FormSection>
      ) : null}
    </FormShell>
  );
}
