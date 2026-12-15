'use client';

import { Badge, Text } from '@mantine/core';
import { useTranslations } from '@/lib/i18n';
import {
  explicitUpstreamApi,
  resolveUpstreamApi,
  supportsUpstreamApiChoice,
  upstreamTargetOf,
} from '@/lib/services/models/upstreamApi';

interface UpstreamApiSummaryProps {
  settings: Record<string, unknown> | undefined;
  driver?: string;
  /** The provider's own settings (base URL, Azure api-version): the default of a model with no saved choice depends on them. */
  providerSettings?: unknown;
  /** The model's id (on Azure its deployment, whose model family the default depends on too). */
  modelId?: string;
}

/**
 * Which OpenAI endpoint the console calls for this model, as the Upstream API section of the model page's Settings
 * tab reads: the saved choice, or the provider's default when none is saved.
 */
export default function UpstreamApiSummary({ settings, driver, providerSettings, modelId }: UpstreamApiSummaryProps) {
  const t = useTranslations('modelUpstreamApi');
  if (!supportsUpstreamApiChoice(driver)) return null;
  const target = upstreamTargetOf(driver, providerSettings, modelId);
  const api = resolveUpstreamApi(settings, target);
  const saved = explicitUpstreamApi(settings) !== undefined;
  return (
    <div data-testid="model-upstream-api-summary">
      <div className="ds-row-between" style={{ fontSize: 12.5 }}>
        <span className="ds-muted">{t('label')}</span>
        <Badge variant="light" radius="sm">{t(`option.${api}`)}</Badge>
      </div>
      {saved ? null : (
        <Text size="xs" c="dimmed" mt={6}>
          {t(api === 'responses' ? 'hint.defaultResponses' : 'hint.defaultChat')}
        </Text>
      )}
    </div>
  );
}
