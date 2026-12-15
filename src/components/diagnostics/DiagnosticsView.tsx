'use client';

/**
 * Settings › Diagnostics.
 *
 * Self-hosted: the installation report (summary, dependencies, configuration with secrets masked, modules, background
 * jobs, recent errors), the support bundle and live checks of the workspace and the installation. Hosted: the
 * workspace's module matrix and live checks of its own integrations (the installation is the operator's). The report
 * and the bundle are built by the same server code as the doctor CLI; only a live-check run calls out.
 */

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  Code,
  CopyButton,
  Group,
  Loader,
  SegmentedControl,
  SimpleGrid,
  Stack,
  Switch,
  Table,
  Tabs,
  Text,
  TextInput,
  Title,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertTriangle, IconDownload, IconLifebuoy, IconRefresh, IconSearch } from '@tabler/icons-react';
import PageContainer, { PageHeader } from '@/components/common/ui/PageContainer';
import StatusBadge from '@/components/common/ui/StatusBadge';
import { isApiError } from '@/lib/api/client';
import {
  downloadDiagnosticsBundle,
  useDiagnosticsModules,
  useDiagnosticsReport,
} from '@/lib/api/queries/diagnostics';
import type { ConfigEntry } from '@/lib/diagnostics/configView';
import type { ModuleMatrix, ModuleRow } from '@/lib/diagnostics/moduleMatrix';
import type { DiagnosticsReport } from '@/lib/diagnostics/report';
import { useLocale, useTranslations } from '@/lib/i18n';
import { isSupportAvailable, openSupport } from '@/lib/support/openSupport';
import LiveChecksPanel from './LiveChecksPanel';

type T = ReturnType<typeof useTranslations>;

function formatTime(value: string | null | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}

function formatBytes(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function formatDuration(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function healthStatus(status: 'ok' | 'degraded' | 'down'): string {
  if (status === 'ok') return 'ok';
  if (status === 'degraded') return 'warn';
  return 'err';
}

function KeyValue({ rows }: { rows: Array<[string, ReactNode]> }) {
  return (
    <Table withRowBorders={false} verticalSpacing={4}>
      <Table.Tbody>
        {rows.map(([label, value]) => (
          <Table.Tr key={label}>
            <Table.Td w="40%"><Text size="sm" c="dimmed">{label}</Text></Table.Td>
            <Table.Td><Text size="sm" component="div">{value}</Text></Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

function SectionCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card withBorder padding="md" radius="md">
      <Title order={5} mb="xs">{title}</Title>
      {children}
    </Card>
  );
}

function SummaryTab({ report, t }: { report: DiagnosticsReport; t: T }) {
  const { summary } = report;
  const license = summary.license;
  const expiry = license?.expiresAt
    ? `${formatTime(license.expiresAt)} · ${license.daysLeft !== null && license.daysLeft < 0
      ? t('summary.expired', { days: Math.abs(license.daysLeft) })
      : t('summary.daysLeft', { days: license.daysLeft ?? 0 })}`
    : t('summary.noExpiry');
  return (
    <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
      <SectionCard title={t('summary.product')}>
        <KeyValue
          rows={[
            [t('summary.version'), summary.product?.version ?? '—'],
            [t('summary.build'), summary.product?.buildId ?? '—'],
            [t('summary.edition'), summary.product?.edition ?? '—'],
            [t('summary.nodeEnv'), summary.product?.nodeEnv ?? '—'],
            [t('summary.deployment'), summary.deployment.mode === 'onprem' ? t('summary.deploymentOnprem') : t('summary.deploymentSaas')],
          ]}
        />
      </SectionCard>
      <SectionCard title={t('summary.license')}>
        {license ? (
          <KeyValue
            rows={[
              [t('summary.licenseType'), license.licenseType],
              [t('summary.licenseStatus'), license.status],
              [t('summary.organization'), license.organization ?? '—'],
              [t('summary.plan'), license.plan ? (license.plan.name ?? license.plan.id) : '—'],
              [t('summary.expires'), expiry],
            ]}
          />
        ) : (
          <Text size="sm" c="dimmed">{t('summary.noLicense')}</Text>
        )}
      </SectionCard>
      {summary.process ? (
        <SectionCard title={t('summary.process')}>
          <KeyValue
            rows={[
              [t('summary.uptime'), formatDuration(summary.process.uptimeSeconds)],
              [t('summary.ready'), summary.process.applicationReady === null
                ? t('status.unknown')
                : summary.process.applicationReady ? t('status.yes') : t('status.no')],
              [t('summary.node'), `${summary.process.node} · ${summary.process.platform}/${summary.process.arch}`],
              [t('summary.host'), summary.process.hostname],
              [t('summary.memory'), formatBytes(summary.process.memory.rssBytes)],
            ]}
          />
        </SectionCard>
      ) : null}
      {summary.database ? (
        <SectionCard title={t('summary.database')}>
          <KeyValue
            rows={[
              [t('summary.provider'), summary.database.provider],
              [t('summary.target'), <Code key="target">{summary.database.target}</Code>],
              [t('summary.tenants'), summary.database.tenants ?? '—'],
              [t('summary.storage'), summary.storage
                ? `${summary.storage.dataDir} · ${t('summary.free', {
                  free: formatBytes(summary.storage.freeBytes),
                  total: formatBytes(summary.storage.totalBytes),
                })}`
                : '—'],
            ]}
          />
        </SectionCard>
      ) : null}
      {summary.cluster ? (
        <Card withBorder padding="md" radius="md" style={{ gridColumn: '1 / -1' }}>
          <Title order={5} mb="xs">{t('summary.cluster')}</Title>
          <Table striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>{t('summary.nodeName')}</Table.Th>
                <Table.Th>{t('summary.role')}</Table.Th>
                <Table.Th>{t('modules.status')}</Table.Th>
                <Table.Th>{t('summary.version')}</Table.Th>
                <Table.Th>{t('summary.lastHeartbeat')}</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {summary.cluster.nodes.map((node) => (
                <Table.Tr key={node.name}>
                  <Table.Td>
                    {node.name}
                    {node.name === summary.cluster?.thisNode ? <Text span size="xs" c="dimmed"> ({t('summary.thisNode')})</Text> : null}
                  </Table.Td>
                  <Table.Td>{node.role}</Table.Td>
                  <Table.Td><StatusBadge status={node.status === 'online' ? 'ok' : 'warn'} label={node.status} /></Table.Td>
                  <Table.Td>{node.version ?? '—'}</Table.Td>
                  <Table.Td>{formatTime(node.lastHeartbeatAt)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Card>
      ) : null}
    </SimpleGrid>
  );
}

function DependenciesTab({ report, t }: { report: DiagnosticsReport; t: T }) {
  const views = report.health ?? [];
  if (views.length === 0) return <Text size="sm" c="dimmed">{t('dependencies.none')}</Text>;
  return (
    <Stack gap="md">
      {views.map((view) => (
        <SectionCard key={view.source} title={`${t('dependencies.source')}: ${view.source === 'server' ? t('dependencies.sourceServer') : t('dependencies.sourceProcess')}`}>
          <Group gap="xs" mb="xs">
            <Text size="sm">{t('dependencies.overall')}</Text>
            <StatusBadge status={healthStatus(view.status)} label={t(`status.${view.status}`)} />
            <Text size="xs" c="dimmed">{formatTime(view.checkedAt)}</Text>
          </Group>
          {view.checks.length === 0 ? (
            <Text size="sm" c="dimmed">{t('dependencies.none')}</Text>
          ) : (
            <Table striped>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>{t('dependencies.check')}</Table.Th>
                  <Table.Th>{t('modules.status')}</Table.Th>
                  <Table.Th>{t('dependencies.latency')}</Table.Th>
                  <Table.Th>{t('dependencies.message')}</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {view.checks.map((check) => (
                  <Table.Tr key={check.name}>
                    <Table.Td><Code>{check.name}</Code></Table.Td>
                    <Table.Td><StatusBadge status={healthStatus(check.status)} label={t(`status.${check.status}`)} /></Table.Td>
                    <Table.Td>{check.latencyMs === null ? '—' : `${check.latencyMs} ms`}</Table.Td>
                    <Table.Td><Text size="sm" style={{ wordBreak: 'break-word' }}>{check.message ?? '—'}</Text></Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
        </SectionCard>
      ))}
    </Stack>
  );
}

function configValue(entry: ConfigEntry, t: T): ReactNode {
  if (entry.display === 'presence') {
    const label = entry.set ? t('status.set') : t('status.notSet');
    return (
      <Text size="sm" c="dimmed" title={t('configuration.presenceHint')}>
        {typeof entry.count === 'number' ? `${label} (${entry.count})` : label}
      </Text>
    );
  }
  if (entry.value === null || entry.value === undefined || entry.value === '') {
    return <Text size="sm" c="dimmed">{t('status.notSet')}</Text>;
  }
  const text = Array.isArray(entry.value) ? entry.value.join(', ') : String(entry.value);
  const hint = entry.display === 'target' ? t('configuration.targetHint') : entry.display === 'path' ? t('configuration.pathHint') : undefined;
  return <Code title={hint} style={{ wordBreak: 'break-all' }}>{text || '—'}</Code>;
}

function ConfigurationTab({ report, t }: { report: DiagnosticsReport; t: T }) {
  const [query, setQuery] = useState('');
  const [onlyShown, setOnlyShown] = useState(false);
  const view = report.configuration;
  const entries = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (view?.entries ?? []).filter((entry) =>
      (!needle || entry.path.toLowerCase().includes(needle)) && (!onlyShown || entry.display !== 'presence'));
  }, [view, query, onlyShown]);
  if (!view) return null;
  return (
    <Stack gap="md">
      {view.problems.length > 0 ? (
        <Alert color="red" icon={<IconAlertTriangle size={16} />} title={t('configuration.problems')}>
          <Stack gap={2}>
            {view.problems.map((problem) => (
              <Text key={problem.key} size="sm"><Code>{problem.key}</Code> {problem.message}</Text>
            ))}
          </Stack>
        </Alert>
      ) : null}
      {view.notices.length > 0 ? (
        <Alert color="yellow" title={t('configuration.notices')}>
          <Stack gap={2}>
            {view.notices.map((notice) => <Text key={notice} size="sm">{notice}</Text>)}
          </Stack>
        </Alert>
      ) : null}
      <Group justify="space-between">
        <TextInput
          aria-label={t('configuration.search')}
          placeholder={t('configuration.search')}
          leftSection={<IconSearch size={14} />}
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
          w={320}
        />
        <Group gap="md">
          <Switch
            label={t('configuration.onlyShown')}
            checked={onlyShown}
            onChange={(event) => setOnlyShown(event.currentTarget.checked)}
          />
          <Text size="sm" c="dimmed">{t('configuration.entries', { count: entries.length })}</Text>
        </Group>
      </Group>
      <Table striped>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>{t('configuration.setting')}</Table.Th>
            <Table.Th>{t('configuration.value')}</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {entries.map((entry) => (
            <Table.Tr key={entry.path}>
              <Table.Td><Code>{entry.path}</Code></Table.Td>
              <Table.Td>{configValue(entry, t)}</Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Stack>
  );
}

function reasonText(row: ModuleRow, t: T): string {
  return t(`modules.reasons.${row.reason}`, { via: row.via ?? '' });
}

export function ModulesTable({ matrix, t }: { matrix: ModuleMatrix; t: T }) {
  const [filter, setFilter] = useState<'all' | 'off'>('all');
  const rows = filter === 'off' ? matrix.rows.filter((row) => !row.enabled) : matrix.rows;
  const flag = (value: boolean | null) => (value === null ? t('status.unknown') : value ? t('status.yes') : t('status.no'));
  return (
    <Stack gap="md">
      <Group justify="space-between">
        <SegmentedControl
          value={filter}
          onChange={(value) => setFilter(value === 'off' ? 'off' : 'all')}
          data={[
            { value: 'all', label: t('modules.filterAll') },
            { value: 'off', label: t('modules.filterOff') },
          ]}
        />
        <Text size="sm" c="dimmed">{t('modules.counts', matrix.counts)}</Text>
      </Group>
      <Table striped>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>{t('modules.module')}</Table.Th>
            <Table.Th>{t('modules.kind')}</Table.Th>
            <Table.Th>{t('modules.licensed')}</Table.Th>
            <Table.Th>{t('modules.environment')}</Table.Th>
            <Table.Th>{t('modules.status')}</Table.Th>
            <Table.Th>{t('modules.reason')}</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.map((row) => (
            <Table.Tr key={row.service}>
              <Table.Td>
                <Text size="sm">{row.label}</Text>
                <Text size="xs" c="dimmed">{row.service}</Text>
              </Table.Td>
              <Table.Td><Badge variant="light" color="gray">{t(`modules.kinds.${row.kind}`)}</Badge></Table.Td>
              <Table.Td>{flag(row.licensed)}</Table.Td>
              <Table.Td>{row.envOn ? t('status.on') : t('status.off')}</Table.Td>
              <Table.Td><StatusBadge status={row.enabled ? 'ok' : 'err'} label={row.enabled ? t('status.on') : t('status.off')} /></Table.Td>
              <Table.Td><Text size="sm">{reasonText(row, t)}</Text></Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Stack>
  );
}

function BackgroundTab({ report, t }: { report: DiagnosticsReport; t: T }) {
  const background = report.background;
  if (!background) return null;
  const queues = background.queue?.queues ?? [];
  return (
    <Stack gap="md">
      <SectionCard title={`${t('background.queue')}${background.queue ? ` · ${t('background.provider')}: ${background.queue.provider}` : ''}`}>
        {queues.length === 0 ? (
          <Text size="sm" c="dimmed">{t('background.noQueues')}</Text>
        ) : (
          <Table striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>{t('background.queueName')}</Table.Th>
                <Table.Th>{t('background.consumer')}</Table.Th>
                <Table.Th>{t('background.waiting')}</Table.Th>
                <Table.Th>{t('background.active')}</Table.Th>
                <Table.Th>{t('background.delayed')}</Table.Th>
                <Table.Th>{t('background.failed')}</Table.Th>
                <Table.Th>{t('background.recentFailures')}</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {queues.map((queue) => (
                <Table.Tr key={queue.name}>
                  <Table.Td><Code>{queue.name}</Code></Table.Td>
                  <Table.Td>{queue.localConsumer ? t('status.yes') : t('status.no')}</Table.Td>
                  <Table.Td>{queue.counts.waiting ?? '—'}</Table.Td>
                  <Table.Td>{queue.counts.active ?? '—'}</Table.Td>
                  <Table.Td>{queue.counts.delayed ?? '—'}</Table.Td>
                  <Table.Td>{queue.counts.failed ?? '—'}</Table.Td>
                  <Table.Td>
                    {queue.error ? <Text size="xs" c="red">{queue.error}</Text> : null}
                    {queue.recentFailures.map((failure, index) => (
                      <Text key={`${failure.jobName}-${index}`} size="xs">
                        {formatTime(failure.failedAt)} · {failure.jobName}: {failure.reason}
                      </Text>
                    ))}
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        )}
      </SectionCard>
      {background.automations ? (
        <SectionCard title={t('background.automations')}>
          <Table striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>{t('background.automation')}</Table.Th>
                <Table.Th>{t('background.state')}</Table.Th>
                <Table.Th>{t('background.lastRun')}</Table.Th>
                <Table.Th>{t('background.lastError')}</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {background.automations.map((automation) => (
                <Table.Tr key={automation.key}>
                  <Table.Td>{automation.name}</Table.Td>
                  <Table.Td>{automation.state}</Table.Td>
                  <Table.Td>{formatTime(automation.lastCompletedAt ?? automation.lastStartedAt)}</Table.Td>
                  <Table.Td><Text size="xs" c={automation.lastError ? 'red' : 'dimmed'}>{automation.lastError ?? '—'}</Text></Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </SectionCard>
      ) : null}
      <SectionCard title={`${t('background.schema')} · ${background.schema.provider}`}>
        {background.schema.note ? <Text size="sm" c="dimmed">{background.schema.note}</Text> : null}
        {background.schema.migrations ? (
          <Table striped>
            <Table.Thead>
              <Table.Tr>
                <Table.Th>{t('background.scope')}</Table.Th>
                <Table.Th>{t('background.latest')}</Table.Th>
                <Table.Th>{t('background.versions')}</Table.Th>
                <Table.Th>{t('background.appliedAt')}</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {background.schema.migrations.map((row) => (
                <Table.Tr key={row.scope}>
                  <Table.Td><Code>{row.scope}</Code></Table.Td>
                  <Table.Td>{row.latest ?? '—'}</Table.Td>
                  <Table.Td>{row.versions.length}</Table.Td>
                  <Table.Td>{formatTime(row.lastAppliedAt)}</Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        ) : null}
      </SectionCard>
    </Stack>
  );
}

function ErrorsTab({ report, t }: { report: DiagnosticsReport; t: T }) {
  const errors = report.recentErrors;
  if (!errors) return <Text size="sm" c="dimmed">{t('errors.none')}</Text>;
  return (
    <Stack gap="md">
      <Text size="sm" c="dimmed">{t('errors.note')}</Text>
      <Text size="sm">
        {t('errors.last24h', { failed: errors.last24h.failed ?? '—', denied: errors.last24h.denied ?? '—' })}
      </Text>
      {errors.requests.length === 0 ? (
        <Text size="sm" c="dimmed">{t('errors.none')}</Text>
      ) : (
        <Table striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>{t('errors.time')}</Table.Th>
              <Table.Th>{t('errors.request')}</Table.Th>
              <Table.Th>{t('errors.status')}</Table.Th>
              <Table.Th>{t('errors.service')}</Table.Th>
              <Table.Th>{t('errors.code')}</Table.Th>
              <Table.Th>{t('errors.requestId')}</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {errors.requests.map((row, index) => (
              <Table.Tr key={`${row.requestId ?? 'none'}-${index}`}>
                <Table.Td>{formatTime(row.at)}</Table.Td>
                <Table.Td><Code>{`${row.method ?? ''} ${row.path ?? ''}`.trim() || '—'}</Code></Table.Td>
                <Table.Td>{row.status ?? '—'}</Table.Td>
                <Table.Td>{row.service ?? '—'}</Table.Td>
                <Table.Td>{row.code ?? '—'}</Table.Td>
                <Table.Td>
                  {row.requestId ? (
                    <CopyButton value={row.requestId}>
                      {({ copied, copy }) => (
                        <Button size="compact-xs" variant="subtle" onClick={copy}>
                          {copied ? t('errors.copied') : row.requestId}
                        </Button>
                      )}
                    </CopyButton>
                  ) : '—'}
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
    </Stack>
  );
}

export default function DiagnosticsView() {
  const t = useTranslations('diagnostics');
  const modules = useDiagnosticsModules();
  const isOnPrem = modules.data?.deployment.mode === 'onprem';
  const report = useDiagnosticsReport(isOnPrem);
  const [downloading, setDownloading] = useState(false);
  const locale = useLocale();
  const [supportEnabled, setSupportEnabled] = useState(false);
  const [openingSupport, setOpeningSupport] = useState(false);

  useEffect(() => {
    let active = true;
    void isSupportAvailable().then((enabled) => {
      if (active) setSupportEnabled(enabled);
    });
    return () => {
      active = false;
    };
  }, []);

  // Support receives the page and the names of the sections that could not be read; the CRM
  // redacts what it is sent, and the bundle (on-premise) stays the file to attach to the ticket.
  const contactSupport = async () => {
    setOpeningSupport(true);
    try {
      const unreadable = report.data?.problems.map((problem) => problem.section) ?? [];
      const summary = unreadable.length > 0
        ? `${t('supportSummary')} ${t('supportUnreadable', { sections: unreadable.join(', ') })}`
        : t('supportSummary');
      const opened = await openSupport(locale === 'tr' ? 'tr' : 'en', {
        summary,
        category: 'diagnostics',
      });
      if (!opened) notifications.show({ color: 'red', message: t('supportFailed') });
    } finally {
      setOpeningSupport(false);
    }
  };

  const download = async () => {
    setDownloading(true);
    try {
      await downloadDiagnosticsBundle();
      notifications.show({ color: 'green', message: t('downloaded') });
    } catch {
      notifications.show({ color: 'red', message: t('downloadFailed') });
    } finally {
      setDownloading(false);
    }
  };

  const refresh = () => {
    void modules.refetch();
    if (isOnPrem) void report.refetch();
  };

  const forbidden = isApiError(modules.error) && modules.error.status === 403;
  const loading = modules.isLoading || (isOnPrem && report.isLoading);

  return (
    <PageContainer>
      <PageHeader
        eyebrow={t('eyebrow')}
        title={t('title')}
        subtitle={t('subtitle')}
        actions={(
          <Group gap="xs">
            <Button
              variant="default"
              leftSection={<IconRefresh size={16} />}
              onClick={refresh}
              loading={modules.isFetching || report.isFetching}
              disabled={forbidden}
            >
              {t('refresh')}
            </Button>
            {isOnPrem ? (
              <Button leftSection={<IconDownload size={16} />} onClick={() => void download()} loading={downloading}>
                {downloading ? t('downloading') : t('download')}
              </Button>
            ) : null}
            {supportEnabled ? (
              <Button
                variant="default"
                leftSection={<IconLifebuoy size={16} />}
                onClick={() => void contactSupport()}
                loading={openingSupport}
                data-testid="diagnostics-support"
              >
                {t('support')}
              </Button>
            ) : null}
          </Group>
        )}
      />
      {forbidden ? (
        <Alert color="red">{t('forbidden')}</Alert>
      ) : modules.isError || report.isError ? (
        <Alert color="red" icon={<IconAlertTriangle size={16} />}>{t('loadFailed')}</Alert>
      ) : loading ? (
        <Group justify="center" py="xl"><Loader /></Group>
      ) : !isOnPrem && modules.data ? (
        <Stack gap="md">
          <Alert color="blue">{t('hostedNote')}</Alert>
          <Tabs defaultValue="modules" keepMounted={false}>
            <Tabs.List>
              <Tabs.Tab value="modules">{t('tabs.modules')}</Tabs.Tab>
              <Tabs.Tab value="live">{t('tabs.live')}</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="modules" pt="md"><ModulesTable matrix={modules.data} t={t} /></Tabs.Panel>
            <Tabs.Panel value="live" pt="md"><LiveChecksPanel scopes={['workspace']} t={t} /></Tabs.Panel>
          </Tabs>
        </Stack>
      ) : report.data ? (
        <Stack gap="md">
          <Group justify="space-between">
            <Text size="sm" c="dimmed">{t('generatedAt', { time: formatTime(report.data.generatedAt) })}</Text>
            <Text size="xs" c="dimmed">{t('bundleNote')}</Text>
          </Group>
          {report.data.problems.length > 0 ? (
            <Alert color="yellow" icon={<IconAlertTriangle size={16} />} title={t('problemsTitle')}>
              <Stack gap={2}>
                {report.data.problems.map((problem, index) => (
                  <Text key={`${problem.section}-${index}`} size="sm"><Code>{problem.section}</Code> {problem.message}</Text>
                ))}
              </Stack>
            </Alert>
          ) : null}
          <Tabs defaultValue="summary" keepMounted={false}>
            <Tabs.List>
              <Tabs.Tab value="summary">{t('tabs.summary')}</Tabs.Tab>
              <Tabs.Tab value="dependencies">{t('tabs.dependencies')}</Tabs.Tab>
              <Tabs.Tab value="configuration">{t('tabs.configuration')}</Tabs.Tab>
              <Tabs.Tab value="modules">{t('tabs.modules')}</Tabs.Tab>
              <Tabs.Tab value="background">{t('tabs.background')}</Tabs.Tab>
              <Tabs.Tab value="errors">{t('tabs.errors')}</Tabs.Tab>
              <Tabs.Tab value="live">{t('tabs.live')}</Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="summary" pt="md"><SummaryTab report={report.data} t={t} /></Tabs.Panel>
            <Tabs.Panel value="dependencies" pt="md"><DependenciesTab report={report.data} t={t} /></Tabs.Panel>
            <Tabs.Panel value="configuration" pt="md"><ConfigurationTab report={report.data} t={t} /></Tabs.Panel>
            <Tabs.Panel value="modules" pt="md">
              {report.data.modules ?? modules.data ? (
                <ModulesTable matrix={(report.data.modules ?? modules.data)!} t={t} />
              ) : null}
            </Tabs.Panel>
            <Tabs.Panel value="background" pt="md"><BackgroundTab report={report.data} t={t} /></Tabs.Panel>
            <Tabs.Panel value="errors" pt="md"><ErrorsTab report={report.data} t={t} /></Tabs.Panel>
            <Tabs.Panel value="live" pt="md"><LiveChecksPanel scopes={['workspace', 'installation']} t={t} /></Tabs.Panel>
          </Tabs>
        </Stack>
      ) : null}
    </PageContainer>
  );
}
