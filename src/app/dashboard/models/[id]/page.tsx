'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import {
  ActionIcon,
  Button,
  Center,
  Code,
  CopyButton,
  Group,
  Loader,
  Menu,
  SegmentedControl,
  Stack,
  Text,
} from '@mantine/core';
import { AreaChart } from '@mantine/charts';
import { useDisclosure } from '@mantine/hooks';
import { notifications } from '@mantine/notifications';
import {
  IconArrowLeft,
  IconArrowRight,
  IconArrowsSplit,
  IconBook,
  IconBrain,
  IconMicrophone,
  IconScan,
  IconSpeakerphone,
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconClipboard,
  IconCopy,
  IconCpu,
  IconDots,
  IconLayoutDashboard,
  IconPencil,
  IconPlayerPlay,
  IconRefresh,
  IconSettings,
  IconStack2,
  IconTimeline,
  IconTrash,
} from '@tabler/icons-react';
import { useLocale, useTranslations } from '@/lib/i18n';
import { useConfirm, useDeleteResource, ResourceUsageSection } from '@/components/common/confirm';
import { useDocsDrawer } from '@/components/docs/DocsDrawerContext';
import ModelPlayground from '@/components/playground/ModelPlayground';
import SttPlayground from '@/components/playground/SttPlayground';
import TtsPlayground from '@/components/playground/TtsPlayground';
import OcrPlayground from '@/components/playground/OcrPlayground';
import ImagePlayground from '@/components/playground/ImagePlayground';
import EmbeddingPlayground from '@/components/playground/EmbeddingPlayground';
import DecisionPlayground from '@/components/playground/DecisionPlayground';
import { deciderLatencyShare, describeDeciderAnswer } from '@/components/models/detail/routingDecider';
import ReplicaPoolPanel from '@/components/models/ReplicaPoolPanel';
import { withoutPlatformProviders } from '@/components/models/catalog/platformProviders';
import RoutingAnalyticsPanel from '@/components/models/RoutingAnalyticsPanel';
import PageContainer from '@/components/common/ui/PageContainer';
import TabsBar from '@/components/common/ui/TabsBar';
import StatusBadge from '@/components/common/ui/StatusBadge';
import { type PropertyRow } from '@/components/common/ui/PropertiesPanel';
import FunctionsList from '@/components/common/ui/FunctionsList';
import TokenStats from '@/components/common/ui/TokenStats';
import LlmRequestDetailModal, {
  type LlmRequestDetailData,
  type LlmRequestItem,
} from '@/components/common/llm/LlmRequestDetail';
import { useDashboardDateFilterState } from '@/components/layout/DashboardDateFilter';
import Spark from '@/components/common/ui/Spark';
import Toolbar from '@/components/common/ui/Toolbar';
import RefreshIndicator from '@/components/common/ui/RefreshIndicator';
import { useNavigationFeedback } from '@/components/common/navigation/useNavigationFeedback';
import { ModelDetailSkeleton } from '@/components/models/ModelSkeletons';
import {
  buildDashboardDateSearchParams,
  defaultDashboardDateFilter,
} from '@/lib/utils/dashboardDateFilter';
import { calcCacheHitRate, formatPercent } from '@/lib/utils/tracingUtils';
import { isAbnormalFinishReason } from '@/lib/shared/finishReason';
import type { PlatformModelCredits } from '@/lib/shared/platformCredits';
import EditModelModal from '@/components/models/EditModelModal';
import CreateDynamicModelModal, { type CandidateModel } from '@/components/models/CreateDynamicModelModal';
import type { GuardrailBindingOption, GuardrailBindingRow } from '@/components/guardrails/GuardrailBindingList';
import type { ModelEditSection } from '@/components/models/modelUpdateBody';
import ModelSettingsTab from '@/components/models/detail/ModelSettingsTab';
import { ModelConfigCard, ModelSpecStrip } from '@/components/models/detail/ModelOverviewSummary';
import {
  chartBucketLabel,
  initialDetailTab,
  modelEndpointPath,
  modelManagement,
  type ModelDetailTab,
  type ModelSettingsSectionId,
} from '@/components/models/detail/modelSettingsPlan';
import type { IDynamicRoutingConfig, IDynamicRoutingTarget } from '@/lib/database';
import { modelTakesImages } from '@/components/models/inputModalities';
import type { ServedInfo } from '@/enterprise/device-models';
import {
  PERSONAL_DEVICE_MODELS_HREF,
  DeviceManagedNotice,
  ServedAttempts,
  ServedCell,
  isDeviceManaged,
  matchesServedFilter,
  servedText,
  type ServedFilter,
} from '@/components/models/deviceServed';

interface ModelPricing {
  currency?: string;
  inputTokenPer1M: number;
  outputTokenPer1M: number;
  cachedTokenPer1M?: number;
  cacheWriteTokenPer1M?: number;
  inputSecondPer1K?: number;
  outputSecondPer1K?: number;
  inputCharacterPer1M?: number;
  pagePer1K?: number;
  imagePer1K?: number;
  imageInputTokenPer1M?: number;
  imageOutputTokenPer1M?: number;
}

interface SemanticCacheConfigDto {
  enabled: boolean;
  vectorProviderKey: string;
  vectorIndexKey: string;
  embeddingModelKey: string;
  similarityThreshold: number;
  ttlSeconds: number;
}

interface ModelDetailDto {
  _id: string;
  name: string;
  description?: string;
  key: string;
  provider?: string;
  providerKey?: string;
  providerDriver?: string;
  category: 'llm' | 'embedding' | 'rerank' | 'stt' | 'tts' | 'ocr' | 'image' | 'moderation' | 'decision';
  modelId: string;
  isMultimodal?: boolean;
  /** What the model resolves to (an explicit choice, else detected from its id or the catalog). */
  capabilities?: {
    contextWindow?: number;
    maxOutputTokens?: number;
    inputModalities?: string[];
    supportsReasoning?: boolean;
    supportsStructuredOutputs?: boolean;
    supportsToolCalls?: boolean;
  };
  supportsToolCalls?: boolean;
  pricing: ModelPricing;
  settings: Record<string, unknown>;
  semanticCache?: SemanticCacheConfigDto;
  /**
   * Multi-guardrail binding, authoritative when present — the two keys below
   * are then ignored rather than merged. An empty array is a real state
   * ("attached to nothing") and must not be confused with an absent one.
   */
  replicas?: Array<{
    providerKey: string;
    modelId: string;
    weight?: number;
    enabled?: boolean;
    label?: string;
  }>;
  guardrails?: GuardrailBindingRow[];
  /** @deprecated Read only as the fallback when `guardrails` is absent. */
  inputGuardrailKey?: string;
  /** @deprecated See `inputGuardrailKey`. */
  outputGuardrailKey?: string;
  /** The PII protection policy (`{ policyKey }`), when one protects the model. */
  piiProtection?: unknown;
  metadata?: Record<string, unknown>;
  platform?: boolean;
  /** A platform model's credit price (the API reads it from the record); it has no USD pricing. */
  credits?: PlatformModelCredits;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * A guardrail row from `GET /api/guardrails`.
 *
 * The binding control's own type, not a local narrowing of it: it carries the
 * `hooks` config, which is what decides where an attached guardrail actually
 * runs, and a second declaration is how this page and the editor end up with
 * two opinions about the same row.
 */
type GuardrailLite = GuardrailBindingOption;

interface CostSummary {
  currency: string;
  inputCost?: number;
  outputCost?: number;
  cachedCost?: number;
  cacheWriteCost?: number;
  totalCost?: number;
}

interface UsageTimeseriesEntry {
  period: string;
  callCount: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
  totalCost?: number;
  cacheHits?: number;
}

interface UsageAggregateDto {
  modelKey: string;
  totalCalls: number;
  successCalls: number;
  errorCalls: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCachedInputTokens: number;
  totalCachedWriteTokens?: number;
  totalTokens: number;
  totalToolCalls: number;
  cacheHits: number;
  cacheMisses: number;
  avgLatencyMs: number | null;
  costSummary?: CostSummary;
  timeseries?: UsageTimeseriesEntry[];
}

interface RoutingInfoDto {
  role?: 'router' | 'child' | 'decider';
  routerKey: string;
  strategy: 'rule-based' | 'model-based';
  decision: 'rule' | 'model' | 'default' | 'fallback';
  chosenModelKey: string;
  matchedRuleLabel?: string;
  deciderLabel?: string;
  deciderModelKey?: string;
  // null on MongoDB when the route had no decider (see routingDecider.ts).
  deciderLatencyMs?: number | null;
  deciderProbability?: number | null;
  deciderConfidence?: number | null;
  deciderMargin?: number | null;
  reason: string;
  signals?: Record<string, unknown>;
  childRequestId?: string;
  policy?: string;
  guard?: string;
  mode?: 'enforce' | 'shadow';
  estimatedCostUsd?: number;
  baselineCostUsd?: number;
  shadow?: { chosenModelKey: string; estimatedCostUsd?: number; reason: string };
}

interface UsageLogDto {
  _id?: string;
  requestId?: string;
  route: string;
  status: 'success' | 'error' | 'cancelled';
  latencyMs?: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  /** Cache-write subset of inputTokens. */
  cachedWriteTokens?: number;
  totalTokens: number;
  // Subset of outputTokens, never additive — see the table/modal rendering below.
  reasoningTokens?: number;
  finishReason?: string;
  errorMessage?: string;
  toolCalls?: number;
  cacheHit?: boolean;
  routing?: RoutingInfoDto;
  /** Personal-device models: who answered the call (a device, or the fallback model). */
  served?: ServedInfo;
  /** A fallback row: the device model it was made for (this model's key, in its Logs tab). */
  servedFor?: string;
  /** The model the row was written for; on a fallback row it is the fallback model. */
  modelKey?: string;
  providerRequest?: Record<string, unknown>;
  providerResponse?: Record<string, unknown>;
  /** The call carried knowledge base passages this viewer may not read: sent without its request, response or error. */
  restricted?: boolean;
  createdAt?: string;
}

interface ModelProviderDto {
  key: string;
  label: string;
  driver: string;
  platform?: boolean;
  /** The provider's own (non-secret) settings: the default Upstream API of a model depends on its base URL / api-version. */
  settings?: Record<string, unknown>;
  /** The driver's capability flags (the list adds them): what "Provider default" of a model feature is. */
  driverCapabilities?: Record<string, unknown>;
}

interface UsageBreakdownEntryDto {
  id: string;
  name?: string | null;
  label?: string | null;
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
}

interface UsageBreakdownDto {
  groupBy: 'user';
  fromDay?: string;
  toDay?: string;
  totals: {
    requests: number;
    errors: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    costUsd: number;
  };
  entries: UsageBreakdownEntryDto[];
}

const PAGE_SIZE_OPTIONS = [10, 25, 50];

function fmtCurrency(amount: number, currency = 'USD') {
  return amount.toLocaleString(undefined, {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  });
}

function fmtNumber(n: number) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString();
}

const PROVIDER_COLORS: Record<string, string> = {
  openai: '#10a37f',
  anthropic: '#cc7d4f',
  cognipeer: '#16b3ab',
  azure: '#0078d4',
  aws: '#ff9900',
  bedrock: '#ff9900',
  google: '#ea4335',
  vertex: '#ea4335',
  ollama: '#7c3aed',
  self: '#7c3aed',
};

function providerColor(key: string): string {
  const k = (key || '').toLowerCase();
  for (const [name, color] of Object.entries(PROVIDER_COLORS)) {
    if (k.includes(name)) return color;
  }
  return '#9aa7b6';
}

function relativeDate(iso?: string) {
  if (!iso) return '—';
  const d = new Date(iso);
  const diff = Date.now() - d.getTime();
  const day = 24 * 60 * 60 * 1000;
  if (diff < day) {
    const hours = Math.max(1, Math.floor(diff / (60 * 60 * 1000)));
    return `${hours}h ago`;
  }
  const days = Math.floor(diff / day);
  if (days < 30) return `${days}d ago`;
  return d.toLocaleDateString();
}

type DetailTab = ModelDetailTab;

/** Where the usage aggregate of the Performance card is: it loads apart from the model. */
type UsageStatus = 'loading' | 'ready' | 'failed';

interface ParsedToolCall {
  id?: string;
  name: string;
  args: unknown;
}

function parseToolCalls(source: Record<string, unknown> | undefined): ParsedToolCall[] {
  const raw = source?.tool_calls;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((tc) => {
      const entry = tc as Record<string, unknown>;
      const fn = entry.function as Record<string, unknown> | undefined;
      let args: unknown = fn?.arguments ?? entry.args;
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch {
          // leave as the raw string — still renders fine in the JSON viewer
        }
      }
      const name = (fn?.name ?? entry.name) as string | undefined;
      return { id: typeof entry.id === 'string' ? entry.id : undefined, name: name ?? 'unknown', args };
    })
    .filter((tc) => tc.name !== 'unknown' || tc.args !== undefined);
}

/**
 * `providerResponse` takes one of a few shapes depending on how the request
 * completed: an OpenAI-style `{choices:[{message}]}` object (non-streaming
 * success), a flat assistant-message-like object (`{content, tool_calls,
 * reasoning_content}`, aggregated from stream deltas), or a wrapper around one
 * of those (`{partial: ...}` on cancel/guardrail-block, `{error}` on failure).
 * This normalizes all of them to one shape for display.
 */
function parseResponseOutput(providerResponse?: Record<string, unknown>): {
  content?: unknown;
  toolCalls: ParsedToolCall[];
  reasoning?: string;
} {
  if (!providerResponse) return { toolCalls: [] };

  const choices = providerResponse.choices;
  const message = Array.isArray(choices) && choices[0] && typeof choices[0] === 'object'
    ? ((choices[0] as Record<string, unknown>).message as Record<string, unknown> | undefined)
    : undefined;

  const partial = providerResponse.partial;
  const flatSource = message
    ?? (partial && typeof partial === 'object' ? (partial as Record<string, unknown>) : providerResponse);

  const reasoning =
    (typeof flatSource.reasoning === 'string' && flatSource.reasoning) ||
    (typeof flatSource.reasoning_content === 'string' && flatSource.reasoning_content) ||
    undefined;

  return {
    content: flatSource.content,
    toolCalls: parseToolCalls(flatSource),
    reasoning: reasoning || undefined,
  };
}

/**
 * Walks `providerRequest.messages` in conversation order and appends the
 * response's output, producing one ordered `LlmRequestItem` stream. A
 * historical `role:"assistant"` message's `tool_calls` become `call` items;
 * the `role:"tool"` message answering one becomes a `result` item carrying
 * the SAME `tool_call_id` as `turnId` — that shared id is what lets
 * `LlmRequestDetailModal` render the call and its answer as one card instead
 * of two unrelated "Tool" blocks.
 */
function buildRequestItems(
  providerRequest: Record<string, unknown> | undefined,
  providerResponse: Record<string, unknown> | undefined,
): LlmRequestItem[] {
  const items: LlmRequestItem[] = [];
  const toolNameByCallId = new Map<string, string>();

  const messages = providerRequest?.messages;
  if (Array.isArray(messages)) {
    messages.forEach((m, mi) => {
      if (!m || typeof m !== 'object') return;
      const msg = m as Record<string, unknown>;
      const role = typeof msg.role === 'string' ? msg.role : 'user';

      if (role === 'tool') {
        const turnId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id : `tool-${mi}`;
        const name = toolNameByCallId.get(turnId) ?? (typeof msg.name === 'string' ? msg.name : undefined);
        items.push({ itemType: 'result', turnId, name, content: msg.content });
        return;
      }

      for (const tc of parseToolCalls(msg)) {
        const turnId = tc.id ?? `call-${mi}-${tc.name}`;
        const name = tc.name === 'unknown' ? undefined : tc.name;
        if (name) toolNameByCallId.set(turnId, name);
        items.push({ itemType: 'call', turnId, name, args: tc.args });
      }

      // MessageBlock renders nothing for empty content (e.g. an assistant
      // message that is only tool_calls) — no need to pre-filter here.
      items.push({ itemType: 'message', role, content: msg.content });
    });
  }

  items.push({ itemType: 'divider', label: 'Output' });

  const output = parseResponseOutput(providerResponse);
  if (output.reasoning) {
    items.push({ itemType: 'message', role: 'assistant', roleLabel: 'Reasoning', content: output.reasoning });
  }
  if (output.content) {
    items.push({ itemType: 'message', role: 'assistant', content: output.content });
  }
  for (const tc of output.toolCalls) {
    const name = tc.name === 'unknown' ? undefined : tc.name;
    items.push({ itemType: 'call', turnId: tc.id ?? `out-${tc.name}`, name, args: tc.args });
  }

  return items;
}

/** Reads the routing config off a model when it is a Dynamic LLM. */
function dynamicConfigOf(model: { settings?: Record<string, unknown> } | null): IDynamicRoutingConfig | null {
  const dyn = model?.settings?.dynamic;
  if (dyn && typeof dyn === 'object' && typeof (dyn as { strategy?: unknown }).strategy === 'string') {
    return dyn as IDynamicRoutingConfig;
  }
  return null;
}

export default function ModelDetailPage() {
  const params = useParams<{ id: string }>();
  const { push: navigate } = useNavigationFeedback();
  const { openDocs } = useDocsDrawer();
  const t = useTranslations('modelDetail');
  const tConfirm = useTranslations('common.confirm');
  const locale = useLocale();
  const deleteResource = useDeleteResource();
  const { confirmAction } = useConfirm();

  const [model, setModel] = useState<ModelDetailDto | null>(null);
  // The editor opens in place (an overlay); `?edit=1` is how old /edit links arrive (the whole editor).
  const searchParams = useSearchParams()!;
  const [editOpen, setEditOpen] = useState(searchParams.get('edit') === '1');
  // The one section the edit overlay edits (a section's "Edit" on the Settings tab); undefined = every section.
  const [editSection, setEditSection] = useState<ModelEditSection | undefined>(undefined);
  // The Settings section an Overview row opens the tab at.
  const [settingsFocus, setSettingsFocus] = useState<ModelSettingsSectionId | null>(null);
  const clearSettingsFocus = useCallback(() => setSettingsFocus(null), []);
  const [routerCandidates, setRouterCandidates] = useState<{ llm: CandidateModel[]; decision: CandidateModel[] }>({
    llm: [],
    decision: [],
  });
  const [usage, setUsage] = useState<UsageAggregateDto | null>(null);
  // The usage aggregate loads on its own: on a busy model it can take long or time out, and the page must not wait.
  const [usageStatus, setUsageStatus] = useState<UsageStatus>('loading');
  const [logs, setLogs] = useState<UsageLogDto[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsPage, setLogsPage] = useState(1);
  const [logsPageSize, setLogsPageSize] = useState(25);
  const [hasMoreLogs, setHasMoreLogs] = useState(false);
  const [providers, setProviders] = useState<ModelProviderDto[]>([]);
  const [guardrails, setGuardrails] = useState<GuardrailLite[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [selectedLog, setSelectedLog] = useState<UsageLogDto | null>(null);
  const [logModalOpened, { open: openLogModal, close: closeLogModal }] =
    useDisclosure(false);
  // Opens on the last 24 hours: the all-time usage of a busy model takes long to add up. A link that names a period
  // (`?period=total` for All) opens on that period.
  const [dateFilter, setDateFilter] = useDashboardDateFilterState('last_day');
  // A link may open a tab directly (`?tab=logs`), e.g. from an alert incident.
  const [tab, setTab] = useState<DetailTab>(() => initialDetailTab(searchParams.get('tab')));
  const [logFilter, setLogFilter] = useState('');
  const [logLevel, setLogLevel] = useState<'all' | 'error'>('all');
  const [servedFilter, setServedFilter] = useState<ServedFilter>('all');

  const modelId = params?.id;
  // Latest request wins: a newer date range or refresh aborts the one in flight.
  const detailRequestRef = useRef<AbortController | null>(null);
  const usageRequestRef = useRef<AbortController | null>(null);
  const logsRequestRef = useRef<AbortController | null>(null);

  // A different model: drop the previous model's data while rendering, so it
  // is never shown under the new id (the page shows its skeleton instead).
  const [modelIdInView, setModelIdInView] = useState(modelId);
  if (modelIdInView !== modelId) {
    setModelIdInView(modelId);
    setModel(null);
    setUsage(null);
    setUsageStatus('loading');
    setLogs([]);
    setHasMoreLogs(false);
    setLoading(true);
  }

  const selectedProvider = useMemo(() => {
    if (!model?.providerKey) return null;
    return providers.find((provider) => provider.key === model.providerKey) ?? null;
  }, [model?.providerKey, providers]);

  const providerLabel = useMemo(() => {
    if (!model) return '';
    return selectedProvider?.label || model.providerKey || model.provider || '';
  }, [model, selectedProvider]);

  const providerColorKey = useMemo(() => {
    if (!model) return '';
    return (
      selectedProvider?.driver ||
      model.providerDriver ||
      model.providerKey ||
      model.provider ||
      ''
    );
  }, [model, selectedProvider]);

  const fetchDetail = async (showNotifications = false) => {
    if (!modelId) return;
    detailRequestRef.current?.abort();
    const controller = new AbortController();
    detailRequestRef.current = controller;
    const { signal } = controller;
    setRefreshing(true);
    try {
      // The usage aggregate is not awaited here (`fetchUsage`): the page opens as soon as the model is read.
      const [modelResponse, providerResponse, guardrailResponse] = await Promise.all([
        fetch(`/api/models/${modelId}`, { signal }),
        fetch('/api/models/providers', { signal }),
        // Unfiltered: a guardrail disabled AFTER it was bound must still
        // resolve here. Filtered to enabled ones, such a binding rendered as
        // "missing", which reads as deleted when it is merely switched off.
        fetch('/api/guardrails', { signal }),
      ]);
      if (!modelResponse.ok) throw new Error('modelFailed');
      const [modelData, providerData, guardrailData] = await Promise.all([
        modelResponse.json(),
        providerResponse.ok ? providerResponse.json() : null,
        guardrailResponse.ok ? guardrailResponse.json() : null,
      ]);
      if (signal.aborted) return;
      setModel(modelData.model);
      if (providerData) setProviders(providerData.providers ?? []);
      if (guardrailData) setGuardrails(guardrailData.guardrails ?? []);
      if (showNotifications) {
        notifications.show({
          title: t('notifications.refreshedTitle'),
          message: t('notifications.refreshedMessage'),
          color: 'teal',
        });
      }
    } catch (error) {
      if (signal.aborted) return;
      console.error('Failed to load model detail', error);
      notifications.show({
        title: t('notifications.errorTitle'),
        message: t('notifications.errorMessage'),
        color: 'red',
      });
    } finally {
      if (detailRequestRef.current === controller) {
        detailRequestRef.current = null;
        setLoading(false);
        setRefreshing(false);
      }
    }
  };

  /**
   * The model's usage over the date range. Separate from `fetchDetail` because on a busy model the aggregate can take
   * long or time out: the page is open meanwhile, and only the Performance card waits (or says it failed).
   */
  const fetchUsage = async () => {
    if (!modelId) return;
    usageRequestRef.current?.abort();
    const controller = new AbortController();
    usageRequestRef.current = controller;
    const { signal } = controller;
    setUsageStatus('loading');
    try {
      const usageParams = buildDashboardDateSearchParams(dateFilter);
      usageParams.set('groupBy', 'day');
      const response = await fetch(`/api/models/${modelId}/usage?${usageParams.toString()}`, { signal });
      if (!response.ok) throw new Error('usageFailed');
      const data = await response.json();
      if (signal.aborted) return;
      setUsage(data.usage ?? null);
      setUsageStatus('ready');
    } catch (error) {
      if (signal.aborted) return;
      console.error('Failed to load model usage', error);
      // The previous range's numbers would read as this range's: show none.
      setUsage(null);
      setUsageStatus('failed');
    } finally {
      if (usageRequestRef.current === controller) usageRequestRef.current = null;
    }
  };

  const fetchLogs = async () => {
    if (!modelId) return;
    logsRequestRef.current?.abort();
    const controller = new AbortController();
    logsRequestRef.current = controller;
    const { signal } = controller;
    setLogsLoading(true);
    try {
      const params = buildDashboardDateSearchParams(dateFilter);
      params.set('limit', String(logsPageSize));
      params.set('skip', String((logsPage - 1) * logsPageSize));
      const logsResponse = await fetch(
        `/api/models/${modelId}/logs?${params.toString()}`,
        { signal },
      );
      const logsData = logsResponse.ok ? await logsResponse.json() : null;
      if (signal.aborted) return;
      const next: UsageLogDto[] = logsData?.logs ?? [];
      setLogs(next);
      setHasMoreLogs(logsData ? next.length === logsPageSize : false);
    } catch (error) {
      if (signal.aborted) return;
      console.error('Failed to load model logs', error);
      setLogs([]);
      setHasMoreLogs(false);
    } finally {
      if (logsRequestRef.current === controller) {
        logsRequestRef.current = null;
        setLogsLoading(false);
      }
    }
  };

  useEffect(() => {
    void fetchDetail();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId]);

  // Date range changes refresh in place: current content stays visible.
  useEffect(() => {
    setLogsPage(1);
    void fetchUsage();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId, dateFilter]);

  useEffect(() => {
    void fetchLogs();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId, logsPage, logsPageSize, dateFilter]);

  useEffect(
    () => () => {
      detailRequestRef.current?.abort();
      usageRequestRef.current?.abort();
      logsRequestRef.current?.abort();
    },
    [],
  );

  const successRate = useMemo(() => {
    if (!usage?.totalCalls || usage.totalCalls === 0) return 0;
    return Math.round((usage.successCalls / usage.totalCalls) * 100);
  }, [usage]);

  const costCurrency = usage?.costSummary?.currency || model?.pricing?.currency || 'USD';
  const totalCost = usage?.costSummary?.totalCost ?? 0;

  const chartData = useMemo(() => {
    if (!usage?.timeseries || usage.timeseries.length === 0) return [];
    return usage.timeseries.map((entry) => ({
      // "Nov 22" in the viewer's language, not the bucket's ISO timestamp.
      date: chartBucketLabel(entry.period, locale),
      Cost: entry.totalCost ?? 0,
      Calls: entry.callCount,
      Tokens: entry.totalTokens,
    }));
  }, [usage, locale]);

  const sparkData = useMemo(() => {
    if (!usage?.timeseries || usage.timeseries.length === 0) {
      return Array.from({ length: 16 }, (_, i) =>
        20 + Math.sin(i * 0.6) * 12 + (i / 16) * 8,
      );
    }
    return usage.timeseries.map((e) => e.callCount + 1);
  }, [usage]);

  const filteredLogs = useMemo(() => {
    return logs.filter((l) => {
      if (logLevel === 'error' && l.status !== 'error') return false;
      if (!matchesServedFilter(l, servedFilter)) return false;
      if (logFilter) {
        const q = logFilter.toLowerCase();
        return (
          (l.requestId ?? '').toLowerCase().includes(q) ||
          l.route.toLowerCase().includes(q) ||
          (l.errorMessage ?? '').toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [logs, logLevel, logFilter, servedFilter]);

  const handleDelete = async () => {
    if (!model || deleting) return;
    setDeleting(true);
    try {
      const action = async () => {
        const response = await fetch(`/api/models/${model._id}`, { method: 'DELETE' });
        if (!response.ok) {
          const error = await response
            .json()
            .catch(() => ({ error: t('notifications.deleteErrorMessage') }));
          throw new Error(error.error ?? t('notifications.deleteErrorMessage'));
        }
      };
      // A platform model is never deleted: it leaves this project and can be added again from the catalog.
      const deleted = model.platform
        ? await confirmAction({
            title: t('actions.removeTitle'),
            message: t('actions.removeConfirm'),
            confirmLabel: t('actions.removeFromProject'),
            tone: 'danger',
            action,
          })
        : await deleteResource({
            noun: tConfirm('nouns.model'),
            name: model.name,
            type: 'model',
            id: String(model._id),
            action,
          });
      if (!deleted) return;
      notifications.show({
        title: model.platform ? t('notifications.removeSuccessTitle') : t('notifications.deleteSuccessTitle'),
        message: model.platform ? t('notifications.removeSuccessMessage') : t('notifications.deleteSuccessMessage'),
        color: 'teal',
      });
      navigate('/dashboard/models');
    } catch (error) {
      notifications.show({
        title: t('notifications.deleteErrorTitle'),
        message:
          error instanceof Error ? error.message : t('notifications.deleteErrorMessage'),
        color: 'red',
      });
    } finally {
      setDeleting(false);
    }
  };

  const isDynamicModel = Boolean(model && dynamicConfigOf(model));
  // A router's editor needs the models it can route to.
  useEffect(() => {
    if (!editOpen || !isDynamicModel) return;
    let cancelled = false;
    void fetch('/api/models', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        const all = (data.models ?? []) as Array<{ key: string; name: string; category: string; settings?: Record<string, unknown> }>;
        setRouterCandidates({
          llm: all.filter((m) => m.category === 'llm' && !dynamicConfigOf(m)).map((m) => ({ key: m.key, name: m.name })),
          decision: all.filter((m) => m.category === 'decision').map((m) => ({ key: m.key, name: m.name })),
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [editOpen, isDynamicModel]);

  if (loading) {
    return <ModelDetailSkeleton />;
  }

  if (!model) {
    return (
      <Center py="xl">
        <Stack gap="sm" align="center">
          <Text c="dimmed">{t('errors.notFound')}</Text>
          <Button
            component={Link}
            href="/dashboard/models"
            leftSection={<IconArrowLeft size={16} />}
          >
            {t('actions.backToList')}
          </Button>
        </Stack>
      </Center>
    );
  }

  const endpointBase = typeof window !== 'undefined' ? window.location.origin : '';
  const endpointPath = modelEndpointPath(model.category);
  const endpointUrl = endpointPath ? `${endpointBase}${endpointPath}` : undefined;

  const dynamic = dynamicConfigOf(model);
  const isDynamic = Boolean(dynamic);
  // Who may change the model: the project (tenant / dynamic), Personal Devices (device) or the platform.
  const management = modelManagement(model);
  // A personal-device model is published and managed by Personal Devices: read-only here (use stays open).
  const deviceManaged = isDeviceManaged(model.providerDriver);
  // A model the project can edit here: not a device model, not a platform model.
  const editable = management === 'tenant' || management === 'dynamic';

  // A Dynamic LLM has no real provider runtime, so its playground would error.
  const playgroundCategories = ['llm', 'stt', 'tts', 'ocr', 'image', 'embedding', 'decision'] as const;
  const hasPlayground =
    !isDynamic && (playgroundCategories as readonly string[]).includes(model.category);

  const tabs: Array<{ id: DetailTab; label: string; icon: React.ReactNode }> = [
    { id: 'overview', label: t('tabs.overview'), icon: <IconLayoutDashboard size={14} stroke={1.7} /> },
    ...(hasPlayground
      ? [{ id: 'playground' as const, label: t('tabs.playground'), icon: <IconPlayerPlay size={14} stroke={1.7} /> }]
      : []),
    ...(isDynamic
      ? [{ id: 'routing' as const, label: t('tabs.routing'), icon: <IconArrowsSplit size={14} stroke={1.7} /> }]
      : []),
    // Pooling is wired on the chat path, so the tab appears where it does
    // something. A Dynamic LLM owns no provider of its own to pool.
    ...(!isDynamic && !deviceManaged && model.category === 'llm'
      ? [{ id: 'replicas' as const, label: t('tabs.replicas'), icon: <IconStack2 size={14} stroke={1.7} /> }]
      : []),
    { id: 'settings', label: t('tabs.settings'), icon: <IconSettings size={14} stroke={1.7} /> },
    { id: 'logs', label: t('tabs.logs'), icon: <IconTimeline size={14} stroke={1.7} /> },
    { id: 'api', label: t('tabs.api'), icon: <IconBook size={14} stroke={1.7} /> },
  ];

  /** The whole editor (the ⋯ menu's "Edit all settings", and `?edit=1`). */
  const openFullEditor = () => {
    setEditSection(undefined);
    setEditOpen(true);
  };
  /** The model edit form on one section alone. */
  const openSectionEditor = (section: ModelEditSection) => {
    setEditSection(section);
    setEditOpen(true);
  };
  /** An Overview row: the Settings tab, at that section. */
  const openSettingsSection = (section: ModelSettingsSectionId) => {
    setSettingsFocus(section);
    setTab('settings');
  };

  return (
    <PageContainer>
      {dynamic ? (
        <CreateDynamicModelModal
          opened={editOpen}
          onClose={() => setEditOpen(false)}
          candidates={routerCandidates.llm}
          decisionCandidates={routerCandidates.decision}
          editModel={{ _id: model._id, name: model.name, description: model.description, key: model.key, dynamic }}
          onSaved={() => void fetchDetail()}
        />
      ) : (
        <EditModelModal
          modelId={model._id}
          opened={editOpen && editable}
          onClose={() => {
            setEditOpen(false);
            setEditSection(undefined);
          }}
          onSaved={() => void fetchDetail()}
          section={editSection}
        />
      )}
      {/* Header */}
      <header className="ds-page-header" style={{ alignItems: 'center' }}>
        {/* No inline flex here: the header's own rule gives the title block a 320px basis, so on a phone the actions
            drop below it instead of squeezing the badges into a one-word column. */}
        <div className="ds-row ds-gap-md" style={{ minWidth: 0 }}>
          <div
            style={{
              width: 52,
              height: 52,
              borderRadius: 12,
              background: 'var(--ds-accent-soft)',
              color: 'var(--ds-accent)',
              display: 'grid',
              placeItems: 'center',
              flexShrink: 0,
            }}
          >
            {model.category === 'llm' ? (
              <IconBrain size={26} stroke={1.7} />
            ) : model.category === 'stt' ? (
              <IconMicrophone size={26} stroke={1.7} />
            ) : model.category === 'tts' ? (
              <IconSpeakerphone size={26} stroke={1.7} />
            ) : model.category === 'ocr' ? (
              <IconScan size={26} stroke={1.7} />
            ) : (
              <IconCpu size={26} stroke={1.7} />
            )}
          </div>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
                marginBottom: 4,
              }}
            >
              <h1
                className="ds-h2 ds-mono"
                style={{ margin: 0, whiteSpace: 'nowrap', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}
                title={model.name}
              >
                {model.name}
              </h1>
              <StatusBadge status="active" />
              {isDynamic ? (
                <span className="ds-badge ds-badge-teal">dynamic</span>
              ) : (
                <span className="ds-badge">{model.category}</span>
              )}
              {modelTakesImages(model) ? (
                <span className="ds-badge ds-badge-info">vision</span>
              ) : null}
              {model.supportsToolCalls ? (
                <span className="ds-badge ds-badge-warn">tools</span>
              ) : null}
              {model.semanticCache?.enabled ? (
                <span className="ds-badge ds-badge-teal">cache</span>
              ) : null}
            </div>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                flexWrap: 'wrap',
                fontSize: 12.5,
                color: 'var(--ds-text-muted)',
              }}
            >
              <span className="ds-row ds-gap-xs">
                <span
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: '50%',
                    background: providerColor(providerColorKey),
                    display: 'inline-block',
                  }}
                />
                {providerLabel}
              </span>
              <span className="ds-faint">·</span>
              <span
                className="ds-mono"
                style={{ whiteSpace: 'nowrap', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}
                title={model.modelId}
              >
                {model.modelId}
              </span>
              {model.updatedAt ? (
                <>
                  <span className="ds-faint">·</span>
                  <span style={{ whiteSpace: 'nowrap' }}>
                    Updated {relativeDate(model.updatedAt)}
                  </span>
                </>
              ) : null}
            </div>
          </div>
        </div>
        <div className="ds-row ds-gap-sm" style={{ flexShrink: 0, maxWidth: '100%', flexWrap: 'wrap' }}>
          {endpointUrl ? (
            <CopyButton value={endpointUrl} timeout={1500}>
              {({ copied, copy }) => (
                <Button
                  variant="default"
                  size="sm"
                  leftSection={
                    copied ? (
                      <IconCheck size={14} stroke={2} />
                    ) : (
                      <IconClipboard size={14} stroke={1.7} />
                    )
                  }
                  onClick={copy}
                  data-testid="model-header-endpoint"
                >
                  {copied ? t('header.copied') : t('header.endpoint')}
                </Button>
              )}
            </CopyButton>
          ) : null}
          {hasPlayground ? (
            <Button
              variant="default"
              size="sm"
              leftSection={<IconPlayerPlay size={13} stroke={1.7} />}
              onClick={() => setTab('playground')}
            >
              {t('header.test')}
            </Button>
          ) : null}
          {editable ? (
            // A Dynamic LLM has one editor; any other model opens its Settings, where each section has its own Edit.
            <Button
              variant="default"
              size="sm"
              leftSection={<IconPencil size={13} stroke={1.7} />}
              onClick={() => (isDynamic ? setEditOpen(true) : setTab('settings'))}
              data-testid="model-header-edit"
            >
              {t('header.editSettings')}
            </Button>
          ) : null}
          <Menu withinPortal position="bottom-end" withArrow>
            <Menu.Target>
              <ActionIcon variant="default" radius="md" size="lg" aria-label={t('header.more')}>
                <IconDots size={15} stroke={1.7} />
              </ActionIcon>
            </Menu.Target>
            <Menu.Dropdown>
              {deviceManaged ? (
                <Menu.Item
                  component={Link}
                  href={PERSONAL_DEVICE_MODELS_HREF}
                  leftSection={<IconSettings size={14} />}
                >
                  {t('device.manage')}
                </Menu.Item>
              ) : editable ? (
                <Menu.Item
                  onClick={() => (isDynamic ? setEditOpen(true) : openFullEditor())}
                  leftSection={<IconSettings size={14} />}
                  data-testid="model-menu-edit-all"
                >
                  {isDynamic ? t('actions.edit') : t('header.editAll')}
                </Menu.Item>
              ) : null}
              <Menu.Item
                leftSection={<IconBook size={14} />}
                onClick={() => openDocs('models-model-hub')}
              >
                {t('header.docs')}
              </Menu.Item>
              <Menu.Item
                leftSection={<IconRefresh size={14} />}
                onClick={() => {
                  void fetchDetail(true);
                  void fetchUsage();
                  void fetchLogs();
                }}
              >
                {t('actions.refresh')}
              </Menu.Item>
              {deviceManaged ? null : (
                <>
                  <Menu.Divider />
                  <Menu.Item
                    color="red"
                    leftSection={<IconTrash size={14} />}
                    disabled={deleting}
                    onClick={() => void handleDelete()}
                  >
                    {model?.platform ? t('actions.removeFromProject') : t('actions.delete')}
                  </Menu.Item>
                </>
              )}
            </Menu.Dropdown>
          </Menu>
        </div>
      </header>

      {deviceManaged ? <DeviceManagedNotice /> : null}

      <ModelSpecStrip model={model} providerSettings={selectedProvider?.settings} />

      <TabsBar
        items={tabs.map((t) => ({ id: t.id, label: (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            {t.icon}
            {t.label}
          </span>
        ) }))}
        activeId={tab}
        onChange={(id) => setTab(id as DetailTab)}
      />

      {tab === 'overview' ? (
        <>
        <OverviewTab
          model={model}
          usage={usage}
          totalCost={totalCost}
          costCurrency={costCurrency}
          successRate={successRate}
          sparkData={sparkData}
          chartData={chartData}
          recentLogs={logs.slice(0, 6)}
          dateFilter={dateFilter}
          setDateFilter={setDateFilter}
          refreshing={refreshing || usageStatus === 'loading'}
          usageStatus={usageStatus}
          onRefresh={() => {
            void fetchDetail(true);
            void fetchUsage();
            void fetchLogs();
          }}
          onRetryUsage={() => void fetchUsage()}
          onOpenLog={(l) => {
            setSelectedLog(l);
            openLogModal();
          }}
          configCard={(
            <ModelConfigCard
              model={model}
              providerLabel={providerLabel}
              providerSettings={selectedProvider?.settings}
              guardrails={guardrails}
              onOpenSection={openSettingsSection}
            />
          )}
        />
        <div style={{ marginTop: 'var(--mantine-spacing-md)' }}>
          <ResourceUsageSection type="model" id={String(model._id)} />
        </div>
        </>
      ) : null}

      {tab === 'playground' && model.category === 'llm' ? (
        <ModelPlayground
          modelKey={model.key}
          defaultUser={`Hello! Tell me what you can do.`}
          modelInfo={{ driver: model.providerDriver, modelId: model.modelId, settings: model.settings }}
        />
      ) : null}

      {tab === 'playground' && model.category === 'stt' ? (
        <SttPlayground modelKey={model.key} />
      ) : null}

      {tab === 'playground' && model.category === 'tts' ? (
        <TtsPlayground modelKey={model.key} />
      ) : null}

      {tab === 'replicas' ? (
        <ReplicaPoolPanel
          modelId={String(model._id)}
          modelKey={model.key}
          ownProviderKey={model.providerKey ?? ''}
          ownModelId={model.modelId}
          providers={withoutPlatformProviders(providers).map((provider) => ({ key: provider.key, label: provider.label }))}
          initialReplicas={model.replicas}
        />
      ) : null}

      {tab === 'playground' && model.category === 'image' ? (
        <ImagePlayground modelKey={model.key} />
      ) : null}

      {tab === 'playground' && model.category === 'decision' ? (
        <DecisionPlayground modelKey={model.key} />
      ) : null}

      {tab === 'playground' && model.category === 'embedding' ? (
        <EmbeddingPlayground modelKey={model.key} />
      ) : null}

      {tab === 'playground' && model.category === 'ocr' ? (
        <OcrPlayground
          modelKey={model.key}
          configuredMode={
            (model.settings?.ocr as { mode?: 'native' | 'vlm' } | undefined)?.mode
          }
        />
      ) : null}

      {tab === 'routing' && dynamic ? (
        <RoutingTab
          modelId={String(model._id)}
          config={dynamic}
          logs={logs}
          onEdit={() => setEditOpen(true)}
          onOpenLog={(l) => {
            setSelectedLog(l);
            openLogModal();
          }}
        />
      ) : null}

      {tab === 'settings' ? (
        <ModelSettingsTab
          model={model}
          providerLabel={providerLabel}
          providerSettings={selectedProvider?.settings}
          providerCapabilities={selectedProvider?.driverCapabilities}
          guardrails={guardrails}
          focusSection={settingsFocus}
          onFocusHandled={clearSettingsFocus}
          onEditSection={openSectionEditor}
          onEditDynamic={() => setEditOpen(true)}
          onOpenRouting={isDynamic ? () => setTab('routing') : undefined}
          onDelete={() => void handleDelete()}
          deleting={deleting}
          onGuardrailsSaved={() => void fetchDetail()}
        />
      ) : null}

      {tab === 'logs' ? (
        <LogsTab
          logs={filteredLogs}
          loading={logsLoading}
          page={logsPage}
          pageSize={logsPageSize}
          setPage={setLogsPage}
          setPageSize={setLogsPageSize}
          hasMore={hasMoreLogs}
          query={logFilter}
          setQuery={setLogFilter}
          level={logLevel}
          setLevel={setLogLevel}
          showServed={deviceManaged}
          servedFilter={servedFilter}
          setServedFilter={setServedFilter}
          onOpen={(l) => {
            setSelectedLog(l);
            openLogModal();
          }}
          tLogs={t}
          costCurrency={costCurrency}
        />
      ) : null}

      {tab === 'api' ? <ApiTab model={model} /> : null}

      {/* Request Details Modal */}
      <LlmRequestDetailModal
        opened={logModalOpened}
        onClose={closeLogModal}
        title={t('logs.modal.title')}
        labels={{
          formatted: t('logs.modal.formatted'),
          raw: t('logs.modal.raw'),
          properties: t('logs.modal.properties'),
          request: t('logs.modal.request'),
          response: t('logs.modal.response'),
          noRequest: t('logs.modal.noRequest'),
          noResponse: t('logs.modal.noResponse'),
          noItems: t('logs.modal.noItems'),
          exchanges: t('logs.modal.exchanges'),
          exchange: t('logs.modal.exchange'),
          untitledCall: t('logs.modal.untitledCall'),
          noArguments: t('logs.modal.noArguments'),
        }}
        data={selectedLog ? (() => {
          const items: LlmRequestItem[] = buildRequestItems(selectedLog.providerRequest, selectedLog.providerResponse);
          const functionNames =
            (selectedLog.providerRequest?.tools as { names?: string[] } | undefined)?.names ?? [];

          const properties: PropertyRow[] = [
            {
              key: 'created',
              label: t('logs.modal.created'),
              value: (
                <Text size="sm">
                  {selectedLog.createdAt ? new Date(selectedLog.createdAt).toLocaleString() : '—'}
                </Text>
              ),
            },
            {
              key: 'id',
              label: t('logs.modal.requestId'),
              value: (
                <Code style={{ fontSize: 11, wordBreak: 'break-all' }}>
                  {selectedLog.requestId || '—'}
                </Code>
              ),
            },
            {
              key: 'model',
              label: t('logs.modal.model'),
              value: <Text size="sm">{model?.key ?? '—'}</Text>,
            },
            ...(selectedLog.served || selectedLog.servedFor ? [{
              key: 'served',
              label: t('device.servedBy'),
              value: (
                <Stack gap={4}>
                  <Text size="sm" data-testid="model-log-served">{servedText(selectedLog, t)}</Text>
                  <ServedAttempts log={selectedLog} />
                </Stack>
              ),
            }] : []),
            ...(selectedLog.restricted ? [{
              key: 'restricted',
              label: t('logs.modal.restrictedLabel'),
              value: <Text size="sm" c="dimmed" data-testid="model-log-restricted">{t('logs.modal.restricted')}</Text>,
            }] : []),
            {
              key: 'tokens',
              label: t('logs.modal.tokens'),
              value: (
                <TokenStats
                  total={selectedLog.totalTokens}
                  input={selectedLog.inputTokens}
                  output={selectedLog.outputTokens}
                  cached={selectedLog.cachedInputTokens}
                  reasoning={selectedLog.reasoningTokens}
                  extra={
                    selectedLog.cachedWriteTokens
                      ? [{ label: 'Cache write', value: selectedLog.cachedWriteTokens }]
                      : undefined
                  }
                />
              ),
            },
            {
              key: 'functions',
              label: t('logs.modal.functions'),
              value: <FunctionsList names={functionNames} emptyLabel={t('logs.modal.noFunctions')} />,
            },
          ];

          const badges = (
            <Group gap="xs" wrap="wrap">
              <StatusBadge status={selectedLog.status} />
              {selectedLog.latencyMs ? (
                <span className="ds-badge ds-badge-info">{Math.round(selectedLog.latencyMs)} ms</span>
              ) : null}
              {selectedLog.finishReason ? (
                <span
                  className={`ds-badge ${
                    isAbnormalFinishReason(selectedLog.finishReason) ? 'ds-badge-warn' : ''
                  }`}
                >
                  {selectedLog.finishReason}
                </span>
              ) : null}
              {selectedLog.cacheHit === true ? (
                <span className="ds-badge ds-badge-teal">{t('logs.cacheHit')}</span>
              ) : null}
              {selectedLog.cacheHit === false && selectedLog.status === 'success' ? (
                <span className="ds-badge">{t('logs.cacheMiss')}</span>
              ) : null}
            </Group>
          );

          const banner = (
            <Stack gap={4}>
              <Text size="sm" c="dimmed">
                <strong>{t('logs.route')}:</strong> {selectedLog.route}
              </Text>
              {selectedLog.errorMessage ? (
                <Text size="sm" c="red">
                  <strong>{t('logs.modal.error')}:</strong> {selectedLog.errorMessage}
                </Text>
              ) : null}
              {selectedLog.routing ? (
                <Text size="sm" c="dimmed">
                  {selectedLog.routing.role === 'child' || selectedLog.routing.role === 'decider' ? (
                    <>
                      <strong>{selectedLog.routing.role === 'decider' ? 'Decider for' : 'Routed by'}:</strong>{' '}
                      <code>{selectedLog.routing.routerKey}</code>
                    </>
                  ) : (
                    <>
                      <strong>Routed to:</strong> <code>{selectedLog.routing.chosenModelKey}</code>
                    </>
                  )}{' '}
                  <span className="ds-badge ds-badge-info">{selectedLog.routing.decision}</span>
                  {selectedLog.routing.policy ? (
                    <span className="ds-badge" style={{ marginLeft: 4 }}>{selectedLog.routing.policy}</span>
                  ) : null}
                  {selectedLog.routing.mode === 'shadow' ? (
                    <span className="ds-badge ds-badge-warn" style={{ marginLeft: 4 }}>shadow</span>
                  ) : null}
                  {' — '}
                  {selectedLog.routing.reason}
                  {selectedLog.routing.shadow ? (
                    <>
                      {' '}(would route to <code>{selectedLog.routing.shadow.chosenModelKey}</code>)
                    </>
                  ) : null}
                </Text>
              ) : null}
              {selectedLog.routing && typeof selectedLog.routing.deciderLatencyMs === 'number' ? (() => {
                const routing = selectedLog.routing;
                // The router row's latency is decider + child; a child row's is the child alone.
                const isRouterRow = routing.role !== 'child' && routing.role !== 'decider';
                const share = isRouterRow
                  ? deciderLatencyShare(routing.deciderLatencyMs, selectedLog.latencyMs)
                  : null;
                const answer = describeDeciderAnswer(routing);
                return (
                  <Text size="sm" c="dimmed">
                    <strong>Decider:</strong>{' '}
                    {routing.deciderModelKey ? <code>{routing.deciderModelKey}</code> : null}
                    {routing.deciderLabel ? <> chose <code>{routing.deciderLabel}</code></> : null}
                    {answer ? ` (${answer})` : ''}
                    {' — '}
                    {Math.round(routing.deciderLatencyMs ?? 0)} ms before the routed call
                    {share !== null && selectedLog.latencyMs
                      ? `, ${share}% of this request's ${Math.round(selectedLog.latencyMs)} ms`
                      : ''}
                  </Text>
                );
              })() : null}
            </Stack>
          );

          const data: LlmRequestDetailData = {
            badges,
            banner,
            items,
            properties,
            raw: { request: selectedLog.providerRequest, response: selectedLog.providerResponse },
          };
          return data;
        })() : null}
      />
    </PageContainer>
  );
}

/* ───────────────────────── Overview Tab ───────────────────────── */

interface OverviewTabProps {
  model: ModelDetailDto;
  usage: UsageAggregateDto | null;
  totalCost: number;
  costCurrency: string;
  successRate: number;
  sparkData: number[];
  chartData: Array<{ date: string; Cost: number; Calls: number; Tokens: number }>;
  recentLogs: UsageLogDto[];
  dateFilter: ReturnType<typeof defaultDashboardDateFilter>;
  setDateFilter: (v: ReturnType<typeof defaultDashboardDateFilter>) => void;
  refreshing: boolean;
  /** `usage` is null until it is `ready`; `failed` shows a notice with a retry instead of zeros. */
  usageStatus: UsageStatus;
  onRefresh: () => void;
  onRetryUsage: () => void;
  onOpenLog: (l: UsageLogDto) => void;
  /** The summary of the model's settings beside the metrics; its rows open the Settings tab. */
  configCard: React.ReactNode;
}

/**
 * How the model is doing: calls, latency, spend, recent requests and who uses it. What the model is set to is one
 * summary card beside them (`configCard`); reading it in full and editing it is the Settings tab's.
 */
function OverviewTab({
  model,
  usage,
  totalCost,
  costCurrency,
  successRate,
  sparkData,
  chartData,
  recentLogs,
  dateFilter,
  setDateFilter,
  refreshing,
  usageStatus,
  onRefresh,
  onRetryUsage,
  onOpenLog,
  configCard,
}: OverviewTabProps) {
  const t = useTranslations('modelDetail');
  // Until the aggregate has arrived (or when it failed) a metric is unknown, not zero.
  const known = usage !== null;
  const periods: Array<{ id: 'last_day' | 'last_7_days' | 'last_30_days' | 'total'; label: string }> = [
    { id: 'last_day', label: '24h' },
    { id: 'last_7_days', label: '7d' },
    { id: 'last_30_days', label: '30d' },
    { id: 'total', label: 'All' },
  ];

  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr) 320px',
        gap: 16,
      }}
      className="ds-detail-grid"
    >
      {/* Left column */}
      <div className="ds-col ds-gap-md">
        {/* Performance card */}
        <div
          className="ds-card ds-card-pad-lg"
          style={{ position: 'relative', overflow: 'hidden' }}
          aria-busy={refreshing || undefined}
        >
          <RefreshIndicator active={refreshing} />
          <div className="ds-row-between" style={{ marginBottom: 14 }}>
            <div className="ds-h3">Performance · {periodLabel(dateFilter.period)}</div>
            <div className="ds-row ds-gap-xs">
              {periods.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() =>
                    setDateFilter({ period: p.id, dateRange: [null, null] })
                  }
                  className={`ds-period-btn ${dateFilter.period === p.id ? 'active' : ''}`}
                >
                  {p.label}
                </button>
              ))}
              <ActionIcon
                variant="subtle"
                color="gray"
                radius="md"
                size="md"
                loading={refreshing}
                onClick={onRefresh}
                aria-label="Refresh"
              >
                <IconRefresh size={14} stroke={1.7} />
              </ActionIcon>
            </div>
          </div>
          <div
            className="ds-row ds-gap-lg"
            style={{
              marginBottom: 18,
              paddingBottom: 18,
              borderBottom: '1px solid var(--ds-border-soft)',
              flexWrap: 'wrap',
            }}
          >
            <MetricBlock label="Total calls" value={known ? fmtNumber(usage?.totalCalls ?? 0) : '—'} />
            <MetricBlock label="Success rate" value={known ? `${successRate}` : '—'} unit={known ? '%' : undefined} />
            <MetricBlock
              label="Avg latency"
              value={usage?.avgLatencyMs != null ? `${Math.round(usage.avgLatencyMs)}` : '—'}
              unit={usage?.avgLatencyMs != null ? 'ms' : undefined}
            />
            <MetricBlock label="Tokens" value={known ? fmtNumber(usage?.totalTokens ?? 0) : '—'} />
            {usage?.totalCachedInputTokens ? (
              <MetricBlock
                label="Prompt cache hit rate"
                value={formatPercent(calcCacheHitRate(usage.totalInputTokens, usage.totalCachedInputTokens))}
              />
            ) : null}
            <MetricBlock
              label="Spend"
              value={totalCost > 0 ? fmtCurrency(totalCost, costCurrency) : '—'}
            />
            <MetricBlock label="Errors" value={known ? fmtNumber(usage?.errorCalls ?? 0) : '—'} />
          </div>
          {usageStatus === 'failed' ? (
            <div
              role="alert"
              data-testid="model-usage-failed"
              className="ds-row ds-gap-sm"
              style={{ marginBottom: 14, fontSize: 12.5, flexWrap: 'wrap' }}
            >
              <span className="ds-muted">{t('usageLoad.failed')}</span>
              <Button variant="subtle" size="xs" onClick={onRetryUsage}>
                {t('usageLoad.retry')}
              </Button>
            </div>
          ) : null}
          <div>
            <div className="ds-row-between" style={{ marginBottom: 8 }}>
              <span className="ds-muted" style={{ fontSize: 12 }}>
                Calls per period
              </span>
              <span className="ds-faint" style={{ fontSize: 11 }}>
                {chartData.length} buckets
              </span>
            </div>
            {chartData.length > 0 ? (
              <AreaChart
                h={140}
                data={chartData}
                dataKey="date"
                series={[{ name: 'Calls', color: 'teal.6' }]}
                curveType="monotone"
                // A single bucket (all traffic on one day) has no line to draw,
                // so show it as a point.
                withDots={chartData.length === 1}
                withGradient
                gridAxis="x"
                tickLine="x"
                tooltipAnimationDuration={150}
              />
            ) : (
              <Spark data={sparkData} height={120} color="var(--ds-accent)" />
            )}
          </div>
        </div>

        {/* Recent requests */}
        <div className="ds-card">
          <div className="ds-row-between" style={{ padding: '14px 18px' }}>
            <div className="ds-h3">Recent requests</div>
            <Button
              variant="subtle"
              size="xs"
              rightSection={<IconArrowRight size={12} stroke={1.7} />}
              component={Link}
              href="/dashboard/tracing"
            >
              Open tracing
            </Button>
          </div>
          {recentLogs.length === 0 ? (
            <div className="ds-empty" style={{ padding: 36 }}>
              <Text size="sm" c="dimmed">
                No recent requests yet.
              </Text>
            </div>
          ) : (
            <div className="ds-tbl-wrap">
              <table className="ds-tbl">
                <thead>
                  <tr>
                    <th>Request ID</th>
                    <th>Started</th>
                    <th style={{ textAlign: 'right' }}>Tokens</th>
                    <th style={{ textAlign: 'right' }}>Latency</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {recentLogs.map((l, i) => (
                    <tr
                      key={l._id ?? `${l.requestId}-${i}`}
                      className="clickable"
                      onClick={() => onOpenLog(l)}
                    >
                      <td
                        className="ds-mono"
                        style={{ fontSize: 12, color: 'var(--ds-text)' }}
                      >
                        {l.requestId ?? '—'}
                      </td>
                      <td
                        className="ds-muted"
                        style={{ fontSize: 12.5, whiteSpace: 'nowrap' }}
                      >
                        {l.createdAt ? relativeDate(l.createdAt) : '—'}
                      </td>
                      <td
                        className="ds-mono"
                        style={{
                          textAlign: 'right',
                          fontSize: 12,
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >
                        {fmtNumber(l.totalTokens)}
                      </td>
                      <td
                        className="ds-mono"
                        style={{
                          textAlign: 'right',
                          fontSize: 12,
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >
                        {l.latencyMs ? `${Math.round(l.latencyMs)}ms` : '—'}
                      </td>
                      <td>
                        <StatusBadge status={l.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Usage by user (usage_daily rollup, last 30 days) */}
        <UsageBreakdownCard modelId={model._id} costCurrency={costCurrency} />
      </div>

      {/* Right column: what the model is set to, one row per Settings section */}
      <div className="ds-col ds-gap-md">{configCard}</div>
    </div>
  );
}

function MetricBlock({
  label,
  value,
  unit,
}: {
  label: string;
  value: string;
  unit?: string;
}) {
  return (
    <div style={{ minWidth: 0 }}>
      <div className="ds-muted" style={{ fontSize: 12 }}>
        {label}
      </div>
      <div
        style={{
          display: 'flex',
          alignItems: 'baseline',
          gap: 4,
          marginTop: 4,
        }}
      >
        <span
          style={{
            fontSize: 22,
            fontWeight: 600,
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          {value}
        </span>
        {unit ? (
          <span className="ds-faint" style={{ fontSize: 12 }}>
            {unit}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/* ───────────────────────── Usage breakdown card ───────────────────────── */

function UsageBreakdownCard({
  modelId,
  costCurrency,
}: {
  modelId: string;
  costCurrency: string;
}) {
  const [groupBy, setGroupBy] = useState<string>('user');
  const [metadataKeyInput, setMetadataKeyInput] = useState('');
  const [breakdown, setBreakdown] = useState<UsageBreakdownDto | null>(null);
  const [loading, setLoading] = useState(true);
  const isMetadataMode = groupBy.startsWith('metadata.');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetch(`/api/models/${modelId}/usage/breakdown?groupBy=${encodeURIComponent(groupBy)}`)
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (!cancelled) setBreakdown(data?.breakdown ?? null);
      })
      .catch((error) => {
        console.error('Failed to load usage breakdown', error);
        if (!cancelled) setBreakdown(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [modelId, groupBy]);

  const entries = breakdown?.entries ?? [];

  return (
    <div className="ds-card">
      <div className="ds-row-between" style={{ padding: '14px 18px', flexWrap: 'wrap', gap: 8 }}>
        <div className="ds-h3">
          Usage by {
            groupBy === 'user'
              ? 'user'
              : `metadata: ${groupBy.slice('metadata.'.length)}`
          }
        </div>
        <div className="ds-row ds-gap-xs">
          <span className="ds-faint" style={{ fontSize: 11, marginRight: 6 }}>
            Last 30 days
          </span>
          {(
            [
              { id: 'user' as const, label: 'Users' },
            ]
          ).map((option) => (
            <button
              key={option.id}
              type="button"
              className={`ds-period-btn ${groupBy === option.id ? 'active' : ''}`}
              onClick={() => setGroupBy(option.id)}
            >
              {option.label}
            </button>
          ))}
          <button
            type="button"
            className={`ds-period-btn ${isMetadataMode ? 'active' : ''}`}
            onClick={() => {
              if (!isMetadataMode) setMetadataKeyInput('');
            }}
          >
            Metadata
          </button>
          {(isMetadataMode || metadataKeyInput) && (
            <input
              className="ds-input"
              style={{ width: 110, fontSize: 12 }}
              placeholder="key"
              value={metadataKeyInput}
              onChange={(e) => setMetadataKeyInput(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && metadataKeyInput.trim()) {
                  setGroupBy(`metadata.${metadataKeyInput.trim()}`);
                }
              }}
              onBlur={() => {
                if (metadataKeyInput.trim()) {
                  setGroupBy(`metadata.${metadataKeyInput.trim()}`);
                }
              }}
            />
          )}
        </div>
      </div>
      {loading ? (
        <Center py="lg">
          <Loader size="sm" color="teal" />
        </Center>
      ) : entries.length === 0 ? (
        <div className="ds-empty" style={{ padding: 36 }}>
          <Text size="sm" c="dimmed">
            No attributed usage yet. Attribution is collected from the daily
            usage rollup and starts with recent traffic.
          </Text>
        </div>
      ) : (
        <div className="ds-tbl-wrap">
          <table className="ds-tbl">
            <thead>
              <tr>
                <th>Name</th>
                <th style={{ textAlign: 'right' }}>Requests</th>
                <th style={{ textAlign: 'right' }}>Tokens</th>
                <th style={{ textAlign: 'right' }}>Cost</th>
                <th style={{ textAlign: 'right' }}>Errors</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => {
                const isUnattributed = entry.id === '';
                const primary = isUnattributed
                  ? 'Unattributed / legacy'
                  : entry.name || entry.label || entry.id;
                const secondary = !isUnattributed && entry.name && entry.label
                  ? entry.label
                  : null;
                return (
                  <tr key={entry.id || '__unattributed__'}>
                    <td style={{ fontSize: 12.5 }}>
                      <span className={isUnattributed ? 'ds-faint' : undefined}>
                        {primary}
                      </span>
                      {secondary ? (
                        <div className="ds-faint" style={{ fontSize: 11 }}>
                          {secondary}
                        </div>
                      ) : null}
                    </td>
                    <td
                      className="ds-mono"
                      style={{
                        textAlign: 'right',
                        fontSize: 12,
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      {fmtNumber(entry.requests)}
                    </td>
                    <td
                      className="ds-mono"
                      style={{
                        textAlign: 'right',
                        fontSize: 12,
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      {fmtNumber(entry.totalTokens)}
                    </td>
                    <td
                      className="ds-mono"
                      style={{
                        textAlign: 'right',
                        fontSize: 12,
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      {entry.costUsd > 0 ? fmtCurrency(entry.costUsd, costCurrency) : '—'}
                    </td>
                    <td
                      className="ds-mono"
                      style={{
                        textAlign: 'right',
                        fontSize: 12,
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      {fmtNumber(entry.errors)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ───────────────────────── Routing Tab (Dynamic LLM) ───────────────────────── */

function describeTarget(spec: { target?: IDynamicRoutingTarget; targetModelKey?: string }): string {
  const pool = spec.target?.pool;
  if (pool && pool.length > 0) {
    return `${spec.target?.policy ?? 'best-under-cap'}: ${pool.map((c) => c.modelKey).join(', ')}`;
  }
  return spec.target?.modelKey ?? spec.targetModelKey ?? '—';
}

function RoutingTab({
  modelId,
  config,
  logs,
  onOpenLog,
  onEdit,
}: {
  modelId: string;
  config: IDynamicRoutingConfig;
  logs: UsageLogDto[];
  onEdit: () => void;
  onOpenLog: (l: UsageLogDto) => void;
}) {
  const decisions = logs.filter((l) => l.routing);
  const guards = config.guards;
  // Rule-based routers without a complexity scorer never call a decider; keep their table as it was.
  const hasDecider = decisions.some((l) => typeof l.routing?.deciderLatencyMs === 'number');

  return (
    <>
    <RoutingAnalyticsPanel modelId={modelId} />
    <div
      style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 320px', gap: 16 }}
      className="ds-detail-grid"
    >
      {/* Left: decision log */}
      <div className="ds-card">
        <div className="ds-row-between" style={{ padding: '14px 18px' }}>
          <div className="ds-h3">Routing decisions</div>
          <span className="ds-faint" style={{ fontSize: 12 }}>
            {decisions.length} recent
          </span>
        </div>
        {decisions.length === 0 ? (
          <div className="ds-empty" style={{ padding: 36 }}>
            <Text size="sm" c="dimmed">
              No routing decisions recorded yet. Send a request to this model key to see how it
              routes.
            </Text>
          </div>
        ) : (
          <div className="ds-tbl-wrap">
            <table className="ds-tbl">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Routed to</th>
                  <th>Decision</th>
                  <th>Reason</th>
                  {hasDecider ? <th style={{ textAlign: 'right' }}>Decider</th> : null}
                  <th style={{ textAlign: 'right' }}>Latency</th>
                </tr>
              </thead>
              <tbody>
                {decisions.map((l, i) => (
                  <tr
                    key={l._id ?? `${l.requestId}-${i}`}
                    className="clickable"
                    onClick={() => onOpenLog(l)}
                  >
                    <td className="ds-muted" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                      {l.createdAt ? relativeDate(l.createdAt) : '—'}
                    </td>
                    <td className="ds-mono" style={{ fontSize: 12 }}>
                      {l.routing?.chosenModelKey ?? '—'}
                    </td>
                    <td>
                      <span
                        className={`ds-badge ${
                          l.routing?.decision === 'fallback' ? 'ds-badge-warn' : 'ds-badge-info'
                        }`}
                      >
                        {l.routing?.decision}
                        {l.routing?.matchedRuleLabel ? ` · ${l.routing.matchedRuleLabel}` : ''}
                        {l.routing?.deciderLabel ? ` · ${l.routing.deciderLabel}` : ''}
                      </span>
                      {l.routing?.guard ? (
                        <span className="ds-badge ds-badge-warn" style={{ marginLeft: 4 }}>{l.routing.guard}</span>
                      ) : null}
                      {l.routing?.mode === 'shadow' && l.routing.shadow ? (
                        <span className="ds-badge" style={{ marginLeft: 4 }}>shadow → {l.routing.shadow.chosenModelKey}</span>
                      ) : null}
                    </td>
                    <td className="ds-muted" style={{ fontSize: 12, maxWidth: 260 }}>
                      <span
                        style={{
                          display: 'inline-block',
                          maxWidth: 260,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {l.routing?.reason}
                      </span>
                    </td>
                    {hasDecider ? (
                      <td
                        className="ds-mono"
                        style={{ textAlign: 'right', fontSize: 12, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}
                        title={l.routing ? describeDeciderAnswer(l.routing) || undefined : undefined}
                      >
                        {typeof l.routing?.deciderLatencyMs === 'number' ? (
                          <>
                            {Math.round(l.routing.deciderLatencyMs)}ms
                            {deciderLatencyShare(l.routing.deciderLatencyMs, l.latencyMs) !== null ? (
                              <span className="ds-faint"> · {deciderLatencyShare(l.routing.deciderLatencyMs, l.latencyMs)}%</span>
                            ) : null}
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                    ) : null}
                    <td
                      className="ds-mono"
                      style={{ textAlign: 'right', fontSize: 12, fontVariantNumeric: 'tabular-nums' }}
                    >
                      {l.latencyMs ? `${Math.round(l.latencyMs)}ms` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Right: config summary */}
      <div className="ds-col ds-gap-md">
        <div className="ds-card ds-card-pad-lg">
          <div className="ds-row-between" style={{ marginBottom: 12 }}>
            <div className="ds-h4">Configuration</div>
            <Button variant="subtle" size="compact-xs" onClick={onEdit}>
              Edit routing
            </Button>
          </div>
          <Stack gap="xs">
            <div className="ds-row-between" style={{ fontSize: 12.5 }}>
              <span className="ds-muted">Strategy</span>
              <span className="ds-badge">{config.strategy}</span>
            </div>
            <div className="ds-row-between" style={{ fontSize: 12.5 }}>
              <span className="ds-muted">Default</span>
              <span className="ds-mono">{config.defaultModelKey}</span>
            </div>
            <div className="ds-row-between" style={{ fontSize: 12.5 }}>
              <span className="ds-muted">Fallback</span>
              <span className="ds-mono">{config.fallbackModelKey || '—'}</span>
            </div>
            {config.defaultTarget?.pool ? (
              <div className="ds-row-between" style={{ fontSize: 12.5 }}>
                <span className="ds-muted">Default pool</span>
                <span className="ds-mono" style={{ textAlign: 'right' }}>{describeTarget({ target: config.defaultTarget })}</span>
              </div>
            ) : null}
            <div className="ds-row-between" style={{ fontSize: 12.5 }}>
              <span className="ds-muted">Mode</span>
              <span className="ds-badge">
                {config.mode === 'shadow'
                  ? 'shadow'
                  : config.canaryPercent !== undefined && config.canaryPercent < 100
                    ? `canary ${config.canaryPercent}%`
                    : 'enforce'}
              </span>
            </div>
          </Stack>
        </div>

        {guards ? (
          <div className="ds-card ds-card-pad-lg">
            <div className="ds-h4" style={{ marginBottom: 12 }}>
              Cost guards
            </div>
            <Stack gap="xs">
              {guards.maxCostPerRequestUsd !== undefined ? (
                <div className="ds-row-between" style={{ fontSize: 12.5 }}>
                  <span className="ds-muted">Max / request</span>
                  <span className="ds-mono">${guards.maxCostPerRequestUsd}</span>
                </div>
              ) : null}
              {guards.conversationBudgetUsd !== undefined ? (
                <div className="ds-row-between" style={{ fontSize: 12.5 }}>
                  <span className="ds-muted">Per conversation</span>
                  <span className="ds-mono">${guards.conversationBudgetUsd}</span>
                </div>
              ) : null}
              {guards.budget ? (
                <div className="ds-row-between" style={{ fontSize: 12.5 }}>
                  <span className="ds-muted">Budget</span>
                  <span className="ds-mono">
                    ${guards.budget.limitUsd} / {guards.budget.windowHours}h · {guards.budget.onExceeded ?? 'cheapest'}
                  </span>
                </div>
              ) : null}
              {guards.economyModelKey ? (
                <div className="ds-row-between" style={{ fontSize: 12.5 }}>
                  <span className="ds-muted">Economy model</span>
                  <span className="ds-mono">{guards.economyModelKey}</span>
                </div>
              ) : null}
            </Stack>
          </div>
        ) : null}

        {config.strategy === 'rule-based' ? (
          <div className="ds-card ds-card-pad-lg">
            <div className="ds-h4" style={{ marginBottom: 12 }}>
              Rules ({config.rules?.length ?? 0})
            </div>
            <Stack gap="sm">
              {(config.rules ?? []).map((rule, i) => (
                <div
                  key={i}
                  style={{
                    fontSize: 12.5,
                    borderTop: i ? '1px solid var(--ds-border-soft)' : 'none',
                    paddingTop: i ? 8 : 0,
                  }}
                >
                  <div className="ds-row-between">
                    <span style={{ fontWeight: 500 }}>{rule.label || `rule ${i + 1}`}</span>
                    <span className="ds-mono ds-faint">→ {describeTarget(rule)}</span>
                  </div>
                  <div className="ds-faint" style={{ fontSize: 11.5, marginTop: 2 }}>
                    {(rule.matchType ?? 'all') === 'any' ? 'any of: ' : 'all of: '}
                    {rule.conditions
                      .map((c) => `${c.signal} ${c.operator}${c.value !== undefined ? ` ${c.value}` : ''}`)
                      .join(' , ')}
                  </div>
                </div>
              ))}
            </Stack>
          </div>
        ) : (
          <div className="ds-card ds-card-pad-lg">
            <div className="ds-h4" style={{ marginBottom: 12 }}>
              Decider
            </div>
            <div className="ds-row-between" style={{ fontSize: 12.5, marginBottom: 8 }}>
              <span className="ds-muted">Model</span>
              <span className="ds-mono">{config.decider?.modelKey}</span>
            </div>
            <Stack gap="sm">
              {(config.decider?.labels ?? []).map((label, i) => (
                <div
                  key={i}
                  style={{
                    fontSize: 12.5,
                    borderTop: i ? '1px solid var(--ds-border-soft)' : 'none',
                    paddingTop: i ? 8 : 0,
                  }}
                >
                  <div className="ds-row-between">
                    <span style={{ fontWeight: 500 }}>{label.label}</span>
                    <span className="ds-mono ds-faint">→ {describeTarget(label)}</span>
                  </div>
                  {label.description ? (
                    <div className="ds-faint" style={{ fontSize: 11.5, marginTop: 2 }}>
                      {label.description}
                    </div>
                  ) : null}
                </div>
              ))}
            </Stack>
          </div>
        )}
      </div>
    </div>
    </>
  );
}

/* ───────────────────────── Logs Tab ───────────────────────── */

interface LogsTabProps {
  logs: UsageLogDto[];
  loading: boolean;
  page: number;
  pageSize: number;
  setPage: (n: number) => void;
  setPageSize: (n: number) => void;
  hasMore: boolean;
  query: string;
  setQuery: (v: string) => void;
  level: 'all' | 'error';
  setLevel: (v: 'all' | 'error') => void;
  /** A personal-device model: adds the "Served by" column and its filter. */
  showServed?: boolean;
  servedFilter?: ServedFilter;
  setServedFilter?: (v: ServedFilter) => void;
  onOpen: (l: UsageLogDto) => void;
  tLogs: ReturnType<typeof useTranslations>;
  costCurrency: string;
}

function LogsTab({
  logs,
  loading,
  page,
  pageSize,
  setPage,
  setPageSize,
  hasMore,
  query,
  setQuery,
  level,
  setLevel,
  showServed = false,
  servedFilter = 'all',
  setServedFilter,
  onOpen,
  tLogs,
}: LogsTabProps) {
  return (
    <div className="ds-card" style={{ overflow: 'hidden' }}>
      <Toolbar
        searchValue={query}
        onSearchChange={setQuery}
        searchPlaceholder="Filter logs…"
      >
        <select
          className="ds-select"
          value={level}
          onChange={(e) => setLevel(e.target.value as 'all' | 'error')}
          style={{ minWidth: 120 }}
        >
          <option value="all">All levels</option>
          <option value="error">Errors only</option>
        </select>
        {showServed ? (
          <select
            className="ds-select"
            aria-label={tLogs('device.filterLabel')}
            value={servedFilter}
            onChange={(e) => setServedFilter?.(e.target.value as ServedFilter)}
            style={{ minWidth: 140 }}
          >
            <option value="all">{tLogs('device.filterAll')}</option>
            <option value="device">{tLogs('device.filterDevice')}</option>
            <option value="fallback">{tLogs('device.filterFallback')}</option>
          </select>
        ) : null}
        <div style={{ flex: 1 }} />
        <div className="ds-row ds-gap-xs">
          {PAGE_SIZE_OPTIONS.map((s) => (
            <button
              key={s}
              type="button"
              className={`ds-period-btn ${pageSize === s ? 'active' : ''}`}
              onClick={() => {
                setPageSize(s);
                setPage(1);
              }}
            >
              {s}/page
            </button>
          ))}
        </div>
      </Toolbar>

      {loading ? (
        <Center py="xl">
          <Loader size="sm" color="teal" />
        </Center>
      ) : logs.length === 0 ? (
        <div className="ds-empty" style={{ padding: 48 }}>
          <Text size="sm" c="dimmed">
            {tLogs('logs.empty')}
          </Text>
        </div>
      ) : (
        <div className="ds-tbl-wrap">
          <table className="ds-tbl">
            <thead>
              <tr>
                <th>{tLogs('logs.timestamp')}</th>
                <th>{tLogs('logs.route')}</th>
                <th>{tLogs('logs.status')}</th>
                {showServed ? <th>{tLogs('device.servedBy')}</th> : null}
                <th>{tLogs('logs.finishReason')}</th>
                <th style={{ textAlign: 'right' }}>{tLogs('logs.latency')}</th>
                <th style={{ textAlign: 'right' }}>{tLogs('logs.tokens')}</th>
                <th>Request ID</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((l) => (
                <tr
                  key={l._id ?? `${l.route}-${l.createdAt}`}
                  className="clickable"
                  onClick={() => onOpen(l)}
                >
                  <td className="ds-muted" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                    {l.createdAt ? new Date(l.createdAt).toLocaleString() : '—'}
                  </td>
                  <td className="ds-mono" style={{ fontSize: 12 }}>
                    {l.route}
                  </td>
                  <td>
                    <div className="ds-row ds-gap-xs">
                      <StatusBadge status={l.status} />
                      {l.cacheHit === true ? (
                        <span className="ds-badge ds-badge-teal">cache</span>
                      ) : null}
                    </div>
                  </td>
                  {showServed ? (
                    <td style={{ fontSize: 12 }}>
                      <ServedCell log={l} />
                    </td>
                  ) : null}
                  <td style={{ fontSize: 12 }}>
                    {l.finishReason ? (
                      <span
                        className={`ds-badge ${
                          isAbnormalFinishReason(l.finishReason) ? 'ds-badge-warn' : ''
                        }`}
                      >
                        {l.finishReason}
                      </span>
                    ) : (
                      <span className="ds-faint">{tLogs('logs.finishReasonNone')}</span>
                    )}
                  </td>
                  <td
                    className="ds-mono"
                    style={{
                      textAlign: 'right',
                      fontSize: 12,
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    {l.latencyMs ? `${Math.round(l.latencyMs)}ms` : '—'}
                  </td>
                  <td
                    className="ds-mono"
                    style={{
                      textAlign: 'right',
                      fontSize: 12,
                      fontVariantNumeric: 'tabular-nums',
                    }}
                  >
                    {l.totalTokens.toLocaleString()}
                    {l.reasoningTokens ? (
                      // Reasoning tokens are a subset of outputTokens (never billed or
                      // summed separately), so this renders as a muted annotation under
                      // the total rather than a value that would inflate it.
                      <div className="ds-faint" style={{ fontSize: 10.5, fontWeight: 400 }}>
                        {tLogs('logs.reasoningTokens', {
                          count: l.reasoningTokens.toLocaleString(),
                        })}
                      </div>
                    ) : null}
                  </td>
                  <td className="ds-mono ds-faint" style={{ fontSize: 12 }}>
                    {l.requestId ?? '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div
        className="ds-row-between"
        style={{
          padding: '12px 18px',
          borderTop: '1px solid var(--ds-border-soft)',
          fontSize: 12.5,
          color: 'var(--ds-text-muted)',
        }}
      >
        <span>Page {page}</span>
        <div className="ds-row ds-gap-sm">
          <Button
            variant="default"
            size="xs"
            disabled={page <= 1 || loading}
            leftSection={<IconChevronLeft size={12} />}
            onClick={() => setPage(Math.max(1, page - 1))}
          >
            Prev
          </Button>
          <Button
            variant="default"
            size="xs"
            disabled={!hasMore || loading}
            rightSection={<IconChevronRight size={12} />}
            onClick={() => setPage(page + 1)}
          >
            Next
          </Button>
        </div>
      </div>
    </div>
  );
}

/* ───────────────────────── API (endpoint and code samples) Tab ───────────────────────── */

/**
 * How to call the model: its endpoint and key for every category, and code samples where there is one shape of
 * request to show (chat, in both dialects, and embeddings). The other categories take files or their own bodies; their
 * endpoint and key are what a caller needs from this page, and the docs have the rest.
 */
function ApiTab({ model }: { model: ModelDetailDto }) {
  const t = useTranslations('modelDetail');
  const base =
    typeof window !== 'undefined' ? window.location.origin : 'https://your-host';
  const isLlm = model.category === 'llm';
  const isEmbedding = model.category === 'embedding';
  const endpointPath = modelEndpointPath(model.category);
  // Only LLMs have two dialects: `/v1/messages` serves chat, nothing else.
  const [dialect, setDialect] = useState<'openai' | 'anthropic'>('openai');
  const showAnthropic = isLlm && dialect === 'anthropic';

  const curl = isLlm
    ? `curl -X POST ${base}/api/client/v1/chat/completions \\
  -H "Authorization: Bearer YOUR_API_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${model.key}",
    "messages": [
      { "role": "system", "content": "You are a helpful assistant." },
      { "role": "user",   "content": "Hello!" }
    ],
    "temperature": 0.7
  }'`
    : `curl -X POST ${base}/api/client/v1/embeddings \\
  -H "Authorization: Bearer YOUR_API_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${model.key}",
    "input": "The quick brown fox"
  }'`;

  const ts = isLlm
    ? `import ConsoleClient from '@cognipeer/console-sdk';

const client = new ConsoleClient({
  apiKey: 'YOUR_API_TOKEN',
  baseUrl: '${base}',
});

const response = await client.chat.completions({
  model: '${model.key}',
  messages: [{ role: 'user', content: 'Hello!' }],
});

console.log(response.choices[0].message.content);`
    : `import ConsoleClient from '@cognipeer/console-sdk';

const client = new ConsoleClient({
  apiKey: 'YOUR_API_TOKEN',
  baseUrl: '${base}',
});

const response = await client.embeddings.create({
  model: '${model.key}',
  input: 'The quick brown fox',
});

console.log(response.data[0].embedding);`;

  const python = isLlm
    ? `import httpx

response = httpx.post(
    "${base}/api/client/v1/chat/completions",
    headers={"Authorization": "Bearer YOUR_API_TOKEN"},
    json={
        "model": "${model.key}",
        "messages": [{"role": "user", "content": "Hello!"}],
    },
)
print(response.json()["choices"][0]["message"]["content"])`
    : `import httpx

response = httpx.post(
    "${base}/api/client/v1/embeddings",
    headers={"Authorization": "Bearer YOUR_API_TOKEN"},
    json={"model": "${model.key}", "input": "The quick brown fox"},
)
print(response.json()["data"][0]["embedding"][:5])`;

  const openai = isLlm
    ? `from openai import OpenAI

client = OpenAI(
    api_key="YOUR_API_TOKEN",
    base_url="${base}/api/client/v1",
)

response = client.chat.completions.create(
    model="${model.key}",
    messages=[{"role": "user", "content": "Hello!"}],
)
print(response.choices[0].message.content)`
    : null;

  /**
   * Anthropic Messages, against the same Model Hub model.
   *
   * Two things here trip everyone up once and are worth being explicit about in
   * the copyable snippet rather than in prose nobody reads:
   *
   *  - the SDK appends `/v1/messages` to its base URL itself, so the base stops
   *    at `/api/client` — not at `/api/client/v1`, and not at the full path;
   *  - the SDK's `apiKey` option sends `x-api-key`, which this API does not
   *    accept. `authToken` is the one that sends `Authorization: Bearer`, which
   *    is what a Console token needs.
   */
  const anthropicBase = `${base}/api/client`;

  const anthropicCurl = `curl -X POST ${base}/api/client/v1/messages \\
  -H "Authorization: Bearer YOUR_API_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${model.key}",
    "max_tokens": 1024,
    "system": "You are a helpful assistant.",
    "messages": [
      { "role": "user", "content": "Hello!" }
    ]
  }'`;

  const anthropicPython = `from anthropic import Anthropic

client = Anthropic(
    # The SDK appends /v1/messages itself — stop the base URL at /api/client.
    base_url="${anthropicBase}",
    # auth_token sends "Authorization: Bearer". api_key would send x-api-key,
    # which this API does not accept.
    auth_token="YOUR_API_TOKEN",
)

message = client.messages.create(
    model="${model.key}",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Hello!"}],
)
print(message.content[0].text)`;

  const anthropicTs = `import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({
  // The SDK appends /v1/messages itself — stop the base URL at /api/client.
  baseURL: '${anthropicBase}',
  // authToken sends "Authorization: Bearer". apiKey would send x-api-key,
  // which this API does not accept.
  authToken: 'YOUR_API_TOKEN',
});

const message = await client.messages.create({
  model: '${model.key}',
  max_tokens: 1024,
  messages: [{ role: 'user', content: 'Hello!' }],
});

console.log(message.content[0].type === 'text' ? message.content[0].text : '');`;

  const anthropicEnv = `# Point any Messages-API client at this model
export ANTHROPIC_BASE_URL="${anthropicBase}"
export ANTHROPIC_AUTH_TOKEN="YOUR_API_TOKEN"
export ANTHROPIC_MODEL="${model.key}"`;

  return (
    <div className="ds-col ds-gap-md" data-testid="model-api-tab">
      {!isLlm && endpointPath ? (
        <div className="ds-card ds-card-pad-lg">
          <div className="ds-h4">{t('api.endpoint')}</div>
          <p className="ds-muted" style={{ fontSize: 12.5, margin: '4px 0 10px' }}>{t('api.endpointHint')}</p>
          <Code style={{ fontSize: 12 }} data-testid="model-api-endpoint">{`POST ${base}${endpointPath}`}</Code>
        </div>
      ) : null}

      {isLlm ? (
        <div className="ds-card ds-card-pad-lg">
          <div className="ds-row-between" style={{ marginBottom: 10, gap: 16, flexWrap: 'wrap' }}>
            <div>
              <div className="ds-h4">API dialect</div>
              <p className="ds-muted" style={{ fontSize: 12.5, margin: '4px 0 0' }}>
                {showAnthropic
                  ? 'Anthropic Messages, translated at the edge onto the same model — guardrails, quota and usage logging are identical. Prompt-cache breakpoints and extended thinking have no equivalent in the internal schema and are not carried across.'
                  : 'The native schema of this API. Everything the platform does internally speaks it, so nothing is translated.'}
              </p>
            </div>
            <SegmentedControl
              size="xs"
              value={dialect}
              onChange={(v) => setDialect(v as 'openai' | 'anthropic')}
              data={[
                { value: 'openai', label: 'OpenAI' },
                { value: 'anthropic', label: 'Anthropic Messages' },
              ]}
            />
          </div>
          <Code style={{ fontSize: 12 }}>
            {showAnthropic ? `POST ${base}/api/client/v1/messages` : `POST ${base}/api/client/v1/chat/completions`}
          </Code>
        </div>
      ) : null}

      <div className="ds-card ds-card-pad-lg">
        <div className="ds-h4" style={{ marginBottom: 8 }}>
          Model key
        </div>
        <div className="ds-row ds-gap-sm">
          <Code style={{ flex: 1, fontSize: 12 }}>{model.key}</Code>
          <CopyButton value={model.key} timeout={1500}>
            {({ copied, copy }) => (
              <Button
                size="xs"
                variant={copied ? 'filled' : 'default'}
                color={copied ? 'teal' : undefined}
                leftSection={
                  copied ? (
                    <IconCheck size={12} stroke={2} />
                  ) : (
                    <IconCopy size={12} stroke={1.7} />
                  )
                }
                onClick={copy}
              >
                {copied ? 'Copied' : 'Copy'}
              </Button>
            )}
          </CopyButton>
        </div>
      </div>

      {showAnthropic ? (
        <>
          <CodeBlock title="Environment — any Messages-API client" code={anthropicEnv} />
          <CodeBlock title="cURL — Messages" code={anthropicCurl} />
          <CodeBlock title="Python — anthropic SDK" code={anthropicPython} />
          <CodeBlock title="TypeScript — @anthropic-ai/sdk" code={anthropicTs} />
        </>
      ) : isLlm || isEmbedding ? (
        <>
          <CodeBlock title={`cURL — ${isLlm ? 'Chat completion' : 'Embeddings'}`} code={curl} />
          <CodeBlock
            title={`TypeScript SDK — ${isLlm ? 'Chat completion' : 'Embeddings'}`}
            code={ts}
          />
          <CodeBlock
            title={`Python (httpx) — ${isLlm ? 'Chat completion' : 'Embeddings'}`}
            code={python}
          />
          {openai ? <CodeBlock title="Python — OpenAI compatible" code={openai} /> : null}
        </>
      ) : null}
    </div>
  );
}

function CodeBlock({ title, code }: { title: string; code: string }) {
  return (
    <div className="ds-card ds-card-pad-lg">
      <div className="ds-row-between" style={{ marginBottom: 10 }}>
        <div className="ds-h4">{title}</div>
        <CopyButton value={code} timeout={1500}>
          {({ copied, copy }) => (
            <Button
              variant="default"
              size="xs"
              leftSection={
                copied ? (
                  <IconCheck size={12} stroke={2} />
                ) : (
                  <IconCopy size={12} stroke={1.7} />
                )
              }
              onClick={copy}
            >
              {copied ? 'Copied' : 'Copy'}
            </Button>
          )}
        </CopyButton>
      </div>
      <Code block style={{ fontSize: 12, whiteSpace: 'pre' }}>
        {code}
      </Code>
    </div>
  );
}

function periodLabel(period: string): string {
  switch (period) {
    case 'total':
      return 'all time';
    case 'last_day':
      return 'last 24h';
    case 'last_7_days':
      return 'last 7 days';
    case 'last_30_days':
      return 'last 30 days';
    case 'custom':
      return 'custom range';
    default:
      return period;
  }
}
