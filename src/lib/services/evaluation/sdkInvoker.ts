/**
 * Evaluation SDK invoker — runs model targets and llm-judges directly against
 * @cognipeer/agent-sdk's native providers instead of the gateway inference
 * funnel (`handleChatCompletion`), so evaluation suites exercise the provider
 * wire faithfully on ALL providers (the gateway path narrows params through
 * its allow-list and LangChain adapter quirks).
 *
 * Provider resolution REUSES the platform's canonical credential path:
 * `getModelByKey` (models service) resolves the hub model, then
 * `loadProviderRuntimeData` (providers service) loads the provider record and
 * DECRYPTS its credentials — no crypto is re-implemented here. The decrypted
 * record is mapped onto an agent-sdk `ProviderConfig`:
 *
 *   console driver        → agent-sdk provider
 *   'openai'              → 'openai'             (apiKey, organization?)
 *   'openai-compatible'   → 'openai-compatible'  (apiKey, baseURL = settings.baseUrl)
 *   'together'            → 'openai-compatible'  (apiKey, baseURL = api.together.xyz/v1)
 *   'azure'               → 'azure'              (apiKey, endpoint from settings.instanceName,
 *                                                 deploymentName, apiVersion)
 *   'bedrock'             → 'bedrock'            (region = settings.region, accessKeyId,
 *                                                 secretAccessKey, sessionToken?)
 *   'vertex'              → 'vertex'             (projectId/location from settings,
 *                                                 serviceAccountJson = credentials.serviceAccountKey)
 *   anything else         → SdkProviderMappingError (typed) — the evaluation
 *                           adapter falls back to the gateway invoker.
 *
 * Azure-behind-openai-compatible (a resource's `/openai/v1` base URL stored on
 * an 'openai-compatible' record — the console convention for the v1 surface)
 * needs no special case: it maps to 'openai-compatible' with that baseURL.
 * Dynamic-routing models ('dynamic' driver) and non-llm categories also raise
 * SdkProviderMappingError so the gateway keeps owning their semantics/errors.
 *
 * INTENTIONAL: this path writes NO model_usage_logs / usage_daily rows —
 * evaluation runs must not pollute production spend/usage reporting (the
 * gateway path does log; that difference is by design). Run items still carry
 * the measured per-invocation usage/cost via the adapter's pricing math.
 *
 * The model's "Cache prompts" switch is applied as in the gateway (`withPromptCaching`), so an evaluation of a
 * Bedrock / Vertex Claude model measures the cached cost profile production runs under.
 *
 * The call is sized like a gateway call: the output limit comes from
 * `resolveNativeCall` (the native client's own resolver: caller cap > the
 * model's "Default max tokens" > driver default, thinking headroom, model
 * maximum) and the hub model's reasoning default is sent, so an evaluation
 * measures the model as production runs it. The finish reason is returned so
 * the adapter can tell a cut-off answer from a finished one.
 */

import { createProvider } from '@cognipeer/agent-sdk';
import { toGatewayUsage } from '@/lib/services/models/gatewayUsage';
import type {
  ChatCompletionRequest,
  FinishReason,
  ProviderConfig,
  ProviderToolCall,
  ProviderToolDefinition,
  TokenUsage as SdkTokenUsage,
  UnifiedMessage,
} from '@cognipeer/agent-sdk';
import { modelDefaultReasoning, normalizeNativeReasoning, resolveNativeCall, withPromptCaching } from '@/lib/providers/contracts/nativeClients';
import { ModelNotFoundError } from '@/lib/providers/contracts/upstreamError';
import { azureApiVersion, predatesAzureResponses } from '@/lib/providers/contracts/azureApiVersion';
import { openAiResponseFormatToNative } from '@/lib/services/models/openaiAdapter';
import { modelMaxOutputTokens } from '@/lib/services/models/outputLimits';
import { resolveUnsupportedParamNames } from '@/lib/providers/unsupportedParams';
import { resolveUpstreamApi, upstreamTargetOf } from '@/lib/services/models/upstreamApi';
import { primaryReplicaModel } from '@/lib/services/models/replicaPool';
import { ManagedProviderError } from '@/lib/services/providers/managedProviderErrors';
import { assertProviderEnabled, loadProviderRuntimeData } from '@/lib/services/providers/providerService';
import { getModelByKey } from '@/lib/services/models/modelService';
import { getDynamicRoutingConfig } from '@/lib/services/models/dynamicRouting';
import { assertServiceEnabled } from '@/lib/services/availability/serviceAvailability';
import type { IModel } from '@/lib/database';
import type { EvalToolDefinition, NormalizedToolCall } from './types';

const TOGETHER_BASE_URL = 'https://api.together.xyz/v1';

/**
 * Typed "this model cannot run on the SDK path" error. The evaluation adapter
 * catches EXACTLY this class to fall back to the gateway invoker; every other
 * error (auth failures, provider 4xx/5xx, model-not-found, decrypt failures)
 * surfaces as the per-item error, same as the gateway path would.
 */
export class SdkProviderMappingError extends Error {
  readonly driver: string;

  constructor(driver: string, reason: string) {
    super(`Model provider driver "${driver}" cannot be invoked via agent-sdk: ${reason}`);
    this.name = 'SdkProviderMappingError';
    this.driver = driver;
  }
}

export interface SdkInvokeContext {
  tenantDbName: string;
  projectId: string;
}

/**
 * Sampling parameters a target pins through its `defaultParams` (R9). OPT-IN: absent keys leave
 * the hub model's own settings in force, so other callers of `invokeChatViaSdk` are unchanged.
 */
export interface SdkSamplingParams {
  temperature?: number;
  topP?: number;
  seed?: number;
  stop?: string[];
  presencePenalty?: number;
  frequencyPenalty?: number;
}

/** Usage snapshot in the shape the adapter's `toEvalUsage` pricing path takes. */
export interface SdkUsageSnapshot {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cachedWriteTokens?: number;
  reasoningTokens?: number;
}

export interface SdkChatResult {
  text: string;
  toolCalls: NormalizedToolCall[];
  usage?: SdkUsageSnapshot;
  latencyMs: number;
  raw: unknown;
  /** Why the model stopped; `length` = cut off at the output limit. Absent when the provider said nothing. */
  finishReason?: FinishReason;
  /** The provider's own stop reason (`max_tokens`, `length`, `MAX_TOKENS` ...), for diagnostics. */
  rawFinishReason?: string;
  /** The output limit the call was sent with; absent when none was sent (the provider's maximum applied). */
  outputTokenLimit?: number;
}

/** Model + provider config resolved once so per-item calls skip the DB. */
export interface PreparedSdkInvocation {
  model: IModel;
  config: ProviderConfig;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

/**
 * Resolve the agent-sdk ProviderConfig for a hub model using the EXISTING
 * provider record + decrypt path (`loadProviderRuntimeData`). Throws
 * SdkProviderMappingError when the model/driver has no native SDK equivalent
 * (unknown driver, dynamic router, non-llm category, missing required config
 * field) — the caller falls back to the gateway, which owns the canonical
 * error message for those states.
 *
 * `openai` / `azure` are pinned to the model's "Upstream API" (Chat Completions
 * unless the operator chose Responses), as the gateway pins them: left on the
 * SDK's `auto`, a request carrying `reasoning` (the hub model's reasoning
 * default, sent below) would move an o-series / gpt-5 model to the Responses
 * API, and an Azure api-version without that route would answer 404.
 */
export async function resolveSdkProviderConfig(
  tenantDbName: string,
  model: IModel,
  projectId?: string,
): Promise<ProviderConfig> {
  await assertServiceEnabled({ tenantId: model.tenantId, tenantDbName }, 'models');
  if (getDynamicRoutingConfig(model)) {
    throw new SdkProviderMappingError('dynamic', 'dynamic-routing models resolve through the gateway');
  }
  if (model.category !== 'llm') {
    throw new SdkProviderMappingError(
      model.providerDriver ?? 'unknown',
      `category "${model.category}" is not a chat model`,
    );
  }

  let loaded: Awaited<ReturnType<typeof loadProviderRuntimeData>>;
  try {
    loaded = await loadProviderRuntimeData(tenantDbName, {
      tenantId: model.tenantId,
      key: primaryReplicaModel(model).providerKey,
      projectId: projectId ?? model.projectId,
    });
  } catch (error) {
    // A managed provider has no credentials to hand to an SDK: the gateway meters it.
    if (error instanceof ManagedProviderError) {
      throw new SdkProviderMappingError(model.providerDriver ?? 'unknown', 'managed providers resolve through the gateway');
    }
    throw error;
  }
  const { record, credentials } = loaded;
  assertProviderEnabled(record);
  const creds = asRecord(credentials);
  const settings = asRecord(record.settings);

  const require = (value: string | undefined, field: string): string => {
    if (value === undefined) {
      throw new SdkProviderMappingError(record.driver, `provider record is missing "${field}"`);
    }
    return value;
  };

  switch (record.driver) {
    case 'openai': {
      const organization = nonEmptyString(settings.organization);
      return {
        provider: 'openai',
        apiKey: require(nonEmptyString(creds.apiKey), 'apiKey'),
        ...(organization ? { organization } : {}),
        api: resolveUpstreamApi(model.settings, upstreamTargetOf('openai', settings, primaryReplicaModel(model).modelId)),
      };
    }
    case 'openai-compatible':
      return {
        provider: 'openai-compatible',
        apiKey: require(nonEmptyString(creds.apiKey), 'apiKey'),
        baseURL: require(nonEmptyString(settings.baseUrl), 'baseUrl'),
      };
    case 'together':
      return {
        provider: 'openai-compatible',
        apiKey: require(nonEmptyString(creds.apiKey), 'apiKey'),
        baseURL: TOGETHER_BASE_URL,
      };
    case 'azure': {
      const instanceName = require(nonEmptyString(settings.instanceName), 'instanceName');
      // The gateway's own resolution (the model's `azureApiVersion`, the Responses upgrade of an older provider
      // version), so an evaluation runs on the same Azure API as production.
      const apiVersion = azureApiVersion(require(nonEmptyString(settings.apiVersion), 'apiVersion'), model.settings);
      // The Responses route exists on Azure from api-version 2025-03-01-preview; an older dated version has none.
      const hasResponsesRoute = !predatesAzureResponses(apiVersion);
      // One deployment, resolved as the gateway does (`deploymentFor`): the one the model names, else the provider's
      // default. The call goes to it and the API is chosen for it, so the two can never name different deployments.
      const deploymentName = nonEmptyString(primaryReplicaModel(model).modelId)?.trim()
        ?? require(nonEmptyString(settings.deploymentName), 'deploymentName').trim();
      return {
        provider: 'azure',
        apiKey: require(nonEmptyString(creds.apiKey), 'apiKey'),
        endpoint: `https://${instanceName}.openai.azure.com`,
        deploymentName,
        apiVersion,
        api: hasResponsesRoute
          ? resolveUpstreamApi(model.settings, upstreamTargetOf('azure', settings, deploymentName))
          : 'chat',
      };
    }
    case 'bedrock': {
      const sessionToken = nonEmptyString(creds.sessionToken);
      return withPromptCaching({
        provider: 'bedrock',
        region: require(nonEmptyString(settings.region), 'region'),
        accessKeyId: require(nonEmptyString(creds.accessKeyId), 'accessKeyId'),
        secretAccessKey: require(nonEmptyString(creds.secretAccessKey), 'secretAccessKey'),
        ...(sessionToken ? { sessionToken } : {}),
      }, 'bedrock', primaryReplicaModel(model).modelId, model.settings);
    }
    case 'vertex': {
      const serviceAccountJson = nonEmptyString(creds.serviceAccountKey);
      return withPromptCaching({
        provider: 'vertex',
        projectId: require(nonEmptyString(settings.projectId), 'projectId'),
        location: require(nonEmptyString(settings.location), 'location'),
        ...(serviceAccountJson ? { serviceAccountJson } : {}),
      }, 'vertex', primaryReplicaModel(model).modelId, model.settings);
    }
    default:
      throw new SdkProviderMappingError(record.driver, 'no native agent-sdk provider for this driver');
  }
}

/**
 * Resolve model + provider config once per invoker so per-item invocations
 * avoid a DB read + decrypt each. Model-not-found deliberately throws the
 * gateway's own error (it is a runtime error, not a mapping failure).
 */
export async function prepareSdkInvocation(
  ctx: SdkInvokeContext,
  modelKey: string,
): Promise<PreparedSdkInvocation> {
  const model = await getModelByKey(ctx.tenantDbName, modelKey, ctx.projectId);
  if (!model) {
    throw new ModelNotFoundError(modelKey);
  }
  const config = await resolveSdkProviderConfig(ctx.tenantDbName, model, ctx.projectId);
  return { model, config };
}

function coerceContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  return JSON.stringify(value);
}

/**
 * Convert OpenAI-wire messages (the `toProviderMessages` output shape) into
 * the SDK's UnifiedMessage[]. Assistant `tool_calls` entries become
 * `toolCalls` ({id, name, arguments:string}); tool rows keep their
 * `tool_call_id` linkage as `toolCallId`.
 */
export function toUnifiedMessages(wire: Array<Record<string, unknown>>): UnifiedMessage[] {
  return wire.map((row) => {
    const role = row.role as UnifiedMessage['role'];
    const content = coerceContent(row.content);

    if (role === 'assistant' && Array.isArray(row.tool_calls) && row.tool_calls.length > 0) {
      const toolCalls: ProviderToolCall[] = (row.tool_calls as Array<Record<string, unknown>>).map(
        (call, index) => {
          const fn = asRecord(call.function);
          return {
            id: nonEmptyString(call.id) ?? `call_${index + 1}`,
            name: typeof fn.name === 'string' ? fn.name : '',
            arguments:
              typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
          };
        },
      );
      return { role, content, toolCalls };
    }

    if (role === 'tool') {
      const message: UnifiedMessage = { role, content };
      const toolCallId = nonEmptyString(row.tool_call_id);
      if (toolCallId) message.toolCallId = toolCallId;
      const name = nonEmptyString(row.name);
      if (name) message.name = name;
      return message;
    }

    return { role, content };
  });
}

/**
 * Convert eval tool definitions to the SDK shape. The SDK requires
 * `description` and `parameters`; absent fields become '' / an empty object
 * schema so a name-only decision test still reaches the provider.
 */
export function toSdkTools(tools: EvalToolDefinition[] | undefined): ProviderToolDefinition[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description ?? '',
    parameters: tool.parameters ?? { type: 'object', properties: {} },
  }));
}

/**
 * Normalise SDK tool calls to {name, args}. The SDK types `arguments` as a
 * JSON string but compatible backends have been seen returning objects;
 * accept both, and record unparseable strings as `{ __raw }` (never throw).
 */
export function normalizeSdkToolCalls(calls: unknown): NormalizedToolCall[] {
  if (!Array.isArray(calls)) return [];
  const normalized: NormalizedToolCall[] = [];
  for (const call of calls as Array<{ name?: unknown; arguments?: unknown }>) {
    const name = call?.name;
    if (typeof name !== 'string' || !name) continue;
    normalized.push({ name, args: parseToolArguments(call.arguments) });
  }
  return normalized;
}

/**
 * The ONE convention for tool-call arguments across every evaluation producer on the
 * adapter side: an object stays as is, an empty/absent value is `{}`, a JSON object
 * string is parsed, and anything else (invalid JSON, a JSON array/scalar) is kept
 * verbatim as `{ __raw: <string> }` so it is visible and never throws.
 */
export function parseToolArguments(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== 'string' || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { __raw: raw };
  } catch {
    return { __raw: raw };
  }
}

/**
 * Map the SDK's native TokenUsage onto the adapter's pricing-input shape,
 * converted to canonical gateway usage (input includes cache read/write, output
 * includes reasoning) with the provider driver, so the price math is the gateway's.
 */
export function toUsageSnapshot(
  usage: SdkTokenUsage | undefined,
  driver: string | undefined,
): SdkUsageSnapshot | undefined {
  if (!usage) return undefined;
  const u = toGatewayUsage(driver, usage);
  return {
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    totalTokens: u.totalTokens,
    cachedInputTokens: u.cachedInputTokens,
    cachedWriteTokens: u.cachedWriteTokens,
    reasoningTokens: u.reasoningTokens,
  };
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * One chat completion through the SDK's native provider. Applies the hub
 * model's own sampling settings (temperature), its reasoning default and its
 * output limit (resolved like a gateway call, see the header), and forwards
 * `settings.requestDefaults` + `settings.extraBody` verbatim via `extra` —
 * the same operator-owned body fields the gateway would merge upstream.
 * Latency is measured around `complete()` only, mirroring the gateway's
 * provider-call latency semantics.
 */
export async function invokeChatViaSdk(
  ctx: SdkInvokeContext,
  model: IModel,
  wireMessages: Array<Record<string, unknown>>,
  opts?: {
    tools?: EvalToolDefinition[];
    toolChoice?: ChatCompletionRequest['toolChoice'];
    /**
     * Structured-output contract to send with the call (OpenAI
     * `response_format` shape). Converted to the SDK's native `responseFormat`
     * (the conversion the gateway applies to a client's body) so it reaches
     * the wire on every provider that has one - a suite that omits it is
     * testing a looser contract than production runs under.
     */
    responseFormat?: Record<string, unknown>;
    /**
     * Output-token ceiling for this call. The CALLER'S value: it beats the
     * model's configured limit and is a hard cap, never raised for thinking.
     */
    maxTokens?: number;
    /**
     * The limit used when neither the caller nor the model record sets one
     * (the record's "Default max tokens" still wins and, like any limit the
     * model record sets, may get thinking headroom). For calls whose answer
     * size is known, so they are not left to the provider's own default.
     */
    defaultMaxTokens?: number;
    /**
     * A reasoning setting for THIS call (a side call's lowest thinking, `sideCallReasoning`): it replaces the hub
     * model's reasoning default, with the same guards (no extended thinking on a Bedrock non-Claude model, none next
     * to an operator-supplied `thinking` block).
     */
    reasoning?: unknown;
    /** Pre-resolved config (from `prepareSdkInvocation`) to skip re-resolution. */
    config?: ProviderConfig;
    /** Target-pinned sampling parameters; `temperature` here beats the model record's. */
    params?: SdkSamplingParams;
    /** Cancels the HTTP request (the evaluation timeout). */
    signal?: AbortSignal;
  },
): Promise<SdkChatResult> {
  const config =
    opts?.config ?? (await resolveSdkProviderConfig(ctx.tenantDbName, model, ctx.projectId));
  const provider = createProvider(config);

  const settings = asRecord(model.settings);
  const served = primaryReplicaModel(model);
  const extra = {
    ...asRecord(settings.requestDefaults),
    ...asRecord(settings.extraBody),
  };
  const tools = toSdkTools(opts?.tools);
  const responseFormat = openAiResponseFormatToNative(opts?.responseFormat);

  // The limit and the reasoning are decided together, by the resolver the native client uses: a caller's cap
  // leaves a thinking budget no room to be raised (the SDK would raise `max_tokens` itself), so the budget is
  // fitted under it; everything else follows `computeOutputTokenLimit`.
  const { maxTokens, reasoning } = resolveNativeCall({
    driver: config.provider,
    modelId: served.modelId,
    overrides: {
      maxCompletionTokens: positiveNumber(settings.maxCompletionTokens),
      maxTokens: positiveNumber(settings.maxTokens) ?? positiveNumber(opts?.defaultMaxTokens),
      extraBody: extra,
    },
    reasoning: modelDefaultReasoning(
      config.provider,
      served.modelId,
      { extraBody: extra },
      normalizeNativeReasoning(opts?.reasoning) ?? normalizeNativeReasoning(settings.reasoning),
    ),
    requestMaxTokens: opts?.maxTokens,
    stream: false,
    modelMax: modelMaxOutputTokens(served),
  });

  // The same as the gateway's native client: a Responses call to OpenAI asks it to store nothing. Not Azure: its
  // provider replays reasoning and function-call items by id, which a response that was not stored cannot resolve.
  // The operator's own `store` wins, and a model whose rules list `store` as unsupported (detected, or its
  // `unsupportedParams`) sends none at all, as the native client strips it.
  const requestExtra: Record<string, unknown> =
    config.provider === 'openai' && config.api === 'responses'
      ? { store: false, ...extra }
      : { ...extra };
  const storeUnsupported = resolveUnsupportedParamNames({
    driver: config.provider,
    modelId: served.modelId,
    manual: settings.unsupportedParams,
    autoDetect: settings.autoDropUnsupportedParams,
  }).params.some((name) => name.toLowerCase() === 'store');
  if (storeUnsupported) delete requestExtra.store;

  const request: ChatCompletionRequest = {
    model: served.modelId,
    messages: toUnifiedMessages(wireMessages),
    ...(typeof (opts?.params?.temperature ?? settings.temperature) === 'number'
      ? { temperature: (opts?.params?.temperature ?? settings.temperature) as number }
      : {}),
    ...(opts?.params?.topP !== undefined ? { topP: opts.params.topP } : {}),
    ...(opts?.params?.seed !== undefined ? { seed: opts.params.seed } : {}),
    ...(opts?.params?.stop ? { stop: opts.params.stop } : {}),
    ...(opts?.params?.presencePenalty !== undefined ? { presencePenalty: opts.params.presencePenalty } : {}),
    ...(opts?.params?.frequencyPenalty !== undefined ? { frequencyPenalty: opts.params.frequencyPenalty } : {}),
    ...(opts?.signal ? { signal: opts.signal } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(responseFormat ? { responseFormat } : {}),
    ...(tools ? { tools, toolChoice: opts?.toolChoice ?? 'auto' } : {}),
    ...(Object.keys(requestExtra).length > 0 ? { extra: requestExtra } : {}),
  };

  const started = Date.now();
  const response = await provider.complete(request);
  const latencyMs = Date.now() - started;

  return {
    text: response.content ?? '',
    toolCalls: normalizeSdkToolCalls(response.toolCalls),
    usage: toUsageSnapshot(response.usage, config.provider),
    latencyMs,
    raw: response.raw,
    ...(response.finishReason ? { finishReason: response.finishReason } : {}),
    ...(response.rawFinishReason ? { rawFinishReason: response.rawFinishReason } : {}),
    ...(maxTokens !== undefined ? { outputTokenLimit: maxTokens } : {}),
  };
}
