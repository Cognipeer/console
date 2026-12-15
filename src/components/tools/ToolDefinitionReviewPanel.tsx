'use client';

/**
 * The actions of an MCP tool whose definition waits for approval (a new action, one that changed after it was
 * approved, one the scan flagged) and the actions a reviewer rejected. A waiting action cannot be bound by an agent or
 * run from the test tab: its text reaches a model's context, so a person approves it first (the same rule as the tool
 * definitions of an MCP server).
 *
 * Decisions go to `POST /api/tools/:id/review`. The answers the screen words itself: 409 `tool_definition_changed`
 * (the definition changed since it was shown: the tool is read again), 403 `tools_admin_required` (approving a flagged
 * definition needs the Tools admin level; rejecting does not).
 */

import { useState } from 'react';
import { Alert, Badge, Box, Button, Code, Collapse, Group, Paper, ScrollArea, SimpleGrid, Stack, Text, Tooltip } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconAlertTriangle, IconCheck, IconX } from '@tabler/icons-react';
import { ApiError, apiPost, errorMessage } from '@/lib/api/client';
import { useTranslations } from '@/lib/i18n';
import { disabledButtonLook } from '@/components/mcp/mcpDisabledLook';
import type { IToolAction } from '@/lib/database';
import type { ToolView } from '@/lib/services/tools';
import type { ToolPendingActionView } from '@/lib/services/tools/toolDefinitionTrust';

const MAX_TEXT_HEIGHT = 200;
const SEVERITY_COLORS: Record<string, string> = { high: 'red', medium: 'orange', low: 'gray' };
const REASON_COLORS: Record<ToolPendingActionView['reason'], string> = { new: 'blue', changed: 'orange', scan: 'red' };

/** What the review route answers on success. */
interface ReviewAnswer {
  tool: ToolView;
  approved: string[];
  rejected: string[];
  enabled: string[];
}

type Decision = { approve?: Array<{ name: string; hash: string }>; reject?: Array<{ name: string; hash: string }>; enable?: Array<{ name: string; hash: string }> };

function schemaText(schema: Record<string, unknown> | undefined): string {
  if (!schema) return '';
  try {
    return JSON.stringify(schema, null, 2);
  } catch {
    return '';
  }
}

export interface ToolDefinitionReviewPanelProps {
  toolId: string;
  /** The tool's stored actions: the definition that waits is the stored one. */
  actions: IToolAction[];
  review: ToolView['definitionReview'];
  /** Does the viewer hold the Tools admin level? Approving a flagged definition needs it; rejecting does not. */
  canApproveFlagged: boolean;
  /** A connector's tool: shown, never decided here. */
  readOnly?: boolean;
  /** The tool as the route answered after a decision. */
  onToolUpdated: (tool: ToolView) => void;
  /** Read the tool again (after a 409: it changed since the screen showed it). */
  onReload: () => void | Promise<void>;
}

function PendingItem({
  item,
  action,
  canApproveFlagged,
  readOnly,
  busy,
  onDecide,
}: {
  item: ToolPendingActionView;
  action: IToolAction | undefined;
  canApproveFlagged: boolean;
  readOnly: boolean;
  busy: boolean;
  onDecide: (kind: 'approve' | 'reject', item: ToolPendingActionView) => void;
}) {
  const t = useTranslations('toolReview');
  const [schemaOpen, setSchemaOpen] = useState(false);
  const flagged = item.reason === 'scan';
  const blocked = flagged && !canApproveFlagged;
  const since = item.detectedAt ? new Date(item.detectedAt).toLocaleString() : '';
  const previousSchema = schemaText(item.previous?.inputSchema);
  const currentSchema = schemaText(action?.inputSchema);

  return (
    <Paper withBorder p="sm" radius="sm" data-testid="tool-review-item" data-action={item.name}>
      <Group justify="space-between" wrap="nowrap" align="flex-start">
        <Group gap="xs">
          <Code fw={600}>{item.name}</Code>
          <Badge size="xs" variant="light" color={REASON_COLORS[item.reason] ?? 'orange'}>{t(`reason.${item.reason}`)}</Badge>
          {since ? <Text size="xs" c="dimmed">{t('since', { time: since })}</Text> : null}
        </Group>
        {readOnly ? null : (
          <Group gap={6} wrap="nowrap">
            <Tooltip label={t('adminRequired')} disabled={!blocked} multiline maw={320}>
              <span>
                <Button
                  size="compact-xs"
                  color={flagged ? 'red' : 'teal'}
                  variant={flagged ? 'outline' : 'filled'}
                  leftSection={<IconCheck size={12} />}
                  disabled={busy || blocked}
                  style={disabledButtonLook(blocked)}
                  data-testid="tool-review-approve"
                  onClick={() => onDecide('approve', item)}
                >
                  {t('approve')}
                </Button>
              </span>
            </Tooltip>
            <Button
              size="compact-xs"
              variant="default"
              leftSection={<IconX size={12} />}
              disabled={busy}
              data-testid="tool-review-reject"
              onClick={() => onDecide('reject', item)}
            >
              {t('reject')}
            </Button>
          </Group>
        )}
      </Group>

      {flagged ? (
        <Alert color="red" variant="light" mt="xs" p="xs" icon={<IconAlertTriangle size={14} />}>
          <Text size="xs">{blocked ? t('adminRequired') : t('reason.scan')}</Text>
        </Alert>
      ) : null}

      {item.findings.length > 0 ? (
        <Box mt="xs">
          <Text size="xs" fw={600}>{t('findings')}</Text>
          <Stack gap={4} mt={4}>
            {item.findings.map((finding, index) => (
              <Group key={`${finding.rule}-${finding.field}-${index}`} gap={6} wrap="nowrap" align="flex-start">
                <Badge size="xs" variant="light" color={SEVERITY_COLORS[finding.severity] ?? 'gray'}>{finding.severity}</Badge>
                <Text size="xs" style={{ flex: 1, minWidth: 0 }}>
                  {finding.rule} · <Text span size="xs" c="dimmed">{finding.field}</Text>
                  {finding.excerpt ? (
                    <Code block mt={2} style={{ fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{finding.excerpt}</Code>
                  ) : null}
                </Text>
              </Group>
            ))}
          </Stack>
        </Box>
      ) : null}

      <SimpleGrid cols={{ base: 1, md: item.previous ? 2 : 1 }} spacing="xs" mt="xs">
        {item.previous ? (
          <Box>
            <Text size="xs" fw={600}>{t('approved')}</Text>
            <ScrollArea.Autosize mah={MAX_TEXT_HEIGHT} mt={4}>
              <Code block data-testid="tool-review-approved" style={{ fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {item.previous.description ?? ''}
              </Code>
            </ScrollArea.Autosize>
          </Box>
        ) : null}
        <Box>
          <Text size="xs" fw={600}>{t('pending')}</Text>
          <ScrollArea.Autosize mah={MAX_TEXT_HEIGHT} mt={4}>
            <Code block data-testid="tool-review-pending" style={{ fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
              {action?.description ?? ''}
            </Code>
          </ScrollArea.Autosize>
        </Box>
      </SimpleGrid>

      {previousSchema || currentSchema ? (
        <>
          <Button mt={6} size="compact-xs" variant="subtle" onClick={() => setSchemaOpen((open) => !open)} aria-expanded={schemaOpen}>
            {schemaOpen ? t('hideSchema') : t('showSchema')}
          </Button>
          <Collapse in={schemaOpen}>
            <SimpleGrid cols={{ base: 1, md: previousSchema ? 2 : 1 }} spacing="xs" mt={4}>
              {previousSchema ? (
                <ScrollArea.Autosize mah={MAX_TEXT_HEIGHT}>
                  <Code block style={{ fontSize: 11 }}>{previousSchema}</Code>
                </ScrollArea.Autosize>
              ) : null}
              <ScrollArea.Autosize mah={MAX_TEXT_HEIGHT}>
                <Code block data-testid="tool-review-pending-schema" style={{ fontSize: 11 }}>{currentSchema}</Code>
              </ScrollArea.Autosize>
            </SimpleGrid>
          </Collapse>
        </>
      ) : null}
    </Paper>
  );
}

export default function ToolDefinitionReviewPanel({
  toolId,
  actions,
  review,
  canApproveFlagged,
  readOnly = false,
  onToolUpdated,
  onReload,
}: ToolDefinitionReviewPanelProps) {
  const t = useTranslations('toolReview');
  const [busy, setBusy] = useState(false);
  const pending = review?.pending ?? [];
  const rejected = review?.rejected ?? [];
  if (pending.length === 0 && rejected.length === 0) return null;

  const send = async (decision: Decision) => {
    setBusy(true);
    try {
      const answer = await apiPost<ReviewAnswer>(`/api/tools/${toolId}/review`, decision);
      onToolUpdated(answer.tool);
      if (answer.approved?.length) {
        notifications.show({ title: t('approvedDone', { names: answer.approved.join(', ') }), message: '', color: 'teal' });
      }
      if (answer.rejected?.length) {
        notifications.show({ title: t('rejectedDone', { names: answer.rejected.join(', ') }), message: '', color: 'gray' });
      }
      if (answer.enabled?.length) {
        notifications.show({ title: t('enabledDone', { names: answer.enabled.join(', ') }), message: '', color: 'teal' });
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === 'tool_definition_changed') {
        notifications.show({ title: t('stale'), message: '', color: 'yellow' });
        await onReload();
      } else if (err instanceof ApiError && err.code === 'tools_admin_required') {
        notifications.show({ title: t('adminRequired'), message: '', color: 'red' });
      } else {
        notifications.show({ title: 'Error', message: errorMessage(err, 'Failed to save the decision'), color: 'red' });
      }
    } finally {
      setBusy(false);
    }
  };

  const decide = (kind: 'approve' | 'reject', item: ToolPendingActionView) =>
    send({ [kind]: [{ name: item.name, hash: item.hash }] });

  // Everything the scan did not flag, in one decision: a flagged definition is always decided one by one.
  const unflagged = pending.filter((item) => item.reason !== 'scan');

  return (
    <Stack gap="sm" mb="md" data-testid="tool-definition-review">
      {pending.length > 0 ? (
        <Paper withBorder p="md" radius="md">
          <Group justify="space-between" wrap="nowrap" align="flex-start">
            <div>
              <Text fw={600}>{t('title')}</Text>
              <Text size="sm" c="dimmed" mt={2}>{t('body')}</Text>
            </div>
            {!readOnly && unflagged.length > 1 ? (
              <Button
                size="compact-sm"
                color="teal"
                disabled={busy}
                data-testid="tool-review-approve-all"
                onClick={() => void send({ approve: unflagged.map((item) => ({ name: item.name, hash: item.hash })) })}
              >
                {t('approveAll')}
              </Button>
            ) : null}
          </Group>
          <Stack gap="xs" mt="sm">
            {pending.map((item) => (
              <PendingItem
                key={item.actionKey}
                item={item}
                action={actions.find((a) => a.key === item.actionKey)}
                canApproveFlagged={canApproveFlagged}
                readOnly={readOnly}
                busy={busy}
                onDecide={decide}
              />
            ))}
          </Stack>
        </Paper>
      ) : null}

      {rejected.length > 0 ? (
        <Paper withBorder p="md" radius="md" data-testid="tool-review-rejected">
          <Text fw={600}>{t('rejected.title')}</Text>
          <Text size="sm" c="dimmed" mt={2}>{t('rejected.body')}</Text>
          <Stack gap={6} mt="sm">
            {rejected.map((item) => (
              <Group key={item.actionKey} justify="space-between" wrap="nowrap">
                <Code>{item.name}</Code>
                {readOnly ? null : (
                  <Button
                    size="compact-xs"
                    variant="default"
                    disabled={busy}
                    data-testid="tool-review-enable"
                    onClick={() => void send({ enable: [{ name: item.name, hash: item.hash }] })}
                  >
                    {t('enable')}
                  </Button>
                )}
              </Group>
            ))}
          </Stack>
        </Paper>
      ) : null}
    </Stack>
  );
}
