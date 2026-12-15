'use client';

/**
 * The detail of one query of a Knowledge Engine module's history: the whole query text, what it came back with, where
 * the time went, how the search ran and who asked it. The log keeps no passages, so the drawer offers to open the query
 * in the Playground to see what it finds now.
 */

import { ActionIcon, Badge, Button, CopyButton, Divider, Drawer, Group, Paper, SimpleGrid, Stack, Text, Tooltip } from '@mantine/core';
import { IconCheck, IconCopy, IconPlayerPlay } from '@tabler/icons-react';
import type { RagQueryLogView } from '@/lib/api/queries/rag';
import {
  queryLogAskedBy,
  queryLogOtherMetadata,
  queryLogOutcome,
  queryLogResults,
  queryLogRetrieval,
  queryLogTimings,
  type QueryLogDetailItem,
} from './queryLogDetail';

export interface RagQueryLogDrawerProps {
  /** The query shown; null closes the drawer. */
  log: RagQueryLogView | null;
  /** Whose history the query comes from: 'own' when the reader sees only their own queries. */
  scope: 'all' | 'own';
  onClose: () => void;
  /** Opens the query in the Playground; no button without it. */
  onOpenInPlayground?: (log: RagQueryLogView) => void;
}

function formatTime(value?: string) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}

function DetailGrid({ items }: { items: QueryLogDetailItem[] }) {
  return (
    <SimpleGrid cols={2} spacing="md" verticalSpacing="sm">
      {items.map((item) => (
        <Stack key={item.label} gap={2} miw={0}>
          <Text size="xs" c="dimmed" tt="uppercase" fw={600}>{item.label}</Text>
          <Text size="sm" ff={item.mono ? 'monospace' : undefined} style={{ wordBreak: 'break-word' }}>{item.value}</Text>
        </Stack>
      ))}
    </SimpleGrid>
  );
}

export function RagQueryLogDrawer({ log, scope, onClose, onOpenInPlayground }: RagQueryLogDrawerProps) {
  const outcome = log ? queryLogOutcome(log) : null;
  const otherMetadata = log ? queryLogOtherMetadata(log) : null;

  return (
    <Drawer opened={log !== null} onClose={onClose} position="right" size="lg" title="Query details">
      {log && outcome ? (
        <Stack gap="md">
          <Group gap="xs" wrap="wrap">
            <Badge variant="light" color={outcome.color}>{outcome.label}</Badge>
            {log.hybrid === true ? <Badge variant="outline" color="grape">hybrid</Badge> : null}
            {log.metadata?.reranked === true ? <Badge variant="outline" color="indigo">reranked</Badge> : null}
            <Text size="xs" c="dimmed" ml="auto">{formatTime(log.createdAt)}</Text>
          </Group>

          <Stack gap={6}>
            <Group justify="space-between" gap="xs">
              <Text size="xs" c="dimmed" tt="uppercase" fw={600}>Query</Text>
              <CopyButton value={log.query} timeout={1500}>
                {({ copied, copy }) => (
                  <Tooltip label={copied ? 'Copied' : 'Copy query'} withArrow>
                    <ActionIcon
                      variant="subtle"
                      color={copied ? 'teal' : 'gray'}
                      size="sm"
                      onClick={copy}
                      aria-label="Copy query"
                    >
                      {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
                    </ActionIcon>
                  </Tooltip>
                )}
              </CopyButton>
            </Group>
            <Paper withBorder radius="md" p="sm">
              <Text size="sm" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {log.query}
              </Text>
            </Paper>
            {onOpenInPlayground ? (
              <Group justify="flex-end">
                <Button
                  size="xs"
                  variant="light"
                  color="violet"
                  leftSection={<IconPlayerPlay size={14} />}
                  onClick={() => onOpenInPlayground(log)}
                >
                  Open in Playground
                </Button>
              </Group>
            ) : null}
            <Text size="xs" c="dimmed">
              The history keeps how a query ran, not the passages it returned. Open it in the Playground to see what it
              finds now.
            </Text>
          </Stack>

          <Divider label="Results" labelPosition="left" />
          <DetailGrid items={queryLogResults(log)} />

          <Divider label="Timing" labelPosition="left" />
          <DetailGrid items={queryLogTimings(log)} />

          <Divider label="Retrieval" labelPosition="left" />
          <DetailGrid items={queryLogRetrieval(log)} />

          <Divider label="Asked by" labelPosition="left" />
          <DetailGrid items={queryLogAskedBy(log, scope)} />

          {otherMetadata ? (
            <>
              <Divider label="Other details" labelPosition="left" />
              <Paper withBorder radius="md" p="sm">
                <Text component="pre" size="xs" ff="monospace" m={0} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                  {JSON.stringify(otherMetadata, null, 2)}
                </Text>
              </Paper>
            </>
          ) : null}

          <Divider />
          <DetailGrid items={[{ label: 'Log ID', value: log._id, mono: true }]} />
        </Stack>
      ) : null}
    </Drawer>
  );
}

export default RagQueryLogDrawer;
