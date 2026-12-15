import crypto from 'crypto';
import { modelMaxOutputTokens } from '@/lib/services/models/outputLimits';
import { AGENT_REASONING_OVERRIDE } from '@/lib/services/models/reasoning';
import { createLogger } from '@/lib/core/logger';
import { abortErrorFrom, RequestTimeoutError, withResilience, type RetryConfig } from '@/lib/core/resilience';
import { getConfig } from '@/lib/core/config';
import { OcrJobFailedError, OcrSubmissionUnknownError, type OcrJob } from '@/lib/providers/domains/ocr';
import { trackAcceptedRead } from './acceptedReads';
import { criticalFireAndForget, fireAndForget } from '@/lib/core/asyncTask';

const logger = createLogger('inference');
import { IModel } from '@/lib/database';
import type {
  SttRuntime,
  SttResult,
  SttStream,
  SttStreamOptions,
  SttTranscribeInput,
  SttTranslateInput,
  TtsRuntime,
  TtsResult,
  TtsSynthesizeInput,
  TtsOutputFormat,
  OcrRuntime,
  OcrExtractInput,
  OcrResult,
  ImageGenerateInput,
  ImageEditInput,
} from '@/lib/providers';
import { providerRegistry } from '@/lib/providers';
import type { UsageAttribution } from '@/lib/services/usage/usageEvents';
import { shadowInternalLlmUsage } from '@/lib/quota/shadowLlmQuota';
import { InvalidRequestError, ModelNotFoundError, UpstreamRequestError } from '@/lib/providers/contracts/upstreamError';
import { isPlanLimitError } from '@/lib/limits/errors';
import {
  TTS_PCM_SAMPLE_RATE,
  alignPcm16Chunks,
  pcmContentType,
  ttsMimeType,
} from '@/lib/providers/contracts/audioStream';
import { getModelByKey } from './modelService';
import { listReplicas, modelForReplica, primaryReplicaModel, replicaBreakerKey, shouldTryNextReplica } from './replicaPool';
import { estimateAudioSeconds } from './audioDuration';
import { estimateDocumentPages } from './documentPages';
import { ManagedProviderError } from '@/lib/services/providers/managedProviderErrors';
import {
  openAIStreamRoleChunk,
  openAIStreamStopChunk,
  openAIStreamUsageChunk,
  openAiBodyToNative,
  OpenAiStreamFramer,
} from './openaiAdapter';
import { normalizeInferenceError } from './openaiErrors';

export { OutputTokenLimitError } from './openaiErrors';

import { costOfCreditQuote, logModelUsage, TokenUsage, UsageCostResult } from './usageLogger';
import type { IModelUsageRouting } from '@/lib/database';
import type { RoutingCallerContext } from './routingCallerContext';
import { buildModelRuntime } from './runtimeService';
import {
  getManagedCreditsHost,
  isManagedModel,
  type ManagedCreditLease,
} from '@/enterprise/managed-credits';
import { executeModelCall, MANAGED_CONFIG_STATUSES } from './gatewayCore';
import { sanitizeForLogging } from './gatewayRequest';
import type { ModelCallInput, ModelCallOutcome } from './gatewayTypes';
import {
  DEVICE_MODEL_DRIVER,
  currentServed,
  deviceCallResilience,
  getDeviceModelRouter,
  type DeviceInferenceModality,
} from '@/enterprise/device-models';
import { DeviceModelUnavailableError } from './deviceModelErrors';

// The pieces the chat pipeline is made of live in their own modules; they stay
// importable from here, where every caller has always found them.
export {
  GuardrailBlockError,
  clientSafeFindings,
  enforceModelGuardrailChain,
} from './gatewayGuardrails';
export { DynamicRoutingBudgetError } from './gatewayRouting';
export { describeRequestContract, resolveModelInvocationConfig } from './gatewayRequest';
export type { LoggedRequestContract } from './gatewayRequest';
export { executeModelCall } from './gatewayCore';

import type { ModelProviderRuntime, NativeEmbedOptions, NativeEmbedder } from '@/lib/providers/domains/model';

const encoder = new TextEncoder();

interface EmbeddingRequestBody extends Record<string, unknown> {
  input?: string | string[];
  request_id?: string;
  input_tokens?: number;
  inputTokenCount?: number;
  dimensions?: number;
  encoding_format?: string;
  input_type?: string;
}

function ensureModerationModel(model: IModel) {
  if (model.category !== 'moderation') {
    throw new InvalidRequestError('Model is not configured for moderation');
  }
}

function ensureImageModel(model: IModel) {
  if (model.category !== 'image') {
    throw new InvalidRequestError('Model is not configured for image generation');
  }
}

function ensureEmbeddingModel(model: IModel) {
  if (model.category !== 'embedding') {
    throw new InvalidRequestError('Model is not configured for embeddings');
  }
}

/**
 * Unified result shape for chat completions. A single object (not a union) so
 * callers can probe `stream` / `response` / `usage` without narrowing - exactly
 * how every existing call site already uses it. `routing` is present only on
 * Dynamic LLM responses.
 */
export interface ChatCompletionOutcome {
  response?: Record<string, unknown>;
  usage?: TokenUsage;
  latencyMs?: number;
  requestId: string;
  cacheHit?: boolean;
  stream?: ReadableStream<Uint8Array>;
  routing?: IModelUsageRouting;
  /**
   * Verdict headers for a STREAMED answer, filled in as the stream unfolds -
   * so it is only complete once the stream is.
   *
   * A guardrail block on a stream is discovered mid-response, long after the
   * response headers were flushed, which is why the same facts are also written
   * in-band (the `{ guardrail: { blocked, discardPrior } }` frame). A transport
   * that can send trailers should announce these here and send them as
   * trailers; one that cannot should ignore it and let the in-band frame do the
   * talking. Present only on the streaming path.
   */
  streamHeaders?: Record<string, string>;
}

export interface ChatCompletionRequestBody extends Record<string, unknown> {
  messages?: unknown;
  stream?: unknown;
  request_id?: string;
}

function sse(payload: unknown): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
}

/**
 * The OpenAI Chat Completions facade over the gateway core.
 *
 * The body is translated to native types, the core (`executeModelCall`) runs the
 * model-level pipeline, and the native answer is rendered back as an OpenAI
 * `chat.completion` or as a `text/event-stream` of `chat.completion.chunk`s.
 * Callers that speak OpenAI JSON keep calling this; the pipeline itself knows no
 * wire format.
 */
export async function handleChatCompletion(params: {
  tenantDbName: string;
  tenantId?: string;
  modelKey: string;
  projectId: string;
  body: ChatCompletionRequestBody;
  stream?: boolean;
  /** Internal: recursion depth when a Dynamic LLM resolves to another model. */
  _routingDepth?: number;
  /** Internal: the Dynamic LLM decision this call serves, recorded on its usage rows. */
  _routedBy?: ModelCallInput['context'] extends infer C ? (C extends { routedBy?: infer R } ? R : never) : never;
  /** Who is asking and through which door - feeds Dynamic LLM caller conditions. Merged over the ambient `runWithRoutingCaller` scope. */
  callerContext?: RoutingCallerContext;
  /**
   * Called with the REALIZED cost of this call, once usage is known - for a
   * streaming response that is long after this function has already returned
   * the (still-open) stream to the caller. That's the only reason this
   * exists: the caller's `quotaContext` (license type, token id, per-user vs
   * per-tenant budget key) isn't reconstructible from inside this module, but
   * a plain closure over it costs the caller nothing to provide. Computed
   * here (not by the caller) so a Dynamic LLM child model's own pricing is
   * always what gets charged, never the router's. Fires for every call that
   * billed tokens: success, an output-limit hit, a stream whose upstream sent no
   * usage (estimated), a cancelled stream with partial usage and a stream cut
   * after it produced output; never for a request that produced nothing.
   */
  onUsageSettled?: (cost: UsageCostResult, usage?: TokenUsage) => void;
  /** Aborts the upstream request. A streamed call that is aborted is logged `cancelled`. */
  signal?: AbortSignal;
  /** Usage row route and attribution for an in-process caller. Defaults to the gateway's own route. */
  route?: string;
  attribution?: NonNullable<ModelCallInput['context']>['attribution'];
  /**
   * The caller enforced the `llm` limits for this call (the gateway routes, a
   * batch). Any other call is the application's own, counted in shadow mode
   * (see `shadowLlmQuota`).
   */
  quotaChecked?: boolean;
}): Promise<ChatCompletionOutcome> {
  const { tenantDbName, tenantId, modelKey, projectId, stream, body } = params;
  const onUsageSettled: typeof params.onUsageSettled = params.quotaChecked
    ? params.onUsageSettled
    : (cost, usage) => {
        params.onUsageSettled?.(cost, usage);
        shadowInternalLlmUsage({ tenantDbName, tenantId, projectId, modelKey, route: params.route }, usage);
      };

  if (!Array.isArray(body?.messages)) {
    throw new Error('`messages` array is required');
  }

  // Cancelling the readable - which Fastify does when the response socket closes -
  // aborts the upstream call; a caller's own signal does the same.
  const hangUp = new AbortController();
  const signal = params.signal ? AbortSignal.any([hangUp.signal, params.signal]) : hangUp.signal;

  const outcome = await executeModelCall({
    tenantDbName,
    tenantId,
    projectId,
    modelKey,
    request: openAiBodyToNative(body),
    wire: body,
    stream,
    context: {
      callerContext: params.callerContext,
      onUsageSettled,
      signal,
      route: params.route,
      attribution: params.attribution,
      reasoningOverride: (body as { [AGENT_REASONING_OVERRIDE]?: unknown })[AGENT_REASONING_OVERRIDE],
      routingDepth: params._routingDepth,
      routedBy: params._routedBy,
    },
  });

  if (!outcome.stream) return plainOutcome(outcome);
  return { stream: sseStream(outcome, hangUp), requestId: outcome.requestId, streamHeaders: outcome.streamHeaders, routing: outcome.routing };
}

function plainOutcome(outcome: ModelCallOutcome): ChatCompletionOutcome {
  return {
    response: outcome.wire,
    usage: outcome.usage,
    latencyMs: outcome.latencyMs,
    requestId: outcome.requestId,
    cacheHit: outcome.cacheHit,
    ...(outcome.routing ? { routing: outcome.routing } : {}),
  };
}

/** Renders the core's stream events as OpenAI `text/event-stream` frames. */
function sseStream(outcome: ModelCallOutcome, hangUp: AbortController): ReadableStream<Uint8Array> {
  const events = outcome.stream!;
  const requestId = outcome.requestId;
  const options = {
    model: outcome.wireModel ?? '',
    completionId: outcome.wireCompletion?.id,
    created: outcome.wireCompletion?.created,
    includeReasoning: outcome.includeReasoning,
  };
  const framer = new OpenAiStreamFramer(options);
  let closed = false;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const write = (chunk: Uint8Array) => {
        if (closed) return;
        try {
          controller.enqueue(chunk);
        } catch {
          closed = true;
        }
      };
      const send = (payload: unknown) => write(sse(payload));
      const finish = () => {
        // `[DONE]` terminates every stream, including one that ended in an error
        // frame. Withholding it leaves a client that reads until the sentinel -
        // the OpenAI SDK, and everything built on it - blocked on the socket
        // instead of returning the error it was just handed.
        write(encoder.encode('data: [DONE]\n\n'));
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            /* already closed by a hang-up */
          }
        }
      };

      try {
        // The loop keeps consuming after a hang-up: the core sees the abort on its
        // next read, logs the cancellation with the usage it can estimate, and ends.
        for await (const event of events) {
          switch (event.type) {
            case 'start':
              // OpenAI opens every stream with the assistant role before any content.
              send(openAIStreamRoleChunk(options));
              break;
            case 'delta': {
              const frame = framer.delta(event);
              if (frame) send(frame);
              break;
            }
            case 'usage':
              send(openAIStreamUsageChunk(options, event.wire));
              break;
            case 'finish':
              send(openAIStreamStopChunk(options, event.finishReason));
              break;
            case 'output_limit':
              send({ error: event.error, request_id: requestId });
              break;
            case 'blocked':
              // 1. The OpenAI-native signal every SDK already understands. A client
              //    that reads nothing else still learns the answer was filtered.
              send(openAIStreamStopChunk(options, 'content_filter'));
              // 2. Characters already rendered cannot be recalled, so say so.
              if (event.discardPrior) send({ guardrail: { blocked: true, discardPrior: true } });
              // 3. The same error-frame shape the output-limit path emits, so a
              //    caller has one place to look for "the gateway ended this".
              send({
                error: {
                  type: 'guardrail_block',
                  code: event.code,
                  message: event.message,
                  guardrail_key: event.guardrailKey,
                },
                request_id: requestId,
              });
              // 4. ALWAYS [DONE], and close BEFORE the core aborts the upstream
              //    (it resumes when this loop asks for the next event).
              finish();
              break;
            case 'failed':
              send({ error: event.error, request_id: requestId });
              finish();
              break;
            case 'done':
              finish();
              break;
            case 'cancelled':
              closed = true;
              break;
            default:
              break;
          }
        }
        if (!closed) finish();
      } catch (error) {
        const normalized = normalizeInferenceError(error);
        send({ error: normalized.error, request_id: requestId });
        finish();
      }
    },
    cancel(reason) {
      closed = true;
      hangUp.abort(reason);
    },
  });
}


function modelNotFound(modelKey: string): Error {
  return new ModelNotFoundError(modelKey);
}

interface ModelCallTarget {
  tenantDbName: string;
  modelKey: string;
  projectId: string;
}

/**
 * Non-chat paths do not balance across replicas, but they must still skip a
 * replica the operator switched off, so they serve from the first enabled one.
 * Throws when the model does not exist; `ensureCategory` (when given) rejects a
 * model of the wrong category before anything else is done for it.
 */
async function loadServingModel(
  { tenantDbName, modelKey, projectId }: ModelCallTarget,
  ensureCategory?: (model: IModel) => void,
): Promise<IModel> {
  const loaded = await getModelByKey(tenantDbName, modelKey, projectId);
  if (!loaded) throw modelNotFound(modelKey);
  const model = primaryReplicaModel(loaded);
  ensureCategory?.(model);
  return model;
}

/**
 * A personal-device model (provider driver `device`) is answered by the device router: it picks the caller's device,
 * retries, and falls back to another model, calling `run` with the model to use. Null when `model` is no device
 * model, or when the call is already one of the router's own tries (`currentServed()`); the caller goes on.
 * A device model with no router registered fails clearly (400 `model_unavailable`).
 */
function deviceModelRoute<T>(
  model: IModel,
  params: { tenantDbName: string; modality: DeviceInferenceModality; signal?: AbortSignal },
  run: (model: IModel) => Promise<T>,
): Promise<T> | null {
  const router = getDeviceModelRouter();
  if (router?.handlesModel(model) && !currentServed()) {
    return router.route({ tenantDbName: params.tenantDbName, model, modality: params.modality, signal: params.signal, run });
  }
  if (!router && model.providerDriver === DEVICE_MODEL_DRIVER) throw new DeviceModelUnavailableError(model.key);
  return null;
}

/** The provider runtime that serves `model` (a replica copy of a model when one serves it). */
async function openModelRuntime(
  tenantDbName: string,
  projectId: string,
  model: Pick<IModel, 'tenantId' | 'providerKey'>,
  options?: Parameters<typeof buildModelRuntime>[4],
): Promise<ModelProviderRuntime> {
  const { runtime } = options
    ? await buildModelRuntime(tenantDbName, model.tenantId, model.providerKey, projectId, options)
    : await buildModelRuntime(tenantDbName, model.tenantId, model.providerKey, projectId);
  return runtime;
}

/**
 * The opening every non-chat entry point shares: the serving model, its category
 * check and the provider runtime that serves it. What the call does with the
 * runtime (which factory, which route, what is billed) stays with the caller.
 */
async function prepareModelCall(
  target: ModelCallTarget,
  ensureCategory: (model: IModel) => void,
): Promise<{ model: IModel; runtime: ModelProviderRuntime }> {
  const model = await loadServingModel(target, ensureCategory);
  const runtime = await openModelRuntime(target.tenantDbName, target.projectId, model);
  return { model, runtime };
}

/** What every provider domain factory (STT, TTS, image, moderation, OCR, embedding) is told about its model. */
function domainRuntimeConfig(model: IModel) {
  return {
    modelId: model.modelId,
    category: model.category,
    modelSettings: model.settings,
  };
}

const MANAGED_MODEL_UNAVAILABLE = 'This model is not available right now.';

/**
 * A managed embedding (or transcription) failure reaches the caller as a generic message that keeps only the status: the raw text can
 * quote the operator's endpoint, deployment or vendor. Our own refusals (plan limits, bad requests, a caller's abort)
 * are untouched.
 */
function managedEmbeddingError(error: unknown, signal?: AbortSignal): unknown {
  if (isPlanLimitError(error) || error instanceof InvalidRequestError || signal?.aborted) return error;
  const status = normalizeInferenceError(error).status;
  // The tenant owns no credentials: an upstream auth, permission or not-found answer is the operator's configuration.
  if (MANAGED_CONFIG_STATUSES.has(status)) return new UpstreamRequestError(MANAGED_MODEL_UNAVAILABLE, 503);
  return new UpstreamRequestError('Managed model provider request failed.', status >= 400 && status < 600 ? status : 502);
}

/** What `handleEmbeddingRequest` returns: the OpenAI-shaped list, the latency and the request id. */
export interface EmbeddingOutcome {
  response: {
    object: 'list';
    data: Array<{ object: 'embedding'; index: number; embedding: number[] }>;
    model: string;
    usage: { prompt_tokens: number; total_tokens: number };
  };
  latencyMs: number;
  requestId: string;
}

export async function handleEmbeddingRequest(params: {
  tenantDbName: string;
  modelKey: string;
  projectId: string;
  body: EmbeddingRequestBody;
  /** Cancels the upstream embedding call (e.g. the agent turn was stopped). */
  signal?: AbortSignal;
}): Promise<EmbeddingOutcome> {
  const { tenantDbName, modelKey, projectId, body, signal } = params;

  if (!body?.input) {
    throw new Error('`input` is required');
  }

  const requestId = body?.request_id || crypto.randomUUID();
  const start = Date.now();

  const loaded = await getModelByKey(tenantDbName, modelKey, projectId);
  if (!loaded) throw modelNotFound(modelKey);

  const viaDevice = deviceModelRoute(loaded, { tenantDbName, modality: 'embedding', signal }, (m) =>
    handleEmbeddingRequest({ ...params, modelKey: m.key }));
  if (viaDevice) return viaDevice;

  ensureEmbeddingModel(loaded);

  // A managed model keeps its public pool identity (reserve, response `model`, usage row); only the embedder is built
  // from the route that serves it. An unmanaged model is served by its first enabled replica, as before.
  const managed = isManagedModel(loaded);
  const model = managed ? loaded : primaryReplicaModel(loaded);
  const routes = managed ? listReplicas(loaded) : [];
  if (managed && routes.length === 0) {
    // No live route: refused with nothing reserved and nothing dialled.
    throw new UpstreamRequestError(MANAGED_MODEL_UNAVAILABLE, 503);
  }

  // One upstream attempt: the runtime and embedder of `served`, built from a managed route's connection when given.
  const prepareEmbedder = async (served: IModel, managedConnectionId?: string) => {
    const runtime = await openModelRuntime(
      tenantDbName,
      projectId,
      { tenantId: model.tenantId, providerKey: served.providerKey },
      managed ? { allowManaged: true, managedConnectionId } : { allowManaged: true },
    );
    if (!runtime.createNativeEmbedder) {
      throw new Error('Model provider does not support embeddings');
    }
    const created = await runtime.createNativeEmbedder({
      ...domainRuntimeConfig(served),
      // `withResilience` owns retry and circuit-breaking here.
      options: { maxRetries: 0 },
    });
    if (!created || typeof created.embed !== 'function') {
      throw new Error('Model provider returned an invalid embedding runtime.');
    }
    return created;
  };

  const firstEmbedder = managed ? undefined : await prepareEmbedder(model);
  const rawInput = body.input;
  const inputsArray = Array.isArray(rawInput) ? rawInput : [rawInput];
  const inputs = inputsArray.map((value) => {
    if (typeof value !== 'string') {
      throw new Error('`input` must be a string or an array of strings');
    }
    return value;
  });

  const embedOptions: NativeEmbedOptions = signal ? { signal } : {};
  if (typeof body.dimensions === 'number' && body.dimensions > 0) embedOptions.dimensions = body.dimensions;
  if (body.encoding_format === 'float' || body.encoding_format === 'base64') embedOptions.encodingFormat = body.encoding_format;
  if (typeof body.input_type === 'string' && body.input_type) embedOptions.inputType = body.input_type;

  // A managed provider is paid with credits: reserved ONCE before the first upstream call (a refusal surfaces as it is,
  // with no request made), booked with the real usage after it, returned on any failure. The caller's own token count
  // is ignored there: it must not lower the bill.
  let lease: ManagedCreditLease | undefined;
  const inputEstimate = managed ? inputs.reduce((sum, text) => sum + Math.ceil(text.length / 4), 0) : 0;
  if (managed) {
    const host = getManagedCreditsHost();
    if (host) {
      lease = await host.reserve({
        tenantId: model.tenantId,
        tenantDbName,
        projectId,
        providerKey: model.providerKey,
        driver: model.providerDriver,
        modelKey,
        modelId: model.modelId,
        kind: 'embedding',
        requestId,
        estimate: { inputTokens: inputEstimate },
        attribution: { route: 'embeddings' },
        // Operator-side attribution only: the first route attempted.
        routeId: routes[0]?.routeId,
      });
    }
  }

  let result: Awaited<ReturnType<NativeEmbedder['embed']>> | undefined;
  try {
    if (!managed) {
      result = await withResilience(
        () => firstEmbedder!.embed(inputs, embedOptions),
        { key: `embedding:${tenantDbName}:${model.providerKey}`, ...deviceCallResilience(model), ...(signal ? { signal } : {}) },
      );
    } else {
      let lastError: unknown;
      for (let i = 0; i < routes.length; i += 1) {
        const replica = routes[i];
        try {
          const embedder = await prepareEmbedder(modelForReplica(model, replica), replica.connectionId);
          result = await withResilience(
            () => embedder.embed(inputs, embedOptions),
            { key: replicaBreakerKey('embedding', tenantDbName, replica), ...(signal ? { signal } : {}) },
          );
          break;
        } catch (error) {
          lastError = error;
          if (i === routes.length - 1 || !shouldTryNextReplica(error)) throw error;
          // Server log only: the route id and the upstream error text never reach the tenant.
          logger.warn('Managed embedding route failed, trying the next one', {
            modelKey,
            routeId: replica.routeId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (!result) throw lastError;
    }
  } catch (error) {
    if (lease) {
      const held = lease;
      fireAndForget('managed-credit-release', () => held.release(signal?.aborted ? 'cancelled' : 'error'));
    }
    throw managed ? managedEmbeddingError(error, signal) : error;
  }
  const embedded = result!;
  const embeddings = embedded.vectors;
  const latencyMs = Date.now() - start;

  // Token count: the caller-supplied count wins; then the provider's own
  // usage; otherwise (Bedrock/Vertex report none) the input is estimated at
  // ~4 chars/token, the rule the chat gateway uses for its pre-flight
  // estimate. Never 0, which showed embedding calls with no usage in Model Hub.
  const providerTokens = embedded.usage?.inputTokens || embedded.usage?.totalTokens || 0;
  const tokenEstimate = managed
    ? (providerTokens > 0 ? providerTokens : inputEstimate)
    : typeof body.input_tokens === 'number'
      ? body.input_tokens
      : typeof body.inputTokenCount === 'number'
        ? body.inputTokenCount
        : providerTokens > 0
          ? providerTokens
          : inputs.reduce((sum, text) => sum + Math.ceil(text.length / 4), 0);

  const usage: TokenUsage = {
    inputTokens: tokenEstimate,
    outputTokens: 0,
    totalTokens: tokenEstimate,
  };

  // A credit-paid model costs its credits at the rate they were sold at (its token price is 0).
  let creditCost: UsageCostResult | undefined;
  if (lease) {
    const held = lease;
    const booked = { inputTokens: tokenEstimate, outputTokens: 0, ...(providerTokens > 0 ? {} : { estimated: true }) };
    try {
      const quote = held.quote?.(booked);
      if (quote && Number.isFinite(quote.usd) && quote.usd >= 0) creditCost = costOfCreditQuote(quote);
    } catch {
      /* the row falls back to the model's own pricing */
    }
    fireAndForget('managed-credit-settle', () => held.settle(booked));
  }

  fireAndForget('log-embedding-usage', () =>
    logModelUsage(tenantDbName, model, {
      requestId,
      route: 'embeddings',
      status: 'success',
      providerRequest: sanitizeForLogging({
        model: modelKey,
        input: inputs.slice(0, 5),
      }),
      providerResponse: sanitizeForLogging({
        embeddingsLength: embeddings.length,
      }),
      latencyMs,
      usage,
      ...(creditCost ? { costOverride: creditCost } : {}),
    }),
  );

  return {
    response: {
      object: 'list',
      data: embeddings.map((vector, index) => ({
        object: 'embedding',
        index,
        embedding: vector,
      })),
      model: model.modelId,
      usage: {
        prompt_tokens: usage.inputTokens ?? 0,
        total_tokens: usage.totalTokens ?? 0,
      },
    },
    latencyMs,
    requestId,
  };
}

// ── STT / TTS / OCR ─────────────────────────────────────────────────────────

function ensureSttModel(model: IModel) {
  if (model.category !== 'stt') {
    throw new InvalidRequestError('Model is not configured for speech-to-text');
  }
}

function ensureTtsModel(model: IModel) {
  if (model.category !== 'tts') {
    throw new InvalidRequestError('Model is not configured for text-to-speech');
  }
}

function ensureOcrModel(model: IModel) {
  if (model.category !== 'ocr') {
    throw new Error('Model is not configured for OCR');
  }
}

function getOcrMode(model: IModel): 'native' | 'vlm' {
  const settings = (model.settings ?? {}) as Record<string, unknown>;
  const ocrSettings = settings.ocr as Record<string, unknown> | undefined;
  const mode = ocrSettings?.mode;
  if (mode === 'native' || mode === 'vlm') return mode;
  // Not stored on the model: the driver knows. A driver that can only read through a vision model is `vlm`.
  try {
    const capabilities = providerRegistry.getContract(model.providerDriver).capabilities as
      | { 'ocr.modes'?: unknown }
      | undefined;
    const modes = capabilities?.['ocr.modes'];
    if (Array.isArray(modes) && modes.length > 0 && modes.every((entry) => entry === 'vlm')) return 'vlm';
  } catch {
    // Unknown driver: keep the default.
  }
  // Default: if provider supports native OCR, prefer native; else vlm.
  return 'native';
}

function ensureSttRuntime(value: unknown): SttRuntime {
  if (!value || typeof value !== 'object') {
    throw new Error('Model provider returned an invalid STT runtime.');
  }
  const candidate = value as Partial<SttRuntime>;
  if (typeof candidate.transcribe !== 'function') {
    throw new Error('Model provider returned an invalid STT runtime.');
  }
  return candidate as SttRuntime;
}

function ensureTtsRuntime(value: unknown): TtsRuntime {
  if (!value || typeof value !== 'object') {
    throw new Error('Model provider returned an invalid TTS runtime.');
  }
  const candidate = value as Partial<TtsRuntime>;
  if (typeof candidate.synthesize !== 'function') {
    throw new Error('Model provider returned an invalid TTS runtime.');
  }
  return candidate as TtsRuntime;
}

function ensureOcrRuntime(value: unknown): OcrRuntime {
  if (!value || typeof value !== 'object') {
    throw new Error('Model provider returned an invalid OCR runtime.');
  }
  const candidate = value as Partial<OcrRuntime>;
  if (typeof candidate.extract !== 'function') {
    throw new Error('Model provider returned an invalid OCR runtime.');
  }
  return candidate as OcrRuntime;
}

export async function handleTranscriptionRequest(params: {
  tenantDbName: string;
  modelKey: string;
  projectId: string;
  input: SttTranscribeInput;
  /** When true, calls the provider's translate() instead of transcribe(). */
  translate?: boolean;
  requestId?: string;
  /**
   * Cancels the request (merged with `input.signal`). An aborted call rejects
   * with an `AbortError`, is never retried, does not count against the
   * circuit breaker and logs no usage row — the realtime engine aborts
   * speculative transcriptions that went stale this way.
   */
  signal?: AbortSignal;
  /**
   * Refuses a managed (credit-paid) model before anything is reserved or dialled. The realtime engine sets it: its
   * speculative per-utterance runs would each pay the call minimum.
   */
  refuseManaged?: boolean;
}): Promise<TranscriptionOutcome> {
  const { tenantDbName, modelKey, projectId, translate } = params;
  const requestId = params.requestId || crypto.randomUUID();
  const start = Date.now();
  const { signal: inputSignal, ...input } = params.input;
  const callerSignals = [params.signal, inputSignal].filter(
    (signal): signal is AbortSignal => signal instanceof AbortSignal,
  );
  const callerSignal =
    callerSignals.length > 1 ? AbortSignal.any(callerSignals) : callerSignals[0];
  const throwIfCallerAborted = () => {
    if (callerSignal?.aborted) throw abortErrorFrom(callerSignal);
  };
  throwIfCallerAborted();

  const loaded = await getModelByKey(tenantDbName, modelKey, projectId);
  if (!loaded) throw modelNotFound(modelKey);
  const viaDevice = deviceModelRoute(loaded, { tenantDbName, modality: 'stt', signal: callerSignal }, (m) =>
    handleTranscriptionRequest({ ...params, modelKey: m.key }));
  if (viaDevice) return viaDevice;
  // A managed model is paid with credits and served by the route the host picks (see handleManagedTranscription).
  if (isManagedModel(loaded)) {
    ensureSttModel(loaded);
    if (params.refuseManaged) throw new ManagedProviderError('This model can only be used through the model gateway.');
    return handleManagedTranscription({
      tenantDbName, modelKey, projectId, model: loaded, input, translate, requestId, start, callerSignal, throwIfCallerAborted,
    });
  }

  // As prepareModelCall, from the record loaded above.
  const model = primaryReplicaModel(loaded);
  ensureSttModel(model);
  const runtime = await openModelRuntime(tenantDbName, projectId, model);

  if (!runtime.createSttRuntime) {
    throw new Error('Model provider does not support speech-to-text');
  }

  const sttRuntime = ensureSttRuntime(
    await runtime.createSttRuntime(domainRuntimeConfig(model)),
  );

  const operation = translate ? sttRuntime.translate : sttRuntime.transcribe;
  if (typeof operation !== 'function') {
    throw new Error(
      translate
        ? 'Model provider does not support audio translation'
        : 'Model provider does not support audio transcription',
    );
  }

  throwIfCallerAborted();
  // A caller abort while the request is in flight is not a provider failure
  // (speculative realtime STT is aborted routinely): handing the signal to
  // `withResilience` keeps it out of the retries and out of the circuit
  // breaker's books — neither a failure nor, as an attempt that resolved
  // would be, a success that resets what other callers of the key have
  // recorded. The attempt's own signal aborts with it.
  const result = await withResilience(
    (attemptSignal) =>
      operation.call(sttRuntime, { ...input, signal: attemptSignal } as SttTranscribeInput & SttTranslateInput),
    {
      key: `${translate ? 'stt-translate' : 'stt'}:${model.providerKey}`,
      ...deviceCallResilience(model),
      ...(callerSignal ? { signal: callerSignal } : {}),
    },
  );
  // Transcribed, but the caller has stopped waiting: nothing to hand over.
  throwIfCallerAborted();

  const latencyMs = Date.now() - start;

  const usage: TokenUsage = {
    inputTokens: result.usage?.inputTokens ?? 0,
    outputTokens: result.usage?.outputTokens ?? 0,
    totalTokens:
      result.usage?.totalTokens ??
      (result.usage?.inputTokens ?? 0) + (result.usage?.outputTokens ?? 0),
    inputSeconds: result.usage?.inputSeconds,
  };

  fireAndForget('log-stt-usage', () =>
    logModelUsage(tenantDbName, model, {
      requestId,
      route: translate ? 'audio.translations' : 'audio.transcriptions',
      status: 'success',
      providerRequest: sanitizeForLogging({
        model: modelKey,
        language: input.language,
        responseFormat: input.responseFormat,
        audioBytes: input.audio.data.byteLength,
      }),
      providerResponse: sanitizeForLogging({
        text: result.text.slice(0, 500),
        language: result.language,
        duration: result.duration,
      }),
      latencyMs,
      usage,
    }),
  );

  return {
    response: {
      text: result.text,
      language: result.language,
      duration: result.duration,
      segments: result.segments,
      words: result.words,
      usage: result.usage,
    },
    rawUsage: result.usage,
    // The normalized usage this function itself billed against above — the
    // one a caller needs to settle a budget with the same numbers that went
    // into the usage-log row, not the provider's raw (differently-shaped)
    // usage object.
    usage,
    latencyMs,
    requestId,
    model,
    creditCost: undefined,
  };
}

/** What a transcription returns to its route: the response, the usage it was billed at and, when paid with credits, its cost. */
export interface TranscriptionOutcome {
  response: {
    text: string;
    language?: string;
    duration?: number;
    segments?: SttResult['segments'];
    words?: SttResult['words'];
    usage?: SttResult['usage'];
  };
  rawUsage: SttResult['usage'];
  usage: TokenUsage;
  latencyMs: number;
  requestId: string;
  model: IModel;
  /** A credit-paid (managed) model: the USD of the credits the call costs, for the caller's budget. */
  creditCost: UsageCostResult | undefined;
}

/**
 * A transcription by a managed model. Paid with credits: held ONCE before the first upstream call from the estimated
 * length of the audio (a refusal surfaces as it is, with nothing dialled), booked at the length the provider reports,
 * returned on any failure. Served by the host's routes in order, the next one tried when a route fails before
 * answering. Translation is not sold.
 */
async function handleManagedTranscription(params: {
  tenantDbName: string;
  modelKey: string;
  projectId: string;
  model: IModel;
  input: Omit<SttTranscribeInput, 'signal'>;
  translate?: boolean;
  requestId: string;
  start: number;
  callerSignal: AbortSignal | undefined;
  throwIfCallerAborted: () => void;
}): Promise<TranscriptionOutcome> {
  const { tenantDbName, modelKey, projectId, model, input, translate, requestId, start, callerSignal, throwIfCallerAborted } = params;
  if (translate) throw new InvalidRequestError('Model provider does not support audio translation');
  const routes = listReplicas(model);
  // No live route: refused with nothing reserved and nothing dialled.
  if (routes.length === 0) throw new UpstreamRequestError(MANAGED_MODEL_UNAVAILABLE, 503);

  const estimatedSeconds = estimateAudioSeconds(input.audio.data);
  let lease: ManagedCreditLease | undefined;
  const host = getManagedCreditsHost();
  if (host) {
    lease = await host.reserve({
      tenantId: model.tenantId,
      tenantDbName,
      projectId,
      providerKey: model.providerKey,
      driver: model.providerDriver,
      modelKey,
      modelId: model.modelId,
      kind: 'stt',
      requestId,
      estimate: { audioSeconds: estimatedSeconds },
      attribution: { route: 'audio.transcriptions' },
      // Operator-side attribution only: the first route attempted.
      routeId: routes[0]?.routeId,
    });
  }

  let result: SttResult | undefined;
  try {
    let lastError: unknown;
    for (let i = 0; i < routes.length; i += 1) {
      const replica = routes[i];
      try {
        const served = modelForReplica(model, replica);
        const runtime = await openModelRuntime(
          tenantDbName,
          projectId,
          { tenantId: model.tenantId, providerKey: served.providerKey },
          { allowManaged: true, managedConnectionId: replica.connectionId },
        );
        if (!runtime.createSttRuntime) throw new Error('Model provider does not support speech-to-text');
        const sttRuntime = ensureSttRuntime(await runtime.createSttRuntime(domainRuntimeConfig(served)));
        result = await withResilience(
          (attemptSignal) => sttRuntime.transcribe({ ...input, signal: attemptSignal }),
          { key: replicaBreakerKey('stt', tenantDbName, replica), ...(callerSignal ? { signal: callerSignal } : {}) },
        );
        break;
      } catch (error) {
        lastError = error;
        if (i === routes.length - 1 || !shouldTryNextReplica(error) || callerSignal?.aborted) throw error;
        // Server log only: the route id and the upstream error text never reach the tenant.
        logger.warn('Managed transcription route failed, trying the next one', {
          modelKey,
          routeId: replica.routeId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (!result) throw lastError;
  } catch (error) {
    if (lease) {
      const held = lease;
      fireAndForget('managed-credit-release', () => held.release(callerSignal?.aborted ? 'cancelled' : 'error'));
    }
    throw managedEmbeddingError(error, callerSignal);
  }
  const transcribed = result;

  // The provider reports how long the audio was; without it the estimate is booked, flagged as one.
  const reported = transcribed.usage?.inputSeconds ?? transcribed.duration;
  const providerSeconds = typeof reported === 'number' && Number.isFinite(reported) && reported >= 0 ? reported : undefined;
  const audioSeconds = providerSeconds ?? estimatedSeconds;
  const booked = providerSeconds !== undefined ? { audioSeconds } : { audioSeconds, estimated: true };
  let creditCost: UsageCostResult | undefined;
  if (lease) {
    const held = lease;
    try {
      const quote = held.quote?.(booked);
      if (quote && Number.isFinite(quote.usd) && quote.usd >= 0) creditCost = costOfCreditQuote(quote);
    } catch {
      /* the row falls back to the model's own pricing */
    }
    // Booked even when the caller has stopped waiting: the provider has transcribed (and billed) the audio.
    fireAndForget('managed-credit-settle', () => held.settle(booked));
  }
  // Transcribed, but the caller has stopped waiting: nothing to hand over.
  throwIfCallerAborted();

  const latencyMs = Date.now() - start;
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, inputSeconds: audioSeconds };
  fireAndForget('log-stt-usage', () =>
    logModelUsage(tenantDbName, model, {
      requestId,
      route: 'audio.transcriptions',
      status: 'success',
      providerRequest: sanitizeForLogging({
        model: modelKey,
        language: input.language,
        responseFormat: input.responseFormat,
        audioBytes: input.audio.data.byteLength,
      }),
      providerResponse: sanitizeForLogging({
        text: transcribed.text.slice(0, 500),
        language: transcribed.language,
        duration: transcribed.duration,
      }),
      latencyMs,
      usage,
      ...(creditCost ? { costOverride: creditCost } : {}),
    }),
  );

  // The provider's raw answer and the operator's route never reach the tenant.
  const publicUsage = { inputSeconds: audioSeconds };
  return {
    response: {
      text: transcribed.text,
      language: transcribed.language,
      duration: transcribed.duration ?? providerSeconds,
      segments: transcribed.segments,
      words: transcribed.words,
      usage: publicUsage,
    },
    rawUsage: publicUsage,
    usage,
    latencyMs,
    requestId,
    model,
    creditCost,
  };
}

export async function handleSpeechRequest(params: {
  tenantDbName: string;
  modelKey: string;
  projectId: string;
  input: TtsSynthesizeInput;
  requestId?: string;
}): Promise<SpeechOutcome> {
  const { tenantDbName, modelKey, projectId, input } = params;
  const requestId = params.requestId || crypto.randomUUID();
  const start = Date.now();

  const loaded = await getModelByKey(tenantDbName, modelKey, projectId);
  if (!loaded) throw modelNotFound(modelKey);
  const viaDevice = deviceModelRoute(loaded, { tenantDbName, modality: 'tts' }, (m) =>
    handleSpeechRequest({ ...params, modelKey: m.key }));
  if (viaDevice) return viaDevice;
  // A managed model is paid with credits and served by the route the host picks (see handleManagedSpeech).
  if (isManagedModel(loaded)) {
    ensureTtsModel(loaded);
    return handleManagedSpeech({ tenantDbName, modelKey, projectId, model: loaded, input, requestId, start });
  }

  // As prepareModelCall, from the record loaded above.
  const model = primaryReplicaModel(loaded);
  ensureTtsModel(model);
  const runtime = await openModelRuntime(tenantDbName, projectId, model);

  if (!runtime.createTtsRuntime) {
    throw new Error('Model provider does not support text-to-speech');
  }

  const ttsRuntime = ensureTtsRuntime(
    await runtime.createTtsRuntime(domainRuntimeConfig(model)),
  );

  const result = await withResilience(
    () => ttsRuntime.synthesize(input),
    { key: `tts:${model.providerKey}`, ...deviceCallResilience(model) },
  );

  const latencyMs = Date.now() - start;

  const usage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    inputCharacters: result.usage?.inputCharacters ?? input.text.length,
    outputSeconds: result.usage?.outputSeconds,
  };

  fireAndForget('log-tts-usage', () =>
    logModelUsage(tenantDbName, model, {
      requestId,
      route: 'audio.speech',
      status: 'success',
      providerRequest: sanitizeForLogging({
        model: modelKey,
        voice: input.voice,
        format: input.format,
        speed: input.speed,
        characterCount: input.text.length,
      }),
      providerResponse: sanitizeForLogging({
        contentType: result.contentType,
        format: result.format,
        audioBytes: result.audio.byteLength,
      }),
      latencyMs,
      usage,
    }),
  );

  return {
    audio: result.audio,
    contentType: result.contentType,
    format: result.format,
    rawUsage: result.usage,
    // The normalized usage this function itself billed against above — see
    // the matching comment on handleTranscriptionRequest's return.
    usage,
    latencyMs,
    requestId,
    model,
    creditCost: undefined,
  };
}

/** What a speech request returns to its route: the audio, the usage it was billed at and, when paid with credits, its cost. */
export interface SpeechOutcome {
  audio: Buffer;
  contentType: string;
  format: TtsOutputFormat;
  rawUsage: TtsResult['usage'];
  usage: TokenUsage;
  latencyMs: number;
  requestId: string;
  model: IModel;
  /** A credit-paid (managed) model: the USD of the credits the call costs, for the caller's budget. */
  creditCost: UsageCostResult | undefined;
}

/**
 * A speech synthesis by a managed model. Paid with credits: the characters are known before the call, so the hold
 * (made ONCE before the first upstream call; a refusal surfaces as it is, with nothing dialled) and the booking are the
 * same count. Served by the host's routes in order, the next one tried when a route fails before answering; the hold is
 * returned on a failure before a route answers that the speech is synthesized, and booked on one after it. Upstream
 * errors reach the caller as generic ones.
 */
async function handleManagedSpeech(params: {
  tenantDbName: string;
  modelKey: string;
  projectId: string;
  model: IModel;
  input: TtsSynthesizeInput;
  requestId: string;
  start: number;
}): Promise<SpeechOutcome> {
  const { tenantDbName, modelKey, projectId, model, input, requestId, start } = params;
  const callerSignal = input.signal;
  const routes = listReplicas(model);
  // No live route: refused with nothing reserved and nothing dialled.
  if (routes.length === 0) throw new UpstreamRequestError(MANAGED_MODEL_UNAVAILABLE, 503);
  if (callerSignal?.aborted) throw callerSignal.reason ?? new Error('Aborted');

  const characters = input.text.length;
  let lease: ManagedCreditLease | undefined;
  const host = getManagedCreditsHost();
  if (host) {
    lease = await host.reserve({
      tenantId: model.tenantId,
      tenantDbName,
      projectId,
      providerKey: model.providerKey,
      driver: model.providerDriver,
      modelKey,
      modelId: model.modelId,
      kind: 'tts',
      requestId,
      estimate: { characters },
      attribution: { route: 'audio.speech' },
      // Operator-side attribution only: the first route attempted.
      routeId: routes[0]?.routeId,
    });
  }

  // Once a route has answered that the speech is synthesized, the text is billed: a failure while the audio is read,
  // or a caller leaving then, books the characters instead of returning the hold, and the text is never sent again
  // (no retry, no other route).
  let speechSynthesized = false;
  let result: TtsResult | undefined;
  try {
    let lastError: unknown;
    for (let i = 0; i < routes.length; i += 1) {
      const replica = routes[i];
      try {
        const served = modelForReplica(model, replica);
        const runtime = await openModelRuntime(
          tenantDbName,
          projectId,
          { tenantId: model.tenantId, providerKey: served.providerKey },
          { allowManaged: true, managedConnectionId: replica.connectionId },
        );
        if (!runtime.createTtsRuntime) throw new Error('Model provider does not support text-to-speech');
        const ttsRuntime = ensureTtsRuntime(await runtime.createTtsRuntime(domainRuntimeConfig(served)));
        result = await withResilience(
          async (attemptSignal) => {
            // An earlier attempt was synthesized (its audio was cut off, e.g. by a timeout): not requested again.
            if (speechSynthesized) {
              throw Object.assign(new Error('Synthesized speech is not requested again.'), { retryable: false });
            }
            try {
              return await ttsRuntime.synthesize({
                ...input,
                signal: attemptSignal,
                onSynthesized: () => {
                  speechSynthesized = true;
                },
              });
            } catch (error) {
              if (!speechSynthesized) throw error;
              throw Object.assign(new Error('The synthesized audio could not be read.', { cause: error }), { retryable: false });
            }
          },
          { key: replicaBreakerKey('tts', tenantDbName, replica), ...(callerSignal ? { signal: callerSignal } : {}) },
        );
        break;
      } catch (error) {
        lastError = error;
        if (speechSynthesized || i === routes.length - 1 || !shouldTryNextReplica(error) || callerSignal?.aborted) throw error;
        // Server log only: the route id and the upstream error text never reach the tenant.
        logger.warn('Managed speech route failed, trying the next one', {
          modelKey,
          routeId: replica.routeId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (!result) throw lastError;
  } catch (error) {
    if (lease) {
      const held = lease;
      if (speechSynthesized) {
        fireAndForget('managed-credit-settle', () => held.settle({ characters }));
      } else {
        fireAndForget('managed-credit-release', () => held.release(callerSignal?.aborted ? 'cancelled' : 'error'));
      }
    }
    throw managedEmbeddingError(error, callerSignal);
  }
  const synthesized = result;

  const booked = { characters };
  let creditCost: UsageCostResult | undefined;
  if (lease) {
    const held = lease;
    try {
      const quote = held.quote?.(booked);
      if (quote && Number.isFinite(quote.usd) && quote.usd >= 0) creditCost = costOfCreditQuote(quote);
    } catch {
      /* the row falls back to the model's own pricing */
    }
    // Booked even when the caller has stopped waiting: the provider has synthesized (and billed) the text.
    fireAndForget('managed-credit-settle', () => held.settle(booked));
  }
  if (callerSignal?.aborted) throw callerSignal.reason ?? new Error('Aborted');

  const latencyMs = Date.now() - start;
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, inputCharacters: characters };
  fireAndForget('log-tts-usage', () =>
    logModelUsage(tenantDbName, model, {
      requestId,
      route: 'audio.speech',
      status: 'success',
      providerRequest: sanitizeForLogging({
        model: modelKey,
        voice: input.voice,
        format: input.format,
        speed: input.speed,
        characterCount: characters,
      }),
      providerResponse: sanitizeForLogging({
        contentType: synthesized.contentType,
        format: synthesized.format,
        audioBytes: synthesized.audio.byteLength,
      }),
      latencyMs,
      usage,
      ...(creditCost ? { costOverride: creditCost } : {}),
    }),
  );

  // The provider's raw answer and the operator's route never reach the tenant.
  return {
    audio: synthesized.audio,
    contentType: synthesized.contentType,
    format: synthesized.format,
    rawUsage: { inputCharacters: characters },
    usage,
    latencyMs,
    requestId,
    model,
    creditCost,
  };
}

/** How a streamed speech request ended — see `handleSpeechStreamRequest`. */
export type SpeechStreamStatus = 'completed' | 'cancelled' | 'error';

export interface SpeechStreamDone {
  /** Audio bytes handed to the consumer (for `pcm`: whole samples only). */
  bytes: number;
  /** Call start → end of the stream (or cancellation). */
  latencyMs: number;
  /** Call start → first audio chunk; null when none arrived. */
  firstByteMs: number | null;
  status: SpeechStreamStatus;
  /** The normalized usage written to the usage log — settle budgets with this. */
  usage: TokenUsage;
}

export interface SpeechStreamResult {
  /** Raw bytes in `format`; a single chunk when the runtime cannot stream. */
  stream: AsyncIterable<Buffer>;
  contentType: string;
  format: TtsOutputFormat;
  /** 24000 for `pcm`; null for container formats. */
  sampleRate: number | null;
  /** False when the runtime has no `synthesizeStream` and `synthesize` was used. */
  streamed: boolean;
  /** Resolves (never rejects) once the stream ended, failed or was cancelled; usage is logged then. */
  done: Promise<SpeechStreamDone>;
  requestId: string;
  model: IModel;
}

/**
 * Streaming counterpart of `handleSpeechRequest`, for the realtime voice
 * engine: the provider's audio is relayed chunk by chunk as it is generated,
 * so playback starts at the first byte instead of after the whole sentence.
 *
 * Failover and retries cover OPENING the stream only (connection, upstream
 * 4xx/5xx before any byte) — once audio has been handed out, a retry would
 * replay the start of the sentence. A runtime without `synthesizeStream`
 * falls back to `synthesize`, delivered as one chunk (`streamed: false`).
 *
 * Cancellation is not an error. Aborting `signal` (or `input.signal`) — a
 * barge-in — cancels the upstream request, ends the stream quietly and
 * resolves `done` with `status: 'cancelled'`; the same happens when the
 * consumer stops iterating early. A consumer must either drain the stream or
 * abort it: an abandoned, never-read stream holds the upstream socket open.
 *
 * Usage is logged once, when the stream ends, on the same `audio.speech` route
 * and with the same character billing as `handleSpeechRequest`. Characters are
 * billed whenever the text reached the provider — also for a cancelled or
 * failed stream, since the provider charges for the request regardless of how
 * much of the audio was read.
 */
export async function handleSpeechStreamRequest(params: {
  tenantDbName: string;
  modelKey: string;
  projectId: string;
  input: TtsSynthesizeInput;
  signal?: AbortSignal;
  requestId?: string;
}): Promise<SpeechStreamResult> {
  const { tenantDbName, modelKey, projectId, input } = params;
  const requestId = params.requestId || crypto.randomUUID();
  const start = Date.now();

  const loaded = await getModelByKey(tenantDbName, modelKey, projectId);
  if (!loaded) throw modelNotFound(modelKey);
  // A managed (credit-paid) model is refused before anything is reserved or dialled: every streamed sentence would pay
  // the call minimum.
  if (isManagedModel(loaded)) {
    ensureTtsModel(loaded);
    throw new ManagedProviderError('This model can only be used through the model gateway.');
  }

  // As prepareModelCall, from the record loaded above.
  const model = primaryReplicaModel(loaded);
  ensureTtsModel(model);
  const runtime = await openModelRuntime(tenantDbName, projectId, model);

  if (!runtime.createTtsRuntime) {
    throw new Error('Model provider does not support text-to-speech');
  }

  const ttsRuntime = ensureTtsRuntime(
    await runtime.createTtsRuntime(domainRuntimeConfig(model)),
  );

  const synthesizeStream = ttsRuntime.synthesizeStream?.bind(ttsRuntime);
  const streamed = synthesizeStream !== undefined;
  // The same default the OpenAI runtime applies, made explicit so the format
  // reported here is the one the provider was asked for.
  let format: TtsOutputFormat = input.format ?? 'mp3';
  let contentType = format === 'pcm' ? pcmContentType() : ttsMimeType(format);

  // One controller carries every reason to stop the upstream call: the
  // caller's signal(s) and a consumer that stopped reading. The runtime gets it
  // combined with the resilience attempt signal, so a per-attempt timeout still
  // aborts a provider that never answers.
  const abort = new AbortController();
  const callerSignals = [params.signal, input.signal].filter(
    (signal): signal is AbortSignal => signal instanceof AbortSignal,
  );

  let bytes = 0;
  let firstByteMs: number | null = null;
  let dispatched = false;
  let settled = false;
  let providerUsage: { inputCharacters?: number; outputSeconds?: number } | undefined;
  let resolveDone!: (value: SpeechStreamDone) => void;
  const done = new Promise<SpeechStreamDone>((resolve) => {
    resolveDone = resolve;
  });

  const detach = () => {
    for (const signal of callerSignals) signal.removeEventListener('abort', onCallerAbort);
  };

  const finish = (status: SpeechStreamStatus, error?: unknown) => {
    if (settled) return;
    settled = true;
    detach();

    const latencyMs = Date.now() - start;
    const usage: TokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      inputCharacters: dispatched
        ? providerUsage?.inputCharacters ?? input.text.length
        : 0,
      outputSeconds: providerUsage?.outputSeconds,
    };

    if (dispatched) {
      const errorMessage =
        status === 'error'
          ? error instanceof Error
            ? error.message
            : String(error)
          : undefined;
      fireAndForget(
        status === 'cancelled' ? 'log-tts-stream-cancelled' : 'log-tts-stream-usage',
        () =>
          logModelUsage(tenantDbName, model, {
            requestId,
            route: 'audio.speech',
            status: status === 'completed' ? 'success' : status,
            providerRequest: sanitizeForLogging({
              model: modelKey,
              voice: input.voice,
              format,
              speed: input.speed,
              characterCount: input.text.length,
              stream: true,
            }),
            providerResponse: sanitizeForLogging({
              contentType,
              format,
              audioBytes: bytes,
              streamed,
              firstByteMs,
              ...(status === 'cancelled' ? { cancelled: true } : {}),
              ...(errorMessage ? { error: errorMessage } : {}),
            }),
            ...(errorMessage ? { errorMessage } : {}),
            latencyMs,
            usage,
          }),
      );
    }

    resolveDone({ bytes, latencyMs, firstByteMs, status, usage });
  };

  // A barge-in can land while nobody is pulling from the stream (between two
  // reads, or before the first) — settle right away rather than waiting for a
  // read that may never come. The iterator then ends quietly.
  function onCallerAbort() {
    abort.abort();
    finish('cancelled');
  }

  const resultWith = (stream: AsyncIterable<Buffer>): SpeechStreamResult => ({
    stream,
    contentType,
    format,
    sampleRate: format === 'pcm' ? TTS_PCM_SAMPLE_RATE : null,
    streamed,
    done,
    requestId,
    model,
  });
  const cancelledResult = () => {
    finish('cancelled');
    return resultWith((async function* () {})());
  };

  // Cancelled before anything was sent: nothing to bill, nothing to log.
  if (callerSignals.some((signal) => signal.aborted)) return cancelledResult();
  for (const signal of callerSignals) {
    signal.addEventListener('abort', onCallerAbort, { once: true });
  }

  // A caller abort while the request is in flight must not count as a provider
  // failure — barge-ins are routine in a voice session — so `abort.signal` goes
  // to `withResilience` as the call's own cancellation: no retry, and neither a
  // failure nor a success is recorded against the circuit breaker (an attempt
  // that merely resolved would reset the failure count of every other caller
  // of the key). Either call below then rejects with an AbortError, which ends
  // the stream as cancelled.
  //
  // The runtime still gets `abort.signal` combined with the attempt's signal
  // itself: a streamed response outlives its attempt, and must stay abortable
  // after `withResilience` has returned.
  dispatched = true;

  if (!synthesizeStream) {
    let result: TtsResult;
    try {
      result = await withResilience(
        (attemptSignal) =>
          ttsRuntime.synthesize({ ...input, signal: AbortSignal.any([abort.signal, attemptSignal]) }),
        { key: `tts:${model.providerKey}`, signal: abort.signal },
      );
    } catch (error) {
      if (abort.signal.aborted) return cancelledResult();
      // Same as handleSpeechRequest: a request the provider refused is the
      // caller's error to report, not a usage row.
      detach();
      throw error;
    }

    if (abort.signal.aborted) return cancelledResult();

    format = result.format;
    contentType = format === 'pcm' ? pcmContentType() : result.contentType;
    providerUsage = result.usage;
    const audio = format === 'pcm' && result.audio.byteLength % 2 === 1
      ? result.audio.subarray(0, result.audio.byteLength - 1)
      : result.audio;
    bytes = audio.byteLength;
    firstByteMs = bytes > 0 ? Date.now() - start : null;
    finish('completed');

    return resultWith((async function* () {
      if (audio.byteLength > 0 && !abort.signal.aborted) yield audio;
    })());
  }

  let source: AsyncIterable<Uint8Array>;
  try {
    source = await withResilience(
      async (attemptSignal) =>
        synthesizeStream({ ...input, format, signal: AbortSignal.any([abort.signal, attemptSignal]) }),
      { key: `tts-stream:${model.providerKey}`, signal: abort.signal },
    );
  } catch (error) {
    if (abort.signal.aborted) return cancelledResult();
    detach();
    throw error;
  }

  if (abort.signal.aborted) return cancelledResult();

  // Runtimes are asked to keep `pcm` chunks sample-aligned; re-aligning is a
  // no-op for those and protects the realtime encoder from one that does not.
  const chunks: AsyncIterable<Uint8Array> =
    format === 'pcm' ? alignPcm16Chunks(source) : source;

  async function* relay(): AsyncGenerator<Buffer, void, undefined> {
    try {
      for await (const chunk of chunks) {
        if (abort.signal.aborted) break;
        const buffer = Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        if (buffer.byteLength === 0) continue;
        if (firstByteMs === null) firstByteMs = Date.now() - start;
        bytes += buffer.byteLength;
        yield buffer;
      }
      finish(abort.signal.aborted ? 'cancelled' : 'completed');
    } catch (error) {
      // The abort we (or the caller) raised surfaces as a failed read; it is
      // the requested outcome, so the stream just ends.
      if (abort.signal.aborted) {
        finish('cancelled');
        return;
      }
      logger.warn('TTS stream failed mid-stream', {
        requestId,
        modelKey,
        bytes,
        error: error instanceof Error ? error.message : String(error),
      });
      finish('error', error);
      throw error;
    } finally {
      if (!settled) {
        // The consumer stopped reading (break / return): stop the provider
        // instead of letting it generate audio nobody plays.
        abort.abort();
        finish('cancelled');
      }
    }
  }

  return resultWith(relay());
}

/** The STT provider has no streaming transcription — use `handleTranscriptionRequest`. */
export class TranscriptionStreamUnsupportedError extends Error {
  constructor(message = 'Model provider does not support streaming transcription') {
    super(message);
    this.name = 'TranscriptionStreamUnsupportedError';
  }
}

/**
 * Streaming counterpart of `handleTranscriptionRequest` (EXPERIMENTAL): one
 * utterance is transcribed while it is spoken, with interim text through
 * `onPartial`. Used by the realtime engine only when a preset sets
 * `stt_mode: 'streaming'`; it falls back to batch transcription on
 * `TranscriptionStreamUnsupportedError` or a failed `finish()`.
 *
 * Usage is logged once per stream, on the `audio.transcriptions` route like
 * the batch call: on `finish()` with the provider's usage, as `cancelled` when
 * the stream is closed or aborted after audio was sent (the audio streamed so
 * far is recorded as `inputSeconds`), as `error` when the provider fails.
 */
export async function handleTranscriptionStreamRequest(params: {
  tenantDbName: string;
  modelKey: string;
  projectId: string;
  options: SttStreamOptions;
  signal?: AbortSignal;
  requestId?: string;
}): Promise<{ stream: SttStream; requestId: string; model: IModel }> {
  const { tenantDbName, modelKey, projectId, options } = params;
  const requestId = params.requestId || crypto.randomUUID();
  const start = Date.now();

  const { model, runtime } = await prepareModelCall({ tenantDbName, modelKey, projectId }, ensureSttModel);

  if (!runtime.createSttRuntime) {
    throw new Error('Model provider does not support speech-to-text');
  }

  const sttRuntime = ensureSttRuntime(
    await runtime.createSttRuntime(domainRuntimeConfig(model)),
  );

  if (typeof sttRuntime.createStream !== 'function') {
    throw new TranscriptionStreamUnsupportedError();
  }

  const signals = [params.signal, options.signal].filter(
    (signal): signal is AbortSignal => signal instanceof AbortSignal,
  );
  const signal =
    signals.length > 1 ? AbortSignal.any(signals) : signals[0];

  const inner = await sttRuntime.createStream({ ...options, signal });

  let pushedSamples = 0;
  let logged = false;
  let finishing: Promise<SttResult> | null = null;

  const providerRequest = () =>
    sanitizeForLogging({
      model: modelKey,
      language: options.language,
      sampleRate: options.sampleRate,
      audioSeconds: pushedSamples / options.sampleRate,
      stream: true,
    });

  const logOnce = (
    status: 'success' | 'cancelled' | 'error',
    usage: TokenUsage,
    providerResponse: unknown,
    errorMessage?: string,
  ) => {
    if (logged) return;
    logged = true;
    signal?.removeEventListener('abort', onAbort);
    fireAndForget(`log-stt-stream-${status}`, () =>
      logModelUsage(tenantDbName, model, {
        requestId,
        route: 'audio.transcriptions',
        status,
        providerRequest: providerRequest(),
        providerResponse: sanitizeForLogging(providerResponse),
        ...(errorMessage ? { errorMessage } : {}),
        latencyMs: Date.now() - start,
        usage,
      }),
    );
  };

  const logCancelled = () => {
    // Nothing reached the provider — nothing to record.
    if (pushedSamples === 0) {
      logged = true;
      signal?.removeEventListener('abort', onAbort);
      return;
    }
    logOnce(
      'cancelled',
      { inputSeconds: pushedSamples / options.sampleRate },
      { cancelled: true },
    );
  };

  function onAbort() {
    if (!finishing) logCancelled();
  }
  signal?.addEventListener('abort', onAbort, { once: true });

  const stream: SttStream = {
    push(pcm16) {
      if (!finishing && !logged) pushedSamples += pcm16.length;
      inner.push(pcm16);
    },

    finish() {
      if (finishing) return finishing;
      finishing = (async () => {
        try {
          const result = await inner.finish();
          const usage: TokenUsage = {
            inputTokens: result.usage?.inputTokens ?? 0,
            outputTokens: result.usage?.outputTokens ?? 0,
            totalTokens:
              result.usage?.totalTokens ??
              (result.usage?.inputTokens ?? 0) + (result.usage?.outputTokens ?? 0),
            inputSeconds: result.usage?.inputSeconds,
          };
          if (pushedSamples > 0) {
            logOnce('success', usage, {
              text: result.text.slice(0, 500),
              language: result.language,
              duration: result.duration,
            });
          } else {
            logCancelled();
          }
          return result;
        } catch (error) {
          if ((error instanceof Error && error.name === 'AbortError') || signal?.aborted) {
            logCancelled();
          } else {
            const message = error instanceof Error ? error.message : String(error);
            logOnce('error', {}, { error: message }, message);
          }
          throw error;
        }
      })();
      return finishing;
    },

    onPartial(cb) {
      inner.onPartial(cb);
    },

    close() {
      if (!finishing) logCancelled();
      inner.close();
    },
  };

  return { stream, requestId, model };
}

/**
 * `POST /v1/images/generations`.
 *
 * Same shape as the other non-chat handlers: resolve the model, build the
 * provider runtime, run it under the shared resilience wrapper, and log usage.
 * Image models bill per IMAGE rather than per token, so `usage.images` is what
 * the usage row carries; token counts are recorded only when the upstream
 * reports them (gpt-image does, dall-e does not).
 */
export async function handleImageRequest(params: {
  tenantDbName: string;
  modelKey: string;
  projectId: string;
  input: ImageGenerateInput;
  /** Edit this picture instead of drawing a new one (`ImageRuntime.edit`, OpenAI `/images/edits`). */
  edit?: Pick<ImageEditInput, 'image' | 'mask'>;
  requestId?: string;
}) {
  const { tenantDbName, modelKey, projectId, input, edit } = params;
  const requestId = params.requestId || crypto.randomUUID();
  const start = Date.now();

  const { model, runtime } = await prepareModelCall({ tenantDbName, modelKey, projectId }, ensureImageModel);

  if (!runtime.createImageRuntime) {
    throw new Error('Model provider does not support image generation');
  }

  const imageRuntime = await runtime.createImageRuntime(domainRuntimeConfig(model));
  const editImage = imageRuntime.edit?.bind(imageRuntime);
  if (edit && !editImage) {
    throw new Error('Model provider does not support image editing');
  }

  const result = await withResilience(
    () => (edit && editImage ? editImage({ ...input, ...edit }) : imageRuntime.generate(input)),
    { key: `image:${model.providerKey}:${model.modelId}` },
  );

  const latencyMs = Date.now() - start;

  // What the call used, priced by `calculateCost`: the log row's, and what the callers debit to the spend limits.
  const { imageInputTokens, imageOutputTokens, ...wireUsage } = result.usage ?? {};
  const usage: TokenUsage = {
    inputTokens: result.usage?.inputTokens ?? 0,
    outputTokens: result.usage?.outputTokens ?? 0,
    totalTokens: result.usage?.totalTokens ?? 0,
    images: result.usage?.images ?? result.images.length,
    ...(imageInputTokens !== undefined ? { imageInputTokens } : {}),
    ...(imageOutputTokens !== undefined ? { imageOutputTokens } : {}),
  };

  fireAndForget('log-image-usage', () =>
    logModelUsage(tenantDbName, model, {
      requestId,
      route: edit ? 'images.edits' : 'images.generations',
      status: 'success',
      providerRequest: sanitizeForLogging({
        model: modelKey,
        ...(edit ? { image: { mimeType: edit.image.mimeType, bytes: edit.image.data.length }, mask: Boolean(edit.mask) } : {}),
        n: input.n,
        size: input.size,
        quality: input.quality,
        promptCharacters: input.prompt.length,
      }),
      // The base64 payload is megabytes; only its shape is worth a trace row.
      providerResponse: sanitizeForLogging({
        images: result.images.length,
        withUrl: result.images.filter((image) => Boolean(image.url)).length,
        revisedPrompt: result.images[0]?.revisedPrompt,
      }),
      latencyMs,
      usage,
    }),
  );

  return {
    response: {
      created: Math.floor(Date.now() / 1000),
      data: result.images.map((image) => ({
        ...(image.b64Json !== undefined ? { b64_json: image.b64Json } : {}),
        ...(image.url !== undefined ? { url: image.url } : {}),
        ...(image.revisedPrompt !== undefined ? { revised_prompt: image.revisedPrompt } : {}),
      })),
      ...(result.usage ? { usage: wireUsage } : {}),
    },
    usage,
    latencyMs,
    requestId,
    model,
  };
}

/**
 * Native moderation: one call to a purpose-built classifier.
 *
 * The guardrail engine's LLM-judge path stays where it is — this is the other
 * half of the story (see `providers/domains/moderation.ts`), used both by
 * `/v1/moderations` when the caller names a moderation MODEL and by a guardrail
 * whose moderation policy selects the model detector.
 */
export async function handleModerationRequest(params: {
  tenantDbName: string;
  modelKey: string;
  projectId: string;
  texts: string[];
  requestId?: string;
}) {
  const { tenantDbName, modelKey, projectId, texts } = params;
  const requestId = params.requestId || crypto.randomUUID();
  const start = Date.now();

  const { model, runtime } = await prepareModelCall({ tenantDbName, modelKey, projectId }, ensureModerationModel);

  if (!runtime.createModerationRuntime) {
    throw new Error('Model provider does not support moderation');
  }

  const moderationRuntime = await runtime.createModerationRuntime(domainRuntimeConfig(model));

  const result = await withResilience(
    () => moderationRuntime.classify(texts),
    { key: `moderation:${model.providerKey}:${model.modelId}` },
  );

  const latencyMs = Date.now() - start;

  fireAndForget('log-moderation-usage', () =>
    logModelUsage(tenantDbName, model, {
      requestId,
      route: 'moderations',
      status: 'success',
      providerRequest: sanitizeForLogging({
        model: modelKey,
        inputs: texts.length,
        characters: texts.reduce((total, text) => total + text.length, 0),
      }),
      // The texts themselves are the thing being moderated; only the verdict
      // shape belongs in a trace row.
      providerResponse: sanitizeForLogging({
        results: result.results.length,
        flagged: result.results.filter((entry) => entry.flagged).length,
      }),
      latencyMs,
      usage: {
        inputTokens: result.usage?.inputTokens ?? 0,
        outputTokens: 0,
        totalTokens: result.usage?.totalTokens ?? result.usage?.inputTokens ?? 0,
      },
    }),
  );

  return { result, latencyMs, requestId, model };
}

export async function handleOcrRequest(params: {
  tenantDbName: string;
  modelKey: string;
  projectId: string;
  input: OcrExtractInput;
  requestId?: string;
  /** Also accept a vision LLM (category `llm` that takes images) and read through it as a vision-model OCR. */
  allowVisionLlm?: boolean;
  /** Who the usage row is attributed to, for callers outside a request (background jobs). */
  attribution?: Partial<UsageAttribution>;
  /** Overrides of the call's timeout (per attempt) and retry policy. */
  resilience?: { timeoutMs?: number; retry?: Partial<RetryConfig> };
  /** Log a failed call as an error usage row (the HTTP route logs its own). */
  logErrors?: boolean;
  /** Stops the call, and any retry of it, when the caller gives up. */
  signal?: AbortSignal;
  /**
   * Keep the start of the recognised text in the usage row (default). Callers that read documents on behalf of
   * someone else (the extraction engine) turn this off: the text of a page must not land in a log that people
   * without access to the document can read.
   */
  logContent?: boolean;
}): Promise<OcrOutcome> {
  const { tenantDbName, modelKey, projectId, input } = params;
  const requestId = params.requestId || crypto.randomUUID();
  const start = Date.now();

  const loaded = await getModelByKey(tenantDbName, modelKey, projectId);
  if (!loaded) throw modelNotFound(modelKey);
  const viaDevice = deviceModelRoute(loaded, { tenantDbName, modality: 'ocr', signal: params.signal }, (m) =>
    handleOcrRequest({ ...params, modelKey: m.key }));
  if (viaDevice) return viaDevice;
  if (isManagedModel(loaded)) {
    // A vision LLM read is many chat calls: not sold here. Refused before anything is reserved or dialled.
    if (loaded.category !== 'ocr') {
      if (params.allowVisionLlm === true && loaded.category === 'llm' && loaded.isMultimodal === true) {
        throw new ManagedProviderError('This model can only be used through the model gateway.');
      }
      ensureOcrModel(loaded);
    }
    // A managed OCR model is paid with credits and served by the route the host picks (see handleManagedOcr).
    return handleManagedOcr({ ...params, model: loaded, requestId, start });
  }
  const model = primaryReplicaModel(loaded);
  const visionLlm =
    params.allowVisionLlm === true && model.category === 'llm' && model.isMultimodal === true;
  if (!visionLlm) ensureOcrModel(model);

  const mode = visionLlm ? 'vlm' : getOcrMode(model);

  let result: OcrResult;
  try {
    const runtime = await openModelRuntime(tenantDbName, projectId, model);

    if (!visionLlm && !runtime.createOcrRuntime) {
      throw new Error('Model provider does not support OCR');
    }

    // The OCR factory itself decides native vs VLM based on the contract. We pass
    // the requested mode through modelSettings.ocr.mode so VLM-only providers can
    // refuse a native request explicitly if they wanted to.
    // The model's declared maximum output is injected the way a chat call gets it, so a VLM read sizes its
    // page calls from it (Model Hub-declared maximum included).
    const declaredMax = modelMaxOutputTokens(model);
    const ocrSettings = {
      ...((model.settings ?? {}) as Record<string, unknown>),
      ...(declaredMax !== undefined ? { maxOutputTokens: declaredMax } : {}),
      ocr: {
        ...(((model.settings ?? {}) as Record<string, unknown>).ocr as
          | Record<string, unknown>
          | undefined),
        mode,
      },
    };

    const ocrConfig = { ...domainRuntimeConfig(model), modelSettings: ocrSettings };
    let ocrRuntime: OcrRuntime;
    if (visionLlm) {
      const { createVlmOcrRuntime } = await import('@/lib/providers/contracts/vlmOcrHelpers');
      const storedPrompt = (ocrSettings.ocr as Record<string, unknown>).prompt;
      ocrRuntime = createVlmOcrRuntime(
        runtime,
        ocrConfig,
        typeof storedPrompt === 'string' ? storedPrompt : undefined,
      );
    } else {
      ocrRuntime = ensureOcrRuntime(await runtime.createOcrRuntime!(ocrConfig));
    }

    // A VLM read is many page calls that already retry and time out one by one: by default the whole extract is
    // neither retried (every page would be billed again) nor held to the single-request timeout. A caller that
    // sends one page at a time (the extraction engine) sets its own.
    result = await withResilience(
      () => ocrRuntime.extract(input),
      {
        key: `ocr:${model.providerKey}`,
        ...deviceCallResilience(model),
        ...(mode === 'vlm' ? { retry: { enabled: false }, timeoutMs: 0 } : {}),
        ...(params.resilience?.timeoutMs !== undefined ? { timeoutMs: params.resilience.timeoutMs } : {}),
        ...(params.resilience?.retry ? { retry: params.resilience.retry } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
      },
    );
  } catch (error) {
    if (params.logErrors && !params.signal?.aborted) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      try {
        await logModelUsage(tenantDbName, model, {
          requestId,
          route: 'ocr',
          status: 'error',
          providerRequest: sanitizeForLogging({
            model: modelKey,
            mode,
            documentKind: input.document.kind,
            documentBytes:
              input.document.kind === 'bytes' ? input.document.data.byteLength : undefined,
            pages: input.pages,
          }),
          providerResponse: sanitizeForLogging({ error: message }),
          errorMessage: message,
          latencyMs: Date.now() - start,
          usage: {},
          ...(params.attribution ? { attribution: params.attribution } : {}),
        });
      } catch (logError) {
        logger.warn('Failed to log OCR error', {
          error: logError instanceof Error ? logError.message : logError,
        });
      }
    }
    throw error;
  }

  const latencyMs = Date.now() - start;

  // VLM OCR bills like a chat call: the cached read/write slice and the reasoning are
  // subsets the cost needs.
  const ocrUsage = result.usage;
  const usage: TokenUsage = {
    inputTokens: ocrUsage?.inputTokens ?? 0,
    outputTokens: ocrUsage?.outputTokens ?? 0,
    totalTokens:
      ocrUsage?.totalTokens ??
      (ocrUsage?.inputTokens ?? 0) + (ocrUsage?.outputTokens ?? 0),
    pages: ocrUsage?.pages,
    ...(ocrUsage?.cachedInputTokens ? { cachedInputTokens: ocrUsage.cachedInputTokens } : {}),
    ...(ocrUsage?.cachedWriteTokens ? { cachedWriteTokens: ocrUsage.cachedWriteTokens } : {}),
    ...(ocrUsage?.reasoningTokens ? { reasoningTokens: ocrUsage.reasoningTokens } : {}),
  };

  fireAndForget('log-ocr-usage', () =>
    logModelUsage(tenantDbName, model, {
      requestId,
      route: 'ocr',
      status: 'success',
      providerRequest: sanitizeForLogging({
        model: modelKey,
        mode,
        documentKind: input.document.kind,
        documentBytes:
          input.document.kind === 'bytes' ? input.document.data.byteLength : undefined,
        documentUrl: input.document.kind === 'url' ? input.document.url : undefined,
        pages: input.pages,
        features: input.features,
      }),
      providerResponse: sanitizeForLogging({
        ...(params.logContent === false ? {} : { text: result.text.slice(0, 500) }),
        pageCount: result.pages?.length,
        tableCount: result.tables?.length,
        invokedVia: result.invokedVia,
      }),
      latencyMs,
      usage,
      ...(params.attribution ? { attribution: params.attribution } : {}),
    }),
  );

  return {
    response: {
      text: result.text,
      pages: result.pages,
      tables: result.tables,
      keyValuePairs: result.keyValuePairs,
      language: result.language,
      invokedVia: result.invokedVia ?? mode,
      usage: result.usage,
    },
    // The normalized usage this function itself billed against above — see
    // the matching comment on handleTranscriptionRequest's return.
    usage,
    latencyMs,
    requestId,
    model,
    creditCost: undefined,
  };
}

/** What an OCR request returns to its caller: the response, the usage it was billed at and, when paid with credits, its cost. */
export interface OcrOutcome {
  response: {
    text: string;
    pages: OcrResult['pages'];
    tables: OcrResult['tables'];
    keyValuePairs: OcrResult['keyValuePairs'];
    language: OcrResult['language'];
    invokedVia: OcrResult['invokedVia'] | 'native' | 'vlm';
    usage: OcrResult['usage'];
  };
  usage: TokenUsage;
  latencyMs: number;
  requestId: string;
  model: IModel;
  /** A credit-paid (managed) model: the USD of the credits the call costs, for the caller's budget. */
  creditCost: UsageCostResult | undefined;
}

/**
 * Waits for `work` until the caller gives up (`AbortError`) or `timeoutMs` passes (`RequestTimeoutError`). Only the
 * waiting stops: `work` runs on and must settle its own outcome.
 */
function waitWithin<T>(work: Promise<T>, signal: AbortSignal | undefined, timeoutMs: number, key: string): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortErrorFrom(signal));
  if (!signal && !(timeoutMs > 0)) return work;
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      cleanup();
      reject(abortErrorFrom(signal));
    };
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        cleanup();
        reject(new RequestTimeoutError(key, timeoutMs));
      }, timeoutMs);
      timer.unref?.();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * An OCR read by a managed model. Paid with credits: held ONCE before the first upstream call from the estimated pages
 * of the document (a refusal surfaces as it is, with nothing dialled). The read runs as a job the service bills once it
 * accepts it: until then the submission is retried and failed over (the hold returned when no route accepts); once
 * accepted, the job is waited for and settled on its own, whatever the caller does (see the steps below). Upstream
 * errors reach the caller as generic ones.
 *
 * A document is sent as bytes only: its pages cannot be known from a URL, and the operator's resource must not fetch
 * whatever address a tenant names. Billable add-on features are not requested (only reading the pages is sold).
 */
async function handleManagedOcr(params: {
  tenantDbName: string;
  modelKey: string;
  projectId: string;
  model: IModel;
  input: OcrExtractInput;
  requestId: string;
  start: number;
  attribution?: Partial<UsageAttribution>;
  resilience?: { timeoutMs?: number; retry?: Partial<RetryConfig> };
  logErrors?: boolean;
  signal?: AbortSignal;
  logContent?: boolean;
}): Promise<OcrOutcome> {
  const { tenantDbName, modelKey, projectId, model, requestId, start, signal } = params;
  const document = params.input.document;
  if (document.kind !== 'bytes') {
    throw new InvalidRequestError('This model reads a document you send: send the document bytes (not a URL).');
  }
  // No add-on features: they are billed apart by the service.
  const input: OcrExtractInput = { ...params.input, document, features: undefined };
  const routes = listReplicas(model);
  // No live route: refused with nothing reserved and nothing dialled.
  if (routes.length === 0) throw new UpstreamRequestError(MANAGED_MODEL_UNAVAILABLE, 503);
  if (signal?.aborted) throw abortErrorFrom(signal);

  // The hold: the pages of the document; at most the pages asked for.
  const documentPages = estimateDocumentPages(document.data);
  const requestedPages = input.pages?.length;
  const estimatedPages = requestedPages && requestedPages > 0 ? Math.min(documentPages, requestedPages) : documentPages;
  let lease: ManagedCreditLease | undefined;
  const host = getManagedCreditsHost();
  if (host) {
    lease = await host.reserve({
      tenantId: model.tenantId,
      tenantDbName,
      projectId,
      providerKey: model.providerKey,
      driver: model.providerDriver,
      modelKey,
      modelId: model.modelId,
      kind: 'ocr',
      requestId,
      estimate: { pages: estimatedPages },
      attribution: { route: 'ocr' },
      // Operator-side attribution only: the first route attempted.
      routeId: routes[0]?.routeId,
    });
  }

  const documentRequest = () => sanitizeForLogging({
    model: modelKey,
    mode: 'native',
    documentKind: document.kind,
    documentBytes: document.data.byteLength,
    pages: input.pages,
  });

  // The row a tenant can read carries the generic message, never the upstream's text.
  const failed = async (error: unknown): Promise<unknown> => {
    const surfaced = managedEmbeddingError(error, signal);
    if (params.logErrors && !signal?.aborted) {
      const message = surfaced instanceof Error ? surfaced.message : 'Unknown error';
      try {
        await logModelUsage(tenantDbName, model, {
          requestId,
          route: 'ocr',
          status: 'error',
          providerRequest: documentRequest(),
          providerResponse: sanitizeForLogging({ error: message }),
          errorMessage: message,
          latencyMs: Date.now() - start,
          usage: {},
          ...(params.attribution ? { attribution: params.attribution } : {}),
        });
      } catch (logError) {
        logger.warn('Failed to log OCR error', { error: logError instanceof Error ? logError.message : logError });
      }
    }
    return surfaced;
  };

  // What a read that may have been accepted costs when its outcome stays unknown: the estimate, flagged.
  const estimateBooked = { pages: estimatedPages, estimated: true as const };

  // Step 1, the submission. Retried and failed over only while the service has certainly not accepted the document:
  // it refused it, or it was never sent. A document sent without a usable answer (no answer, a timeout or a caller
  // giving up mid-request, an acceptance without a job handle) may be running: it is never sent again, to this route
  // or another, and it is booked at the estimate (the conservative policy: the hold is returned only when
  // non-acceptance is established).
  let job: OcrJob | undefined;
  let mayBeAccepted = false;
  let breakerKey = replicaBreakerKey('ocr', tenantDbName, routes[0]);
  try {
    let lastError: unknown;
    for (let i = 0; i < routes.length; i += 1) {
      const replica = routes[i];
      try {
        const served = modelForReplica(model, replica);
        const runtime = await openModelRuntime(
          tenantDbName,
          projectId,
          { tenantId: model.tenantId, providerKey: served.providerKey },
          { allowManaged: true, managedConnectionId: replica.connectionId },
        );
        if (!runtime.createOcrRuntime) throw new Error('Model provider does not support OCR');
        const ocrRuntime = ensureOcrRuntime(await runtime.createOcrRuntime(domainRuntimeConfig(served)));
        if (typeof ocrRuntime.submitExtract !== 'function') {
          throw new Error('Model provider cannot serve a managed OCR model (no job submission).');
        }
        breakerKey = replicaBreakerKey('ocr', tenantDbName, replica);
        job = await withResilience(
          async (attemptSignal) => {
            // An earlier attempt was sent and not answered (it may still be settling after a timeout): not again.
            if (mayBeAccepted) throw new OcrSubmissionUnknownError('An unanswered OCR submission is not sent again.');
            try {
              const accepted = await ocrRuntime.submitExtract!(input, {
                signal: attemptSignal,
                onSent: () => {
                  mayBeAccepted = true;
                },
              });
              mayBeAccepted = false;
              return accepted;
            } catch (error) {
              // Any other failure is an answer (a refusal) or happened before sending.
              if (!(error instanceof OcrSubmissionUnknownError)) mayBeAccepted = false;
              throw error;
            }
          },
          {
            key: breakerKey,
            ...(params.resilience?.timeoutMs !== undefined ? { timeoutMs: params.resilience.timeoutMs } : {}),
            ...(params.resilience?.retry ? { retry: params.resilience.retry } : {}),
            ...(signal ? { signal } : {}),
          },
        );
        break;
      } catch (error) {
        lastError = error;
        if (mayBeAccepted || i === routes.length - 1 || !shouldTryNextReplica(error) || signal?.aborted) throw error;
        // Server log only: the route id and the upstream error text never reach the tenant.
        logger.warn('Managed OCR route failed, trying the next one', {
          modelKey,
          routeId: replica.routeId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (!job) throw lastError;
  } catch (error) {
    if (lease) {
      const held = lease;
      if (mayBeAccepted) {
        criticalFireAndForget('managed-credit-settle-unknown-ocr', () => held.settle(estimateBooked));
      } else {
        fireAndForget('managed-credit-release', () => held.release(signal?.aborted ? 'cancelled' : 'error'));
      }
    }
    throw await failed(error);
  }

  // Step 2, the accepted read: billed by the service from here on, whatever the caller does. It is waited for once,
  // without the caller's signal, and settled when it ends: at the pages the service reports (the estimate, flagged,
  // when it reports none); the hold returned only when the service reports that the read failed; the estimate,
  // flagged, when the outcome stays unknown. Never retried, never sent to another route. A caller that gives up or
  // runs out of time only stops waiting. The wait and the booking are tracked lifecycle work: a shutdown that comes
  // first books the estimate (see acceptedReads).
  const held = lease;
  // The provider reports how many pages it read; without it the estimate is booked, flagged as one.
  const bookedOf = (read: OcrResult) => {
    const reported = read.usage?.pages;
    const providerPages =
      typeof reported === 'number' && Number.isFinite(reported) && reported >= 0 ? reported : undefined;
    return providerPages !== undefined ? { pages: providerPages } : estimateBooked;
  };
  const reading = trackAcceptedRead('managed-ocr-accepted-read', job.result(), {
    onEnd: async (end) => {
      if (!held) return;
      if (end.status === 'fulfilled') await held.settle(bookedOf(end.value));
      else if (end.reason instanceof OcrJobFailedError) await held.release('error');
      else await held.settle(estimateBooked);
    },
    fallback: async () => {
      if (held) await held.settle(estimateBooked);
    },
  });
  // The caller may have stopped waiting: the read's own end is handled by the tracker.
  reading.catch(() => undefined);

  let read: OcrResult;
  try {
    read = await waitWithin(reading, signal, params.resilience?.timeoutMs ?? getConfig().gateway.requestTimeoutMs, breakerKey);
  } catch (error) {
    throw await failed(error);
  }
  const booked = bookedOf(read);
  const pages = booked.pages;
  let creditCost: UsageCostResult | undefined;
  if (held) {
    try {
      const quote = held.quote?.(booked);
      if (quote && Number.isFinite(quote.usd) && quote.usd >= 0) creditCost = costOfCreditQuote(quote);
    } catch {
      /* the row falls back to the model's own pricing */
    }
  }
  // Read (and booked above), but the caller has stopped waiting: nothing to hand over.
  if (signal?.aborted) throw abortErrorFrom(signal);

  const latencyMs = Date.now() - start;
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, pages };
  fireAndForget('log-ocr-usage', () =>
    logModelUsage(tenantDbName, model, {
      requestId,
      route: 'ocr',
      status: 'success',
      providerRequest: documentRequest(),
      providerResponse: sanitizeForLogging({
        ...(params.logContent === false ? {} : { text: read.text.slice(0, 500) }),
        pageCount: read.pages?.length,
        tableCount: read.tables?.length,
        invokedVia: read.invokedVia,
      }),
      latencyMs,
      usage,
      ...(creditCost ? { costOverride: creditCost } : {}),
      ...(params.attribution ? { attribution: params.attribution } : {}),
    }),
  );

  // The provider's raw answer and the operator's route never reach the tenant.
  return {
    response: {
      text: read.text,
      pages: read.pages,
      tables: read.tables,
      keyValuePairs: read.keyValuePairs,
      language: read.language,
      invokedVia: read.invokedVia ?? 'native',
      usage: { pages },
    },
    usage,
    latencyMs,
    requestId,
    model,
    creditCost,
  };
}
