'use client';

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Alert, Button } from '@mantine/core';
import { IconArrowRight, IconInfoCircle, IconPencil, IconTrash } from '@tabler/icons-react';
import { useLocale, useTranslations } from '@/lib/i18n';
import ModelGuardrailModal from '@/components/models/ModelGuardrailModal';
import PromptCachingSummary from '@/components/models/PromptCachingSummary';
import ReasoningSummary from '@/components/models/ReasoningSummary';
import UpstreamApiSummary from '@/components/models/UpstreamApiSummary';
import { toStringArray } from '@/components/models/requestParams';
import { providerDefaultText } from '@/components/models/ModelFeaturesField';
import { modelFeatureKeysFor, modelFeatureMessageId, storedModelFeatures } from '@/components/models/modelFeatures';
import type { ModelCategory, ModelEditSection } from '@/components/models/modelUpdateBody';
import { piiPolicyKeyOf } from '@/components/pii/piiProtectionForm';
import {
  bindingRowsFromStored,
  effectiveHooks,
  type GuardrailBindingOption,
  type GuardrailBindingRow,
} from '@/components/guardrails/GuardrailBindingList';
// Safe from a client component: `hooks/binding` is pure and its only import is a `import type` of the narrow
// domain-types path, so nothing of the database barrel survives into the bundle.
import { resolveBindings } from '@/lib/services/guardrail/hooks/binding';
import { HOOK_IDS, type HookId } from '@/lib/services/guardrail/hooks/contract';
import { detectUnsupportedParams } from '@/lib/providers/unsupportedParams';
import { platformCreditsText, type PlatformModelCredits } from '@/lib/shared/platformCredits';
import {
  dynamicRoutingOf,
  formatTokenCount,
  formatUnitPrice,
  modelManagement,
  modelSettingsPlan,
  settingsSectionDomId,
  type ModelSettingsSectionId,
  type SettingsSectionPlan,
} from './modelSettingsPlan';

/** The fields of a model record (`GET /api/models/:id`) the Settings tab reads. */
export interface ModelSettingsRecord {
  _id: string;
  name: string;
  description?: string;
  key: string;
  category: ModelCategory;
  providerKey?: string;
  providerDriver?: string;
  modelId: string;
  /** Resolved by the API: an explicit choice, else what the model id is known for. */
  capabilities?: {
    contextWindow?: number;
    maxOutputTokens?: number;
    inputModalities?: string[];
    supportsReasoning?: boolean;
    supportsStructuredOutputs?: boolean;
    supportsToolCalls?: boolean;
  };
  supportsToolCalls?: boolean;
  pricing?: {
    currency?: string;
    inputTokenPer1M?: number;
    outputTokenPer1M?: number;
    cachedTokenPer1M?: number;
    cacheWriteTokenPer1M?: number;
    inputSecondPer1K?: number;
    outputSecondPer1K?: number;
    inputCharacterPer1M?: number;
    pagePer1K?: number;
    imagePer1K?: number;
    imageInputTokenPer1M?: number;
    imageOutputTokenPer1M?: number;
  };
  settings?: Record<string, unknown>;
  /** The stored record's metadata: its `capabilities.features` are where the model differs from its provider. */
  metadata?: Record<string, unknown>;
  semanticCache?: {
    enabled: boolean;
    vectorProviderKey?: string;
    vectorIndexKey?: string;
    embeddingModelKey?: string;
    similarityThreshold?: number;
    ttlSeconds?: number;
  };
  /** Multi-guardrail binding, authoritative when present (an empty array is "attached to nothing"). */
  guardrails?: GuardrailBindingRow[];
  /** @deprecated Read only as the fallback when `guardrails` is absent. */
  inputGuardrailKey?: string;
  /** @deprecated See `inputGuardrailKey`. */
  outputGuardrailKey?: string;
  piiProtection?: unknown;
  platform?: boolean;
  credits?: PlatformModelCredits;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * The guardrails this model runs, for either generation, as one list.
 *
 * A stored list is read through the binding control's own helpers, so a row with an ABSENT `hooks` resolves the way
 * the engine resolves it (wherever that guardrail declares an enabled policy). A model still on the two deprecated
 * slots is lifted through `resolveBindings`, the function the gateway calls, so a legacy-bound model shows as a
 * one-row list instead of an empty one (and its output slot shows `output.stream.delta` too: it is enforced there).
 */
export function guardrailBindingRows(
  model: Pick<ModelSettingsRecord, 'guardrails' | 'inputGuardrailKey' | 'outputGuardrailKey'>,
  byKey: Map<string, GuardrailBindingOption>,
): Array<{ key: string; hooks: HookId[] }> {
  if (Array.isArray(model.guardrails)) {
    return bindingRowsFromStored(model.guardrails).map((row) => ({
      key: row.key,
      hooks: effectiveHooks(row, byKey.get(row.key)),
    }));
  }

  const lifted = new Map<string, HookId[]>();
  for (const hook of HOOK_IDS) {
    for (const key of resolveBindings(model, hook)) {
      const hooks = lifted.get(key);
      if (hooks) hooks.push(hook);
      else lifted.set(key, [hook]);
    }
  }
  return [...lifted.entries()].map(([key, hooks]) => ({ key, hooks }));
}

export interface ModelSettingsTabProps {
  model: ModelSettingsRecord;
  providerLabel: string;
  /** The provider's own settings: the default Upstream API, and whether reasoning is forced off, depend on them. */
  providerSettings?: Record<string, unknown>;
  /** The provider driver's capability flags: what "Provider default" of a model feature is. */
  providerCapabilities?: Record<string, unknown>;
  /** Every guardrail of the project (enabled or not), to name and describe the bound ones. */
  guardrails: GuardrailBindingOption[];
  /** A section to scroll to when the tab opens (an Overview row was clicked). */
  focusSection?: ModelSettingsSectionId | null;
  onFocusHandled?: () => void;
  /** Opens the model edit form on that section alone. */
  onEditSection: (section: ModelEditSection) => void;
  /** Opens the Dynamic LLM editor. */
  onEditDynamic: () => void;
  /** Shows the Routing tab (a Dynamic LLM's rules and decisions). */
  onOpenRouting?: () => void;
  onDelete: () => void;
  deleting: boolean;
  onGuardrailsSaved: () => void;
}

function Row({ label, children, mono }: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <div className="ds-row-between" style={{ fontSize: 12.5, padding: '7px 0', gap: 12, alignItems: 'flex-start' }}>
      <span className="ds-muted" style={{ flexShrink: 0 }}>{label}</span>
      <span className={mono ? 'ds-mono' : undefined} style={{ minWidth: 0, textAlign: 'right', overflowWrap: 'anywhere' }}>
        {children}
      </span>
    </div>
  );
}

export default function ModelSettingsTab({
  model,
  providerLabel,
  providerSettings,
  providerCapabilities,
  guardrails,
  focusSection,
  onFocusHandled,
  onEditSection,
  onEditDynamic,
  onOpenRouting,
  onDelete,
  deleting,
  onGuardrailsSaved,
}: ModelSettingsTabProps) {
  const t = useTranslations('modelDetail.settingsTab');
  const tCatalog = useTranslations('modelCatalog');
  const tFeatures = useTranslations('modelWizard.fields.features');
  const locale = useLocale();
  const [guardrailModalOpen, setGuardrailModalOpen] = useState(false);

  const management = modelManagement(model);
  const plan = useMemo(() => modelSettingsPlan(model), [model]);
  const settings = useMemo(() => model.settings ?? {}, [model.settings]);
  const isLlm = model.category === 'llm';

  const guardrailsByKey = useMemo(() => {
    const map = new Map<string, GuardrailBindingOption>();
    for (const guardrail of guardrails) map.set(guardrail.key, guardrail);
    return map;
  }, [guardrails]);
  const bindingRows = useMemo(() => guardrailBindingRows(model, guardrailsByKey), [model, guardrailsByKey]);

  // An Overview row opens this tab at its section.
  useEffect(() => {
    if (!focusSection) return;
    const target = document.getElementById(settingsSectionDomId(focusSection));
    if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    onFocusHandled?.();
  }, [focusSection, onFocusHandled]);

  const notSet = <span className="ds-faint">{t('values.notSet')}</span>;
  const yesNo = (value: boolean | undefined) => (value ? t('values.yes') : t('values.no'));
  const date = (iso?: string) => (iso ? new Date(iso).toLocaleString(locale) : '—');
  const currency = model.pricing?.currency || 'USD';

  const sectionBody = (id: ModelSettingsSectionId): ReactNode => {
    switch (id) {
      case 'general':
        return (
          <>
            <Row label={t('fields.name')}>{model.name}</Row>
            <Row label={t('fields.key')} mono>{model.key}</Row>
            <Row label={t('fields.description')}>{model.description || notSet}</Row>
            <Row label={t('fields.category')}>
              <span className="ds-badge">{management === 'dynamic' ? 'dynamic' : model.category}</span>
            </Row>
            <Row label={t('fields.created')}>{date(model.createdAt)}</Row>
            <Row label={t('fields.updated')}>{date(model.updatedAt)}</Row>
          </>
        );
      case 'provider':
        return (
          <>
            <Row label={t('fields.provider')}>{providerLabel || notSet}</Row>
            <Row label={t('fields.modelId')} mono>{model.modelId}</Row>
          </>
        );
      case 'capabilities': {
        const caps = model.capabilities ?? {};
        const features = storedModelFeatures(model.metadata);
        const maxTokens = typeof settings.maxTokens === 'number' ? settings.maxTokens : undefined;
        return (
          <>
            <Row label={t('fields.contextWindow')}>{formatTokenCount(caps.contextWindow) ?? notSet}</Row>
            <Row label={t('fields.maxOutputTokens')}>{formatTokenCount(caps.maxOutputTokens) ?? notSet}</Row>
            {isLlm ? (
              <Row label={t('fields.defaultMaxTokens')}>
                {maxTokens ? maxTokens.toLocaleString(locale) : <span className="ds-faint">{t('values.providerDefault')}</span>}
              </Row>
            ) : null}
            <Row label={t('fields.inputTypes')}>
              {caps.inputModalities?.length ? caps.inputModalities.join(', ') : notSet}
            </Row>
            {isLlm ? (
              <>
                <Row label={t('fields.toolCalls')}>{yesNo(caps.supportsToolCalls ?? model.supportsToolCalls)}</Row>
                <Row label={t('fields.supportsReasoning')}>{yesNo(caps.supportsReasoning)}</Row>
                <Row label={t('fields.structuredOutputs')}>{yesNo(caps.supportsStructuredOutputs)}</Row>
              </>
            ) : null}
            {modelFeatureKeysFor(model.category).map((key) => {
              const own = features[key];
              return (
                <Row key={key} label={tFeatures(`keys.${modelFeatureMessageId(key)}.label`)}>
                  {typeof own === 'boolean' ? yesNo(own)
                    : <span className="ds-faint">{providerDefaultText(tFeatures, providerCapabilities?.[key])}</span>}
                </Row>
              );
            })}
          </>
        );
      }
      case 'pricing': {
        if (model.platform === true) {
          return <Row label={t('fields.credits')} mono>{platformCreditsText(model.credits, tCatalog) ?? '—'}</Row>;
        }
        const pricing = model.pricing ?? {};
        const price = (value: number | undefined, unit?: string) => formatUnitPrice(value, currency, unit) ?? notSet;
        const cachePrice = (value: number | undefined) => (value && value > 0
          ? formatUnitPrice(value, currency)
          : <span className="ds-faint">{t('values.inputRate')}</span>);
        // The per-unit prices of speech, OCR and image models: shown where one is set.
        const units: Array<[string, number | undefined, string]> = [
          [t('fields.inputSecond'), pricing.inputSecondPer1K, '1K s'],
          [t('fields.outputSecond'), pricing.outputSecondPer1K, '1K s'],
          [t('fields.inputCharacter'), pricing.inputCharacterPer1M, '1M'],
          [t('fields.page'), pricing.pagePer1K, '1K'],
          [t('fields.image'), pricing.imagePer1K, '1K'],
          [t('fields.imageInputToken'), pricing.imageInputTokenPer1M, '1M'],
          [t('fields.imageOutputToken'), pricing.imageOutputTokenPer1M, '1M'],
        ];
        return (
          <>
            <Row label={t('fields.inputPrice')} mono>{price(pricing.inputTokenPer1M)}</Row>
            <Row label={t('fields.outputPrice')} mono>{price(pricing.outputTokenPer1M)}</Row>
            {isLlm ? (
              <>
                <Row label={t('fields.cacheRead')} mono>{cachePrice(pricing.cachedTokenPer1M)}</Row>
                <Row label={t('fields.cacheWrite')} mono>{cachePrice(pricing.cacheWriteTokenPer1M)}</Row>
              </>
            ) : null}
            {units
              .filter(([, value]) => typeof value === 'number')
              .map(([label, value, unit]) => (
                <Row key={label} label={label} mono>{price(value, unit)}</Row>
              ))}
          </>
        );
      }
      case 'reasoning':
        return (
          <ReasoningSummary
            settings={settings}
            driver={model.providerDriver}
            modelId={model.modelId}
            providerSettings={providerSettings}
          />
        );
      case 'promptCaching':
        return <PromptCachingSummary settings={settings} driver={model.providerDriver} modelId={model.modelId} />;
      case 'upstreamApi':
        return (
          <UpstreamApiSummary
            settings={settings}
            driver={model.providerDriver}
            providerSettings={providerSettings}
            modelId={model.modelId}
          />
        );
      case 'requestParams': {
        const autoDrop = settings.autoDropUnsupportedParams !== false;
        const dropped = toStringArray(settings.unsupportedParams);
        const always = autoDrop ? detectUnsupportedParams(model.providerDriver, model.modelId).params : [];
        const defaults = settings.requestDefaults;
        const defaultKeys = defaults && typeof defaults === 'object' && !Array.isArray(defaults)
          ? Object.keys(defaults as Record<string, unknown>)
          : [];
        const list = (params: string[]) => (params.length
          ? <span className="ds-mono">{params.join(', ')}</span>
          : <span className="ds-faint">{t('values.none')}</span>);
        return (
          <>
            <Row label={t('fields.autoDrop')}>{autoDrop ? t('values.on') : t('values.off')}</Row>
            {autoDrop ? <Row label={t('fields.alwaysDropped')}>{list(always)}</Row> : null}
            <Row label={t('fields.dropped')}>{list(dropped)}</Row>
            <Row label={t('fields.extraBody')}>
              {defaultKeys.length
                ? <span className="ds-mono" title={defaultKeys.join(', ')}>{t('values.keys', { count: defaultKeys.length })}</span>
                : <span className="ds-faint">{t('values.none')}</span>}
            </Row>
            <Row label={t('fields.passthrough')}>{settings.allowUnknownPassthrough ? t('values.on') : t('values.off')}</Row>
          </>
        );
      }
      case 'semanticCache': {
        const cache = model.semanticCache;
        if (!cache?.enabled) return <Row label={t('fields.cache')}>{t('values.off')}</Row>;
        return (
          <>
            <Row label={t('fields.cache')}>{t('values.on')}</Row>
            <Row label={t('fields.vectorProvider')} mono>{cache.vectorProviderKey || '—'}</Row>
            <Row label={t('fields.vectorIndex')} mono>{cache.vectorIndexKey || '—'}</Row>
            <Row label={t('fields.embeddingModel')} mono>{cache.embeddingModelKey || '—'}</Row>
            <Row label={t('fields.threshold')} mono>
              {typeof cache.similarityThreshold === 'number' ? cache.similarityThreshold.toFixed(2) : '—'}
            </Row>
            <Row label={t('fields.ttl')} mono>
              {typeof cache.ttlSeconds === 'number' ? t('values.seconds', { count: cache.ttlSeconds }) : '—'}
            </Row>
          </>
        );
      }
      case 'guardrails':
        return (
          <div data-testid="model-settings-guardrail-rows">
            {bindingRows.length === 0 ? (
              <span className="ds-faint" style={{ fontSize: 12.5 }}>{t('guardrails.none')}</span>
            ) : null}
            {bindingRows.map((row) => {
              const guardrail = guardrailsByKey.get(row.key);
              return (
                <div
                  key={row.key}
                  className="ds-row-between"
                  style={{ fontSize: 12.5, alignItems: 'flex-start', gap: 12, padding: '7px 0' }}
                >
                  <span className="ds-row ds-gap-xs" style={{ flexWrap: 'wrap' }}>
                    <span>{guardrail?.name ?? row.key}</span>
                    {guardrail ? (
                      <>
                        {guardrail.action ? (
                          <span
                            className={`ds-badge ${guardrail.action === 'block' ? 'ds-badge-err' : guardrail.action === 'warn' ? 'ds-badge-warn' : 'ds-badge-info'}`}
                          >
                            {guardrail.action}
                          </span>
                        ) : null}
                        {guardrail.enabled === false ? (
                          <span className="ds-badge ds-badge-warn">{t('guardrails.disabled')}</span>
                        ) : null}
                      </>
                    ) : (
                      // Kept visible: a key with no guardrail behind it was deleted or belongs to another project,
                      // and hiding it loses a binding nobody removed.
                      <span className="ds-badge ds-badge-warn">{t('guardrails.missing')}</span>
                    )}
                  </span>
                  {/* The hook ids verbatim: the exact values of the `guardrails` payload and of the editor. A tool hook
                      is flagged, not explained: the editor words that rule once. */}
                  <span className="ds-row ds-gap-xs" style={{ flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                    {row.hooks.length === 0 ? (
                      <span className="ds-faint">{t('guardrails.runsNowhere')}</span>
                    ) : (
                      row.hooks.map((hook) => (
                        <span
                          key={hook}
                          className={`ds-badge ds-mono${hook.startsWith('tool.') ? ' ds-badge-warn' : ''}`}
                          title={hook.startsWith('tool.') ? t('guardrails.toolHookTitle') : undefined}
                        >
                          {hook}
                        </span>
                      ))
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        );
      case 'pii': {
        const policy = piiPolicyKeyOf(model.piiProtection);
        return (
          <Row label={t('fields.policy')}>
            {policy ? <span className="ds-mono">{policy}</span> : <span className="ds-faint">{t('values.off')}</span>}
          </Row>
        );
      }
      case 'routing': {
        const routing = dynamicRoutingOf(settings) as {
          strategy?: string;
          defaultModelKey?: string;
          fallbackModelKey?: string;
          rules?: unknown[];
          mode?: string;
        } | null;
        if (!routing) return null;
        const strategy = routing.strategy === 'rule-based' || routing.strategy === 'model-based'
          ? t(`routing.strategy.${routing.strategy}`)
          : routing.strategy;
        return (
          <>
            <Row label={t('fields.strategy')}>{strategy}</Row>
            <Row label={t('fields.defaultModel')} mono>{routing.defaultModelKey || '—'}</Row>
            <Row label={t('fields.fallbackModel')} mono>{routing.fallbackModelKey || notSet}</Row>
            {routing.strategy === 'rule-based' ? (
              <Row label={t('fields.rules')}>{(routing.rules?.length ?? 0).toLocaleString(locale)}</Row>
            ) : null}
            <Row label={t('fields.mode')}>{routing.mode === 'shadow' ? 'shadow' : 'enforce'}</Row>
            {onOpenRouting ? (
              <div className="ds-row-between" style={{ fontSize: 12.5, paddingTop: 8, gap: 12, flexWrap: 'wrap' }}>
                <span className="ds-muted">{t('routing.details')}</span>
                <Button
                  variant="subtle"
                  size="xs"
                  rightSection={<IconArrowRight size={12} stroke={1.7} />}
                  onClick={onOpenRouting}
                  data-testid="model-settings-open-routing"
                >
                  {t('routing.openTab')}
                </Button>
              </div>
            ) : null}
          </>
        );
      }
      case 'danger': {
        const platform = model.platform === true;
        return (
          <div className="ds-row-between" style={{ gap: 12, flexWrap: 'wrap' }}>
            <div>
              <div style={{ fontSize: 13, fontWeight: 500 }}>
                {platform ? t('danger.removeTitle') : t('danger.deleteTitle')}
              </div>
              <div className="ds-muted" style={{ fontSize: 12 }}>
                {platform ? t('danger.removeHint') : t('danger.deleteHint')}
              </div>
            </div>
            <Button
              variant="default"
              color="red"
              size="sm"
              loading={deleting}
              onClick={onDelete}
              leftSection={<IconTrash size={13} stroke={1.7} />}
              style={{ color: 'var(--ds-err)' }}
              data-testid="model-settings-delete"
            >
              {platform ? t('danger.remove') : t('danger.delete')}
            </Button>
          </div>
        );
      }
      default:
        return null;
    }
  };

  const editAction = (section: SettingsSectionPlan): (() => void) | undefined => {
    switch (section.edit) {
      case 'section':
        return () => onEditSection(section.id as ModelEditSection);
      case 'dynamic':
        return onEditDynamic;
      case 'guardrails':
        return () => setGuardrailModalOpen(true);
      default:
        return undefined;
    }
  };

  const scrollTo = (id: ModelSettingsSectionId) => {
    const target = document.getElementById(settingsSectionDomId(id));
    if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <div
      style={{ display: 'grid', gridTemplateColumns: '200px minmax(0, 1fr)', gap: 16, alignItems: 'start' }}
      className="ds-detail-grid"
      data-testid="model-settings-tab"
    >
      <nav aria-label={t('nav')} className="ds-card ds-settings-nav" style={{ padding: 8 }}>
        <div className="ds-eyebrow" style={{ padding: '6px 8px' }}>{t('nav')}</div>
        {plan.map((section) => (
          <button
            key={section.id}
            type="button"
            onClick={() => scrollTo(section.id)}
            data-testid={`model-settings-nav-${section.id}`}
            style={{
              display: 'block',
              width: '100%',
              textAlign: 'left',
              padding: '6px 8px',
              border: 0,
              borderRadius: 6,
              background: 'transparent',
              color: section.id === 'danger' ? 'var(--ds-err)' : 'var(--ds-text)',
              fontSize: 12.5,
              cursor: 'pointer',
            }}
          >
            {t(`sections.${section.id}.title`)}
          </button>
        ))}
      </nav>

      <div className="ds-col ds-gap-md">
        {management === 'platform' ? (
          <Alert
            variant="light"
            color="blue"
            icon={<IconInfoCircle size={16} />}
            title={t('platformTitle')}
            data-testid="model-settings-platform-notice"
          >
            {t('platformMessage')}
          </Alert>
        ) : null}

        {plan.map((section) => {
          const onEdit = editAction(section);
          const danger = section.id === 'danger';
          return (
            <section
              key={section.id}
              id={settingsSectionDomId(section.id)}
              className="ds-card ds-card-pad-lg"
              data-testid={`model-settings-section-${section.id}`}
              style={{ scrollMarginTop: 16, ...(danger ? { borderColor: 'rgba(201, 59, 59, 0.2)' } : {}) }}
            >
              <div className="ds-row-between" style={{ marginBottom: 4, gap: 12 }}>
                <h3 className="ds-h3" style={{ margin: 0, ...(danger ? { color: 'var(--ds-err)' } : {}) }}>
                  {t(`sections.${section.id}.title`)}
                </h3>
                {onEdit ? (
                  <Button
                    variant="subtle"
                    size="xs"
                    leftSection={<IconPencil size={12} stroke={1.7} />}
                    onClick={onEdit}
                    data-testid={`model-settings-edit-${section.id}`}
                    aria-label={`${t('edit')} ${t(`sections.${section.id}.title`)}`}
                    style={{ paddingInline: 8 }}
                  >
                    {t('edit')}
                  </Button>
                ) : null}
              </div>
              <div className="ds-muted" style={{ fontSize: 12.5, marginBottom: 10 }}>
                {t(`sections.${section.id}.description`)}
              </div>
              <div style={danger ? { paddingTop: 12, borderTop: '1px solid var(--ds-border-soft)' } : undefined}>
                {sectionBody(section.id)}
              </div>
            </section>
          );
        })}
      </div>

      {/* The one editor of guardrail bindings: a full-screen FormShell hosting the shared binding list (the same
          overlay the models list opens), so the `guardrails` column has one writer. Rendered through a portal. */}
      {plan.some((section) => section.edit === 'guardrails') ? (
        <ModelGuardrailModal
          opened={guardrailModalOpen}
          modelId={model._id}
          modelName={model.name}
          initialInputGuardrailKey={model.inputGuardrailKey}
          initialOutputGuardrailKey={model.outputGuardrailKey}
          onClose={() => setGuardrailModalOpen(false)}
          onSaved={() => onGuardrailsSaved()}
        />
      ) : null}
    </div>
  );
}
