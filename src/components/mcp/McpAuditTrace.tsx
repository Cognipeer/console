'use client';

/**
 * What an MCP audit row says about the request it was written in (`metadata` of the row): the request's id and the
 * permission level its route asked (`gate`: `mcp.write`, or `mcp.admin` for the connector secret), which join the row
 * with the platform's security audit trail, and the address the connection itself came from (`peerAddress`), next to
 * the forwarded address (`ipAddress`) that the caller can choose. A row written outside a request (a schedule, a
 * worker) has none of them, and a row written before they existed neither: the request cell shows a dash then and the
 * connection line is left out.
 */

import { ActionIcon, Badge, Code, Group, Stack, Text, Tooltip } from '@mantine/core';
import { IconInfoCircle } from '@tabler/icons-react';
import { useTranslations } from '@/lib/i18n';

export interface McpAuditTrace {
  requestId?: string;
  gate?: string;
  peerAddress?: string;
}

/** The trace facts of a row's `metadata`, read field by field (an odd value is ignored). */
export function readAuditTrace(metadata: unknown): McpAuditTrace {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {};
  const record = metadata as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value : undefined);
  const requestId = text(record.requestId);
  const gate = text(record.gate);
  const peerAddress = text(record.peerAddress);
  return {
    ...(requestId ? { requestId } : {}),
    ...(gate ? { gate } : {}),
    ...(peerAddress ? { peerAddress } : {}),
  };
}

const TRACE_KEYS = ['requestId', 'gate', 'peerAddress'] as const;

/**
 * The rest of a row's `metadata` once the trace facts (which have their own cells) are taken out: what the "Changes"
 * column shows for a row that has no field diff (a sign-in, a secret event), so a row is not summarised as
 * "requestId, gate, peerAddress".
 */
export function auditMetadataWithoutTrace(metadata: unknown): Record<string, unknown> {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {};
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata as Record<string, unknown>)) {
    if (!(TRACE_KEYS as readonly string[]).includes(key)) rest[key] = value;
  }
  return rest;
}

/** The header of the column that holds `McpAuditRequestCell` (a column label may be a node, so it reads its language itself). */
export function McpAuditRequestHeader() {
  const t = useTranslations('mcpSecurity.audit');
  return <>{t('requestColumn')}</>;
}

/** The request id and the permission level the route asked, one under the other; a dash when the row has neither. */
export function McpAuditRequestCell({ metadata }: { metadata: unknown }) {
  const t = useTranslations('mcpSecurity.audit');
  const { requestId, gate } = readAuditTrace(metadata);
  if (!requestId && !gate) return <Text size="xs" c="dimmed">—</Text>;
  return (
    // A minimum width and some padding: the cell sat tight against the row borders, wrapped the id over three lines and
    // cut the badge to "mc…". The label goes above the id so the id has the whole width; the badge row wraps instead of shrinking.
    <Stack gap={6} data-testid="mcp-audit-request" style={{ minWidth: 250, padding: '6px 0' }}>
      {requestId ? (
        <Stack gap={2} align="flex-start">
          <Text size="xs" c="dimmed" style={{ whiteSpace: 'nowrap' }}>{t('requestId')}</Text>
          <Code data-testid="mcp-audit-request-id" style={{ fontSize: 11, whiteSpace: 'nowrap' }}>{requestId}</Code>
        </Stack>
      ) : null}
      {gate ? (
        <Group gap={6} wrap="wrap" align="center">
          <Text size="xs" c="dimmed" style={{ whiteSpace: 'nowrap' }}>{t('gate')}</Text>
          <Badge size="xs" variant="light" color={gate === 'mcp.admin' ? 'orange' : 'blue'} tt="none" style={{ flexShrink: 0 }} data-testid="mcp-audit-gate">
            {gate}
          </Badge>
        </Group>
      ) : null}
    </Stack>
  );
}

/**
 * The connection's own address, under the forwarded one, with what tells the two apart. The explanation is on the
 * (focusable) info button, so it reads for a keyboard and a screen reader as well as on hover. Nothing when the row
 * has no peer address.
 */
export function McpAuditPeerLine({ metadata }: { metadata: unknown }) {
  const t = useTranslations('mcpSecurity.audit');
  const { peerAddress } = readAuditTrace(metadata);
  if (!peerAddress) return null;
  return (
    <Group gap={4} wrap="nowrap" align="center" data-testid="mcp-audit-peer">
      <Text size="xs" c="dimmed" style={{ whiteSpace: 'nowrap' }}>{t('peerAddress')}</Text>
      <Code data-testid="mcp-audit-peer-address" style={{ fontSize: 11 }}>{peerAddress}</Code>
      <Tooltip label={t('peerHint')} multiline maw={320} withArrow>
        <ActionIcon variant="subtle" color="gray" size="xs" aria-label={t('peerHint')}>
          <IconInfoCircle size={12} />
        </ActionIcon>
      </Tooltip>
    </Group>
  );
}
