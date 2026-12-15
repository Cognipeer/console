'use client';

import { Alert, Badge, Box, Button, Code, Group, Paper, ScrollArea, SimpleGrid, Stack, Text, Tooltip } from '@mantine/core';
import { IconAlertTriangle, IconCheck, IconX } from '@tabler/icons-react';
import { useTranslations } from '@/lib/i18n';
import { disabledButtonLook } from './mcpDisabledLook';
import type { McpServerView } from '@/lib/services/mcp';
import type { McpInstructionsReviewView } from '@/lib/services/mcp/types';

const MAX_TEXT_HEIGHT = 240;
const SEVERITY_COLORS: Record<McpInstructionsReviewView['findings'][number]['severity'], string> = {
  high: 'red',
  medium: 'orange',
  low: 'gray',
};
const REASON_COLORS: Record<McpInstructionsReviewView['reason'], string> = { new: 'blue', changed: 'orange', scan: 'red' };

/** The service refuses a decision on a text that changed since it was shown with this sentence (an English one). */
const STALE_MARKER = /changed since they were shown/i;

/** Is this refusal the "the instructions changed since they were shown" one? */
export function isStaleInstructionsError(message: string | undefined): boolean {
  return typeof message === 'string' && STALE_MARKER.test(message);
}

type InstructionsFinding = McpInstructionsReviewView['findings'][number];

/** A finding the server's definition guardrail made (its rules are named `guardrail:<category>`), not the scan. */
export function isGuardrailFinding(finding: Pick<InstructionsFinding, 'rule'>): boolean {
  return typeof finding.rule === 'string' && finding.rule.startsWith('guardrail:');
}

/**
 * Is the text held for the guardrail's sake? A guardrail that blocks makes the text wait as a flagged one (`scan`), the
 * same as a text the scan rates high; it is the guardrail's when it found something and the scan found nothing high.
 */
export function instructionsHeldByGuardrail(review: Pick<McpInstructionsReviewView, 'reason' | 'findings'>): boolean {
  return review.reason === 'scan'
    && review.findings.some(isGuardrailFinding)
    && !review.findings.some((finding) => !isGuardrailFinding(finding) && finding.severity === 'high');
}

export interface McpInstructionsReviewProps {
  server: Pick<McpServerView, 'instructionsReview' | 'discoveredInstructions'>;
  /**
   * Does the viewer hold admin-level MCP permission? Approving a text the scan flagged needs it (the server refuses
   * otherwise); rejecting and approving a new or changed text do not.
   */
  canApproveFlagged: boolean;
  busy: boolean;
  /** `hash` is the one of the pending text: a decision holds only for the text that was shown. */
  onDecide: (decision: 'approve' | 'reject', hash: string) => void;
}

/**
 * The instructions an upstream server sent that wait for approval. They reach a client's system prompt, so a text
 * that differs from the approved one is not served until a person approves it (the same rule as a tool definition).
 * Shows the reason, the text being served now next to the one that waits (the text only for editors; a reader sees
 * that something waits and what the scan found) and the two decisions. Renders nothing when no text waits.
 */
export default function McpInstructionsReview({ server, canApproveFlagged, busy, onDecide }: McpInstructionsReviewProps) {
  const t = useTranslations('mcpSecurity.instructions');
  const tAdmin = useTranslations('mcpSecurity.adminRequired');
  const review = server.instructionsReview;
  if (!review) return null;

  const flagged = review.reason === 'scan';
  const heldByGuardrail = instructionsHeldByGuardrail(review);
  const blocked = flagged && !canApproveFlagged;
  const approved = server.discoveredInstructions;
  const since = review.detectedAt ? new Date(review.detectedAt).toLocaleString() : '';

  return (
    <Paper withBorder p="sm" radius="sm" data-testid="mcp-instructions-review">
      <Group justify="space-between" wrap="nowrap" align="flex-start">
        <Group gap="xs">
          <Text size="sm" fw={600}>{t('title')}</Text>
          <Badge size="xs" variant="light" color={REASON_COLORS[review.reason] ?? 'orange'}>
            {heldByGuardrail ? t('guardrailFinding') : t(`reason.${review.reason}`)}
          </Badge>
          <Text size="xs" c="dimmed">{t('length', { count: review.chars })}</Text>
          {since ? <Text size="xs" c="dimmed">{t('since', { time: since })}</Text> : null}
        </Group>
        <Group gap={6} wrap="nowrap">
          <Tooltip label={tAdmin('toolReview')} disabled={!blocked} multiline maw={320}>
            <span>
              <Button
                size="compact-xs"
                color={flagged ? 'red' : 'teal'}
                variant={flagged ? 'outline' : 'filled'}
                leftSection={<IconCheck size={12} />}
                disabled={busy || blocked}
                style={disabledButtonLook(blocked)}
                onClick={() => onDecide('approve', review.hash)}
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
            onClick={() => onDecide('reject', review.hash)}
          >
            {t('reject')}
          </Button>
        </Group>
      </Group>

      <Text size="xs" c="dimmed" mt={6}>{t('body')}</Text>

      {flagged ? (
        <Alert color="red" variant="light" mt="xs" p="xs" icon={<IconAlertTriangle size={14} />}>
          <Text size="xs" data-testid={heldByGuardrail ? 'mcp-instructions-held-by-guardrail' : undefined}>
            {heldByGuardrail ? t('heldByGuardrail') : blocked ? tAdmin('toolReview') : t('reason.scan')}
          </Text>
        </Alert>
      ) : null}

      {review.findings.length > 0 ? (
        <Box mt="xs">
          <Text size="xs" fw={600}>{t('findings')}</Text>
          <Stack gap={4} mt={4}>
            {review.findings.map((finding, index) => (
              <Group key={`${finding.rule}-${finding.field}-${index}`} gap={6} wrap="nowrap" align="flex-start">
                <Badge size="xs" variant="light" color={SEVERITY_COLORS[finding.severity]}>{finding.severity}</Badge>
                <Text component="div" size="xs" style={{ flex: 1, minWidth: 0 }}>
                  {isGuardrailFinding(finding) ? (
                    <Badge size="xs" variant="outline" color="violet" tt="none" mr={6} data-testid="mcp-instructions-guardrail-finding">
                      {t('guardrailFinding')}
                    </Badge>
                  ) : null}
                  {finding.rule} · <Text span size="xs" c="dimmed">{finding.field}</Text>
                  {finding.excerpt ? (
                    <Code block mt={2} style={{ fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                      {finding.excerpt}
                    </Code>
                  ) : null}
                </Text>
              </Group>
            ))}
          </Stack>
        </Box>
      ) : null}

      {review.text !== undefined ? (
        <SimpleGrid cols={{ base: 1, md: 2 }} spacing="xs" mt="xs">
          <Box>
            <Text size="xs" fw={600}>{t('approved')}</Text>
            {approved ? (
              <ScrollArea.Autosize mah={MAX_TEXT_HEIGHT} mt={4}>
                <Code block data-testid="mcp-instructions-approved" style={{ fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                  {approved}
                </Code>
              </ScrollArea.Autosize>
            ) : (
              <Text size="xs" c="dimmed" mt={4}>{t('approvedNone')}</Text>
            )}
          </Box>
          <Box>
            <Text size="xs" fw={600}>{t('pending')}</Text>
            <ScrollArea.Autosize mah={MAX_TEXT_HEIGHT} mt={4}>
              <Code block data-testid="mcp-instructions-pending" style={{ fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {review.text}
              </Code>
            </ScrollArea.Autosize>
          </Box>
        </SimpleGrid>
      ) : (
        <Text size="xs" c="dimmed" mt="xs" data-testid="mcp-instructions-no-text">{t('noText')}</Text>
      )}

      <Text size="xs" c="dimmed" mt={6}>{t('rejectNote')}</Text>
      <Text size="xs" c="dimmed" mt={2}>{t('policyHint')}</Text>
    </Paper>
  );
}
