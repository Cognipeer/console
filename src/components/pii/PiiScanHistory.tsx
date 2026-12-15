'use client';

/**
 * The "API calls" tab of a PII policy: the policy's logged PII API calls, newest first, a page at a time. A row holds
 * counts only (the log never stores the text, a found value, the output or the vault), so this shows what a call did
 * and who made it, not what it read.
 */
import { useState } from 'react';
import { Badge, Group, Paper, Text } from '@mantine/core';
import { IconListSearch } from '@tabler/icons-react';
import DataGrid from '@/components/common/ui/DataGrid';
import { useLocale, useTranslations } from '@/lib/i18n';
import { usePiiPolicyScans, type PiiScanLogView } from '@/lib/api/queries/pii';

const PAGE_SIZE = 25;
/** Categories shown in a row before the rest are summed up as "+N". */
const SHOWN_CATEGORIES = 3;

function categorySummary(categories: Record<string, number>): { shown: Array<[string, number]>; more: number } {
  const sorted = Object.entries(categories).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return { shown: sorted.slice(0, SHOWN_CATEGORIES), more: Math.max(0, sorted.length - SHOWN_CATEGORIES) };
}

export default function PiiScanHistory({ policyId }: { policyId: string }) {
  const t = useTranslations('pii.detail.scans');
  const tAct = useTranslations('pii.actions');
  const locale = useLocale();
  const [page, setPage] = useState(1);
  const scansQuery = usePiiPolicyScans(policyId, page, PAGE_SIZE);
  const scans = scansQuery.data?.scans ?? [];

  const time = (iso?: string) =>
    iso ? new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' }) : '—';

  return (
    <Paper withBorder radius="md" p="md">
      <Text fw={600} mb={4}>{t('title')}</Text>
      <Text size="xs" c="dimmed" mb="sm">{t('subtitle')}</Text>
      {scansQuery.isError ? (
        <Text size="sm" c="red" role="alert">{t('loadError')}</Text>
      ) : (
        <DataGrid<PiiScanLogView>
          records={scans}
          rowKey={(scan) => scan.id}
          loading={scansQuery.isPending}
          onRefresh={() => void scansQuery.refetch()}
          refreshing={scansQuery.isFetching && !scansQuery.isPending}
          empty={{ icon: <IconListSearch size={20} stroke={1.6} />, title: t('empty'), description: t('emptyHint') }}
          pagination={{ page, onPageChange: setPage, pageSize: PAGE_SIZE, hasMore: scansQuery.data?.hasMore ?? false }}
          columns={[
            {
              key: 'time',
              label: t('columns.time'),
              width: 170,
              render: (scan) => <Text size="xs">{time(scan.createdAt)}</Text>,
            },
            {
              key: 'operation',
              label: t('columns.operation'),
              render: (scan) => (
                <Group gap={6} wrap="nowrap">
                  <span className="ds-mono">{scan.operation}</span>
                  {scan.action && scan.action !== scan.operation ? (
                    <Badge size="xs" variant="light">{tAct(scan.action)}</Badge>
                  ) : null}
                </Group>
              ),
            },
            {
              key: 'findings',
              label: t('columns.findings'),
              align: 'right',
              render: (scan) => (
                <Group gap={6} justify="flex-end" wrap="nowrap">
                  <Text size="sm" fw={scan.findingCount > 0 ? 600 : undefined}>{scan.findingCount}</Text>
                  {scan.hasBlocking ? <Badge size="xs" color="red" variant="light">{t('blocking')}</Badge> : null}
                </Group>
              ),
            },
            {
              key: 'categories',
              label: t('columns.categories'),
              render: (scan) => {
                const { shown, more } = categorySummary(scan.categories ?? {});
                if (shown.length === 0) return <Text size="xs" c="dimmed">—</Text>;
                return (
                  <Group gap={4}>
                    {shown.map(([category, count]) => (
                      <Badge key={category} size="xs" variant="outline" color="gray">{`${category} × ${count}`}</Badge>
                    ))}
                    {more > 0 ? <Text size="xs" c="dimmed">{`+${more}`}</Text> : null}
                  </Group>
                );
              },
            },
            {
              key: 'input',
              label: t('columns.input'),
              align: 'right',
              render: (scan) => <Text size="xs" c="dimmed">{t('chars', { count: scan.inputLength })}</Text>,
            },
            {
              key: 'latency',
              label: t('columns.latency'),
              align: 'right',
              render: (scan) => (
                <Text size="xs" c="dimmed">{scan.latencyMs === undefined ? '—' : `${Math.round(scan.latencyMs)} ms`}</Text>
              ),
            },
            {
              key: 'caller',
              label: t('columns.caller'),
              render: (scan) => <Text size="xs">{t(`caller.${scan.source}`)}</Text>,
            },
          ]}
        />
      )}
    </Paper>
  );
}
