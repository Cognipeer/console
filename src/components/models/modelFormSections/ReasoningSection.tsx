import { NumberInput, Select, Text } from '@mantine/core';
import { FormField, FormSection, ToggleList, ToggleRow } from '@/components/common/ui/FormShell';
import { useTranslations } from '@/lib/i18n';
import { reasoningForcedNoneOnChat } from '@/lib/providers/unsupportedParams';
import { reasoningControlForDriver } from '@/lib/services/models/reasoning';
import { normalizeServerType, servingReasoningNotice } from '@/lib/services/models/modelRules';
import { reasoningTextNeedsResponses, type UpstreamApiTarget } from '@/lib/services/models/upstreamApi';
import type { ReasoningFormValue } from '@/components/models/reasoningForm';

interface ReasoningSectionProps {
  number: number;
  driver?: string;
  /** Provider-side model id (an OpenAI reasoning model on a compatible endpoint gets the effort list). */
  modelId?: string;
  value: ReasoningFormValue;
  onChange: (patch: Partial<ReasoningFormValue>) => void;
  /**
   * The model's settings: the Upstream API decides whether reasoning text can come back, and whether the GPT-5.1+ /
   * gpt-6 "no reasoning next to tools" rule of Chat Completions applies.
   */
  settings?: unknown;
  /** Opened from a "set the reasoning" shortcut: scroll here and focus the effort picker. */
  focusOnMount?: boolean;
  /** The provider's server type (OpenAI-compatible): whether Off / On can reach a self-hosted model's template. */
  serverType?: unknown;
  /**
   * What the module that published the provider derives for the settings the provider leaves unset (the provider
   * list's `derivedSettings`, the same values a model call is built with). Its server type counts only where the
   * provider stores none, and is shown as derived: nothing is saved.
   */
  derivedSettings?: { settings?: Record<string, unknown>; source?: string; conflicts?: Record<string, unknown> } | null;
  /** Where the provider serves the model (base URL, Azure api-version): a model with no saved Upstream API follows its default. */
  upstreamTarget?: UpstreamApiTarget;
}

/** Who can derive a provider setting, with a name in `modelReasoning.derivedSource`; another source shows as it is. */
const NAMED_DERIVED_SOURCES: ReadonlySet<string> = new Set(['device-center']);

const isSet = (value: unknown): boolean => value !== undefined && value !== null && value !== '';

/**
 * Section "Reasoning": the model's default thinking effort and whether the
 * thinking text is handed back to callers. Options follow the driver — effort
 * levels for OpenAI-family, level or token budget for Anthropic / Bedrock /
 * Vertex, on/off for OpenAI-compatible engines. "Not set" sends nothing.
 */
export default function ReasoningSection({
  number,
  driver,
  modelId,
  value,
  onChange,
  focusOnMount,
  settings,
  serverType,
  derivedSettings,
  upstreamTarget,
}: ReasoningSectionProps) {
  const t = useTranslations('modelReasoning');
  const control = reasoningControlForDriver(driver, modelId);
  // A stored server type always wins; the derived one stands in only for none, as it does on a model call.
  const derivedServerType = !isSet(serverType) && isSet(derivedSettings?.settings?.serverType)
    ? derivedSettings?.settings?.serverType
    : undefined;
  // Servers behind the provider that need different requests (no server type derived): Off / On reaches only some.
  const conflicting = derivedSettings?.conflicts?.serverType;
  const servedBy = !isSet(serverType) && Array.isArray(conflicting) ? conflicting : undefined;
  const servingNotice = servingReasoningNotice({ driver, modelId, serverType: derivedServerType ?? serverType, servedBy });
  // Said only where it makes the difference: without it this model would get the "pick the server type" hint.
  const derivedNoticeShown = derivedServerType !== undefined
    && servingNotice === 'ok'
    && servingReasoningNotice({ driver, modelId, serverType: undefined }) === 'server';
  const derivedSource = derivedSettings?.source ?? '';
  const derivedSourceLabel = NAMED_DERIVED_SOURCES.has(derivedSource) ? t(`derivedSource.${derivedSource}`) : derivedSource;

  const options = [
    { value: '', label: t('notSet') },
    ...control.efforts.map((effort) => ({
      value: effort,
      label: control.kind === 'toggle' ? t(`toggle.${effort}`) : t(`effort.${effort}`),
    })),
  ];

  return (
    <FormSection number={number} title={t('title')} description={t('description')} done focusOnMount={focusOnMount}>
      {control.kind === 'none' ? (
        <Text size="sm" c="dimmed" data-testid="reasoning-no-control">
          {servingNotice === 'fixed' ? t('fixedByModel') : t('unsupportedDriver')}
        </Text>
      ) : (
        <>
          <FormField
            label={control.kind === 'toggle' ? t('toggleLabel') : t('effortLabel')}
            optional
            hint={t(`hint.${control.kind}`)}
          >
            <Select
              data={options}
              value={value.effort}
              allowDeselect={false}
              onChange={(next) => onChange({ effort: (next ?? '') as ReasoningFormValue['effort'] })}
            />
          </FormField>

          {control.budget ? (
            <FormField label={t('budgetLabel')} optional hint={t('budgetHint')}>
              <NumberInput
                min={1024}
                step={1024}
                thousandSeparator=","
                placeholder={t('budgetPlaceholder')}
                disabled={value.effort === 'none'}
                value={value.budgetTokens}
                onChange={(next) => onChange({ budgetTokens: next === '' ? '' : Number(next) })}
              />
            </FormField>
          ) : null}

          {control.includeThoughts ? (
            <ToggleList>
              <ToggleRow
                label={t('includeThoughts.label')}
                description={t('includeThoughts.description')}
                checked={value.includeThoughts}
                onChange={(checked) => onChange({ includeThoughts: checked })}
              />
            </ToggleList>
          ) : null}
        </>
      )}

      {control.kind !== 'none' && servingNotice === 'server' ? (
        <Text size="sm" c="orange" data-testid="reasoning-server-type-hint">
          {t('hint.serverType')}
        </Text>
      ) : null}

      {control.kind !== 'none' && servingNotice === 'conflict' ? (
        <Text size="sm" c="orange" data-testid="reasoning-server-type-conflict">
          {t('hint.serverTypeConflict', {
            serverTypes: (servedBy ?? []).map((type) => t(`serverTypeName.${normalizeServerType(type)}`)).join(', '),
            source: derivedSourceLabel,
          })}
        </Text>
      ) : null}

      {control.kind !== 'none' && derivedNoticeShown ? (
        <Text size="sm" c="dimmed" data-testid="reasoning-server-type-derived">
          {t('hint.serverTypeDerived', {
            serverType: t(`serverTypeName.${normalizeServerType(derivedServerType)}`),
            source: derivedSourceLabel,
          })}
        </Text>
      ) : null}

      {control.kind !== 'none' && reasoningTextNeedsResponses(driver, modelId, settings, upstreamTarget) ? (
        <Text size="sm" c="dimmed" data-testid="reasoning-responses-hint">
          {t('hint.responsesOnly')}
        </Text>
      ) : null}

      {control.kind !== 'none' && reasoningForcedNoneOnChat(driver, modelId, settings, upstreamTarget) ? (
        <Text size="sm" c="orange" data-testid="reasoning-forced-none">
          {t('hint.forcedNoneOnChat')}
        </Text>
      ) : null}

      <ToggleList>
        <ToggleRow
          label={t('returnReasoning.label')}
          description={t('returnReasoning.description')}
          checked={value.returnReasoning}
          onChange={(checked) => onChange({ returnReasoning: checked })}
        />
      </ToggleList>
    </FormSection>
  );
}
