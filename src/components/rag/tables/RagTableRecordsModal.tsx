'use client';

/**
 * The records of a table document (a spreadsheet imported one row per record), read-only: what its last import did,
 * the rows it skipped and why, and the records page by page with their values. A record being indexed is marked:
 * until it is embedded, its earlier version answers queries.
 */

import { useMemo, useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Code,
  Group,
  Loader,
  Modal,
  ScrollArea,
  Stack,
  Table,
  Text,
  UnstyledButton,
} from '@mantine/core';
import { IconAlertTriangle, IconChevronDown, IconChevronRight } from '@tabler/icons-react';
import { useTranslations } from '@/lib/i18n';
import type { RagDocumentView } from '@/lib/api/queries/rag';
import { useRagTableRecords, type RagTableValue } from '@/lib/api/queries/ragTables';

/** Record rows per page. */
const PAGE_SIZE = 50;
/** How often the page is read again while the table is being indexed. */
const INDEXING_POLL_MS = 3000;
/** Skipped rows listed at most. */
const SHOWN_SKIPPED = 20;

export interface RagTableRecordsModalProps {
  moduleKey: string;
  /** The table to show; null = closed. */
  document: RagDocumentView | null;
  onClose: () => void;
}

function valueText(value: RagTableValue | undefined): string {
  if (value === undefined) return '';
  if (typeof value === 'boolean') return value ? '✓' : '✗';
  return String(value);
}

function formatAt(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export default function RagTableRecordsModal({ moduleKey, document, onClose }: RagTableRecordsModalProps) {
  if (!document) return null;
  // Keyed by document so the page and the open row start over for another table.
  return <RecordsModal key={document._id} moduleKey={moduleKey} document={document} onClose={onClose} />;
}

function RecordsModal({ moduleKey, document, onClose }: { moduleKey: string; document: RagDocumentView; onClose: () => void }) {
  const t = useTranslations('ragTables');
  const [offset, setOffset] = useState(0);
  const [openRow, setOpenRow] = useState<string | null>(null);
  const indexing = document.status === 'pending' || document.status === 'processing';
  const records = useRagTableRecords(
    moduleKey,
    document._id,
    { limit: PAGE_SIZE, offset },
    { refetchInterval: indexing ? INDEXING_POLL_MS : false },
  );

  const schema = document.tableSchema;
  const shownColumns = useMemo(
    () => (schema?.columns ?? []).filter((column) => column.role !== 'ignore'),
    [schema],
  );
  const lastImport = schema?.lastImport;
  const page = records.data;
  const total = page?.total ?? 0;
  const rows = page?.records ?? [];

  return (
    <Modal
      opened
      onClose={onClose}
      size="90%"
      title={<Text fw={600}>{t('records.title', { name: document.fileName })}</Text>}
    >
      <Stack gap="md">
        {lastImport ? (
          <Stack gap={4}>
            <Text size="xs" c="dimmed" tt="uppercase" fw={600}>{t('records.lastImport')}</Text>
            <Text size="sm">
              {t('records.lastImportLine', {
                at: formatAt(lastImport.at),
                fileName: lastImport.fileName,
                added: lastImport.added,
                updated: lastImport.updated,
                unchanged: lastImport.unchanged,
                removed: lastImport.removed,
                failed: lastImport.failed,
              })}
            </Text>
            {lastImport.errors && lastImport.errors.length > 0 ? (
              <Alert color="orange" variant="light" icon={<IconAlertTriangle size={16} />} title={t('records.skippedRows')}>
                <Stack gap={2}>
                  {lastImport.errors.slice(0, SHOWN_SKIPPED).map((rowError) => (
                    <Text key={rowError.row} size="xs">{t('form.rowError', { row: rowError.row, message: rowError.message })}</Text>
                  ))}
                </Stack>
              </Alert>
            ) : null}
          </Stack>
        ) : null}

        {records.isLoading ? (
          <Group gap="xs"><Loader size="xs" /><Text size="sm" c="dimmed">{t('records.loading')}</Text></Group>
        ) : records.isError ? (
          <Alert color="red" variant="light" icon={<IconAlertTriangle size={16} />}>{t('records.loadFailed')}</Alert>
        ) : rows.length === 0 ? (
          <Text size="sm" c="dimmed">{t('records.empty')}</Text>
        ) : (
          <ScrollArea type="auto">
            <Table striped highlightOnHover verticalSpacing={6} horizontalSpacing="xs">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th w={36} />
                  <Table.Th w={60}>#</Table.Th>
                  {shownColumns.map((column) => <Table.Th key={column.field}>{column.name}</Table.Th>)}
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {rows.map((record) => {
                  const id = `${record.key}:${record.part}`;
                  const open = openRow === id;
                  return [
                    <Table.Tr key={id}>
                      <Table.Td>
                        <UnstyledButton
                          aria-label={record.key}
                          aria-expanded={open}
                          onClick={() => setOpenRow(open ? null : id)}
                        >
                          {open ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                        </UnstyledButton>
                      </Table.Td>
                      <Table.Td>
                        <Group gap={4} wrap="nowrap">
                          <Text size="xs" c="dimmed">{record.row}</Text>
                          {record.parts > 1 ? <Badge size="xs" variant="light" color="gray">{record.part + 1}/{record.parts}</Badge> : null}
                          {record.pending ? <Badge size="xs" variant="light" color="yellow">{t('records.pending')}</Badge> : null}
                        </Group>
                      </Table.Td>
                      {shownColumns.map((column) => (
                        <Table.Td key={column.field} maw={260}>
                          <Text size="xs" lineClamp={2}>{valueText(record.fields?.[column.field])}</Text>
                        </Table.Td>
                      ))}
                    </Table.Tr>,
                    open ? (
                      <Table.Tr key={`${id}:content`}>
                        <Table.Td colSpan={shownColumns.length + 2}>
                          <Code block style={{ whiteSpace: 'pre-wrap', maxHeight: 260, overflow: 'auto' }}>{record.content}</Code>
                        </Table.Td>
                      </Table.Tr>
                    ) : null,
                  ];
                })}
              </Table.Tbody>
            </Table>
          </ScrollArea>
        )}

        <Group justify="space-between">
          <Text size="xs" c="dimmed">
            {total > 0 ? t('records.page', { from: offset + 1, to: Math.min(offset + PAGE_SIZE, total), total }) : ''}
          </Text>
          <Group gap="xs">
            <Button
              size="xs"
              variant="default"
              disabled={offset === 0 || records.isPlaceholderData}
              onClick={() => setOffset((current) => Math.max(0, current - PAGE_SIZE))}
            >
              {t('records.previous')}
            </Button>
            <Button
              size="xs"
              variant="default"
              disabled={offset + PAGE_SIZE >= total || records.isPlaceholderData}
              onClick={() => setOffset((current) => current + PAGE_SIZE)}
            >
              {t('records.next')}
            </Button>
            <Button size="xs" onClick={onClose}>{t('records.close')}</Button>
          </Group>
        </Group>
      </Stack>
    </Modal>
  );
}
