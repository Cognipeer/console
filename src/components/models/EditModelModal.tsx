'use client';

import {
  defaultUpstreamApi,
  explicitUpstreamApi,
  supportsUpstreamApiChoice,
  upstreamTargetOf,
} from '@/lib/services/models/upstreamApi';
import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { Badge, Button, Group, NumberInput, Select, Text } from '@mantine/core';
import ModelFormLayout from '@/components/models/ModelFormLayout';
import {
  FormField,
  FormRow,
  FormSection,
  SliderField,
  SummaryGroup,
  SummaryKV,
  ToggleList,
  ToggleRow,
} from '@/components/common/ui/FormShell';
import {
  CapabilitiesSection,
  GeneralSection,
  LimitsSection,
  PricingSection,
  ProviderSection,
  ReasoningSection,
  PromptCachingSection,
  RequestParamsSection,
  UpstreamApiSection,
} from '@/components/models/modelFormSections';
import UnitPriceFields, { unitPriceFieldsFor } from '@/components/models/modelFormSections/UnitPriceFields';
import { useForm } from '@mantine/form';
import { notifications } from '@mantine/notifications';
import { IconBrain, IconDeviceFloppy, IconShield } from '@tabler/icons-react';
import { useTranslations } from '@/lib/i18n';
import {
  NO_MODEL_OPTIONS,
  useGuardrailPickerRows,
  useModelOptions,
  useModelProviders,
  useModelRecord,
  useUpdateModel,
  useVectorIndexPickerRows,
  useVectorProviderPickerRows,
} from '@/lib/api/queries/models';
import { normalizePromptCaching } from '@/components/models/promptCachingForm';
import { useCatalogCachePrices } from '@/components/models/useCatalogCachePrices';
import { promptCachingSupport } from '@/lib/services/models/promptCaching';
import { reasoningFormFromSettings, reasoningSettingsPatch } from '@/components/models/reasoningForm';
import { useConfirmKeyChange } from '@/components/common/confirm/useConfirmKeyChange';
import { PROVIDER_DEFINITIONS } from '@/lib/services/models/providerCatalog';
import {
  blankMaxTokensPlaceholder,
  detectUnsupportedParams,
  formatRequestDefaults,
  limitWarnings,
  toStringArray,
  validateRequestDefaults,
} from '@/components/models/requestParams';
import {
  limitsFromCatalogFill,
  type ModelInputModality,
} from '@/lib/services/models/modelCapabilities';
import {
  inferredInputModalities,
  storedInputModalities,
} from '@/components/models/inputModalities';
import { modelFeatureKeysFor, storedModelFeatures } from '@/components/models/modelFeatures';
import ModelGuardrailModal from '@/components/models/ModelGuardrailModal';
import PiiProtectionField from '@/components/pii/PiiProtectionField';
import { piiPolicyKeyOf } from '@/components/pii/piiProtectionForm';
import {
  buildModelUpdate,
  changedFields,
  type ModelEditSection,
  type ModelFormValues,
  type ModelUpdateContext,
} from '@/components/models/modelUpdateBody';
import type { GuardrailBindingRow } from '@/components/guardrails/GuardrailBindingList';
import { modelIdSuggestionCategories } from '@/components/models/catalog/catalogPrefill';
import { useProviderModelCatalog } from '@/components/models/catalog/useProviderModelCatalog';
import type { ModelIdSuggestion } from '@/components/models/modelFormSections/ProviderSection';


interface ModelProviderOption {
  key: string;
  label: string;
  status: string;
  driver: string;
  /** An OpenAI-compatible provider's server type: whether reasoning Off / On can reach a self-hosted model. */
  serverType?: unknown;
  /** The provider's own settings (base URL, Azure api-version): the default Upstream API of a model depends on them. */
  settings?: unknown;
  /** What a call derives for the settings the provider leaves unset (the provider list's `derivedSettings`). */
  derivedSettings?: { settings?: Record<string, unknown>; source?: string; conflicts?: Record<string, unknown> };
  /** The driver's capability flags: what "Provider default" of a model feature is. */
  driverCapabilities?: Record<string, unknown>;
}

interface ModelPricing {
  currency?: string;
  inputTokenPer1M: number;
  outputTokenPer1M: number;
  cachedTokenPer1M?: number;
  cacheWriteTokenPer1M?: number;
  // Per-second / character / page / image prices: those of the model's category are edited here (`UnitPriceFields`),
  // the others sent back unchanged because a save replaces the whole pricing object.
  inputSecondPer1K?: number;
  outputSecondPer1K?: number;
  inputCharacterPer1M?: number;
  pagePer1K?: number;
  imagePer1K?: number;
  imageInputTokenPer1M?: number;
  imageOutputTokenPer1M?: number;
}

interface SemanticCacheConfig {
  enabled: boolean;
  vectorProviderKey: string;
  vectorIndexKey: string;
  embeddingModelKey: string;
  similarityThreshold: number;
  ttlSeconds: number;
  maxCacheSize?: number;
}

interface ModelDetailDto {
  _id: string;
  name: string;
  description?: string;
  key: string;
  provider?: string;
  providerKey: string;
  providerDriver?: string;
  category: 'llm' | 'embedding' | 'rerank' | 'stt' | 'tts' | 'ocr' | 'image' | 'moderation' | 'decision';
  modelId: string;
  isMultimodal?: boolean;
  supportsToolCalls?: boolean;
  capabilities?: {
    contextWindow?: number;
    maxOutputTokens?: number;
    supportsReasoning?: boolean;
    supportsStructuredOutputs?: boolean;
  };
  pricing: ModelPricing;
  settings: Record<string, unknown>;
  semanticCache?: SemanticCacheConfig;
  /**
   * Multi-guardrail binding. Its PRESENCE (not its length) is what says the
   * model is on the list rather than the two deprecated slots — an explicitly
   * empty array is an operator saying "bound to nothing", which the resolver
   * honours literally instead of falling back to the keys below.
   */
  guardrails?: GuardrailBindingRow[];
  /** @deprecated Read only to tell a legacy-bound model from an unbound one. */
  inputGuardrailKey?: string;
  /** @deprecated See `inputGuardrailKey`. */
  outputGuardrailKey?: string;
  /** Reversible PII protection: the PII policy every call to this model is tokenized with; absent / null = off. */
  piiProtection?: { policyKey: string } | null;
  metadata?: Record<string, unknown>;
}

/** `GET /api/guardrails`, narrowed to what naming an attached binding needs. */
interface GuardrailOption {
  key: string;
  name: string;
  type: 'preset' | 'custom';
  action: string;
  enabled?: boolean;
}

function slugify(value: string) {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

type FormValues = ModelFormValues;

interface VectorProviderOption {
  key: string;
  label: string;
}

interface VectorIndexOption {
  key: string;
  name: string;
}

interface EmbeddingModelOption {
  key: string;
  name: string;
}

interface EditModelModalProps {
  /** Model to edit; the overlay is closed when null. */
  modelId: string | null;
  opened: boolean;
  onClose: () => void;
  /** Called after a successful save (the caller refreshes its list / detail). */
  onSaved: () => void;
  /**
   * Edit only this section (the "Edit" of a section on the model page's Settings tab): the form shows that section
   * alone and the save sends only its fields. Absent = every section, and the save sends the whole form.
   */
  section?: ModelEditSection;
}

/** What a field path of the update body is called in the "Changes" list of a one-section edit. */
function changeValueText(value: unknown): string {
  if (value === undefined || value === null || value === '') return '—';
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

/**
 * Mounted only while open, so every opening reads the model and the lists it picks from afresh and starts from a
 * clean form.
 */
export default function EditModelModal(props: EditModelModalProps) {
  if (!props.opened || !props.modelId) return null;
  return <EditModelModalBody {...props} />;
}

function EditModelModalBody({ modelId: editModelId, opened, onClose, onSaved, section }: EditModelModalProps) {
  const t = useTranslations('modelEdit');
  const tSections = useTranslations('modelDetail.settingsTab.sections');
  /**
   * Whether a section is on screen: every one in the full form, only `section` in a one-section edit. Prompt caching
   * brings Pricing along: its cache prices, "Fill from catalog" and "Edit in Pricing" live there.
   */
  const shows = (id: ModelEditSection) =>
    !section || section === id || (section === 'promptCaching' && id === 'pricing');
  const tPii = useTranslations('piiProtection');
  const tWizard = useTranslations('modelWizard');
  const tNouns = useTranslations('common.confirm.nouns');
  const confirmKeyChange = useConfirmKeyChange();
  const [saving, setSaving] = useState(false);
  const updateModel = useUpdateModel();
  const modelQuery = useModelRecord<ModelDetailDto>(editModelId);
  const loading = modelQuery.isPending;
  // The editable copy: it starts from the record and follows a guardrail save made from this form.
  const [model, setModel] = useState<ModelDetailDto | null>(null);
  const providerRows = useModelProviders().data;
  const vectorProviderRows = useVectorProviderPickerRows<VectorProviderOption>(true).data;
  const embeddingModels: EmbeddingModelOption[] = useModelOptions('embedding').data ?? NO_MODEL_OPTIONS;
  const guardrailRows = useGuardrailPickerRows<GuardrailOption>(true).data;
  // Platform providers are not offered: the server refuses models and replicas on them.
  const modelProviders = useMemo<ModelProviderOption[]>(
    () =>
      (providerRows ?? [])
        .filter((p) => p.platform !== true)
        .map((p) => ({
          key: p.key,
          label: p.label || p.key,
          status: p.status || 'active',
          driver: p.driver || '',
          serverType: (p as { settings?: { serverType?: unknown } }).settings?.serverType,
          settings: (p as { settings?: unknown }).settings,
          derivedSettings: (p as { derivedSettings?: ModelProviderOption['derivedSettings'] }).derivedSettings,
          driverCapabilities: (p as { driverCapabilities?: Record<string, unknown> }).driverCapabilities,
        })),
    [providerRows],
  );
  const vectorProviders = useMemo<VectorProviderOption[]>(
    () => (vectorProviderRows ?? []).map((p) => ({ key: p.key, label: p.label })),
    [vectorProviderRows],
  );
  const guardrails = useMemo<GuardrailOption[]>(
    () =>
      (guardrailRows ?? []).map((g) => ({
        key: g.key,
        name: g.name,
        type: g.type,
        action: g.action,
        enabled: g.enabled,
      })),
    [guardrailRows],
  );
  const [guardrailModalOpen, setGuardrailModalOpen] = useState(false);
  // Held as text so a half-typed JSON object doesn't get thrown away on rerender.
  const [requestDefaultsText, setRequestDefaultsText] = useState('');
  // Dirty tracking: a snapshot of every editable value right after each load.
  const [loadVersion, setLoadVersion] = useState(0);
  const [baseline, setBaseline] = useState<string | null>(null);
  // What the model can be sent, when someone set it; null = detected from the model id.
  const [inputModalities, setInputModalities] = useState<ModelInputModality[] | null>(null);

  const form = useForm<FormValues>({
    initialValues: {
      name: '',
      description: '',
      key: '',
      providerKey: '',
      modelId: '',
      pricing: {
        currency: 'USD',
        inputTokenPer1M: 0,
        outputTokenPer1M: 0,
        cachedTokenPer1M: '',
        cacheWriteTokenPer1M: '',
      },
      settings: {},
      isMultimodal: false,
      supportsToolCalls: false,
      contextWindow: '',
      maxOutputTokens: '',
      supportsReasoning: false,
      supportsStructuredOutputs: false,
      features: {},
      semanticCacheEnabled: false,
      semanticCacheVectorProviderKey: '',
      semanticCacheVectorIndexKey: '',
      semanticCacheEmbeddingModelKey: '',
      semanticCacheSimilarityThreshold: 0.92,
      semanticCacheTtlSeconds: 3600,
      piiPolicyKey: '',
    },
    validate: {
      name: (value) => (!value ? tWizard('validation.name') : null),
      modelId: (value) => (!value ? tWizard('validation.modelId') : null),
    },
  });

  const snapshot = JSON.stringify([form.values, requestDefaultsText, inputModalities]);
  useEffect(() => {
    if (loadVersion > 0) setBaseline(snapshot);
    // The baseline is the state right after a load, not after every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadVersion]);
  const dirty = baseline !== null && baseline !== snapshot;

  const selectedProvider = useMemo(
    () =>
      modelProviders.find((candidate) => candidate.key === form.values.providerKey) ?? null,
    [form.values.providerKey, modelProviders],
  );

  // The catalog's cache prices for "Fill from catalog" in Prompt caching (only asked while caching is on offer).
  const catalogCachePrices = useCatalogCachePrices(
    form.values.modelId ?? '',
    model?.category === 'llm' &&
      promptCachingSupport(selectedProvider?.driver, form.values.modelId).support === 'explicit',
  );

  // The provider's model ids offered in the Model ID field. Listing them calls the provider, so it waits until
  // someone goes to the field instead of running on every opening of the form.
  const [modelIdSuggestionsWanted, setModelIdSuggestionsWanted] = useState(false);
  useEffect(() => {
    if (!opened) setModelIdSuggestionsWanted(false);
  }, [opened]);
  const modelCatalog = useProviderModelCatalog(form.values.providerKey || undefined, {
    enabled: opened && modelIdSuggestionsWanted,
  });
  // OCR in VLM mode and structured decision are served by a chat model, so the provider's chat models are offered.
  // The mode is not edited here: the stored one, or the one the create form stores by default.
  const storedMode = model?.category === 'ocr'
    ? ((model.settings?.ocr as { mode?: string } | undefined)?.mode ?? 'vlm')
    : model?.category === 'decision'
      ? ((model.settings?.decision as { mode?: string } | undefined)?.mode ?? 'structured')
      : undefined;
  const modelIdSuggestions = useMemo<ModelIdSuggestion[]>(() => {
    if (!model) return [];
    const categories = modelIdSuggestionCategories(model.category, storedMode);
    return (modelCatalog.data?.models ?? [])
      .filter((entry) => categories.includes(entry.category))
      .map((entry) => ({ value: entry.id, label: entry.name, added: Boolean(entry.registeredModelKeys?.length) }));
  }, [modelCatalog.data, model, storedMode]);

  // What the model id is known to accept — the boxes start from it until someone ticks one.
  const inferredModalities = useMemo(
    () => inferredInputModalities(model?.category ?? 'llm', form.values.modelId, Boolean(model?.isMultimodal)),
    [model?.category, model?.isMultimodal, form.values.modelId],
  );

  /**
   * Guardrail keys attached today, whichever generation the row is on.
   *
   * Only the KEYS: which hooks each one covers is a question with a right
   * answer (the guardrail's own declaration, the surface, whether streaming is
   * enabled) and it is answered in one place — `GuardrailBindingList`, inside
   * the editor below. A second, hand-rolled answer on this card is how a screen
   * ends up telling an operator a guardrail runs somewhere it does not.
   */
  const attachedGuardrailKeys = useMemo(() => {
    if (!model) return [];
    if (Array.isArray(model.guardrails)) {
      return model.guardrails.map((binding) => binding.key);
    }
    return [model.inputGuardrailKey, model.outputGuardrailKey].filter(
      (key, index, all): key is string =>
        Boolean(key) && all.indexOf(key) === index,
    );
  }, [model]);


  const providerDefinition = useMemo(
    () =>
      PROVIDER_DEFINITIONS.find(
        (candidate) => candidate.id === selectedProvider?.driver,
      ) ?? null,
    [selectedProvider?.driver],
  );

  // Same registry the gateway consults at call time, so the form shows exactly
  // what will be dropped rather than a description of it.
  const autoDropped = useMemo(
    () => (form.values.settings.autoDropUnsupportedParams === false
      ? { params: [] as string[], reason: undefined as string | undefined }
      : detectUnsupportedParams(selectedProvider?.driver, form.values.modelId)),
    [
      selectedProvider?.driver,
      form.values.modelId,
      form.values.settings.autoDropUnsupportedParams,
    ],
  );

  const vectorIndexRows = useVectorIndexPickerRows<VectorIndexOption>(form.values.semanticCacheVectorProviderKey).data;
  const vectorIndexes = useMemo<VectorIndexOption[]>(
    () => (vectorIndexRows ?? []).map((idx) => ({ key: idx.key, name: idx.name })),
    [vectorIndexRows],
  );

  // The form fills itself once, from the record read when it opened.
  const filledRef = useRef(false);
  useEffect(() => {
    const nextModel = modelQuery.data;
    if (!nextModel || filledRef.current) return;
    filledRef.current = true;
    setModel(nextModel);

    const settings = { ...nextModel.settings };
    setRequestDefaultsText(formatRequestDefaults(settings.requestDefaults));
    setInputModalities(storedInputModalities(nextModel.metadata, nextModel));

    const cache = nextModel.semanticCache;

    form.setValues({
      name: nextModel.name,
      description: nextModel.description,
      key: nextModel.key,
      providerKey: nextModel.providerKey || '',
      modelId: nextModel.modelId,
      pricing: {
        currency: nextModel.pricing.currency || 'USD',
        inputTokenPer1M: nextModel.pricing.inputTokenPer1M,
        outputTokenPer1M: nextModel.pricing.outputTokenPer1M,
        // A stored 0 means "not entered" (billed at the input price): show it blank.
        cachedTokenPer1M: nextModel.pricing.cachedTokenPer1M || '',
        cacheWriteTokenPer1M: nextModel.pricing.cacheWriteTokenPer1M || '',
        // The unit prices of the model's category, blank when not entered.
        ...Object.fromEntries(unitPriceFieldsFor(nextModel.category).map(({ key }) => [key, nextModel.pricing[key] || ''])),
      },
      settings,
      isMultimodal: Boolean(nextModel.isMultimodal),
      supportsToolCalls: Boolean(nextModel.supportsToolCalls),
      contextWindow: nextModel.capabilities?.contextWindow ?? '',
      maxOutputTokens: nextModel.capabilities?.maxOutputTokens ?? '',
      supportsReasoning: Boolean(nextModel.capabilities?.supportsReasoning),
      supportsStructuredOutputs: Boolean(
        nextModel.capabilities?.supportsStructuredOutputs,
      ),
      features: storedModelFeatures(nextModel.metadata),
      semanticCacheEnabled: Boolean(cache?.enabled),
      semanticCacheVectorProviderKey: cache?.vectorProviderKey || '',
      semanticCacheVectorIndexKey: cache?.vectorIndexKey || '',
      semanticCacheEmbeddingModelKey: cache?.embeddingModelKey || '',
      semanticCacheSimilarityThreshold: cache?.similarityThreshold ?? 0.92,
      semanticCacheTtlSeconds: cache?.ttlSeconds ?? 3600,
      piiPolicyKey: piiPolicyKeyOf(nextModel.piiProtection) ?? '',
    });
    setLoadVersion((v) => v + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelQuery.data]);

  useEffect(() => {
    if (!modelQuery.isError) return;
    console.error('Failed to load model', modelQuery.error);
    notifications.show({
      title: t('notifications.errorTitle'),
      message: t('notifications.errorMessage'),
      color: 'red',
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelQuery.isError]);

  /** What the update body is built from besides the form values (the record, and state kept outside the form). */
  const updateContext = (
    current: ModelDetailDto,
    text: string,
    modalities: ModelInputModality[] | null,
  ): ModelUpdateContext => ({
    category: current.category,
    storedPricing: current.pricing as unknown as Record<string, unknown>,
    storedPiiProtection: current.piiProtection,
    driver: selectedProvider?.driver,
    requestDefaultsText: text,
    inputModalities: modalities,
    inferredModalities,
  });

  const handleSubmit = async (values: FormValues) => {
    if (!model || saving) return;

    const validation = form.validate();
    if (validation.hasErrors) {
      return;
    }

    // The JSON editor lives outside the Mantine form, so it has to be checked
    // here. Without this, a typo fell through to `parseRequestDefaults` returning
    // undefined, which the payload below turns into `null` — i.e. a delete — and
    // the save reported success while wiping the stored defaults.
    const requestDefaultsError = shows('requestParams') ? validateRequestDefaults(requestDefaultsText) : null;
    if (requestDefaultsError) {
      notifications.show({
        color: 'red',
        message: `Extra request body: ${requestDefaultsError}`,
        title: 'Cannot save',
      });
      return;
    }
    if (
      shows('capabilities')
      && values.contextWindow !== ''
      && values.maxOutputTokens !== ''
      && values.maxOutputTokens > values.contextWindow
    ) {
      notifications.show({
        title: t('notifications.errorTitle'),
        message: tWizard('validation.maxOutputTokens'),
        color: 'red',
      });
      return;
    }

    // Agents, replica pools and routing bind models by key: warn before a rename breaks them.
    // Busy from the usage lookup on: the button shows progress and a second
    // click cannot queue a second rename dialog.
    setSaving(true);
    let proceed = !shows('general');
    if (!proceed) {
      try {
        proceed = await confirmKeyChange({
          type: 'model',
          id: String(model._id),
          noun: tNouns('model'),
          originalKey: model.key,
          nextKey: values.key,
        });
      } finally {
        if (!proceed) setSaving(false);
      }
    }
    if (!proceed) return;

    try {
      await updateModel.mutateAsync({
        id: String(model._id),
        // The whole form, or only the fields of the section being edited (see `buildModelUpdate`).
        body: buildModelUpdate(section ?? 'all', values, updateContext(model, requestDefaultsText, inputModalities)),
      });

      notifications.show({
        title: t('notifications.savedTitle'),
        message: t('notifications.savedMessage'),
        color: 'teal',
      });

      onSaved();
      onClose();
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : t('notifications.errorMessage');
      notifications.show({
        title: t('notifications.errorTitle'),
        message: errorMessage,
        color: 'red',
      });
    } finally {
      setSaving(false);
    }
  };

  // Nothing to show until the model is loaded; the overlay opens fully populated.
  if (!opened || loading || !model) return null;

  const isLlm = model.category === 'llm';
  const validIdentity = Boolean(form.values.name && form.values.modelId);
  // What a blank "Default max tokens" amounts to, and the limits that do not fit together (shown, never blocking).
  const blankMaxTokensText = blankMaxTokensPlaceholder({
    driver: selectedProvider?.driver,
    modelId: form.values.modelId,
    maxOutputTokens: form.values.maxOutputTokens,
  }, tWizard('fields.runtimeMaxTokens.modelDefaultSplit'), tWizard('fields.runtimeMaxTokens.providerDefault'));
  const limitNotes = limitWarnings({
    contextWindow: form.values.contextWindow,
    maxOutputTokens: form.values.maxOutputTokens,
    maxTokens: form.values.settings.maxTokens,
  }).map((warning) => tWizard(`limitWarnings.${warning}`));
  const sectionNumber = (() => {
    let n = 0;
    return () => ++n;
  })();
  const setPrice = (path: string) => (value: string | number) => form.setFieldValue(path, Number(value) || 0);
  // Optional prices: a cleared NumberInput ('') stays blank instead of becoming 0.
  const setOptionalPrice = (path: string) => (value: string | number) =>
    form.setFieldValue(path, value === '' || value === undefined || Number.isNaN(Number(value)) ? '' : Number(value));
  const patchSettings = (patch: Record<string, unknown>) =>
    form.setFieldValue('settings', { ...form.values.settings, ...patch });

  const sectionTitle = section ? tSections(`${section}.title`) : '';
  // A one-section edit lists what its save will change: the section's update built from the values loaded and from
  // the current ones, field by field.
  const changes = (() => {
    if (!section || !baseline) return [];
    try {
      const [loadedValues, loadedText, loadedModalities] = JSON.parse(baseline) as [
        FormValues,
        string,
        ModelInputModality[] | null,
      ];
      return changedFields(
        buildModelUpdate(section, loadedValues, updateContext(model, loadedText, loadedModalities)),
        buildModelUpdate(section, form.values, updateContext(model, requestDefaultsText, inputModalities)),
      );
    } catch {
      return [];
    }
  })();

  return (
    <>
      <ModelFormLayout
        open
        onClose={onClose}
        icon={<IconBrain size={16} />}
        title={section ? t('scoped.title', { section: sectionTitle, name: model.name }) : t('title', { name: model.name })}
        subtitle={section ? t('scoped.subtitle') : t('subtitle')}
        dirty={dirty}
        footerStatus={model.key}
        summary={section ? (
          <>
            <SummaryGroup title={t('scoped.model')}>
              <SummaryKV label="Name" value={model.name} />
              <SummaryKV label="Key" value={model.key} mono />
              <SummaryKV label="Provider" value={selectedProvider?.label ?? (model.providerKey || '—')} />
              <SummaryKV label="Model ID" value={model.modelId} mono />
            </SummaryGroup>
            <SummaryGroup title={t('scoped.changes')}>
              {changes.length === 0 ? (
                <Text size="xs" c="dimmed" data-testid="model-edit-no-changes">{t('scoped.noChanges')}</Text>
              ) : (
                changes.slice(0, 12).map((change) => (
                  <SummaryKV
                    key={change.path}
                    label={change.path}
                    mono
                    value={(
                      <span data-testid="model-edit-change">
                        <s className="ds-faint">{changeValueText(change.before)}</s> → {changeValueText(change.after)}
                      </span>
                    )}
                  />
                ))
              )}
              <Text size="xs" c="dimmed">{t('scoped.onlyThis')}</Text>
            </SummaryGroup>
          </>
        ) : (
          <>
            <SummaryGroup title="Model">
              <SummaryKV label="Name" value={form.values.name || '—'} />
              <SummaryKV label="Key" value={form.values.key || '—'} mono />
              <SummaryKV label="Category" value={model.category} />
              <SummaryKV label="Provider" value={selectedProvider?.label ?? (form.values.providerKey || '—')} />
              <SummaryKV label="Model ID" value={form.values.modelId || '—'} mono />
            </SummaryGroup>
            <SummaryGroup title="Pricing">
              <SummaryKV
                label="Input / 1M"
                value={`${form.values.pricing.inputTokenPer1M} ${form.values.pricing.currency || 'USD'}`}
                mono
              />
              <SummaryKV
                label="Output / 1M"
                value={`${form.values.pricing.outputTokenPer1M} ${form.values.pricing.currency || 'USD'}`}
                mono
              />
            </SummaryGroup>
            {isLlm ? (
              <SummaryGroup title="Attached">
                <SummaryKV label="Guardrails" value={String(attachedGuardrailKeys.length)} />
                <SummaryKV
                  label="Semantic cache"
                  value={form.values.semanticCacheEnabled ? 'on' : <span className="ds-faint">off</span>}
                />
                <SummaryKV
                  label={tPii('title')}
                  value={form.values.piiPolicyKey || <span className="ds-faint">off</span>}
                  mono={Boolean(form.values.piiPolicyKey)}
                />
              </SummaryGroup>
            ) : null}
          </>
        )}
        primaryAction={{
          label: section ? t('scoped.save', { section: sectionTitle }) : t('actions.save'),
          icon: <IconDeviceFloppy size={13} />,
          loading: saving,
          disabled: !dirty,
          onClick: () => void form.onSubmit(handleSubmit)(),
        }}
      >
        {shows('general') ? (
        <GeneralSection
          number={sectionNumber()}
          done={Boolean(form.values.name)}
          nameProps={{
            ...form.getInputProps('name'),
            onChange: (event: { currentTarget: { value: string } }) => {
              form.setFieldValue('name', event.currentTarget.value);
              if (!model.key || form.values.key === slugify(model.name)) {
                form.setFieldValue('key', slugify(event.currentTarget.value));
              }
            },
          }}
          keyProps={{
            value: form.values.key,
            onChange: (event: { currentTarget: { value: string } }) =>
              form.setFieldValue('key', slugify(event.currentTarget.value)),
          }}
          descriptionProps={form.getInputProps('description')}
          namePlaceholder={tWizard('fields.name.placeholder')}
          keyPlaceholder={tWizard('fields.key.placeholder')}
          descriptionPlaceholder={tWizard('fields.description.placeholder')}
        />
        ) : null}

        {shows('provider') ? (
        <ProviderSection
          number={sectionNumber()}
          done={Boolean(form.values.providerKey && form.values.modelId)}
          providers={modelProviders}
          providerKey={form.values.providerKey}
          onProviderChange={(key) => form.setFieldValue('providerKey', key)}
          modelIdProps={{
            ...form.getInputProps('modelId'),
            onFocus: () => {
              setModelIdSuggestionsWanted(true);
              form.getInputProps('modelId').onFocus?.();
            },
          }}
          modelIdPlaceholder={providerDefinition?.modelIdHint || tWizard('fields.modelId.placeholder')}
          modelIdSuggestions={modelIdSuggestions}
          modelIdLoading={modelCatalog.loading || modelCatalog.refreshing}
        />
        ) : null}

        {shows('capabilities') ? (
        <CapabilitiesSection
          number={sectionNumber()}
          toolCalls={{
            label: tWizard('fields.supportsToolCalls.label'),
            description: tWizard('fields.supportsToolCalls.description'),
            checked: form.values.supportsToolCalls,
            onChange: (v) => form.setFieldValue('supportsToolCalls', v),
          }}
          reasoning={{
            label: tWizard('fields.supportsReasoning.label'),
            description: tWizard('fields.supportsReasoning.description'),
            checked: form.values.supportsReasoning,
            onChange: (v) => form.setFieldValue('supportsReasoning', v),
          }}
          structuredOutputs={{
            label: tWizard('fields.supportsStructuredOutputs.label'),
            description: tWizard('fields.supportsStructuredOutputs.description'),
            checked: form.values.supportsStructuredOutputs,
            onChange: (v) => form.setFieldValue('supportsStructuredOutputs', v),
          }}
          modalities={{
            label: tWizard('fields.inputModalities.label'),
            hint: tWizard('fields.inputModalities.description'),
            value: inputModalities,
            inferred: inferredModalities,
            onChange: setInputModalities,
          }}
          features={{
            label: tWizard('fields.features.label'),
            hint: tWizard('fields.features.description'),
            keys: modelFeatureKeysFor(model.category),
            value: form.values.features ?? {},
            providerFlags: selectedProvider?.driverCapabilities,
            onChange: (next) => form.setFieldValue('features', next),
          }}
        />
        ) : null}

        {shows('pricing') ? (
        <PricingSection
          number={sectionNumber()}
          done={validIdentity}
          description="Per-million-token pricing for accounting and routing decisions."
          modelId={form.values.modelId}
          category={model.category}
          currencyProps={{
            value: form.values.pricing.currency,
            onChange: (event: { currentTarget: { value: string } }) =>
              form.setFieldValue('pricing.currency', event.currentTarget.value.toUpperCase().slice(0, 8)),
          }}
          inputProps={{ value: form.values.pricing.inputTokenPer1M, onChange: setPrice('pricing.inputTokenPer1M') }}
          outputProps={{ value: form.values.pricing.outputTokenPer1M, onChange: setPrice('pricing.outputTokenPer1M') }}
          cachedProps={{ value: form.values.pricing.cachedTokenPer1M, onChange: setOptionalPrice('pricing.cachedTokenPer1M') }}
          cacheWriteProps={{
            value: form.values.pricing.cacheWriteTokenPer1M,
            onChange: setOptionalPrice('pricing.cacheWriteTokenPer1M'),
          }}
          onApplyCatalog={(pricing, meta) => {
            form.setFieldValue('pricing.inputTokenPer1M', pricing.inputTokenPer1M);
            form.setFieldValue('pricing.outputTokenPer1M', pricing.outputTokenPer1M);
            // 0 = the catalog has no such price; keep the field blank.
            form.setFieldValue('pricing.cachedTokenPer1M', pricing.cachedTokenPer1M || '');
            form.setFieldValue('pricing.cacheWriteTokenPer1M', pricing.cacheWriteTokenPer1M || '');
            // The category's unit prices: what the catalog has, the others cleared (one unit is billed, not two).
            for (const { key } of unitPriceFieldsFor(model.category)) form.setFieldValue(`pricing.${key}`, pricing[key] ?? '');
            // Token limits of the entry fill the (chat model) limit fields only while they are empty, and only where
            // the save carries them: a one-section Pricing edit does not save limits.
            if (isLlm && shows('capabilities')) {
              const limits = limitsFromCatalogFill(form.values, meta);
              if (limits.contextWindow !== undefined) form.setFieldValue('contextWindow', limits.contextWindow);
              if (limits.maxOutputTokens !== undefined) form.setFieldValue('maxOutputTokens', limits.maxOutputTokens);
            }
          }}
        >
          <UnitPriceFields
            category={model.category}
            inputProps={(key) => ({ value: form.values.pricing[key] ?? '', onChange: setOptionalPrice(`pricing.${key}`) })}
          />
        </PricingSection>
        ) : null}

        {shows('capabilities') ? (
        <LimitsSection
          number={sectionNumber()}
          contextWindow={{
            label: tWizard('fields.contextWindow.label'),
            hint: tWizard('fields.contextWindow.description'),
            props: form.getInputProps('contextWindow'),
          }}
          maxOutputTokens={{
            label: tWizard('fields.maxOutputTokens.label'),
            hint: tWizard('fields.maxOutputTokens.description'),
            props: form.getInputProps('maxOutputTokens'),
          }}
          maxTokens={{
            label: tWizard('fields.runtimeMaxTokens.label'),
            hint: tWizard('fields.runtimeMaxTokens.description'),
            placeholder: blankMaxTokensText,
            props: form.getInputProps('settings.maxTokens'),
          }}
          warnings={limitNotes}
        />
        ) : null}

        {isLlm && shows('reasoning') ? (
          <ReasoningSection
            number={sectionNumber()}
            driver={selectedProvider?.driver}
            serverType={selectedProvider?.serverType}
            derivedSettings={selectedProvider?.derivedSettings}
            upstreamTarget={upstreamTargetOf(selectedProvider?.driver, selectedProvider?.settings, form.values.modelId)}
            modelId={form.values.modelId ?? undefined}
            settings={form.values.settings}
            focusOnMount={section === 'reasoning'}
            value={reasoningFormFromSettings(form.values.settings)}
            onChange={(patch) => {
              const next = { ...reasoningFormFromSettings(form.values.settings), ...patch };
              const { reasoning, returnReasoning } = reasoningSettingsPatch(next, undefined, form.values.settings);
              const settings = { ...form.values.settings };
              if (reasoning) settings.reasoning = reasoning; else delete settings.reasoning;
              if (returnReasoning === false) settings.returnReasoning = false; else delete settings.returnReasoning;
              form.setFieldValue('settings', settings);
            }}
          />
        ) : null}

        {isLlm && shows('promptCaching') ? (
          <PromptCachingSection
            number={sectionNumber()}
            driver={selectedProvider?.driver}
            modelId={form.values.modelId ?? undefined}
            value={normalizePromptCaching(form.values.settings.promptCaching, selectedProvider?.driver, form.values.modelId)}
            onChange={(next) => {
              const settings = { ...form.values.settings };
              if (next) settings.promptCaching = next; else delete settings.promptCaching;
              form.setFieldValue('settings', settings);
            }}
            pricing={{
              currency: form.values.pricing.currency,
              cached: form.values.pricing.cachedTokenPer1M,
              cacheWrite: form.values.pricing.cacheWriteTokenPer1M,
            }}
            focusOnMount={section === 'promptCaching'}
            catalogPrices={catalogCachePrices}
            onFillCatalog={(prices) => {
              if (prices.cachedTokenPer1M > 0 && !(Number(form.values.pricing.cachedTokenPer1M) > 0)) {
                form.setFieldValue('pricing.cachedTokenPer1M', prices.cachedTokenPer1M);
              }
              if (prices.cacheWriteTokenPer1M > 0 && !(Number(form.values.pricing.cacheWriteTokenPer1M) > 0)) {
                form.setFieldValue('pricing.cacheWriteTokenPer1M', prices.cacheWriteTokenPer1M);
              }
            }}
          />
        ) : null}

        {isLlm && shows('upstreamApi') && supportsUpstreamApiChoice(selectedProvider?.driver) ? (
          <UpstreamApiSection
            number={sectionNumber()}
            value={explicitUpstreamApi(form.values.settings) ?? 'default'}
            defaultApi={defaultUpstreamApi(
              upstreamTargetOf(selectedProvider?.driver, selectedProvider?.settings, form.values.modelId),
              form.values.settings,
            )}
            onChange={(next) => {
              const settings = { ...form.values.settings };
              // The provider's default applies unless a choice was made; only an explicit pick is stored.
              if (next === 'default') delete settings.upstreamApi; else settings.upstreamApi = next;
              form.setFieldValue('settings', settings);
            }}
          />
        ) : null}

        {isLlm && shows('requestParams') ? (
          <RequestParamsSection
            number={sectionNumber()}
            driver={selectedProvider?.driver}
            autoDropped={autoDropped}
            autoDrop={{
              checked: form.values.settings.autoDropUnsupportedParams !== false,
              onChange: (checked) => patchSettings({ autoDropUnsupportedParams: checked }),
            }}
            unsupportedProps={{
              value: toStringArray(form.values.settings.unsupportedParams),
              onChange: (value: string[]) => patchSettings({ unsupportedParams: value }),
            }}
            requestDefaultsProps={{
              value: requestDefaultsText,
              onChange: (value: string) => setRequestDefaultsText(value),
              error: validateRequestDefaults(requestDefaultsText),
            }}
            passthrough={{
              checked: Boolean(form.values.settings.allowUnknownPassthrough),
              onChange: (checked) => patchSettings({ allowUnknownPassthrough: checked }),
            }}
          />
        ) : null}

        {isLlm && shows('semanticCache') ? (
          <FormSection
            number={sectionNumber()}
            title={t('sections.semanticCache')}
            description={t('semanticCache.description')}
            done={form.values.semanticCacheEnabled}
          >
            <ToggleList>
              <ToggleRow
                label={t('semanticCache.enabled')}
                checked={form.values.semanticCacheEnabled}
                onChange={(v) => form.setFieldValue('semanticCacheEnabled', v)}
              />
            </ToggleList>
            {form.values.semanticCacheEnabled ? (
              <>
                <FormRow cols={2}>
                  <FormField label={t('semanticCache.vectorProviderKey')}>
                    {vectorProviders.length > 0 ? (
                      <Select
                        placeholder={t('semanticCache.vectorProviderKeyPlaceholder')}
                        data={vectorProviders.map((p) => ({ value: p.key, label: p.label }))}
                        value={form.values.semanticCacheVectorProviderKey}
                        onChange={(val) => {
                          form.setFieldValue('semanticCacheVectorProviderKey', val || '');
                          form.setFieldValue('semanticCacheVectorIndexKey', '');
                        }}
                      />
                    ) : (
                      <Text size="sm" c="dimmed">{t('semanticCache.noVectorProviders')}</Text>
                    )}
                  </FormField>
                  <FormField label={t('semanticCache.vectorIndexKey')}>
                    {!form.values.semanticCacheVectorProviderKey ? (
                      <Text size="sm" c="dimmed">—</Text>
                    ) : vectorIndexes.length > 0 ? (
                      <Select
                        placeholder={t('semanticCache.vectorIndexKeyPlaceholder')}
                        data={vectorIndexes.map((idx) => ({ value: idx.key, label: idx.name }))}
                        value={form.values.semanticCacheVectorIndexKey}
                        onChange={(val) => form.setFieldValue('semanticCacheVectorIndexKey', val || '')}
                      />
                    ) : (
                      <Text size="sm" c="dimmed">{t('semanticCache.noVectorIndexes')}</Text>
                    )}
                  </FormField>
                </FormRow>
                <FormRow cols={1}>
                  <FormField label={t('semanticCache.embeddingModelKey')}>
                    {embeddingModels.length > 0 ? (
                      <Select
                        placeholder={t('semanticCache.embeddingModelKeyPlaceholder')}
                        data={embeddingModels.map((m) => ({ value: m.key, label: m.name }))}
                        value={form.values.semanticCacheEmbeddingModelKey}
                        onChange={(val) => form.setFieldValue('semanticCacheEmbeddingModelKey', val || '')}
                      />
                    ) : (
                      <Text size="sm" c="dimmed">{t('semanticCache.noEmbeddingModels')}</Text>
                    )}
                  </FormField>
                </FormRow>
                <FormRow cols={2}>
                  <FormField
                    label={t('semanticCache.similarityThreshold')}
                    hint={t('semanticCache.similarityThresholdDescription')}
                  >
                    <SliderField
                      min={0.5}
                      max={1}
                      step={0.01}
                      value={form.values.semanticCacheSimilarityThreshold}
                      onChange={(val) => form.setFieldValue('semanticCacheSimilarityThreshold', val)}
                      formatValue={(v) => v.toFixed(2)}
                    />
                  </FormField>
                  <FormField label={t('semanticCache.ttlSeconds')} hint={t('semanticCache.ttlSecondsDescription')}>
                    <NumberInput
                      min={0}
                      value={form.values.semanticCacheTtlSeconds}
                      onChange={(val) => form.setFieldValue('semanticCacheTtlSeconds', Number(val) || 0)}
                    />
                  </FormField>
                </FormRow>
              </>
            ) : null}
          </FormSection>
        ) : null}

        {/*
          * Guardrails: the binding LIST is edited by `ModelGuardrailModal`, the
          * same overlay the models list opens, so there is one editor and one
          * place where per-hook warnings are worded. This section only says
          * what is attached and opens it.
          */}
        {/* Not in a one-section edit: the Settings tab opens the bindings overlay for that section directly. */}
        {isLlm && !section ? (
          <FormSection
            number={sectionNumber()}
            title="Guardrails"
            description="Safety checks on every request: the prompt before the model sees it, the answer before it reaches the caller, and while it streams."
            done={attachedGuardrailKeys.length > 0}
          >
            <Group justify="space-between" align="center" wrap="nowrap">
              <Text size="sm" c="dimmed">
                Each guardrail covers the hooks you tick. Bindings are saved by the overlay, separately from the rest of this form.
              </Text>
              <Button
                variant="light"
                size="xs"
                leftSection={<IconShield size={14} />}
                onClick={() => setGuardrailModalOpen(true)}
                style={{ flexShrink: 0 }}
              >
                {attachedGuardrailKeys.length > 0 ? 'Edit bindings' : 'Attach a guardrail'}
              </Button>
            </Group>
            {attachedGuardrailKeys.length === 0 ? (
              guardrails.length === 0 ? (
                <Text size="sm" c="dimmed">
                  No guardrails defined yet.{' '}
                  <Link href="/dashboard/guardrails" style={{ color: 'var(--mantine-color-teal-6)' }}>
                    Create one first.
                  </Link>
                </Text>
              ) : (
                <Text size="sm" c="dimmed">
                  No guardrails attached — every request to this model passes unchecked.
                </Text>
              )
            ) : (
              <Group gap="xs">
                {attachedGuardrailKeys.map((key) => {
                  const guardrail = guardrails.find((candidate) => candidate.key === key);
                  return (
                    <Badge
                      key={key}
                      variant="light"
                      // A bound key with no guardrail behind it stays visible and
                      // flagged: it was deleted or belongs to another project.
                      color={!guardrail ? 'red' : guardrail.enabled === false ? 'gray' : 'teal'}
                    >
                      {guardrail
                        ? `${guardrail.name}${guardrail.enabled === false ? ' · disabled' : ''}`
                        : `${key} · unknown key`}
                    </Badge>
                  );
                })}
              </Group>
            )}
          </FormSection>
        ) : null}

        {/*
          * PII protection: only WHICH policy is chosen here. What to look for (categories, engine, custom
          * patterns) is configured on the policy itself, under PII.
          */}
        {isLlm && shows('pii') ? (
          <FormSection
            number={sectionNumber()}
            title={tPii('title')}
            description={tPii('model.description')}
            done={Boolean(form.values.piiPolicyKey)}
          >
            <PiiProtectionField
              surface="model"
              value={form.values.piiPolicyKey || null}
              onChange={(next) => form.setFieldValue('piiPolicyKey', next ?? '')}
            />
          </FormSection>
        ) : null}
      </ModelFormLayout>

      {/* Mounted unconditionally so the overlay owns its own load (list-vs-legacy bindings). */}
      <ModelGuardrailModal
        opened={guardrailModalOpen}
        modelId={model._id}
        modelName={model.name}
        initialInputGuardrailKey={model.inputGuardrailKey}
        initialOutputGuardrailKey={model.outputGuardrailKey}
        onClose={() => setGuardrailModalOpen(false)}
        onSaved={(bindings) => {
          // Reflect the save locally: a reload would throw away unsaved fields.
          setModel((current) => (current ? { ...current, guardrails: bindings } : current));
        }}
      />
    </>
  );
}
