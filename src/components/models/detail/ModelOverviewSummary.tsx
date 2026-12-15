'use client';

import { useMemo, type ReactNode } from 'react';
import { IconChevronRight } from '@tabler/icons-react';
import { useTranslations } from '@/lib/i18n';
import type { GuardrailBindingOption } from '@/components/guardrails/GuardrailBindingList';
import { toStringArray } from '@/components/models/requestParams';
import { piiPolicyKeyOf } from '@/components/pii/piiProtectionForm';
import { detectUnsupportedParams } from '@/lib/providers/unsupportedParams';
import { platformCreditsText } from '@/lib/shared/platformCredits';
import { describeEffectiveReasoning, reasoningBudget } from '@/lib/services/models/reasoning';
import { resolvePromptCaching } from '@/lib/services/models/promptCaching';
import { resolveUpstreamApi, supportsUpstreamApiChoice, upstreamTargetOf } from '@/lib/services/models/upstreamApi';
import { guardrailBindingRows, type ModelSettingsRecord } from './ModelSettingsTab';
import {
  dynamicRoutingOf,
  formatTokenCount,
  formatUnitPrice,
  modelSettingsPlan,
  type ModelSettingsSectionId,
} from './modelSettingsPlan';

type Translate = ReturnType<typeof useTranslations>;

/** The price a model is billed at, in the unit of its category, as one short line. */
function priceLine(model: ModelSettingsRecord, tCatalog: Translate): string | undefined {
  if (model.platform === true) return platformCreditsText(model.credits, tCatalog);
  const pricing = model.pricing ?? {};
  const currency = pricing.currency;
  switch (model.category) {
    case 'stt':
      return formatUnitPrice(pricing.inputSecondPer1K, currency, '1K s');
    case 'tts':
      return formatUnitPrice(pricing.inputCharacterPer1M, currency, '1M chars') ?? formatUnitPrice(pricing.outputSecondPer1K, currency, '1K s');
    case 'ocr':
      return formatUnitPrice(pricing.pagePer1K, currency, '1K pages') ?? formatUnitPrice(pricing.inputTokenPer1M, currency);
    case 'image':
      return formatUnitPrice(pricing.imagePer1K, currency, '1K images')
        ?? formatUnitPrice(pricing.imageOutputTokenPer1M, currency, '1M image tokens')
        ?? formatUnitPrice(pricing.inputTokenPer1M, currency);
    default:
      return formatUnitPrice(pricing.inputTokenPer1M, currency);
  }
}

/** The model's default reasoning: its effort, else its token budget; undefined when none is set. */
function reasoningText(model: ModelSettingsRecord, tReasoning: Translate): string | undefined {
  const { reasoning } = describeEffectiveReasoning({ settings: model.settings });
  if (reasoning?.effort) return reasoning.effort;
  const budget = reasoningBudget(reasoning);
  return budget ? tReasoning('detail.budget', { tokens: budget.toLocaleString() }) : undefined;
}

interface SpecItem {
  id: string;
  label: string;
  value: string;
}

/**
 * The model's key facts in one line under the header: context, output limit, price, what it takes, and for a chat
 * model its tools, reasoning default and upstream API. A fact the model does not have is left out, not shown empty.
 */
export function ModelSpecStrip({
  model,
  providerSettings,
}: {
  model: ModelSettingsRecord;
  providerSettings?: Record<string, unknown>;
}) {
  const t = useTranslations('modelDetail');
  const tCatalog = useTranslations('modelCatalog');
  const tUpstream = useTranslations('modelUpstreamApi');
  const tReasoning = useTranslations('modelReasoning');
  const caps = model.capabilities ?? {};
  const isLlm = model.category === 'llm';
  const dynamic = Boolean(dynamicRoutingOf(model.settings));

  const items: SpecItem[] = [];
  const push = (id: string, label: string, value: string | undefined) => {
    if (value) items.push({ id, label, value });
  };
  if (!dynamic) {
    push('context', t('spec.context'), formatTokenCount(caps.contextWindow));
    push('maxOutput', t('spec.maxOutput'), formatTokenCount(caps.maxOutputTokens));
    if (isLlm && model.platform !== true) {
      push('inputPrice', t('spec.inputPrice'), formatUnitPrice(model.pricing?.inputTokenPer1M, model.pricing?.currency));
      push('outputPrice', t('spec.outputPrice'), formatUnitPrice(model.pricing?.outputTokenPer1M, model.pricing?.currency));
    } else {
      push('price', t('spec.price'), priceLine(model, tCatalog));
    }
    push('inputTypes', t('spec.inputTypes'), caps.inputModalities?.length ? caps.inputModalities.join(', ') : undefined);
  }
  if (isLlm && !dynamic) {
    const tools = caps.supportsToolCalls ?? model.supportsToolCalls;
    push('tools', t('spec.tools'), tools ? t('settingsTab.values.yes') : t('settingsTab.values.no'));
    push('reasoning', t('spec.reasoning'), reasoningText(model, tReasoning));
    if (supportsUpstreamApiChoice(model.providerDriver)) {
      const api = resolveUpstreamApi(model.settings, upstreamTargetOf(model.providerDriver, providerSettings, model.modelId));
      push('upstream', t('spec.upstream'), tUpstream(`option.${api}`));
    }
  }
  if (items.length === 0) return null;

  return (
    <div
      className="ds-card"
      role="group"
      aria-label={t('spec.label')}
      data-testid="model-spec-strip"
      style={{ display: 'flex', flexWrap: 'wrap', padding: '10px 6px', marginBottom: 'var(--mantine-spacing-md)' }}
    >
      {items.map((item, index) => (
        <div
          key={item.id}
          data-testid={`model-spec-${item.id}`}
          style={{
            padding: '2px 14px',
            borderLeft: index ? '1px solid var(--ds-border-soft)' : 'none',
            minWidth: 0,
          }}
        >
          <div className="ds-muted" style={{ fontSize: 11.5 }}>{item.label}</div>
          <div className="ds-mono" style={{ fontSize: 13, fontWeight: 500, whiteSpace: 'nowrap' }}>{item.value}</div>
        </div>
      ))}
    </div>
  );
}

/**
 * The Overview's summary of the model's settings: one row per section of the Settings tab, with its current value.
 * A row opens that section on the Settings tab, where it is read in full and edited.
 */
export function ModelConfigCard({
  model,
  providerLabel,
  providerSettings,
  guardrails,
  onOpenSection,
}: {
  model: ModelSettingsRecord;
  providerLabel: string;
  providerSettings?: Record<string, unknown>;
  guardrails: GuardrailBindingOption[];
  onOpenSection: (section: ModelSettingsSectionId) => void;
}) {
  const t = useTranslations('modelDetail');
  const tCatalog = useTranslations('modelCatalog');
  const tUpstream = useTranslations('modelUpstreamApi');
  const tReasoning = useTranslations('modelReasoning');
  const plan = useMemo(() => modelSettingsPlan(model).filter((section) => section.id !== 'danger'), [model]);
  const settings = model.settings ?? {};

  const guardrailCount = useMemo(() => {
    const byKey = new Map(guardrails.map((guardrail) => [guardrail.key, guardrail] as const));
    return guardrailBindingRows(model, byKey).length;
  }, [model, guardrails]);

  const faint = (text: string) => <span className="ds-faint">{text}</span>;
  const on = (value: boolean) => (value ? t('settingsTab.values.on') : faint(t('settingsTab.values.off')));

  const summary = (id: ModelSettingsSectionId): ReactNode => {
    switch (id) {
      case 'general':
        return <span className="ds-mono">{model.key}</span>;
      case 'provider':
        return (
          <span>
            {providerLabel ? `${providerLabel} · ` : ''}
            <span className="ds-mono">{model.modelId}</span>
          </span>
        );
      case 'capabilities': {
        const caps = model.capabilities ?? {};
        const parts = [formatTokenCount(caps.contextWindow), formatTokenCount(caps.maxOutputTokens)].filter(Boolean);
        return parts.length ? <span className="ds-mono">{parts.join(' / ')}</span> : faint(t('settingsTab.values.notSet'));
      }
      case 'pricing': {
        if (model.platform === true || model.category !== 'llm') {
          return <span className="ds-mono">{priceLine(model, tCatalog) ?? '—'}</span>;
        }
        const input = formatUnitPrice(model.pricing?.inputTokenPer1M, model.pricing?.currency);
        const output = formatUnitPrice(model.pricing?.outputTokenPer1M, model.pricing?.currency);
        return <span className="ds-mono">{[input, output].filter(Boolean).join(' · ') || '—'}</span>;
      }
      case 'reasoning':
        return reasoningText(model, tReasoning) ?? faint(t('settingsTab.values.notSet'));
      case 'promptCaching': {
        const raw = settings.promptCaching;
        const resolved = resolvePromptCaching(
          model.providerDriver,
          model.modelId,
          raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { enabled?: boolean }) : undefined,
        );
        if (resolved.support === 'explicit') return on(resolved.enabled);
        return faint(resolved.support === 'automatic' ? t('settingsTab.values.automatic') : t('settingsTab.values.unavailable'));
      }
      case 'upstreamApi': {
        const api = resolveUpstreamApi(settings, upstreamTargetOf(model.providerDriver, providerSettings, model.modelId));
        return tUpstream(`option.${api}`);
      }
      case 'requestParams': {
        const always = settings.autoDropUnsupportedParams === false
          ? []
          : detectUnsupportedParams(model.providerDriver, model.modelId).params;
        const dropped = new Set([...always, ...toStringArray(settings.unsupportedParams)]);
        return dropped.size ? t('settingsTab.values.dropped', { count: dropped.size }) : faint(t('settingsTab.values.none'));
      }
      case 'semanticCache':
        return on(Boolean(model.semanticCache?.enabled));
      case 'guardrails':
        return guardrailCount
          ? t('settingsTab.values.guardrails', { count: guardrailCount })
          : faint(t('settingsTab.values.none'));
      case 'pii': {
        const policy = piiPolicyKeyOf(model.piiProtection);
        return policy ? <span className="ds-mono">{policy}</span> : faint(t('settingsTab.values.off'));
      }
      case 'routing': {
        const strategy = dynamicRoutingOf(settings)?.strategy;
        return strategy === 'rule-based' || strategy === 'model-based'
          ? t(`settingsTab.routing.strategy.${strategy}`)
          : String(strategy ?? '—');
      }
      default:
        return null;
    }
  };

  return (
    <div className="ds-card ds-card-pad-lg" data-testid="model-config-card">
      <div className="ds-h4" style={{ marginBottom: 2 }}>{t('config.title')}</div>
      <div className="ds-faint" style={{ fontSize: 12, marginBottom: 8 }}>{t('config.hint')}</div>
      {plan.map((section, index) => (
        <button
          key={section.id}
          type="button"
          onClick={() => onOpenSection(section.id)}
          data-testid={`model-config-row-${section.id}`}
          className="ds-row-between"
          style={{
            width: '100%',
            flexWrap: 'nowrap',
            gap: 10,
            padding: '8px 0',
            border: 0,
            borderTop: index ? '1px solid var(--ds-border-soft)' : 'none',
            background: 'transparent',
            color: 'inherit',
            font: 'inherit',
            fontSize: 12.5,
            textAlign: 'left',
            cursor: 'pointer',
          }}
        >
          <span className="ds-muted" style={{ flexShrink: 0 }}>{t(`settingsTab.sections.${section.id}.title`)}</span>
          <span
            className="ds-row ds-gap-xs"
            style={{ minWidth: 0, flexWrap: 'nowrap', justifyContent: 'flex-end', textAlign: 'right' }}
          >
            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {summary(section.id)}
            </span>
            <IconChevronRight size={13} stroke={1.7} style={{ flexShrink: 0, color: 'var(--ds-text-faint)' }} />
          </span>
        </button>
      ))}
    </div>
  );
}
