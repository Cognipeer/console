'use client';

/**
 * Settings › Diagnostics › Live checks ("Test now").
 *
 * One card per scope: the workspace's own integrations (every deployment) and, on a self-hosted deployment, the
 * installation. A check runs only when the button is pressed; the server limits runs and audits each one.
 */

import { useState } from 'react';
import { Alert, Badge, Button, Card, Group, Stack, Table, Text, Title } from '@mantine/core';
import { IconPlayerPlay } from '@tabler/icons-react';
import StatusBadge from '@/components/common/ui/StatusBadge';
import { isApiError } from '@/lib/api/client';
import { runDiagnosticsChecks } from '@/lib/api/queries/diagnostics';
import type { LiveCheckRun, LiveCheckScope, LiveCheckStatus } from '@/lib/diagnostics/liveChecks';
import type { useTranslations } from '@/lib/i18n';

type T = ReturnType<typeof useTranslations>;

function StatusCell({ status, t }: { status: LiveCheckStatus; t: T }) {
  if (status === 'skipped') return <Badge color="gray" variant="light">{t('live.status.skipped')}</Badge>;
  return <StatusBadge status={status === 'ok' ? 'ok' : 'err'} label={t(`live.status.${status}`)} />;
}

function errorText(error: unknown, t: T): string {
  if (isApiError(error)) {
    if (error.status === 429) {
      const payload = error.payload as { retryAfterSeconds?: unknown } | undefined;
      const seconds = typeof payload?.retryAfterSeconds === 'number' ? payload.retryAfterSeconds : 60;
      return t('live.tooSoon', { seconds });
    }
    if (error.status === 403) return t('live.forbidden');
  }
  return t('live.failed');
}

function ScopeCard({ scope, t }: { scope: LiveCheckScope; t: T }) {
  const [run, setRun] = useState<LiveCheckRun | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  const start = async () => {
    setRunning(true);
    setError(null);
    try {
      setRun(await runDiagnosticsChecks(scope));
    } catch (caught) {
      setError(errorText(caught, t));
    } finally {
      setRunning(false);
    }
  };

  return (
    <Card withBorder padding="md" radius="md">
      <Group justify="space-between" align="flex-start" mb="xs" wrap="nowrap">
        <div>
          <Title order={5}>{t(`live.${scope}.title`)}</Title>
          <Text size="sm" c="dimmed">{t(`live.${scope}.description`)}</Text>
        </div>
        <Button leftSection={<IconPlayerPlay size={16} />} onClick={() => void start()} loading={running}>
          {t('live.run')}
        </Button>
      </Group>
      {error ? <Alert color="red" mb="xs">{error}</Alert> : null}
      {run ? (
        <Stack gap="xs">
          <Text size="xs" c="dimmed">
            {t('live.summary', {
              time: new Date(run.ranAt).toLocaleString(),
              ok: run.counts.ok,
              failed: run.counts.failed,
              skipped: run.counts.skipped,
            })}
          </Text>
          {run.results.length === 0 ? (
            <Text size="sm" c="dimmed">{t(`live.${scope}.empty`)}</Text>
          ) : (
            <Table striped>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>{t('live.check')}</Table.Th>
                  <Table.Th>{t('live.target')}</Table.Th>
                  <Table.Th>{t('live.result')}</Table.Th>
                  <Table.Th>{t('dependencies.latency')}</Table.Th>
                  <Table.Th>{t('dependencies.message')}</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {run.results.map((entry, index) => (
                  <Table.Tr key={`${entry.kind}-${entry.label}-${index}`}>
                    <Table.Td><Text size="sm">{t(`live.kind.${entry.kind}`)}</Text></Table.Td>
                    <Table.Td>
                      <Text size="sm">{entry.label}</Text>
                      {entry.detail ? <Text size="xs" c="dimmed">{entry.detail}</Text> : null}
                    </Table.Td>
                    <Table.Td><StatusCell status={entry.status} t={t} /></Table.Td>
                    <Table.Td>{entry.latencyMs === null ? '—' : `${entry.latencyMs} ms`}</Table.Td>
                    <Table.Td><Text size="sm" style={{ wordBreak: 'break-word' }}>{entry.message || '—'}</Text></Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
        </Stack>
      ) : null}
    </Card>
  );
}

export default function LiveChecksPanel({ scopes, t }: { scopes: readonly LiveCheckScope[]; t: T }) {
  return (
    <Stack gap="md">
      <Text size="sm" c="dimmed">{t('live.note')}</Text>
      {scopes.map((scope) => <ScopeCard key={scope} scope={scope} t={t} />)}
    </Stack>
  );
}
