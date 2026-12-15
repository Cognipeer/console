'use client';

/**
 * The guardrail status of an MCP server as a badge: "No guardrail" (its calls are not checked), "Guardrail missing"
 * (bound to one that no longer exists, so they are not checked either), "Default result check (only observes)" (the check
 * a new server starts with), "Monitor only" (checked, never blocked) or the name of the guardrail that checks them.
 * The monitor lists one per server; the rules are in `guardrailIndicator.ts`.
 */

import { Badge, Tooltip } from '@mantine/core';
import { useTranslations } from '@/lib/i18n';
import { guardrailIndicatorOf, type McpGuardrailStatus } from './guardrailIndicator';

export default function McpGuardrailBadge({ status }: { status: McpGuardrailStatus | undefined }) {
  const t = useTranslations('mcpSecurity');
  const indicator = guardrailIndicatorOf(status);
  if (!indicator) return <span className="ds-faint">—</span>;

  if (indicator === 'none') {
    return (
      <Tooltip label={t('guardrail.noneHint')} multiline maw={320}>
        <Badge size="sm" variant="light" color="orange" data-testid="guardrail-indicator" data-indicator="none">
          {t('guardrail.none')}
        </Badge>
      </Tooltip>
    );
  }
  if (indicator === 'missing') {
    return (
      <Tooltip label={t('guardrail.missingHint', { key: status?.key ?? '' })} multiline maw={320}>
        <Badge size="sm" variant="light" color="red" data-testid="guardrail-indicator" data-indicator="missing">
          {t('guardrail.missing')}
        </Badge>
      </Tooltip>
    );
  }
  if (indicator === 'default') {
    return (
      <Tooltip label={t('guardrail.defaultCheckHint')} multiline maw={320}>
        <Badge size="sm" variant="light" color="blue" tt="none" data-testid="guardrail-indicator" data-indicator="default">
          {t('guardrail.defaultCheck')}
        </Badge>
      </Tooltip>
    );
  }
  if (indicator === 'monitor') {
    return (
      <Tooltip label={t('guardrail.monitorOnlyHint')} multiline maw={320}>
        <Badge size="sm" variant="light" color="yellow" tt="none" data-testid="guardrail-indicator" data-indicator="monitor">
          {status?.key ? `${status.key} · ${t('guardrail.monitorOnly')}` : t('guardrail.monitorOnly')}
        </Badge>
      </Tooltip>
    );
  }
  return (
    <Badge size="sm" variant="light" color="teal" tt="none" data-testid="guardrail-indicator" data-indicator="checked">
      {status?.key ?? ''}
    </Badge>
  );
}
