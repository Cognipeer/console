'use client';

import { Badge, Group, Stack, Text } from '@mantine/core';
import { useTranslations } from '@/lib/i18n';
import { resolvePromptCaching } from '@/lib/services/models/promptCaching';

interface PromptCachingSummaryProps {
  settings: Record<string, unknown> | undefined;
  driver?: string;
  modelId?: string;
}

/**
 * Whether this model's prompts are cached, and what is cached, as the Prompt caching section of the model page's
 * Settings tab reads. The section around it carries the title and the "Edit" (only where there is something to set).
 */
export default function PromptCachingSummary({ settings, driver, modelId }: PromptCachingSummaryProps) {
  const t = useTranslations('modelPromptCaching');
  const raw = settings?.promptCaching;
  const resolved = resolvePromptCaching(
    driver,
    modelId,
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { enabled?: boolean; strategy?: 'auto' | 'static' }) : undefined,
  );
  const nova = resolved.family === 'nova';

  return (
    <Stack gap="xs" data-testid="model-prompt-caching-summary">
      {resolved.support === 'explicit' ? (
        <>
          <div className="ds-row-between" style={{ fontSize: 12.5 }}>
            <span className="ds-muted">{t('detail.effective')}</span>
            <Group gap={6}>
              <Badge variant="light" radius="sm" color={resolved.enabled ? 'teal' : 'gray'}>
                {resolved.enabled ? t('detail.on') : t('detail.off')}
              </Badge>
              {resolved.enabled ? (
                <Badge variant="light" color="gray" radius="sm">
                  {resolved.strategy === 'static' ? (nova ? t('what.staticNova') : t('what.static')) : t('what.auto')}
                </Badge>
              ) : null}
            </Group>
          </div>
          <Text size="xs" c="dimmed">{t('detail.fiveMinutes')}</Text>
        </>
      ) : (
        <Text size="xs" c="dimmed">
          {resolved.support === 'automatic'
            ? t('automatic.text')
            : driver === 'bedrock' ? t('none.bedrock') : t('none.other')}
        </Text>
      )}
    </Stack>
  );
}
