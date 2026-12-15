import type { ProviderContract } from '../types';
import type { ModelProviderRuntime, NativeProviderSpec } from '../domains/model';
import { isOpenAiSchemaDriver, resolveUnsupportedParamNames } from '../unsupportedParams';
import { ProviderSettingsError } from '../errors';
import { SERVER_TYPES, normalizeServerType, resolveRuleForDriver, type ServerType } from '@/lib/services/models/modelRules';
import { type NormalizedReasoning, normalizeReasoning } from '@/lib/services/models/reasoning';
import { ANTHROPIC_DEFAULT_MAX_TOKENS, buildNativeChatClient, buildNativeEmbedder } from './nativeClients';
import { createOpenAiImageRuntime } from './openaiImageHelpers';
import { createOpenAiModerationRuntime } from './openaiModerationHelpers';
import { DECISION_CAPABILITIES } from './structuredDecisionRuntime';
import {
  createAlibabaNativeDecisionRuntime,
  createTypeSafeNativeDecisionRuntime,
  createOpenAiNativeDecisionRuntime,
  selectDecisionRuntime,
} from './nativeDecisionRuntime';
import { ALIBABA_REGIONS, isAlibabaRegion, isValidWorkspaceId } from './nativeDecisionHelpers';
import {
  createOpenAiSttRuntime,
  createOpenAiTtsRuntime,
} from './openaiAudioHelpers';
import { resolveUpstreamApi } from '@/lib/services/models/upstreamApi';
import { createVlmOcrRuntime } from './vlmOcrHelpers';
import { azureApiVersion } from './azureApiVersion';

export { azureApiVersion } from './azureApiVersion';
import { normalizeAnthropicBaseUrl } from './anthropicBaseUrl';
import { OPENAI_REALTIME_TRANSCRIPTION_URL } from './openaiRealtimeTranscription';

interface OpenAiCredentials {
  apiKey: string;
}

interface OpenAiSettings {
  organization?: string;
}

interface OpenAiCompatibleCredentials {
  apiKey: string;
}

interface OpenAiCompatibleSettings {
  baseUrl: string;
  organization?: string;
  /** What answers the base URL (the agent-sdk's SERVER_TYPES); unset or unknown = generic. */
  serverType?: string;
}

/**
 * The Server type choices of an OpenAI-compatible provider, one per server type the agent-sdk knows (a type a newer
 * SDK adds fails the type check here until it has its label). The description says how a reasoning setting is sent.
 */
const SERVER_TYPE_OPTIONS: Readonly<Record<ServerType, { label: string; description: string }>> = {
  generic: { label: 'Generic OpenAI-compatible', description: 'Reasoning is sent as reasoning_effort.' },
  openai: { label: 'OpenAI (or a proxy to it)', description: 'reasoning_effort.' },
  vllm: { label: 'vLLM', description: 'chat_template_kwargs; reasoning text needs --reasoning-parser.' },
  sglang: { label: 'SGLang', description: 'chat_template_kwargs; reasoning text needs --reasoning-parser.' },
  mlx: { label: 'MLX (mlx_lm.server)', description: 'chat_template_kwargs.' },
  llamacpp: { label: 'llama.cpp (llama-server)', description: 'chat_template_kwargs (--jinja).' },
  ollama: { label: 'Ollama', description: 'reasoning_effort (none turns thinking off).' },
  lmstudio: { label: 'LM Studio', description: 'reasoning_effort.' },
  dashscope: { label: 'Alibaba Model Studio (DashScope)', description: 'enable_thinking.' },
  openrouter: { label: 'OpenRouter', description: 'reasoning object (enabled / effort).' },
};

interface TogetherCredentials {
  apiKey: string;
}

interface AnthropicCredentials {
  apiKey: string;
}

interface AnthropicSettings {
  /** Override for Bedrock/Vertex-fronted or self-hosted Anthropic-compatible
   *  endpoints. Empty = api.anthropic.com. */
  baseUrl?: string;
}

interface BedrockCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

interface BedrockSettings {
  region: string;
}

interface VertexCredentials {
  serviceAccountKey?: string;
}

interface VertexSettings {
  projectId: string;
  location: string;
}

interface AzureCredentials {
  apiKey: string;
}

interface AzureSettings {
  instanceName: string;
  deploymentName: string;
  apiVersion: string;
}

interface RerankCredentials {
  apiKey: string;
}

export interface ModelSettingsOverrides {
  temperature?: number;
  topP?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  maxTokens?: number;
  maxCompletionTokens?: number;
  reasoning?: NormalizedReasoning;
  /**
   * Merged verbatim into the upstream request body. This is how non-OpenAI-schema
   * parameters reach a self-hosted server — vLLM/SGLang take things like
   * `{ chat_template_kwargs: { enable_thinking: false } }`, `top_k` or
   * `repetition_penalty`, none of which exist in the OpenAI schema.
   */
  extraBody?: Record<string, unknown>;
  /** false when the model declares `stream_options` unsupported. */
  streamUsage?: boolean;
  /**
   * The operator declared `max_tokens` unsupported, so the budget travels as
   * `max_completion_tokens`. A native provider reads this to pin its
   * `maxTokensParam`, instead of guessing from the model id.
   */
  maxTokensRenamed?: boolean;
}

/**
 * Whether the model's rule (agent-sdk table) makes Chat Completions requests carry
 * `max_completion_tokens` instead of `max_tokens`.
 * The same answer is needed *before* a client is built, because an operator's
 * rename (`max_tokens` declared unsupported) must reach ids no rule recognises -
 * an Azure deployment, a vanity model id - through the request body.
 */
function emitsCompletionTokens(modelId: string | undefined): boolean {
  if (!modelId) return false;
  return resolveRuleForDriver('openai', modelId)?.maxTokensParam === 'max_completion_tokens';
}

/**
 * Carries the token budget across when an operator declares `max_tokens`
 * unsupported.
 *
 * When the model id already makes the provider emit `max_completion_tokens`,
 * the budget field is enough. Otherwise the provider would emit `max_tokens`,
 * so the renamed key is put in the extra body as well, which is spread into the
 * request verbatim. This is exactly the
 * case the setting exists for — an Azure deployment or a vanity model id whose
 * name does not match the provider-side regex.
 *
 * Only an OpenAI-schema upstream has a `max_completion_tokens` field. Anthropic,
 * Bedrock and Vertex carry the cap in their own (the budget stays as
 * `maxCompletionTokens`, which their native client reads), so the extra body would
 * only put a key into their request that they do not define.
 */
function applyMaxTokensRename(
  result: ModelSettingsOverrides,
  modelId: string | undefined,
  driver: string | undefined,
): void {
  const budget = result.maxTokens;
  if (budget === undefined) return;

  result.maxCompletionTokens ??= budget;
  result.maxTokensRenamed = true;

  if (isOpenAiSchemaDriver(driver) && !emitsCompletionTokens(modelId)) {
    result.extraBody = { max_completion_tokens: budget, ...(result.extraBody ?? {}) };
  }
}

/**
 * Wire names an operator may list in a model's `settings.unsupportedParams`,
 * mapped to the internal override field they suppress.
 *
 * The keys are deliberately the names the *provider* uses in its 400 response
 * (OpenAI's reasoning family answers `Unsupported value: 'temperature' … Only
 * the default (1) is supported`), so an operator can paste what they saw
 * instead of translating it into our camelCase.
 */
const UNSUPPORTED_PARAM_ALIASES: Readonly<Record<string, keyof ModelSettingsOverrides | 'streamOptions'>> = {
  frequency_penalty: 'frequencyPenalty',
  frequencypenalty: 'frequencyPenalty',
  max_completion_tokens: 'maxCompletionTokens',
  maxcompletiontokens: 'maxCompletionTokens',
  max_tokens: 'maxTokens',
  maxtokens: 'maxTokens',
  presence_penalty: 'presencePenalty',
  presencepenalty: 'presencePenalty',
  reasoning: 'reasoning',
  reasoning_effort: 'reasoning',
  stream_options: 'streamOptions',
  streamoptions: 'streamOptions',
  temperature: 'temperature',
  top_p: 'topP',
  topp: 'topP',
};

/**
 * The parameters to strip for this call: what the capability registry knows
 * about the driver/model pair, plus the operator's own list. Names that the
 * registry does not map to an override field are still returned by
 * `resolveUnsupportedParamNames` — they are dropped from the passthrough body
 * upstream in `buildPassthroughBody` rather than here.
 */
function resolveUnsupportedParams(
  settings: Record<string, unknown>,
  modelId?: string,
  driver?: string,
): Set<string> {
  const { params } = resolveUnsupportedParamNames({
    driver,
    modelId,
    manual: settings.unsupportedParams,
    autoDetect: settings.autoDropUnsupportedParams,
  });

  const blocked = new Set<string>();
  for (const entry of params) {
    const mapped = UNSUPPORTED_PARAM_ALIASES[entry.toLowerCase()];
    if (mapped) blocked.add(mapped);
  }

  return blocked;
}

/**
 * Two upstream calls of slack when nobody else is retrying — enough to ride out
 * a transient 429/5xx for callers outside the gateway's `withResilience`.
 */
const DEFAULT_PROVIDER_RETRIES = 2;

/** Anthropic's Messages API requires max_tokens; this is what an anthropic call
 *  sends when nothing is configured and the model's maximum is unknown (the model
 *  maximum otherwise, see outputLimits.ts). */
export { ANTHROPIC_DEFAULT_MAX_TOKENS };

/**
 * `createNativeChatClient` / `createNativeEmbedder` of one driver, built on the
 * runtime's own `createNativeProviderSpec` (credentials and endpoint stay inside
 * the contract's closure) and the per-model overrides (`resolveOverrides`).
 */
function nativeClientMethods(
  driver: string,
  runtime: () => ModelProviderRuntime,
): Pick<ModelProviderRuntime, 'createNativeChatClient' | 'createNativeEmbedder'> {
  return {
    createNativeChatClient: (config, transport) =>
      buildNativeChatClient({
        driver,
        spec: runtime().createNativeProviderSpec!(config),
        config,
        overrides: resolveOverrides(config.modelSettings, config.modelId, driver),
        transport,
      }),
    createNativeEmbedder: (config, transport) =>
      buildNativeEmbedder({ driver, spec: runtime().createNativeProviderSpec!(config), config, transport }),
  };
}

/**
 * The model's "Upstream API": its saved choice, else the default of where this provider serves it (Responses on
 * OpenAI itself and on an Azure deployment of a family Azure serves over Responses, Chat Completions elsewhere; see
 * `defaultUpstreamApi`, where the model id narrows the default).
 */
function upstreamApiOf(
  config: { modelSettings?: unknown; modelId?: string },
  target: { driver: string; baseUrl?: string; apiVersion?: string; modelId?: string },
): 'chat' | 'responses' {
  return resolveUpstreamApi(config.modelSettings, { modelId: config.modelId, ...target });
}

function resolveMaxRetries(config: { options?: { maxRetries?: number } }): number {
  return config.options?.maxRetries ?? DEFAULT_PROVIDER_RETRIES;
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  return Object.keys(record).length > 0 ? { ...record } : undefined;
}

export function resolveOverrides(
  overrides?: Record<string, unknown>,
  modelId?: string,
  driver?: string,
): ModelSettingsOverrides {
  const result: ModelSettingsOverrides = {};

  if (!overrides) {
    return result;
  }

  const num = (key: string): number | undefined =>
    typeof overrides[key] === 'number' ? (overrides[key] as number) : undefined;

  result.temperature = num('temperature');
  result.topP = num('topP');
  result.presencePenalty = num('presencePenalty');
  result.frequencyPenalty = num('frequencyPenalty');
  result.maxTokens = num('maxTokens');
  result.maxCompletionTokens = num('maxCompletionTokens');

  // Typed value, legacy `{effort, summary}` and bare strings all land here.
  const reasoning = normalizeReasoning(overrides.reasoning);
  if (reasoning) result.reasoning = reasoning;

  // `extraBody` is what the gateway resolved for this call (model defaults +
  // caller passthrough). `requestDefaults` is the raw model-level field, honoured
  // as a fallback so callers that build a runtime straight from `model.settings`
  // — agents, OCR, evaluations — still get the operator's defaults.
  result.extraBody = asPlainObject(overrides.extraBody) ?? asPlainObject(overrides.requestDefaults);

  const blocked = resolveUnsupportedParams(overrides, modelId, driver);
  if (blocked.size === 0) {
    return result;
  }

  if (blocked.has('maxTokens') && !blocked.has('maxCompletionTokens')) {
    applyMaxTokensRename(result, modelId, driver);
  }

  if (blocked.has('streamOptions')) {
    result.streamUsage = false;
  }

  for (const field of blocked) {
    if (field === 'streamOptions') continue;
    delete result[field as keyof ModelSettingsOverrides];
  }

  return result;
}

function ensureValue(value: unknown, message: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(message);
  }
  return value.trim();
}

function parseServiceAccountKey(raw?: string) {
  if (!raw) {
    return undefined;
  }

  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid Google service account JSON: ${(error as Error).message}`);
  }
}

export const OpenAiModelProviderContract: ProviderContract<ModelProviderRuntime, OpenAiCredentials, OpenAiSettings> = {
  id: 'openai',
  version: '1.0.0',
  domains: ['model', 'embedding', 'stt', 'tts', 'ocr', 'image', 'moderation', 'decision'],
  display: {
    label: 'OpenAI',
    description: 'Official OpenAI platform supporting GPT, embedding, audio (Whisper/TTS) and vision (VLM-OCR) models.',
  },
  capabilities: {
    'model.categories': ['llm', 'embedding', 'stt', 'tts', 'ocr', 'image', 'moderation', 'decision'],
    ...DECISION_CAPABILITIES,
    // api.openai.com serves POST /v1/decisions; Azure and compatible endpoints do not.
    'decision.native': true,
    'model.supports.tool_calls': true,
    'model.supports.streaming': true,
    'model.supports.reasoning': true,
    'stt.supports.timestamps': true,
    'stt.supports.translate': true,
    'tts.voices': ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'onyx', 'nova', 'sage', 'shimmer', 'verse'],
    'tts.formats.output': ['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'],
    'ocr.modes': ['vlm'],
    // `output_format` is forwarded as given (`openaiImageHelpers`); the gpt-image models return these.
    'image.formats.output': ['png', 'jpeg', 'webp'],
    // /images/edits, with a mask; only the GPT image models edit (dall-e-3 does not): switch it off per model there.
    'image.supports.edit': true,
    'image.supports.mask': true,
  },
  form: {
    sections: [
      {
        title: 'Credentials',
        fields: [
          {
            name: 'apiKey',
            label: 'API Key',
            type: 'password',
            required: true,
            placeholder: 'sk-...'
          },
        ],
      },
      {
        title: 'Settings',
        fields: [
          {
            name: 'organization',
            label: 'Organization ID',
            type: 'text',
            required: false,
            description: 'Optional OpenAI organization identifier.',
            scope: 'settings',
          },
        ],
      },
    ],
  },
  createRuntime: ({ credentials, settings }) => {
    const apiKey = ensureValue(credentials.apiKey, 'OpenAI API key is required.');
    const audioBase = 'https://api.openai.com/v1';

    const runtime: ModelProviderRuntime = {
      ...nativeClientMethods('openai', () => runtime),
      createNativeProviderSpec: (config): NativeProviderSpec => ({
        provider: {
          provider: 'openai',
          apiKey,
          ...(settings.organization ? { organization: settings.organization } : {}),
          // The driver has no base URL field of its own; a record that carries one (set through the API) is
          // respected: anything but api.openai.com is a server of the operator's, which may not serve Responses.
          api: upstreamApiOf(config, {
            driver: 'openai',
            baseUrl: (settings as { baseUrl?: unknown }).baseUrl as string | undefined,
          }),
          retry: { maxRetries: resolveMaxRetries(config) },
        },
      }),
      createSttRuntime: (config) =>
        createOpenAiSttRuntime({
          apiKey,
          baseUrl: audioBase,
          organization: settings.organization,
          modelId: config.modelId,
          // Streaming STT (experimental): verified against api.openai.com only, so
          // the Azure / OpenAI-compatible runtimes keep batch transcription.
          realtimeTranscriptionUrl: OPENAI_REALTIME_TRANSCRIPTION_URL,
        }),
      createTtsRuntime: (config) =>
        createOpenAiTtsRuntime({
          apiKey,
          baseUrl: audioBase,
          organization: settings.organization,
          modelId: config.modelId,
        }),
      createImageRuntime: (config) =>
        createOpenAiImageRuntime({
          apiKey,
          baseUrl: audioBase,
          organization: settings.organization,
          modelId: config.modelId,
        }),
      createDecisionRuntime: (config) =>
        selectDecisionRuntime({
          runtime,
          config,
          provider: 'openai',
          native: (c) =>
            createOpenAiNativeDecisionRuntime({ apiKey, organization: settings.organization, modelId: c.modelId }),
        }),
      createModerationRuntime: (config) =>
        createOpenAiModerationRuntime({
          apiKey,
          baseUrl: audioBase,
          organization: settings.organization,
          modelId: config.modelId,
        }),
      createOcrRuntime: (config) => {
        const prompt =
          typeof (config.modelSettings as Record<string, unknown> | undefined)?.ocr === 'object'
            ? ((config.modelSettings as Record<string, unknown>).ocr as Record<string, unknown>)
                .prompt
            : undefined;
        return createVlmOcrRuntime(
          runtime,
          config,
          typeof prompt === 'string' ? prompt : undefined,
        );
      },
    };

    return runtime;
  },
};

/**
 * Azure's OpenAI-compatible v1 endpoint (`https://<resource>.openai.azure.com/openai/v1`)
 * does not route `/audio/*` operations by the `model` body field — audio only
 * works deployment-scoped (`/openai/deployments/<deployment>/audio/*`), and
 * those endpoints authenticate with the `api-key` header rather than a Bearer
 * token. When the base URL points at Azure, rewrite audio URLs accordingly,
 * treating the model id as the deployment name.
 */
const AZURE_AUDIO_API_VERSION = '2025-03-01-preview';

function azureAudioOverrides(
  baseUrl: string,
  modelId: string,
  apiKey: string,
):
  | {
      buildUrl: (path: '/audio/transcriptions' | '/audio/translations' | '/audio/speech') => string;
      extraHeaders: Record<string, string>;
    }
  | undefined {
  const match = baseUrl.match(
    /^(https:\/\/[^/]+\.(?:openai\.azure\.com|cognitiveservices\.azure\.com))\/openai(?:\/v1)?\/?$/i,
  );
  if (!match) return undefined;
  return {
    buildUrl: (path) =>
      `${match[1]}/openai/deployments/${encodeURIComponent(modelId)}${path}?api-version=${AZURE_AUDIO_API_VERSION}`,
    extraHeaders: { 'api-key': apiKey },
  };
}

export const OpenAiCompatibleModelProviderContract: ProviderContract<ModelProviderRuntime, OpenAiCompatibleCredentials, OpenAiCompatibleSettings> = {
  id: 'openai-compatible',
  version: '1.0.0',
  domains: ['model', 'embedding', 'stt', 'tts', 'ocr', 'image', 'moderation', 'decision'],
  display: {
    label: 'OpenAI-Compatible',
    description: 'Any API following the OpenAI REST schema (Mistral, Groq, Deepgram-OpenAI, ElevenLabs-OpenAI, …) including /v1/audio/* and VLM-based OCR.',
  },
  capabilities: {
    'model.categories': ['llm', 'embedding', 'rerank', 'stt', 'tts', 'ocr', 'image', 'moderation', 'decision'],
    ...DECISION_CAPABILITIES,
    'model.supports.tool_calls': true,
    'model.supports.streaming': true,
    'model.supports.reasoning': true,
    'ocr.modes': ['vlm'],
    // `output_format` is forwarded as given (`openaiImageHelpers`); the gpt-image models return these.
    'image.formats.output': ['png', 'jpeg', 'webp'],
  },
  form: {
    sections: [
      {
        title: 'Credentials',
        fields: [
          {
            name: 'apiKey',
            label: 'API Key',
            type: 'password',
            required: true,
            placeholder: 'sk-...'
          },
        ],
      },
      {
        title: 'Settings',
        fields: [
          {
            name: 'baseUrl',
            label: 'Base URL',
            type: 'text',
            required: true,
            placeholder: 'https://api.your-provider.com/v1',
            description: 'Base URL for the OpenAI-compatible API.',
            scope: 'settings',
          },
          {
            name: 'organization',
            label: 'Organization',
            type: 'text',
            required: false,
            scope: 'settings',
            description: 'Optional organization or workspace identifier.',
          },
          {
            name: 'serverType',
            label: 'Server type',
            type: 'select',
            required: false,
            scope: 'settings',
            defaultValue: 'generic',
            description:
              'What answers the base URL. It decides how a model\'s reasoning setting (Off / On, effort) is sent: a self-hosted Qwen3 is switched through its chat template, which only the matching server type reaches.',
            options: SERVER_TYPES.map((value) => ({ value, ...SERVER_TYPE_OPTIONS[value] })),
          },
        ],
      },
    ],
  },
  createRuntime: ({ credentials, settings }) => {
    const apiKey = ensureValue(credentials.apiKey, 'API key is required.');
    const baseUrl = ensureValue(settings.baseUrl, 'Base URL is required.');

    const runtime: ModelProviderRuntime = {
      ...nativeClientMethods('openai-compatible', () => runtime),
      createNativeProviderSpec: (config): NativeProviderSpec => ({
        provider: {
          provider: 'openai-compatible',
          apiKey,
          baseURL: baseUrl,
          ...(settings.organization ? { organization: settings.organization } : {}),
          api: upstreamApiOf(config, { driver: 'openai-compatible', baseUrl }),
          retry: { maxRetries: resolveMaxRetries(config) },
          // What answers the base URL: the SDK sends each model's reasoning in the form that server reads (a
          // self-hosted Qwen3's chat template), and drops the blank line a template server leaves after the thinking.
          serverType: normalizeServerType(settings.serverType),
        },
        // Same reason `createChatModel` below wraps its fetch: an upstream that
        // leaks a reasoning block into `content` breaks structured output.
        normalizeInlineReasoning: true,
      }),
      createSttRuntime: (config) =>
        createOpenAiSttRuntime({
          apiKey,
          baseUrl,
          organization: settings.organization,
          modelId: config.modelId,
          ...azureAudioOverrides(baseUrl, config.modelId, apiKey),
        }),
      createImageRuntime: (config) =>
        createOpenAiImageRuntime({
          apiKey,
          baseUrl,
          organization: settings.organization,
          modelId: config.modelId,
        }),
      createDecisionRuntime: (config) =>
        selectDecisionRuntime({ runtime, config, provider: 'openai-compatible' }),
      createModerationRuntime: (config) =>
        createOpenAiModerationRuntime({
          apiKey,
          baseUrl,
          organization: settings.organization,
          modelId: config.modelId,
        }),
      createTtsRuntime: (config) =>
        createOpenAiTtsRuntime({
          apiKey,
          baseUrl,
          organization: settings.organization,
          modelId: config.modelId,
          ...azureAudioOverrides(baseUrl, config.modelId, apiKey),
        }),
      createOcrRuntime: (config) => {
        const prompt =
          typeof (config.modelSettings as Record<string, unknown> | undefined)?.ocr === 'object'
            ? ((config.modelSettings as Record<string, unknown>).ocr as Record<string, unknown>)
                .prompt
            : undefined;
        return createVlmOcrRuntime(
          runtime,
          config,
          typeof prompt === 'string' ? prompt : undefined,
        );
      },
    };

    return runtime;
  },
};

/** Together AI's OpenAI-schema endpoint, the one `ChatTogetherAI` talks to. */
const TOGETHER_BASE_URL = 'https://api.together.xyz/v1';

export const TogetherModelProviderContract: ProviderContract<ModelProviderRuntime, TogetherCredentials, Record<string, never>> = {
  id: 'together',
  version: '1.0.0',
  domains: ['model', 'embedding'],
  display: {
    label: 'Together AI',
    description: 'Together AI APIs for hosted open models with tool calling support.',
  },
  capabilities: {
    'model.categories': ['llm', 'embedding'],
    'model.supports.tool_calls': true,
    'model.supports.streaming': true,
  },
  form: {
    sections: [
      {
        title: 'Credentials',
        fields: [
          {
            name: 'apiKey',
            label: 'API Key',
            type: 'password',
            required: true,
          },
        ],
      },
    ],
  },
  createRuntime: ({ credentials }) => {
    const apiKey = ensureValue(credentials.apiKey, 'Together API key is required.');

    const runtime: ModelProviderRuntime = {
      ...nativeClientMethods('together', () => runtime),
      createNativeProviderSpec: (config): NativeProviderSpec => ({
        provider: {
          provider: 'openai-compatible',
          apiKey,
          baseURL: TOGETHER_BASE_URL,
          api: upstreamApiOf(config, { driver: 'together', baseUrl: TOGETHER_BASE_URL }),
          retry: { maxRetries: resolveMaxRetries(config) },
        },
      }),
    };

    return runtime;
  },
};

/**
 * Anthropic's first-party API.
 *
 * Claude was previously reachable only through Bedrock or Vertex, which meant a
 * tenant on the direct API had no Model Hub record for `claude-opus-5` at all.
 * Two things depended on one existing:
 *
 *  - **AI App Gateway pricing.** A native gateway forwards bytes straight to
 *    api.anthropic.com, so nothing in the inference path prices the turn; the
 *    cost comes from the Model Hub record for the served model. No record, no
 *    cost — every report reads $0.00.
 *  - **Bridge mode.** A gateway that maps an inbound model to a Model Hub key
 *    needs that key to exist before it can route anything.
 *
 * `maxTokens` is REQUIRED by the Messages API, unlike the OpenAI schema where
 * it is optional. With nothing configured the native client sends the model's
 * maximum output (8192 for a model it does not know), see outputLimits.ts.
 */
export const AnthropicModelProviderContract: ProviderContract<ModelProviderRuntime, AnthropicCredentials, AnthropicSettings> = {
  id: 'anthropic',
  version: '1.0.0',
  domains: ['model', 'ocr'],
  display: {
    label: 'Anthropic',
    description: 'Claude models on Anthropic\'s own API (api.anthropic.com) — Messages API with tool use, extended thinking, prompt caching and vision-based OCR.',
  },
  capabilities: {
    // No embedding: Anthropic does not serve one. Voyage is their recommendation
    // and already has its own contract.
    'model.categories': ['llm', 'ocr'],
    'model.supports.tool_calls': true,
    'model.supports.streaming': true,
    'model.supports.reasoning': true,
    'ocr.modes': ['vlm'],
  },
  form: {
    sections: [
      {
        title: 'Credentials',
        fields: [
          {
            name: 'apiKey',
            label: 'API Key',
            type: 'password',
            required: true,
            placeholder: 'sk-ant-api03-...',
          },
        ],
      },
      {
        title: 'Settings',
        fields: [
          {
            name: 'baseUrl',
            label: 'Base URL',
            type: 'text',
            required: false,
            placeholder: 'https://api.anthropic.com',
            description: 'Leave empty for Anthropic. For Azure AI Foundry use https://<resource>.services.ai.azure.com/anthropic (no /v1/messages: the client adds it), and the deployment name as the model id.',
            scope: 'settings',
          },
        ],
      },
    ],
  },
  createRuntime: ({ credentials, settings }) => {
    const apiKey = ensureValue(credentials.apiKey, 'Anthropic API key is required.');
    const baseUrl = normalizeAnthropicBaseUrl(typeof settings.baseUrl === 'string' ? settings.baseUrl : undefined);

    const runtime: ModelProviderRuntime = {
      ...nativeClientMethods('anthropic', () => runtime),
      createNativeProviderSpec: (config): NativeProviderSpec => ({
        provider: {
          provider: 'anthropic',
          apiKey,
          ...(baseUrl ? { baseURL: baseUrl } : {}),
          retry: { maxRetries: resolveMaxRetries(config) },
        },
      }),
      createOcrRuntime: (config) => {
        const prompt =
          typeof (config.modelSettings as Record<string, unknown> | undefined)?.ocr === 'object'
            ? ((config.modelSettings as Record<string, unknown>).ocr as Record<string, unknown>)
                .prompt
            : undefined;
        return createVlmOcrRuntime(
          runtime,
          config,
          typeof prompt === 'string' ? prompt : undefined,
        );
      },
    };

    return runtime;
  },
};

/**
 * An AWS region id: two letters, an optional `-gov`, a direction and a number (`us-east-1`, `ap-southeast-2`,
 * `us-gov-west-1`). The region is typed in, so any region Bedrock is offered in can be used, not only the few the
 * form used to list; the check keeps a stray word or a pasted endpoint out of the hostname the client builds from it.
 */
const AWS_REGION_ID = /^[a-z]{2}(-gov)?-[a-z]+-\d$/;

export const BedrockModelProviderContract: ProviderContract<ModelProviderRuntime, BedrockCredentials, BedrockSettings> = {
  id: 'bedrock',
  version: '1.0.0',
  domains: ['model', 'embedding', 'ocr'],
  display: {
    label: 'Amazon Bedrock',
    description: 'Bedrock Converse API (Anthropic, Nova, AI21, …) with vision support for VLM-mode OCR.',
  },
  capabilities: {
    'model.categories': ['llm', 'embedding', 'ocr'],
    'model.supports.tool_calls': true,
    'model.supports.streaming': true,
    'ocr.modes': ['vlm'],
  },
  form: {
    sections: [
      {
        title: 'Credentials',
        fields: [
          {
            name: 'accessKeyId',
            label: 'AWS Access Key ID',
            type: 'text',
            required: true,
          },
          {
            name: 'secretAccessKey',
            label: 'AWS Secret Access Key',
            type: 'password',
            required: true,
          },
          {
            name: 'sessionToken',
            label: 'AWS Session Token',
            type: 'password',
            required: false,
          },
        ],
      },
      {
        title: 'Settings',
        fields: [
          {
            name: 'region',
            label: 'Region',
            type: 'text',
            required: true,
            placeholder: 'us-east-1',
            description: 'AWS region id of the Bedrock endpoint, for example us-east-1, us-west-2, eu-central-1 or ap-southeast-1.',
            scope: 'settings',
          },
        ],
      },
    ],
  },
  // Save-time only: `createRuntime` stays lenient, so a provider that is already stored keeps working.
  validateSettings({ settings }) {
    const region = typeof settings.region === 'string' ? settings.region.trim() : '';
    if (!region) {
      throw new ProviderSettingsError('region', 'Region is required (for example us-east-1).');
    }
    if (!AWS_REGION_ID.test(region)) {
      throw new ProviderSettingsError(
        'region',
        'Region must be an AWS region id in lower case, such as us-east-1, eu-west-1 or ap-northeast-1.',
      );
    }
  },
  createRuntime: ({ credentials, settings }) => {
    const accessKeyId = ensureValue(credentials.accessKeyId, 'AWS accessKeyId is required.');
    const secretAccessKey = ensureValue(credentials.secretAccessKey, 'AWS secretAccessKey is required.');
    const region = ensureValue(settings.region, 'AWS region is required.');

    const runtime: ModelProviderRuntime = {
      ...nativeClientMethods('bedrock', () => runtime),
      createNativeProviderSpec: (config): NativeProviderSpec => ({
        provider: {
          provider: 'bedrock',
          region,
          accessKeyId,
          secretAccessKey,
          ...(credentials.sessionToken ? { sessionToken: credentials.sessionToken } : {}),
          retry: { maxRetries: resolveMaxRetries(config) },
        },
      }),
      createOcrRuntime: (config) => {
        const prompt =
          typeof (config.modelSettings as Record<string, unknown> | undefined)?.ocr === 'object'
            ? ((config.modelSettings as Record<string, unknown>).ocr as Record<string, unknown>)
                .prompt
            : undefined;
        return createVlmOcrRuntime(
          runtime,
          config,
          typeof prompt === 'string' ? prompt : undefined,
        );
      },
    };

    return runtime;
  },
};

export const VertexModelProviderContract: ProviderContract<ModelProviderRuntime, VertexCredentials, VertexSettings> = {
  id: 'vertex',
  version: '1.0.0',
  domains: ['model', 'embedding', 'ocr'],
  display: {
    label: 'Google Vertex AI',
    description: 'Vertex AI generative, embedding, and Gemini multimodal models (used for VLM-mode OCR).',
  },
  capabilities: {
    'model.categories': ['llm', 'embedding', 'ocr'],
    'model.supports.tool_calls': true,
    'model.supports.streaming': true,
    'model.supports.multimodal': true,
    'ocr.modes': ['vlm'],
  },
  form: {
    sections: [
      {
        title: 'Credentials',
        fields: [
          {
            name: 'serviceAccountKey',
            label: 'Service Account JSON',
            type: 'textarea',
            required: true,
            description: 'Service account key JSON with Vertex AI permissions.',
          },
        ],
      },
      {
        title: 'Settings',
        fields: [
          {
            name: 'projectId',
            label: 'Project ID',
            type: 'text',
            required: true,
            scope: 'settings',
          },
          {
            name: 'location',
            label: 'Location',
            type: 'text',
            required: true,
            placeholder: 'us-central1',
            scope: 'settings',
          },
        ],
      },
    ],
  },
  createRuntime: ({ credentials, settings }) => {
    const projectId = ensureValue(settings.projectId, 'Project ID is required.');
    const location = ensureValue(settings.location, 'Location is required.');
    const authOptions = parseServiceAccountKey(credentials.serviceAccountKey);

    const runtime: ModelProviderRuntime = {
      ...nativeClientMethods('vertex', () => runtime),
      createNativeProviderSpec: (config): NativeProviderSpec => ({
        provider: {
          provider: 'vertex',
          projectId,
          location,
          // Without a key the SDK has no way to mint a token (the LangChain
          // client fell back to application-default credentials).
          ...(authOptions ? { serviceAccountJson: authOptions } : {}),
          retry: { maxRetries: resolveMaxRetries(config) },
        },
      }),
      createOcrRuntime: (config) => {
        const prompt =
          typeof (config.modelSettings as Record<string, unknown> | undefined)?.ocr === 'object'
            ? ((config.modelSettings as Record<string, unknown>).ocr as Record<string, unknown>)
                .prompt
            : undefined;
        return createVlmOcrRuntime(
          runtime,
          config,
          typeof prompt === 'string' ? prompt : undefined,
        );
      },
    };

    return runtime;
  },
};

// ─── Azure OpenAI ────────────────────────────────────────────────────────────

export const AzureModelProviderContract: ProviderContract<ModelProviderRuntime, AzureCredentials, AzureSettings> = {
  id: 'azure',
  version: '1.0.0',
  domains: ['model', 'embedding', 'stt', 'tts', 'ocr', 'image', 'moderation', 'decision'],
  display: {
    label: 'Azure OpenAI',
    description: 'Microsoft Azure-hosted OpenAI models with deployment-based access, including Whisper/TTS deployments.',
  },
  capabilities: {
    'model.categories': ['llm', 'embedding', 'stt', 'tts', 'ocr', 'image', 'moderation', 'decision'],
    ...DECISION_CAPABILITIES,
    'model.supports.tool_calls': true,
    'model.supports.streaming': true,
    'ocr.modes': ['vlm'],
    // `output_format` is forwarded as given (`openaiImageHelpers`); the gpt-image models return these.
    'image.formats.output': ['png', 'jpeg', 'webp'],
    // /images/edits, with a mask; only the GPT image models edit (dall-e-3 does not): switch it off per model there.
    'image.supports.edit': true,
    'image.supports.mask': true,
  },
  form: {
    sections: [
      {
        title: 'Credentials',
        fields: [
          {
            name: 'apiKey',
            label: 'API Key',
            type: 'password',
            required: true,
          },
        ],
      },
      {
        title: 'Settings',
        fields: [
          {
            name: 'instanceName',
            label: 'Instance Name',
            type: 'text',
            required: true,
            placeholder: 'my-resource',
            description: 'Azure OpenAI resource name (subdomain of openai.azure.com).',
            scope: 'settings',
          },
          {
            name: 'deploymentName',
            label: 'Deployment Name',
            type: 'text',
            required: true,
            placeholder: 'gpt-4o-deployment',
            description: 'The deployment name created in Azure OpenAI Studio.',
            scope: 'settings',
          },
          {
            name: 'apiVersion',
            label: 'API Version',
            type: 'text',
            required: true,
            placeholder: '2024-08-01-preview',
            description: 'Azure OpenAI API version string.',
            scope: 'settings',
          },
        ],
      },
    ],
  },
  createRuntime: ({ credentials, settings }) => {
    const apiKey = ensureValue(credentials.apiKey, 'Azure OpenAI API key is required.');
    const instanceName = ensureValue(settings.instanceName, 'Azure OpenAI instance name is required.');
    const defaultDeployment = ensureValue(settings.deploymentName, 'Azure OpenAI deployment name is required.');
    const apiVersion = ensureValue(settings.apiVersion, 'Azure OpenAI API version is required.');

    /**
     * On Azure the DEPLOYMENT is what a request addresses, not the model — the
     * model id only names what was deployed. So a Model Hub entry's `modelId`
     * is its deployment, and the provider-level `deploymentName` is only the
     * fallback for an entry that does not name one.
     *
     * Every runtime below used to hard-code the provider-level value, which
     * meant ONE Azure provider could serve exactly one deployment: an
     * embedding, TTS or STT model registered under it was silently routed to
     * the chat deployment. Embeddings then answered `400 The embeddings
     * operation does not work with this model`, audio 500'd — and, worst of
     * the three, a second CHAT model answered normally from the wrong
     * deployment, with nothing in the response to say so.
     */
    const deploymentFor = (modelId?: string) =>
      typeof modelId === 'string' && modelId.trim().length > 0 ? modelId.trim() : defaultDeployment;

    /**
     * The api-version is per DEPLOYMENT too, not per resource. Azure's GA
     * versions do not carry every route: `2024-10-21` serves chat and
     * embeddings but answers `404 Resource not found` for `/audio/speech`,
     * which needs a preview version. One provider-level value therefore cannot
     * cover a resource that hosts both, so a model may override it with
     * `settings.azureApiVersion` — the same escape hatch LiteLLM's per-model
     * `api_version` gives.
     */
    const apiVersionFor = (modelSettings: unknown) => azureApiVersion(apiVersion, modelSettings);

    const runtime: ModelProviderRuntime = {
      ...nativeClientMethods('azure', () => runtime),
      createNativeProviderSpec: (config): NativeProviderSpec => ({
        provider: {
          provider: 'azure',
          apiKey,
          endpoint: `https://${instanceName}.openai.azure.com`,
          // Per DEPLOYMENT, not per resource: see `deploymentFor` / `apiVersionFor`.
          deploymentName: deploymentFor(config.modelId),
          apiVersion: apiVersionFor(config.modelSettings),
          // The deployment this request goes to (the provider's default one when the model names none) decides the family.
          api: upstreamApiOf(config, { driver: 'azure', apiVersion, modelId: deploymentFor(config.modelId) }),
          retry: { maxRetries: resolveMaxRetries(config) },
        },
      }),
      createSttRuntime: (config) =>
        createOpenAiSttRuntime({
          apiKey,
          baseUrl: `https://${instanceName}.openai.azure.com/openai/deployments/${deploymentFor(config.modelId)}`,
          modelId: config.modelId,
          extraHeaders: { 'api-key': apiKey },
          buildUrl: (path) =>
            `https://${instanceName}.openai.azure.com/openai/deployments/${deploymentFor(config.modelId)}${path}?api-version=${encodeURIComponent(apiVersionFor(config.modelSettings))}`,
        }),
      createTtsRuntime: (config) =>
        createOpenAiTtsRuntime({
          apiKey,
          baseUrl: `https://${instanceName}.openai.azure.com/openai/deployments/${deploymentFor(config.modelId)}`,
          modelId: config.modelId,
          extraHeaders: { 'api-key': apiKey },
          buildUrl: (path) =>
            `https://${instanceName}.openai.azure.com/openai/deployments/${deploymentFor(config.modelId)}${path}?api-version=${encodeURIComponent(apiVersionFor(config.modelSettings))}`,
        }),
      createImageRuntime: (config) =>
        createOpenAiImageRuntime({
          apiKey,
          baseUrl: `https://${instanceName}.openai.azure.com/openai/deployments/${deploymentFor(config.modelId)}`,
          modelId: config.modelId,
          extraHeaders: { 'api-key': apiKey },
          buildUrl: (path) =>
            `https://${instanceName}.openai.azure.com/openai/deployments/${deploymentFor(config.modelId)}${path}?api-version=${encodeURIComponent(apiVersionFor(config.modelSettings))}`,
        }),
      createDecisionRuntime: (config) =>
        selectDecisionRuntime({ runtime, config, provider: 'azure' }),
      createModerationRuntime: (config) =>
        createOpenAiModerationRuntime({
          apiKey,
          baseUrl: `https://${instanceName}.openai.azure.com/openai/deployments/${deploymentFor(config.modelId)}`,
          modelId: config.modelId,
          extraHeaders: { 'api-key': apiKey },
          buildUrl: (path) =>
            `https://${instanceName}.openai.azure.com/openai/deployments/${deploymentFor(config.modelId)}${path}?api-version=${encodeURIComponent(apiVersionFor(config.modelSettings))}`,
        }),
      createOcrRuntime: (config) => {
        const prompt =
          typeof (config.modelSettings as Record<string, unknown> | undefined)?.ocr === 'object'
            ? ((config.modelSettings as Record<string, unknown>).ocr as Record<string, unknown>)
                .prompt
            : undefined;
        return createVlmOcrRuntime(
          runtime,
          config,
          typeof prompt === 'string' ? prompt : undefined,
        );
      },
    };

    return runtime;
  },
};

// ─── Dedicated rerank providers ──────────────────────────────────────────────
// These providers expose only the `rerank` category. Reranking bypasses the
// LangChain runtime entirely — it is executed directly against the provider's
// HTTP /rerank endpoint by `src/lib/services/reranker/rerankAdapter.ts`, keyed
// on the provider `driver` (which equals the contract `id`). The runtime factory
// therefore returns an empty runtime; no chat/embedding model is ever built for
// these providers.
const EMPTY_RERANK_RUNTIME: () => ModelProviderRuntime = () => ({});

function rerankCredentialForm(apiKeyLabel = 'API Key'): ProviderContract['form'] {
  return {
    sections: [
      {
        title: 'Credentials',
        fields: [
          {
            name: 'apiKey',
            label: apiKeyLabel,
            type: 'password',
            required: true,
          },
        ],
      },
    ],
  };
}

export const CohereModelProviderContract: ProviderContract<ModelProviderRuntime, RerankCredentials, Record<string, never>> = {
  id: 'cohere',
  version: '1.0.0',
  domains: ['model'],
  display: {
    label: 'Cohere',
    description: 'Cohere dedicated rerank models (rerank-v3.5, rerank-multilingual-v3.0).',
  },
  capabilities: {
    'model.categories': ['rerank'],
  },
  form: rerankCredentialForm(),
  createRuntime: EMPTY_RERANK_RUNTIME,
};

export const JinaAiModelProviderContract: ProviderContract<ModelProviderRuntime, RerankCredentials, Record<string, never>> = {
  id: 'jina-ai',
  version: '1.0.0',
  domains: ['model'],
  display: {
    label: 'Jina AI',
    description: 'Jina AI rerankers (jina-reranker-v2-base-multilingual).',
  },
  capabilities: {
    'model.categories': ['rerank'],
  },
  form: rerankCredentialForm(),
  createRuntime: EMPTY_RERANK_RUNTIME,
};

export const VoyageAiModelProviderContract: ProviderContract<ModelProviderRuntime, RerankCredentials, Record<string, never>> = {
  id: 'voyage-ai',
  version: '1.0.0',
  domains: ['model'],
  display: {
    label: 'Voyage AI',
    description: 'Voyage AI rerank models (rerank-2, rerank-2-lite).',
  },
  capabilities: {
    'model.categories': ['rerank'],
  },
  form: rerankCredentialForm(),
  createRuntime: EMPTY_RERANK_RUNTIME,
};

interface AlibabaModelStudioCredentials {
  apiKey: string;
}

interface AlibabaModelStudioSettings {
  workspaceId?: string;
  region?: string;
}

/**
 * Alibaba Model Studio's decision model (`decision-model-preview`) over the
 * workspace-scoped System One endpoint. It is a classifier, not a chat model, so
 * the driver serves the `decision` category natively and nothing else.
 */
export const AlibabaModelStudioProviderContract: ProviderContract<ModelProviderRuntime, AlibabaModelStudioCredentials, AlibabaModelStudioSettings> = {
  id: 'alibaba-modelstudio',
  version: '1.0.0',
  domains: ['model', 'decision'],
  display: {
    label: 'Alibaba Model Studio',
    description: 'Alibaba Cloud Model Studio decision model (decision-model-preview): typed choice / yes-no / score answers with probabilities, text input only.',
  },
  capabilities: {
    'model.categories': ['decision'],
    'decision.question_types': ['choice', 'boolean', 'score'],
    'decision.supports.image': false,
    'decision.native': true,
  },
  form: {
    sections: [
      {
        title: 'Credentials',
        fields: [
          {
            name: 'apiKey',
            label: 'API Key',
            type: 'password',
            required: true,
            placeholder: 'sk-...',
          },
        ],
      },
      {
        title: 'Workspace',
        fields: [
          {
            name: 'workspaceId',
            label: 'Workspace ID',
            type: 'text',
            required: true,
            description: 'Your Model Studio workspace id (letters, digits and hyphens). It becomes part of the endpoint host.',
            scope: 'settings',
          },
          {
            name: 'region',
            label: 'Region',
            type: 'select',
            required: true,
            options: [
              { label: 'Singapore', value: 'singapore' },
              { label: 'China (Beijing)', value: 'beijing' },
            ],
            defaultValue: 'singapore',
            scope: 'settings',
          },
        ],
      },
    ],
  },
  createRuntime: ({ credentials, settings }) => {
    const apiKey = ensureValue(credentials.apiKey, 'Alibaba Model Studio API key is required.');
    const workspaceId = settings.workspaceId?.trim();
    const region = settings.region?.trim();
    if (!isValidWorkspaceId(workspaceId)) {
      throw new Error('Alibaba Model Studio workspace id must contain only letters, digits and hyphens.');
    }
    if (!isAlibabaRegion(region)) {
      throw new Error(`Alibaba Model Studio region must be one of: ${Object.keys(ALIBABA_REGIONS).join(', ')}.`);
    }

    const runtime: ModelProviderRuntime = {
      createDecisionRuntime: (config) =>
        selectDecisionRuntime({
          runtime,
          config,
          provider: 'alibaba-modelstudio',
          structured: false,
          native: (c) =>
            createAlibabaNativeDecisionRuntime({ apiKey, workspaceId, region, modelId: c.modelId }),
        }),
    };
    return runtime;
  },
};

interface TypeSafeCredentials {
  apiKey: string;
}

/**
 * TypeSafe's Jev (a "System One" model) at api.typesafe.ai. Like Alibaba's it is
 * a classifier, not a chat model, so the driver serves `decision` natively only.
 * Text input only; priced per input token (output is free).
 */
export const TypeSafeModelProviderContract: ProviderContract<ModelProviderRuntime, TypeSafeCredentials, Record<string, never>> = {
  id: 'typesafe',
  version: '1.0.0',
  domains: ['model', 'decision'],
  display: {
    label: 'TypeSafe (Jev)',
    description: 'TypeSafe Jev, a System One decision model: typed choice / yes-no / score answers with probabilities, text input only. Use model id jev-latest.',
  },
  capabilities: {
    'model.categories': ['decision'],
    'decision.question_types': ['choice', 'boolean', 'score'],
    'decision.supports.image': false,
    'decision.native': true,
  },
  form: {
    sections: [
      {
        title: 'Credentials',
        fields: [
          {
            name: 'apiKey',
            label: 'API Key',
            type: 'password',
            required: true,
            description: 'From console.typesafe.ai.',
          },
        ],
      },
    ],
  },
  createRuntime: ({ credentials }) => {
    const apiKey = ensureValue(credentials.apiKey, 'TypeSafe API key is required.');
    const runtime: ModelProviderRuntime = {
      createDecisionRuntime: (config) =>
        selectDecisionRuntime({
          runtime,
          config,
          provider: 'typesafe',
          structured: false,
          native: (c) => createTypeSafeNativeDecisionRuntime({ apiKey, modelId: c.modelId }),
        }),
    };
    return runtime;
  },
};

export const MODEL_PROVIDER_CONTRACTS = [
  AlibabaModelStudioProviderContract,
  TypeSafeModelProviderContract,
  AnthropicModelProviderContract,
  OpenAiModelProviderContract,
  OpenAiCompatibleModelProviderContract,
  TogetherModelProviderContract,
  BedrockModelProviderContract,
  VertexModelProviderContract,
  AzureModelProviderContract,
  CohereModelProviderContract,
  JinaAiModelProviderContract,
  VoyageAiModelProviderContract,
] as unknown as ProviderContract<ModelProviderRuntime, unknown, unknown>[];