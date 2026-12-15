'use client';

import { Badge, Group, Stack, Text } from '@mantine/core';
import { useTranslations } from '@/lib/i18n';
import { reasoningForcedNoneOnChat } from '@/lib/providers/unsupportedParams';
import { describeEffectiveReasoning, reasoningBudget } from '@/lib/services/models/reasoning';
import { upstreamTargetOf } from '@/lib/services/models/upstreamApi';

interface ReasoningSummaryProps {
  settings: Record<string, unknown> | undefined;
  driver?: string;
  modelId?: string;
  /** The provider's own settings (base URL, Azure api-version): whether the model is on Chat Completions depends on them. */
  providerSettings?: unknown;
}

/**
 * What reasoning does for this model, as the Reasoning section of the model page's Settings tab reads: the effective
 * default, whether the text reaches callers, and the GPT-5 + tools rule that overrides both when a request carries
 * function tools. The section around it carries the title and the "Edit".
 */
export default function ReasoningSummary({ settings, driver, modelId, providerSettings }: ReasoningSummaryProps) {
  const t = useTranslations('modelReasoning');
  const forced = reasoningForcedNoneOnChat(driver, modelId, settings, upstreamTargetOf(driver, providerSettings, modelId));
  const { reasoning, returned, forcedNoneWithTools } = describeEffectiveReasoning({
    settings,
    forcedNoneWithTools: forced,
  });
  const budget = reasoningBudget(reasoning);

  return (
    <Stack gap="xs" data-testid="model-reasoning-summary">
      <div className="ds-row-between" style={{ fontSize: 12.5 }}>
        <span className="ds-muted">{t('detail.effective')}</span>
        <Group gap={6}>
          {reasoning?.effort ? <Badge variant="light" radius="sm">{reasoning.effort}</Badge> : null}
          {reasoning?.budgetTokens && budget ? (
            <Badge variant="light" color="gray" radius="sm">
              {t('detail.budget', { tokens: budget.toLocaleString() })}
            </Badge>
          ) : null}
          {!reasoning ? <span className="ds-faint">{t('detail.notSet')}</span> : null}
        </Group>
      </div>
      <Text size="xs" c="dimmed">{returned ? t('detail.returned') : t('detail.hidden')}</Text>
      {forcedNoneWithTools ? (
        <Text size="xs" c="orange">{t('forcedNoneWithTools')}</Text>
      ) : null}
    </Stack>
  );
}
