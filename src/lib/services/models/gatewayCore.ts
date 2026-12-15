/**
 * The gateway core: ONE model call, in agent-sdk native terms.
 *
 * Every rule configured at the model level applies here, whoever calls: the
 * Dynamic LLM router, replica pool, request-parameter rules (unsupportedParams,
 * requestDefaults / extraBody, the reasoning precedence), input guardrails, the
 * semantic cache, output and stream guardrails, usage / cost logging. The HTTP
 * edges translate their wire formats to `ModelCallInput` and back; an in-process
 * caller (an agent) uses it directly.
 *
 * Stage order (unchanged from the LangChain pipeline this replaces):
 *
 *   model resolve -> Dynamic LLM routing -> input guardrails -> parameter /
 *   reasoning resolution -> semantic cache -> replica pool -> provider call
 *   (native client, retries owned by `withResilience`) -> output / stream
 *   guardrails -> usage logging -> `onUsageSettled`
 *
 * What is native: the request the provider receives, the response and the stream
 * chunks it answers with (reasoning blocks and their signatures, tool-call
 * deltas with an index, the raw finish reason, real usage). What is OpenAI-shaped
 * on purpose: the `wire` view of the request (logs, cache key, routing signals,
 * caller passthrough) and the rendition the semantic cache stores.
 */

import crypto from 'crypto';
import { mergeRoutingCaller } from './routingCallerContext';
import type { ChatCompletionChunk, ChatCompletionResponse, ProviderResponseFields, UnifiedMessage } from '@cognipeer/agent-sdk';
import { AGENT_REASONING_OVERRIDE, shouldReturnReasoning, withReasoningVisibility } from '@/lib/services/models/reasoning';
import { explicitUpstreamApi, supportsUpstreamApiChoice, type UpstreamApi } from '@/lib/services/models/upstreamApi';
import { createLogger } from '@/lib/core/logger';
import { withResilience } from '@/lib/core/resilience';
import { isContentFilterError } from './contentFilter';
import { fireAndForget } from '@/lib/core/asyncTask';
import type { IModel } from '@/lib/database';
import { sourceForActor, type UsageAttribution } from '@/lib/services/usage/usageEvents';
import { createInlineReasoningSplitter, splitInlineReasoning } from '@/lib/shared/inlineReasoning';
import { repairJsonContent } from '@/lib/shared/jsonExtraction';
import { InvalidRequestError, ModelNotFoundError, UpstreamRequestError } from '@/lib/providers/contracts/upstreamError';
import { isPlanLimitError } from '@/lib/limits/errors';
import { OPENAI_SCHEMA_DRIVERS, hasUnreplayableToolTurn, normalizeNativeReasoning } from '@/lib/providers/contracts/nativeClients';
import type { NativeChatClient, NativeChatRequest } from '@/lib/providers/domains/model';
import { createStreamGate } from '@/lib/services/guardrail';
import type { HookScope } from '@/lib/services/guardrail';
import type { StreamGateEmission } from '@/lib/services/guardrail/hooks/streamGate';
import { evaluateGuardrail } from '@/lib/services/guardrail';
import { resolveBindings } from '@/lib/services/guardrail/hooks/binding';
import { getModelByKey } from './modelService';
import { DEVICE_MODEL_DRIVER, deviceCallResilience, getDeviceModelRouter } from '@/enterprise/device-models';
import { DeviceModelUnavailableError } from './deviceModelErrors';
import { buildModelRuntime } from './runtimeService';
import {
  getManagedCreditsHost,
  isManagedModel,
  isManagedProviderRecord,
  type ManagedCreditLease,
  type ManagedCreditQuote,
  type ManagedUsage,
} from '@/enterprise/managed-credits';
import { replicaOrder, replicaBreakerKey, modelForReplica, shouldTryNextReplica, type ResolvedReplica } from './replicaPool';
import { MAX_ROUTING_DEPTH, getDynamicRoutingConfig } from './dynamicRouting';
import {
  UpstreamFinishError,
  isUsageBookedError,
  normalizeInferenceError,
  OutputTokenLimitError,
  type OutputLimitDialect,
} from './openaiErrors';
import { buildCacheVariantKey, isSemanticCacheEnabled, lookupCache, storeInCache } from './semanticCacheService';
import { currentKnowledgeExposure } from '@/lib/services/rag/access/exposure';
import { calculateCost, costOfCreditQuote, logModelUsage, type TokenUsage, type UsageCostResult } from './usageLogger';
import {
  describeRequestContract,
  resolveModelInvocationConfig,
  resolveOutputTokenLimit,
  sanitizeForLogging,
} from './gatewayRequest';
import {
  GuardrailBlockError,
  annotateResponseWithGuardrails,
  enforceModelGuardrailChain,
  foldGuardrailAnnotation,
  gatewayActor,
  guardrailContentToText,
  latestUserTextNative,
  outputGuardrailPolicyVersions,
  replaceLatestUserText,
  replaceLatestUserTextNative,
} from './gatewayGuardrails';
import { resolveDynamicCompletion } from './gatewayRouting';
import { openPiiRoundTrip, protectCallInput, restoreCallOutcome } from './gatewayPii';
import {
  type ImagePartWithDetail,
  OpenAiStreamFramer,
  imagePartToOpenAi,
  newCompletionId,
  nativeRequestToWire,
  openAIStreamDeltaChunk,
  openAiResponseToNative,
  toOpenAIChatResponse,
} from './openaiAdapter';
import {
  StreamAssembler,
  finishWithToolCalls,
  frameHasContent,
  fromGateFrame,
  isProviderErrorFinish,
  toGateFrame,
  wireFinishReason,
} from './gatewayStream';
import {
  estimateInputTokens,
  estimateTokensFromText,
  floorOutputAtEstimate,
  toGatewayUsage,
  toWireUsage,
  withEstimatedCounts,
} from './gatewayUsage';
import type {
  GatewayCallContext,
  GatewayChatRequest,
  ContentPart,
  GuardrailAnnotation,
  ModelCallInput,
  ModelCallOutcome,
  ModelStreamDelta,
  ModelStreamEvent,
  ReasoningPayload,
} from './gatewayTypes';

const logger = createLogger('inference');

type AnyRecord = Record<string, unknown>;

function asRecord(value: unknown): AnyRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as AnyRecord) : {};
}

function ensureLlmModel(model: IModel) {
  if (model.category !== 'llm') {
    throw new InvalidRequestError('Model is not configured for chat completions');
  }
}

/** True when the caller (or the model's defaults) asked for a JSON document. */
function wantsJsonOutput(responseFormat: unknown): boolean {
  const type = (responseFormat as { type?: unknown } | undefined)?.type;
  return type === 'json_object' || type === 'json_schema';
}

/**
 * The wire dialect a call arrived in, from its usage route: the limit message names the parameter the
 * caller actually sends (`max_tokens` on /messages, `max_output_tokens` on /responses). Anything else,
 * agents and the chat-completions edge included, reads as chat completions (the default wording).
 */
function limitDialect(route: string): OutputLimitDialect | undefined {
  if (route === 'messages' || route.startsWith('messages.')) return 'messages';
  if (route === 'responses' || route.startsWith('responses.')) return 'responses';
  return undefined;
}

/**
 * A call whose tool calls the console's own agent loop runs. There, a tool call the output limit cut off
 * is a limit hit (the agent retries with a raised limit): its arguments are incomplete and must not run.
 * Every other caller gets the reply as the provider sent it (`finish_reason: "length"` with the partial
 * tool call), the way the provider's own API answers.
 */
function runsToolCalls(route: string): boolean {
  return route.startsWith('agent.');
}

/**
 * The error of a call the provider ended in its own error finish. A managed call names no raw upstream reason: the
 * message and the code stay neutral.
 */
function buildFinishError(
  state: CallState,
  rawFinishReason: string | undefined,
  billing?: ConstructorParameters<typeof UpstreamFinishError>[1],
): UpstreamFinishError {
  if (!state.managedCall) return new UpstreamFinishError(rawFinishReason, billing);
  const error = new UpstreamFinishError(undefined, billing);
  error.message = MANAGED_FINISH_MESSAGE;
  return error;
}

const MANAGED_FINISH_MESSAGE = 'The model stopped before completing the response.';

/**
 * A managed answer carries no upstream-only response fields: the fingerprint and tier name the operator's backend, so
 * the wire falls back to the gateway's own fingerprint. Everything else on the wire is rebuilt from known fields.
 */
function withoutUpstreamFields(response: ChatCompletionResponse): ChatCompletionResponse {
  if (!response.providerFields) return response;
  const { system_fingerprint: _fingerprint, service_tier: _tier, ...rest } = response.providerFields;
  void _fingerprint;
  void _tier;
  return { ...response, providerFields: rest };
}

/** The error of a call that hit its output limit, carrying the limit it sent and the provider's own stop reason. */
function buildLimitError(
  state: CallState,
  limit: number | undefined,
  rawFinishReason: string | undefined,
  billing?: ConstructorParameters<typeof OutputTokenLimitError>[1],
): OutputTokenLimitError {
  const dialect = limitDialect(state.route);
  return new OutputTokenLimitError(limit, {
    ...billing,
    ...(state.hardCap ? { hardCap: true } : {}),
    // A managed upstream's own stop reason is the operator's: it never reaches the tenant.
    ...(rawFinishReason && !state.managedCall ? { rawFinishReason } : {}),
    ...(dialect ? { dialect } : {}),
  });
}

// ── Replica pool ──────────────────────────────────────────────────────────

/** A model with nothing to serve it right now (a managed model with no live route). Our own wording: safe to show. */
class ModelUnavailableError extends UpstreamRequestError {
  constructor() {
    super('This model is not available right now.', 503);
    this.name = 'ModelUnavailableError';
  }
}

/**
 * The replica detail carried on a usage row. Absent for an unpooled model, so
 * existing rows and dashboards are untouched until someone adds a replica.
 */
function replicaTrace(
  model: IModel,
  replica: ResolvedReplica,
  failed: readonly ResolvedReplica[] = [],
): Record<string, unknown> | undefined {
  // A managed model's routes are operator-side: stored replicas never apply and nothing about a route is recorded here.
  if (isManagedModel(model)) return undefined;
  const pooled = Array.isArray(model.replicas) && model.replicas.length > 0;
  if (!pooled) return undefined;
  return {
    replica: {
      index: replica.index,
      providerKey: replica.providerKey,
      modelId: replica.modelId,
      ...(replica.label ? { label: replica.label } : {}),
      ...(failed.length > 0
        ? { failedOver: failed.map((entry) => `${entry.providerKey}:${entry.modelId}`) }
        : {}),
    },
  };
}

/**
 * Runs one call across a model's replica pool.
 *
 * Each replica is a full attempt: its own parameter resolution (drivers differ,
 * so the set of parameters an upstream rejects differs with them), its own
 * runtime, and its own circuit breaker. A capacity or availability fault moves
 * to the next replica; the caller's own mistakes do not travel, because a 400
 * fails identically everywhere and retrying it only multiplies the bill.
 *
 * `attempt` is handed the model AS THAT REPLICA - `providerKey`, `modelId` and
 * merged `settings` already swapped - so nothing downstream has to know a pool
 * exists.
 */
/**
 * A safety-filter refusal is a verdict on the content, not on the provider's health: it does not count against a
 * replica's circuit, and the next replica would refuse the same content (one more paid call), so it is not retried elsewhere.
 */
const notContentFilter = (error: unknown): boolean => !isContentFilterError(error);

async function runAcrossReplicas<T>(
  model: IModel,
  prefix: 'chat' | 'chat-stream',
  tenantDbName: string,
  attempt: (activeModel: IModel, replica: ResolvedReplica) => Promise<T>,
): Promise<{ value: T; replica: ResolvedReplica; failed: ResolvedReplica[] }> {
  const order = replicaOrder(model, prefix, Math.random, tenantDbName);
  // A managed model with no live route: nothing is dialled and nothing is reserved.
  if (order.length === 0) throw new ModelUnavailableError();
  const failed: ResolvedReplica[] = [];
  let lastError: unknown;

  for (let i = 0; i < order.length; i += 1) {
    const replica = order[i];
    try {
      const value = await attempt(modelForReplica(model, replica), replica);
      if (failed.length > 0) {
        logger.info('Replica failover succeeded', {
          modelKey: model.key,
          served: replicaLabel(replica),
          skipped: failed.map(replicaLabel),
        });
      }
      return { value, replica, failed };
    } catch (error) {
      lastError = error;
      const isLast = i === order.length - 1;
      if (isLast || isContentFilterError(error) || !shouldTryNextReplica(error)) throw error;
      failed.push(replica);
      logger.warn('Replica failed, trying the next one', {
        modelKey: model.key,
        replica: replicaLabel(replica),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  throw lastError;
}

/** Server-log name of a replica: a managed route is named by its route id. */
function replicaLabel(replica: ResolvedReplica): string {
  return replica.routeId ?? `${replica.providerKey}:${replica.modelId}`;
}

// ── Input guardrails: once per turn ───────────────────────────────────────

interface InputGuardrailVerdict {
  redactedText?: string;
  results: Array<{ guardrail_key: string; findings: unknown[] }>;
}

const TURN_CACHE_MAX = 512;
const TURN_CACHE_TTL_MS = 15 * 60 * 1000;
const turnGuardrailVerdicts = new Map<string, { at: number; verdict: InputGuardrailVerdict }>();

function turnCacheKey(parts: string[], text: string): string {
  return `${parts.join('\u0000')}\u0000${crypto.createHash('sha256').update(text).digest('hex').slice(0, 24)}`;
}

function rememberTurnVerdict(key: string, verdict: InputGuardrailVerdict): void {
  const now = Date.now();
  if (turnGuardrailVerdicts.size >= TURN_CACHE_MAX) {
    for (const [existing, entry] of turnGuardrailVerdicts) {
      if (now - entry.at > TURN_CACHE_TTL_MS || turnGuardrailVerdicts.size >= TURN_CACHE_MAX) turnGuardrailVerdicts.delete(existing);
      if (turnGuardrailVerdicts.size < TURN_CACHE_MAX / 2) break;
    }
  }
  turnGuardrailVerdicts.set(key, { at: now, verdict });
}

// ── Native request of one call ────────────────────────────────────────────

/** Fields of an OpenAI request that are not functions: forwarded verbatim to OpenAI-schema upstreams. */
function hasNonFunctionTools(tools: unknown): boolean {
  return Array.isArray(tools) && tools.some((tool) => asRecord(tool).type !== 'function' || !asRecord(tool).function);
}

/**
 * The request a replica's native client receives. Sampling, the token limit and
 * the reasoning are NOT here: they live in the model settings the client is built
 * from (request values already folded in, the Model Hub rules applied), and the
 * client fills them in. What goes here is what is per call: messages, tools,
 * tool choice, response format, stop, seed, and the few wire facts only an
 * OpenAI-schema upstream can take verbatim.
 */
const KNOWN_PART_TYPES = new Set(['text', 'image', 'file', 'audio']);

/**
 * The messages a provider receives. An OpenAI-schema upstream gets an image's
 * `detail` hint and any part type this gateway does not know exactly as the
 * caller wrote them (the SDK forwards an unrecognised part untouched); a provider
 * with its own schema cannot read an unknown part, so it is dropped there.
 */
function messagesFor(client: NativeChatClient, messages: UnifiedMessage[]): UnifiedMessage[] {
  const openAiSchema = OPENAI_SCHEMA_DRIVERS.has(client.driver);
  return messages.map((message) => {
    if (typeof message.content === 'string') return message;
    // The adapter keeps a client's cache breakpoint on the part (and a system / tool message as parts when one is
    // marked). Anthropic, Bedrock, Vertex and OpenAI-compatible servers read it; OpenAI and Azure never send it, so
    // for them a message kept as parts only for the breakpoint goes back to the plain text it always was.
    if ((message.role === 'system' || message.role === 'tool') && (client.driver === 'openai' || client.driver === 'azure')) {
      const texts = message.content.filter((part) => part.type === 'text') as Array<{ text: string }>;
      if (texts.length === message.content.length) return { ...message, content: texts.map((part) => part.text).filter(Boolean).join('\n') };
    }
    const parts = message.content.flatMap((part): ContentPart[] => {
      if (!KNOWN_PART_TYPES.has(part.type)) return openAiSchema ? [part] : [];
      if (openAiSchema && part.type === 'image' && (part as ImagePartWithDetail).detail) {
        return [imagePartToOpenAi(part as ImagePartWithDetail) as unknown as ContentPart];
      }
      return [part];
    });
    return { ...message, content: parts };
  });
}

function buildNativeCall(
  client: NativeChatClient,
  request: GatewayChatRequest,
  wire: AnyRecord,
): NativeChatRequest {
  const out: NativeChatRequest = { messages: messagesFor(client, request.messages) };
  if (request.tools?.length) out.tools = request.tools;
  if (request.toolChoice !== undefined) out.toolChoice = request.toolChoice;
  if (request.responseFormat) out.responseFormat = request.responseFormat;
  if (request.stop) out.stop = request.stop;
  if (request.seed !== undefined) out.seed = request.seed;
  if (request.parallelToolCalls !== undefined) out.parallelToolCalls = request.parallelToolCalls;

  if (OPENAI_SCHEMA_DRIVERS.has(client.driver)) {
    const extra: AnyRecord = {};
    // The SDK pins `strict: true` on a json_schema it builds itself; the caller's
    // own `response_format` (strict or not, with any extra keys, of any type) goes
    // through verbatim.
    if (wire.response_format !== undefined) extra.response_format = wire.response_format;
    if (hasNonFunctionTools(wire.tools)) {
      const functions = new Map((request.tools ?? []).map((tool) => [tool.name, tool]));
      extra.tools = (wire.tools as unknown[]).map((tool) => {
        const fn = asRecord(asRecord(tool).function);
        const native = typeof fn.name === 'string' ? functions.get(fn.name) : undefined;
        if (!native) return tool;
        return {
          type: 'function',
          function: {
            name: native.name,
            description: native.description,
            parameters: native.parameters,
            ...(native.strict !== undefined ? { strict: native.strict } : {}),
          },
        };
      });
    }
    const modalities = wire.modality;
    if (modalities !== undefined) extra.modalities = Array.isArray(modalities) ? modalities : [modalities];
    if (Object.keys(extra).length > 0) out.extra = extra;
  }
  return out;
}

async function* replayAsStream(response: ChatCompletionResponse): AsyncGenerator<ChatCompletionChunk, void, unknown> {
  yield {
    id: response.id,
    model: response.model,
    delta: {
      ...(response.content ? { content: response.content } : {}),
      ...(response.toolCalls.length > 0
        ? { toolCalls: response.toolCalls.map((call, index) => ({ ...call, index })) }
        : {}),
      ...(response.reasoning ? { reasoning: response.reasoning } : {}),
    },
    usage: response.usage,
    finishReason: response.finishReason,
    rawFinishReason: response.rawFinishReason ?? response.finishReason,
    ...(response.providerFields ? { providerFields: response.providerFields } : {}),
  };
}

async function* withFirst(
  first: IteratorResult<ChatCompletionChunk, void>,
  rest: AsyncGenerator<ChatCompletionChunk, void, unknown>,
): AsyncGenerator<ChatCompletionChunk, void, unknown> {
  try {
    if (first.done) return;
    yield first.value;
    for (;;) {
      const next = await rest.next();
      if (next.done) return;
      yield next.value;
    }
  } finally {
    await rest.return?.(undefined);
  }
}

function mergeReasoning(reasoning: ReasoningPayload | undefined, inline: string | undefined): ReasoningPayload | undefined {
  if (!inline) return reasoning;
  const known = reasoning?.summary ?? '';
  return { ...(reasoning ?? {}), summary: `${known}${inline}` };
}

// ── The call ──────────────────────────────────────────────────────────────

interface CallState {
  input: ModelCallInput;
  tenantDbName: string;
  tenantId?: string;
  projectId: string;
  modelKey: string;
  model: IModel;
  request: GatewayChatRequest;
  wire: AnyRecord;
  requestId: string;
  start: number;
  route: string;
  routedByLog: AnyRecord;
  attribution?: Partial<UsageAttribution>;
  context: NonNullable<ModelCallInput['context']>;
  invocationBody: AnyRecord;
  cacheEnabled: boolean;
  cacheVariantKey: string;
  outputGuardrailKeys: string[];
  guardrailAnnotations: Record<string, GuardrailAnnotation>;
  includeReasoning: boolean;
  /** What a usage row records of the prompt: the messages, or just their count when the caller opted out (`logPrompt: false`). */
  loggedMessages: unknown;
  /** Managed providers only: the credit hold of the CURRENT attempt (attempts are sequential). Cleared once settled or released. */
  creditLease?: ManagedCreditLease;
  /** The output limit the current attempt was sent with is the managed credit cap: a raised retry would be clamped to it. */
  hardCap?: boolean;
  /** The call runs on a managed provider (set before the credit reservation): upstream error text is the operator's, not the tenant's. */
  managedCall?: boolean;
  /** The call's usage row and credit settlement are written already (`bookCancelledPrompt`): its failure writes no second row. */
  usageBooked?: boolean;
}

/** The caller's tags ride along on every usage row's request. */
function loggedRequest(state: CallState, request: unknown): unknown {
  const { requestTags } = state.context;
  return requestTags ? { ...asRecord(request), ...requestTags } : request;
}

/** The agent a call runs for (agent runs set it on the caller context and the request tags). */
function callerAgentKey(state: CallState): string | undefined {
  const fromTags = state.context.requestTags?.agentKey;
  const key = state.context.callerContext?.agentKey ?? fromTags;
  return typeof key === 'string' && key ? key : undefined;
}

function usageRow(state: CallState, label: string, payload: Parameters<typeof logModelUsage>[2]) {
  fireAndForget(label, () =>
    logModelUsage(state.tenantDbName, state.model, {
      ...payload,
      providerRequest: loggedRequest(state, payload.providerRequest),
      ...state.routedByLog,
      ...(state.attribution ? { attribution: state.attribution } : {}),
      ...(state.context.served ? { served: state.context.served } : {}),
      ...(callerAgentKey(state) ? { agentKey: callerAgentKey(state) } : {}),
      ...(state.context.callerContext?.channel ? { channel: state.context.callerContext.channel } : {}),
      // A snapshot: the run fills its attribution in as it goes, and the row says what was known when the call settled.
      ...(state.context.callerContext?.run ? { run: { ...state.context.callerContext.run } } : {}),
    } as Parameters<typeof logModelUsage>[2]),
  );
}

/**
 * Books one call's usage: the budget settle (`onUsageSettled`, with the REALIZED
 * cost) and the usage row. Every path that bills tokens goes through here, so the
 * budget debit and the row can never disagree about what was spent.
 */
function settleUsage(
  state: CallState,
  label: string,
  usage: TokenUsage,
  row: Omit<Parameters<typeof logModelUsage>[2], 'usage'>,
  /** The counts are the gateway's own estimate (a cancelled stream, an upstream that sent no usage), not the provider's. */
  estimated?: boolean,
): UsageCostResult {
  const booked = state.creditLease ? managedUsageOf(usage, estimated) : undefined;
  // A credit-paid call costs its credits at the rate they were sold at (its token price is 0), so the budget
  // and the usage row both see what the tenant really spent.
  const quote = booked ? quoteLease(state.creditLease, booked) : null;
  const cost = quote ? costOfCreditQuote(quote) : calculateCost(state.model.pricing, usage, state.model);
  if (booked) settleLease(state, booked);
  state.context.onUsageSettled?.(cost, usage);
  usageRow(state, label, { ...row, usage, ...(quote ? { costOverride: cost } : {}) } as Parameters<typeof logModelUsage>[2]);
  return cost;
}

/** The usage a managed provider's credit hold is settled with. */
function managedUsageOf(usage: TokenUsage, estimated?: boolean): ManagedUsage {
  return {
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? 0,
    ...(usage.cachedInputTokens ? { cachedInputTokens: usage.cachedInputTokens } : {}),
    ...(usage.cachedWriteTokens ? { cachedWriteTokens: usage.cachedWriteTokens } : {}),
    ...(usage.reasoningTokens ? { reasoningTokens: usage.reasoningTokens } : {}),
    ...(estimated ? { estimated: true } : {}),
  };
}

/**
 * The messages with every prompt-cache mark kept at the provider's default lifetime (5 minutes), when a managed call's
 * lease asks for it (`promptCacheTtl: '5m'`). The marks stay where the client put them; only their `ttl` goes. Returns
 * the same array when no mark has one.
 */
function withDefaultCacheTtl(messages: UnifiedMessage[]): UnifiedMessage[] {
  let changed = false;
  const out = messages.map((message) => {
    if (typeof message.content === 'string') return message;
    let touched = false;
    const content = message.content.map((part) => {
      const mark = part.type === 'text' ? (part as { cacheControl?: { type: 'ephemeral'; ttl?: string } }).cacheControl : undefined;
      if (!mark || mark.ttl === undefined) return part;
      touched = true;
      return { ...part, cacheControl: { type: mark.type } } as ContentPart;
    });
    if (!touched) return message;
    changed = true;
    return { ...message, content };
  });
  return changed ? out : messages;
}

/** The lease's price for `usage`; null when it has none (no rate known, or no quote). Never throws. */
function quoteLease(lease: ManagedCreditLease | undefined, usage: ManagedUsage): ManagedCreditQuote | null {
  if (!lease?.quote) return null;
  try {
    const quote = lease.quote(usage);
    return quote && Number.isFinite(quote.usd) && quote.usd >= 0 ? quote : null;
  } catch {
    return null;
  }
}

/** A managed provider's credit hold takes the call's real usage. Fire-and-forget: never on the response path, never throws. */
function settleLease(state: CallState, booked: ManagedUsage): void {
  const lease = state.creditLease;
  if (!lease) return;
  state.creditLease = undefined;
  fireAndForget('managed-credit-settle', () => lease.settle(booked));
}

/** Returns a managed provider's credit hold (the attempt failed, or the call produced nothing billable). Idempotent. */
function releaseLease(state: CallState, reason: 'error' | 'cancelled'): void {
  const lease = state.creditLease;
  if (!lease) return;
  state.creditLease = undefined;
  state.hardCap = undefined;
  fireAndForget('managed-credit-release', () => lease.release(reason));
}

/**
 * A managed stream its caller left before the first token, once the request had reached the upstream: the upstream has
 * read the prompt and bills it, so the hold is settled at the gateway's estimate of the prompt (no output, flagged
 * estimated; the host charges at least the call minimum), never released as free. Writes the call's cancelled row.
 * False (nothing booked) when the attempt holds no credits.
 */
function bookCancelledPrompt(state: CallState): boolean {
  if (!state.creditLease) return false;
  const inputTokens = estimateInputTokens(state.wire.messages, state.wire.tools);
  state.usageBooked = true;
  settleUsage(state, 'log-stream-cancelled', { inputTokens, outputTokens: 0, totalTokens: inputTokens }, {
    requestId: state.requestId,
    route: state.route,
    status: 'cancelled',
    providerRequest: sanitizeForLogging({ model: state.modelKey, messages: state.loggedMessages, stream: true }),
    providerResponse: sanitizeForLogging({ cancelled: 'client_disconnected', usage_estimated: true }),
    latencyMs: Date.now() - state.start,
  }, true);
  return true;
}

/** Upstream answers about the operator's own setup (credentials, access, deployment name): never the tenant's to fix. */
export const MANAGED_CONFIG_STATUSES: ReadonlySet<number> = new Set([401, 403, 404]);

/**
 * An upstream failure of a MANAGED provider reaches the tenant as a generic message that keeps only the status: the
 * raw text can quote the operator's endpoint, deployment, org id or vendor. Our own refusals (plan limits, bad
 * requests, output-limit and finish errors, a caller's abort) are untouched.
 */
function managedSafeError(state: CallState, error: unknown): unknown {
  if (!state.managedCall) return error;
  if (
    isPlanLimitError(error)
    || error instanceof InvalidRequestError
    || error instanceof OutputTokenLimitError
    || error instanceof UpstreamFinishError
    || error instanceof ModelUnavailableError
    || error instanceof GuardrailBlockError
    || state.context.signal?.aborted
  ) return error;
  const normalized = normalizeInferenceError(error);
  const status = normalized.status;
  // The tenant owns no credentials: an upstream auth, permission or not-found answer is the operator's configuration.
  if (MANAGED_CONFIG_STATUSES.has(status)) return new ModelUnavailableError();
  const sanitized = new UpstreamRequestError('Managed model provider request failed.', status >= 400 && status < 600 ? status : 502);
  // The one thing kept besides the status: a safety-filter refusal is a verdict on the content, not an outage,
  // and a caller (the guardrail judge) must be able to tell the two apart. A bare code, nothing of the upstream's text.
  if (status === 400 && (normalized.error.code === 'content_filter' || normalized.error.code === 'content_policy_violation')) {
    (sanitized as UpstreamRequestError & { code?: string }).code = 'content_filter';
  }
  return sanitized;
}

/** Why an attempt ended without usage: the caller walked away, or it failed. */
function failureReason(state: CallState): 'error' | 'cancelled' {
  return state.context.signal?.aborted ? 'cancelled' : 'error';
}

/** The tag names a managed provider's PASSTHROUGH can carry an output or thinking budget under: a tenant must not raise the cap with them. */
const MANAGED_LIMIT_KEYS = [
  'max_tokens',
  'max_completion_tokens',
  'max_output_tokens',
  'maxTokens',
  'maxOutputTokens',
  'thinking',
  'thinking_budget',
  'thinkingBudget',
  'thinkingConfig',
  'thinking_config',
  'budget_tokens',
  'max_thinking_tokens',
  'max_new_tokens',
  'num_predict',
  'generationConfig',
  'generation_config',
  'n',
  'best_of',
];

/** The caller's OpenAI prompt-cache lifetime fields (`prompt_cache_retention`, `prompt_cache_options`) removed. */
function withoutCacheLifetime(body: AnyRecord): AnyRecord {
  if (body.prompt_cache_retention === undefined && body.prompt_cache_options === undefined) return body;
  const { prompt_cache_retention: _retention, prompt_cache_options: _options, ...rest } = body;
  void _retention;
  void _options;
  return rest;
}

/** The Upstream API a provider runtime will call for a model (the spec the client is built from says so), if it says. */
function nativeUpstreamApi(
  runtime: { createNativeProviderSpec?: (config: never) => { provider: object } },
  model: Pick<IModel, 'modelId' | 'category' | 'settings'>,
): UpstreamApi | undefined {
  const spec = runtime.createNativeProviderSpec?.({ modelId: model.modelId, category: model.category, modelSettings: model.settings } as never);
  const api = (spec?.provider as { api?: unknown } | undefined)?.api;
  return api === 'chat' || api === 'responses' ? api : undefined;
}

function withoutLimitKeys(extraBody: unknown): unknown {
  if (!extraBody || typeof extraBody !== 'object' || Array.isArray(extraBody)) return extraBody;
  const out: AnyRecord = { ...(extraBody as AnyRecord) };
  for (const key of MANAGED_LIMIT_KEYS) delete out[key];
  const reasoning = out.reasoning;
  if (reasoning && typeof reasoning === 'object' && !Array.isArray(reasoning)) {
    const { max_tokens: _maxTokens, budget_tokens: _budgetTokens, ...rest } = reasoning as AnyRecord;
    void _maxTokens;
    void _budgetTokens;
    out.reasoning = rest;
  }
  return out;
}

/**
 * Everything needed to place ONE call, resolved for the replica that will serve it. `onDispatch` is called each time
 * the client hands a request to the network (see `NativeTransport.onDispatch`).
 */
async function prepareCall(state: CallState, activeModel: IModel, replica?: ResolvedReplica, onDispatch?: () => void) {
  const { runtime, record } = await buildModelRuntime(
    state.tenantDbName,
    activeModel.tenantId,
    activeModel.providerKey,
    state.projectId,
    { allowManaged: true, managedConnectionId: replica?.connectionId },
  );
  // A managed provider (a host is registered and says so) is paid with credits. Without a host this is one null check.
  const managed = isManagedProviderRecord(record);

  if (!runtime.createNativeChatClient) {
    throw new InvalidRequestError('Model provider does not support chat completions');
  }
  // A managed model takes function tools only: provider-hosted tools (web search, code interpreter, file search, ...)
  // are not offered on it.
  if (managed && hasNonFunctionTools(state.wire.tools)) {
    throw new InvalidRequestError('This model accepts function tools only: provider-hosted tools are not available on it.');
  }

  // Per replica rather than per request: the parameter registry is keyed on
  // driver AND model id, so a pool spanning Azure and Bedrock strips (and
  // forces) different fields on each leg, and the runtime is built from the
  // replica's own provider credentials. The cache variant key and the quota
  // context are resolved once from the pool model - a pool must not fork the
  // cache or split a budget.
  // A managed call takes no caller passthrough at all: vendor-specific limit keys (num_predict, max_new_tokens,
  // generationConfig ...) are an open set, so only the operator's own defaults and explicit extraBody remain.
  const invocationModel = managed
    ? {
        settings: { ...asRecord(activeModel.settings), allowUnknownPassthrough: false },
        modelId: activeModel.modelId,
        providerDriver: activeModel.providerDriver,
        metadata: activeModel.metadata,
      }
    : activeModel;
  // The prompt-cache lifetime fields would reach an OpenAI or Azure upstream even without passthrough: a managed call
  // keeps the provider's default lifetime (as its cache marks do, see `withDefaultCacheTtl`). The routing key stays.
  // The Upstream API the provider will call: the model's saved choice, else the default of where THIS provider serves
  // it (its base URL, its Azure api-version), which only the provider's own runtime knows. Asked of the same spec the
  // client is built from, so the parameter rules below and the request that goes out cannot disagree.
  const upstreamApi = supportsUpstreamApiChoice(activeModel.providerDriver)
    ? nativeUpstreamApi(runtime, activeModel)
    : undefined;
  const call = resolveModelInvocationConfig(
    invocationModel,
    managed ? withoutCacheLifetime(state.invocationBody) : state.invocationBody,
    upstreamApi,
  );
  const { overrides } = call;
  // `extraBody` is the sanitized merge of the operator's request defaults and the
  // caller's passthrough (reserved keys removed). The raw `requestDefaults` stays
  // out of the client's settings: the client would fall back to it, unsanitized.
  const modelSettings: Record<string, unknown> = { ...call.modelSettings, requestDefaults: undefined };
  // A tenant's passthrough must not raise a managed call's output or thinking budget past the credit cap.
  if (managed && modelSettings.extraBody !== undefined) modelSettings.extraBody = withoutLimitKeys(modelSettings.extraBody);
  // Thought text is requested from the provider only when someone will see it.
  const visibleReasoning = withReasoningVisibility(
    normalizeNativeReasoning(modelSettings.reasoning),
    state.includeReasoning,
    activeModel.providerDriver,
    upstreamApi,
    activeModel.modelId,
  );
  if (visibleReasoning) modelSettings.reasoning = visibleReasoning;
  // The resolved invocation settings are a fresh object (sampling, limits, reasoning): the model's saved Upstream API
  // choice has to be carried over for the provider spec. Without one the provider applies its own default.
  const savedUpstreamApi = explicitUpstreamApi(activeModel.settings);
  if (supportsUpstreamApiChoice(activeModel.providerDriver) && savedUpstreamApi) modelSettings.upstreamApi = savedUpstreamApi;
  // A streamed call of a model that cannot stream tool calls is served by one non-streamed request.
  const disableProviderStreaming = Boolean(
    state.input.stream
    && modelSettings.disableStreamingWithTools === true
    && (state.request.tools?.length ?? 0) > 0,
  );
  const client = await runtime.createNativeChatClient({
    modelId: activeModel.modelId,
    category: activeModel.category,
    modelSettings,
    options: {
      // `withResilience` owns retry and circuit-breaking on this path, so the
      // provider must not retry underneath it.
      maxRetries: 0,
      // A managed route declares how its upstream counts the prompt against the cache; the SDK reads the usage that way.
      ...(replica?.usageCounting ? { usageCounting: replica.usageCounting } : {}),
    },
  }, onDispatch ? { onDispatch } : undefined);
  const request = buildNativeCall(client, state.request, state.wire);

  // A tool loop whose signed thinking blocks were lost runs without thinking (the native client's
  // `prepare` drops it), so its limit carries no thinking headroom either.
  const driver = activeModel.providerDriver;
  const runsWithoutThinking = (driver === 'anthropic' || driver === 'bedrock') && hasUnreplayableToolTurn(request.messages);
  // The limit the native client SENDS (caller / retry override > Default max tokens > the driver default,
  // the thinking headroom on top, capped by the model maximum): the one number the error, the stream
  // event and the agent's raised retry all work from. `reasoning` is what the client derives thinking
  // from; `stream` is the transport actually used (a non-streamed request has a lower default cap).
  const limitContext = {
    driver,
    model: activeModel,
    stream: Boolean(state.input.stream) && !disableProviderStreaming,
    reasoning: runsWithoutThinking ? undefined : modelSettings.reasoning,
  };
  let outputTokenLimit = resolveOutputTokenLimit(overrides, modelSettings, limitContext);

  state.managedCall = managed || undefined;
  if (managed) {
    const host = getManagedCreditsHost();
    if (host) {
      // BEFORE the provider call and outside `withResilience`: a refusal (402 / 413 / 503) surfaces as it is, with
      // no upstream request made. The retries inside `withResilience` are one reservation, one booking.
      const lease = await host.reserve({
        tenantId: activeModel.tenantId,
        tenantDbName: state.tenantDbName,
        projectId: state.projectId,
        // The pool model's PUBLIC identity; the route that serves the call is attributed separately.
        providerKey: state.model.providerKey,
        driver: record.driver,
        modelKey: state.modelKey,
        modelId: state.model.modelId,
        ...(replica?.routeId ? { routeId: replica.routeId } : {}),
        kind: 'chat',
        requestId: state.requestId,
        estimate: {
          inputTokens: estimateInputTokens(state.wire.messages, state.wire.tools),
          ...(outputTokenLimit !== undefined ? { maxOutputTokens: outputTokenLimit } : {}),
        },
        attribution: {
          ...(callerAgentKey(state) ? { agentKey: callerAgentKey(state) } : {}),
          ...(state.context.callerContext?.run?.runId ? { runId: state.context.callerContext.run.runId } : {}),
          route: state.route,
          ...(sourceForActor(state.attribution?.actorType) ? { source: sourceForActor(state.attribution?.actorType) } : {}),
          ...(state.attribution?.userId ? { userId: state.attribution.userId } : {}),
        },
      });
      state.creditLease = lease;
      state.hardCap = undefined;
      if (lease.promptCacheTtl === '5m') request.messages = withDefaultCacheTtl(request.messages);
      const cap = lease.maxOutputTokens;
      if (cap !== undefined && cap > 0 && (outputTokenLimit === undefined || outputTokenLimit > cap)) {
        // Sent exactly as the client reads it: the call-level `maxTokens` beats every setting and is a hard cap (no
        // thinking headroom on top, the thinking budget is fitted under it). The reported limit is what it resolves to.
        request.maxTokens = cap;
        outputTokenLimit = resolveOutputTokenLimit({}, { ...modelSettings, requestMaxTokens: cap }, limitContext);
        state.hardCap = outputTokenLimit === cap;
      }
    }
  }

  return {
    client,
    request,
    modelSettings,
    overrides,
    outputTokenLimit,
    // A model behind an upstream that cannot stream tool calls (opt-in per model).
    disableProviderStreaming,
    includeStreamUsage: asRecord(overrides.stream_options).include_usage === true,
  };
}

type Prepared = Awaited<ReturnType<typeof prepareCall>>;

/**
 * The semantic cache keys an entry on the LAST USER message (plus the variant
 * key); the system prompt, the tool list and everything after that message are
 * not part of it. That is right for a plain question and wrong the moment the
 * answer depends on more than the question: step 2 of a tool loop shares step
 * 1's last user text, so a hit would replay step 1's tool call forever, and two
 * agents with different system prompts would trade answers. Such calls bypass the
 * cache: anything that offers tools, replays tool turns, or comes from an agent.
 * An evaluation call (a judge, dataset generation, the prompt optimizer) bypasses it
 * too: it measures what the model says NOW, and a cached answer would score the cache.
 */
function isCacheableConversation(request: ModelCallInput['request'], wire: AnyRecord, route: string): boolean {
  if (route.startsWith('agent.')) return false;
  if (route === 'evaluation' || route.startsWith('evaluation.')) return false;
  if ((request.tools?.length ?? 0) > 0) return false;
  if (Array.isArray(wire.tools) && wire.tools.length > 0) return false;
  if (Array.isArray(wire.functions) && wire.functions.length > 0) return false;
  const turns = [
    ...(request.messages as unknown as Array<{ role?: string; toolCalls?: unknown[] }>),
    ...(Array.isArray(wire.messages) ? (wire.messages as Array<{ role?: string; tool_calls?: unknown[] }>) : []),
  ] as Array<{ role?: string; toolCalls?: unknown[]; tool_calls?: unknown[] }>;
  return !turns.some(
    (turn) =>
      turn?.role === 'tool'
      || turn?.role === 'function'
      || (turn?.toolCalls?.length ?? 0) > 0
      || (turn?.tool_calls?.length ?? 0) > 0,
  );
}

/**
 * `outputGuardrailPolicyVersions` for the semantic-cache variant key, remembered for a few seconds: an agent step
 * with output guardrails bound asks the same question on every call, and each answer is a (TTL'd) record lookup per
 * bound key. A guardrail edit changes the version stamp within `OUTPUT_GUARDRAIL_VERSIONS_TTL_MS` on this node.
 */
const OUTPUT_GUARDRAIL_VERSIONS_TTL_MS = 3_000;
const OUTPUT_GUARDRAIL_VERSIONS_MAX_ENTRIES = 200;
const outputGuardrailVersionsMemo = new Map<string, { versions: string[]; expiresAt: number }>();

async function memoizedOutputGuardrailVersions(
  tenantDbName: string,
  projectId: string | undefined,
  keys: readonly string[],
): Promise<string[]> {
  const memoKey = [tenantDbName, projectId ?? '', ...keys].join('\u0000');
  const hit = outputGuardrailVersionsMemo.get(memoKey);
  if (hit && hit.expiresAt > Date.now()) return hit.versions;
  const versions = await outputGuardrailPolicyVersions(tenantDbName, projectId, keys);
  outputGuardrailVersionsMemo.delete(memoKey);
  outputGuardrailVersionsMemo.set(memoKey, { versions, expiresAt: Date.now() + OUTPUT_GUARDRAIL_VERSIONS_TTL_MS });
  while (outputGuardrailVersionsMemo.size > OUTPUT_GUARDRAIL_VERSIONS_MAX_ENTRIES) {
    const oldest = outputGuardrailVersionsMemo.keys().next().value;
    if (oldest === undefined) break;
    outputGuardrailVersionsMemo.delete(oldest);
  }
  return versions;
}

/** Test only. */
export function clearOutputGuardrailVersionsMemoForTests(): void {
  outputGuardrailVersionsMemo.clear();
}

/**
 * One model call. With reversible PII protection on (the caller's or the
 * model's `piiProtection`), the core below sees tokens only and the caller gets
 * the values back: see `gatewayPii.ts`.
 */
export async function executeModelCall(input: ModelCallInput): Promise<ModelCallOutcome> {
  const roundTrip = await openPiiRoundTrip(input);
  if (!roundTrip) return executeCoreCall(input);
  const outcome = await executeCoreCall(await protectCallInput(roundTrip, input));
  return restoreCallOutcome(roundTrip, input, outcome);
}

/** Tells the caller which concrete model answers (`onModelCall`); the caller's hook never breaks the call. */
function reportModelCall(context: GatewayCallContext, model: Pick<IModel, 'key' | 'providerKey'>): void {
  if (!context.onModelCall) return;
  try {
    context.onModelCall({
      modelKey: model.key,
      ...(model.providerKey ? { providerKey: model.providerKey } : {}),
      ...(context.served ? { served: context.served } : {}),
    });
  } catch (error) {
    logger.warn('A model call report hook threw', { modelKey: model.key, error: error instanceof Error ? error.message : String(error) });
  }
}

async function executeCoreCall(input: ModelCallInput): Promise<ModelCallOutcome> {
  const { tenantDbName, tenantId, modelKey, projectId, stream } = input;
  // The caller context is the explicit one merged over the ambient scope an agent run opens, so the usage row of a
  // top-level call (not only a routed child) carries the run's channel and attribution.
  const callerContext = mergeRoutingCaller(input.context?.callerContext);
  const context = { ...(input.context ?? {}), ...(callerContext ? { callerContext } : {}) };
  let { request } = input;

  if (!Array.isArray(request?.messages)) {
    throw new Error('`messages` array is required');
  }

  let wire: AnyRecord = input.wire ?? nativeRequestToWire(request, { streamUsage: true });
  const requestId =
    request.requestId
    || (typeof wire.request_id === 'string' && wire.request_id.length > 0 ? wire.request_id : crypto.randomUUID());
  const start = Date.now();
  // Dynamic LLM attribution: rows this call writes carry the router decision
  // that caused them (and the baseline pricing to measure savings against).
  const routedByLog = context.routedBy
    ? { routing: context.routedBy.routing, routingBaselinePricing: context.routedBy.baselinePricing, routingBaselineModel: context.routedBy.baselineModel }
    : {};

  const model = await getModelByKey(tenantDbName, modelKey, projectId);
  if (!model) {
    throw new ModelNotFoundError(modelKey);
  }

  // Personal-device model: the device router answers (device try, retry, fallback model). A call that carries `served`
  // is already one of the router's own tries and goes on to the provider below.
  const deviceRouter = getDeviceModelRouter();
  if (deviceRouter?.handlesModel(model) && !context.served) {
    return deviceRouter.completeChat({ input, model, depth: context.routingDepth ?? 0, execute: executeModelCall });
  }
  if (model.providerDriver === DEVICE_MODEL_DRIVER && !deviceRouter) {
    throw new DeviceModelUnavailableError(model.key);
  }

  // Dynamic LLM: this model owns no provider - it routes to a concrete child
  // model. Resolve and recurse before any provider/runtime work happens.
  const dynamicConfig = getDynamicRoutingConfig(model);
  if (dynamicConfig) {
    const depth = context.routingDepth ?? 0;
    if (depth >= MAX_ROUTING_DEPTH) {
      throw new Error(
        `Dynamic routing depth exceeded (${MAX_ROUTING_DEPTH}) resolving model "${modelKey}"`,
      );
    }
    return resolveDynamicCompletion({
      input: { ...input, wire },
      wire,
      router: model,
      config: dynamicConfig,
      depth,
      execute: executeModelCall,
    });
  }

  ensureLlmModel(model);
  reportModelCall(context, model);

  const route = context.route ?? 'chat.completions';

  // Input guardrails: check the latest user message before calling the model.
  // Non-blocking findings (warn/flag) are surfaced on the response; redact
  // findings rewrite the user message before it reaches the provider, and chain
  // through the rest of the bound guardrails.
  const guardrailAnnotations: Record<string, GuardrailAnnotation> = {};
  const inputGuardrailKeys = context.skipModelGuardrails ? [] : resolveBindings(model, 'input.pre');
  if (inputGuardrailKeys.length > 0) {
    const latest = latestUserTextNative(request.messages);
    // A caller that calls the model repeatedly inside one turn (an agent's tool
    // loop) names the turn: the same message is adjudicated once, and its
    // redaction is re-applied to the later steps, whose history still carries the
    // original text.
    const turnKey = context.guardrailTurnKey
      ? turnCacheKey([tenantDbName, model.key, context.guardrailTurnKey], latest)
      : undefined;
    let verdict: InputGuardrailVerdict | undefined = turnKey ? turnGuardrailVerdicts.get(turnKey)?.verdict : undefined;
    if (!verdict) {
      verdict = await enforceModelGuardrailChain({
        tenantDbName,
        tenantId: model.tenantId,
        projectId,
        guardrailKeys: inputGuardrailKeys,
        text: latest,
        phase: 'input',
        requestId,
        source: route,
      });
      if (turnKey) rememberTurnVerdict(turnKey, verdict);
    }
    if (verdict.redactedText !== undefined) {
      request = { ...request, messages: replaceLatestUserTextNative(request.messages, verdict.redactedText) };
      wire = { ...wire, messages: replaceLatestUserText(wire.messages, verdict.redactedText) };
    }
    const annotation = foldGuardrailAnnotation(verdict.results);
    if (annotation) guardrailAnnotations.input = annotation;
  }

  // The agent's own reasoning pick rides beside the wire body, not in it: it
  // outranks the Model Hub default, which a caller's JSON can never claim.
  const invocationBody: AnyRecord = { ...wire };
  if (context.reasoningOverride !== undefined) {
    (invocationBody as { [AGENT_REASONING_OVERRIDE]?: unknown })[AGENT_REASONING_OVERRIDE] = context.reasoningOverride;
  }

  // Resolved before the cache lookup on purpose: the sampling parameters, the
  // RESOLVED reasoning and any passthrough body fields change what the model
  // produces from the same prompt, so they have to take part in the cache key.
  const invocation = resolveModelInvocationConfig(model, invocationBody);
  const resolvedReasoning = invocation.modelSettings.reasoning;

  // THE OUTPUT POLICY IS PART OF THE CACHE KEY. What gets cached is the
  // response AFTER the `output.pre` chain, so an entry is only valid for a
  // caller under the SAME output policy: a model whose binding changed, or a
  // model with no output guardrail at all, must not be served a hit that was
  // redacted - or NOT redacted - under a different one. Keyed on the
  // guardrail's `policyVersion` (`key@updatedAt`) when the record is cheaply
  // available, so an edit to a policy also retires the entries produced under
  // the old one.
  const outputGuardrailKeys = context.skipModelGuardrails ? [] : resolveBindings(model, 'output.pre');
  const includeReasoning = shouldReturnReasoning(model.settings, wire) && context.showReasoning !== false;
  const cacheEnabled = Boolean(
    !stream && tenantId && isSemanticCacheEnabled(model) && isCacheableConversation(request, wire, route)
    // Work that handled passages not open to everyone neither stores an answer another caller could be served nor
    // is served one (rag/access/exposure.ts).
    && !currentKnowledgeExposure()?.restricted,
  );
  const cacheVariantKey = buildCacheVariantKey({
    ...invocation.overrides,
    ...(invocation.extraBody ?? {}),
    // The reasoning the call really runs with: the agent's pick or the Model Hub
    // default can differ from what the request carries, and so can the answer.
    ...(resolvedReasoning ? { __reasoning: resolvedReasoning } : {}),
    // The cached wire response is stored AS RENDERED, so whether it carries
    // `reasoning_content` is part of what an entry is: a hit must never show
    // text the operator (or this caller) hid, nor hide what a caller asked for.
    __returnReasoning: includeReasoning,
    ...(cacheEnabled
      ? { __outputGuardrails: await memoizedOutputGuardrailVersions(tenantDbName, projectId, outputGuardrailKeys) }
      : {}),
  });

  const state: CallState = {
    input,
    tenantDbName,
    tenantId,
    projectId,
    modelKey,
    model,
    request,
    wire,
    requestId,
    start,
    route,
    routedByLog,
    attribution: context.attribution,
    context,
    invocationBody,
    cacheEnabled,
    cacheVariantKey,
    outputGuardrailKeys,
    guardrailAnnotations,
    includeReasoning,
    loggedMessages: context.logPrompt === false
      ? { count: Array.isArray(wire.messages) ? wire.messages.length : 0 }
      : wire.messages,
  };

  // Semantic cache: check for cached response before calling the model
  if (cacheEnabled && model.semanticCache) {
    try {
      const cacheResult = await lookupCache({
        tenantDbName,
        tenantId: tenantId as string,
        projectId,
        config: model.semanticCache,
        messages: wire.messages as unknown[],
        variantKey: cacheVariantKey,
      });

      if (cacheResult.hit && cacheResult.response) {
        const latencyMs = Date.now() - start;

        usageRow(state, 'log-cache-hit', {
          requestId,
          route,
          status: 'success',
          providerRequest: sanitizeForLogging({
            model: modelKey,
            messages: state.loggedMessages,
            stream: false,
            ...describeRequestContract(wire),
          }),
          providerResponse: sanitizeForLogging(cacheResult.response),
          latencyMs,
          usage: {},
          cacheHit: true,
        });

        const cached = openAiResponseToNative(cacheResult.response);
        return {
          requestId,
          wire: cacheResult.response,
          result: {
            response: cached.response,
            guardrails: cached.guardrails,
            wireFinishReason: cached.wireFinishReason,
          },
          usage: {} as TokenUsage,
          latencyMs,
          cacheHit: true,
          wireModel: model.modelId,
          includeReasoning: state.includeReasoning,
        };
      }
    } catch (cacheError) {
      logger.warn('Cache lookup error, proceeding with model', { error: cacheError });
    }
  }

  try {
    return await (stream ? openStream(state) : completeOnce(state));
  } catch (error) {
    logFailedCall(state, error);
    throw error;
  }
}

/**
 * A call that ends in an exception before any usage was written. A caller that walked
 * away (its `signal` aborted) is `cancelled`, never a fault; any other failure is an
 * `error` row only for a caller that asked for it (`logFailures`). A guardrail block
 * has its own record already.
 */
function logFailedCall(state: CallState, error: unknown): void {
  // Whatever hold is still open (an error after the provider answered, before usage was booked) goes back.
  if (state.creditLease) releaseLease(state, failureReason(state));
  // A stream cancelled while its upstream was answering: its row and charge are written (`bookCancelledPrompt`).
  if (state.usageBooked) return;
  if (error instanceof GuardrailBlockError) return;
  // Booked already, with the tokens the provider billed for it (an output-limit hit,
  // a call the provider ended in an error finish): a second, empty row would double
  // the request count.
  if (isUsageBookedError(error)) return;
  const cancelled = Boolean(state.context.signal?.aborted);
  if (!cancelled && !state.context.logFailures) return;
  const message = error instanceof Error ? error.message : String(error);
  usageRow(state, cancelled ? 'log-call-cancelled' : 'log-call-error', {
    requestId: state.requestId,
    route: state.route,
    status: cancelled ? 'cancelled' : 'error',
    providerRequest: sanitizeForLogging({ model: state.modelKey, messages: state.loggedMessages, stream: Boolean(state.input.stream) }),
    providerResponse: sanitizeForLogging(cancelled ? { cancelled: 'client_disconnected' } : { error: message }),
    ...(cancelled ? {} : { errorMessage: message }),
    latencyMs: Date.now() - state.start,
    usage: {},
  });
}

// ── Non-streamed call ─────────────────────────────────────────────────────

async function completeOnce(state: CallState): Promise<ModelCallOutcome> {
  const { model, context, wire, requestId, modelKey, tenantDbName, projectId, tenantId } = state;

  // Set before the pool runs: a runtime that cannot be built for a route, or an empty pool, must not show its cause.
  if (isManagedModel(model)) state.managedCall = true;
  const completed = await runAcrossReplicas(model, 'chat', tenantDbName, async (candidate, replica) => {
    try {
      const prepared = await prepareCall(state, candidate, replica);
      const response = await withResilience(
        (signal) => prepared.client.complete({ ...prepared.request, signal }),
        {
          key: replicaBreakerKey('chat', tenantDbName, replica),
          countFailure: notContentFilter,
          ...deviceCallResilience(candidate),
          ...(context.signal ? { signal: context.signal } : {}),
        },
      );
      return { prepared, response };
    } catch (error) {
      // This attempt's hold goes back before the next replica reserves its own.
      releaseLease(state, failureReason(state));
      throw error;
    }
  }).catch((error) => { throw managedSafeError(state, error); });

  const servingReplica = completed.replica;
  const { prepared, response: native } = completed.value;
  const { overrides, outputTokenLimit, client } = prepared;
  const latencyMs = Date.now() - state.start;

  // Upstreams that leave a reasoning model's chain-of-thought inside `content`
  // (Bedrock's `/openai/v1` gpt-oss shim, some vLLM builds) would otherwise hand
  // the caller `<reasoning>...</reasoning>{"answer":1}` as the answer. Splitting
  // is idempotent: content the fetch-level normalization already cleaned has no
  // tag left to find.
  const rawText = native.content ?? '';
  const split = splitInlineReasoning(rawText);
  let finalResponse: ChatCompletionResponse = {
    ...native,
    content: split.content.length > 0 ? split.content : null,
    ...(mergeReasoning(native.reasoning, split.reasoning)
      ? { reasoning: mergeReasoning(native.reasoning, split.reasoning) }
      : {}),
  };

  // JSON mode is a contract: the caller asked for a parseable document and is
  // going to `JSON.parse` whatever comes back. Some providers break it anyway -
  // Bedrock's `/openai/v1` gpt-oss path splices a stray brace or a truncated
  // prose answer in front of the payload under `response_format`. Recover the
  // model's own JSON bytes rather than handing the caller something it asked
  // not to receive. A response that already parses is never touched.
  if (wantsJsonOutput(overrides.response_format ?? wire.response_format) || (state.request.responseFormat && wantsJsonOutput(state.request.responseFormat))) {
    const content = finalResponse.content;
    if (typeof content === 'string' && content.length > 0) {
      const { content: repairedContent, repaired } = repairJsonContent(content);
      if (repaired) {
        finalResponse = { ...finalResponse, content: repairedContent };
        logger.warn('Repaired malformed JSON-mode response from provider', {
          requestId,
          modelKey,
          providerDriver: model.providerDriver,
          discardedPrefix: content.slice(0, content.indexOf(repairedContent)).slice(0, 120),
        });
      }
    }
  }

  // The ONE place this call's usage is read: the response, the usage row, the agent's cost estimate and the credit
  // settlement all take it from here.
  let usage = toGatewayUsage(client.driver, native.usage);
  // A managed upstream that sent no usage, or no prompt or completion count, still billed the operator: each missing
  // count is filled (see `withEstimatedCounts`), flagged as such, never booked as free. Measured counts stay as they are.
  let usageEstimated: boolean | undefined;
  if (state.creditLease) {
    const filled = withEstimatedCounts(usage, {
      inputTokens: () => estimateInputTokens(wire.messages, wire.tools),
      outputTokens: () => estimateTokensFromText(
        (native.content ?? '') + (native.reasoning ? String(native.reasoning) : '') + native.toolCalls.map((call) => call.arguments).join(''),
      ),
    }, { input: native.usage?.inputTokensReported, output: native.usage?.outputTokensReported });
    if (filled.estimated) {
      usage = filled.usage;
      usageEstimated = true;
    }
  }

  // The provider ended the call in its OWN error finish (Gemini MALFORMED_FUNCTION_CALL, Bedrock
  // malformed_tool_use ...): what it produced is unusable, and a `stop` on the wire would hand the caller
  // a broken tool call as a finished answer. The call fails as an upstream error - but the provider
  // billed what it burned, so the call is settled once (budget and row, whatever `logFailures` says)
  // before the error leaves, the way a limit hit is.
  if (isProviderErrorFinish(native.rawFinishReason, native.finishReason)) {
    const failure = buildFinishError(state, native.rawFinishReason);
    const cost = settleUsage(state, 'log-chat-usage', usage, {
      requestId,
      route: state.route,
      status: 'error',
      providerRequest: sanitizeForLogging({
        model: modelKey,
        messages: state.loggedMessages,
        overrides,
        stream: false,
        ...describeRequestContract(wire),
        ...replicaTrace(model, servingReplica, completed.failed),
      }),
      providerResponse: sanitizeForLogging({
        error: failure.message,
        finish_reason: failure.rawFinishReason ?? 'error',
        ...(failure.rawFinishReason ? { raw_finish_reason: failure.rawFinishReason } : {}),
      }),
      errorMessage: failure.message,
      latencyMs,
      cacheHit: false,
      finishReason: failure.rawFinishReason ?? 'error',
    }, usageEstimated);
    throw buildFinishError(state, native.rawFinishReason, { usage, cost, usageBooked: true });
  }

  // A `length` finish is a limit hit when there is no ANSWER: no visible text (judged on the content
  // AFTER the inline reasoning was split out: a model that spent its budget inside `<reasoning>` has
  // said nothing) and no tool call - or, for the console's agent loop, a tool call the limit cut off
  // (its arguments are not to be trusted).
  const lengthFinish = native.finishReason === 'length';
  const cutOffToolCall = native.toolCalls.length > 0 && runsToolCalls(state.route);
  if (
    lengthFinish
    && (cutOffToolCall || (native.toolCalls.length === 0 && !guardrailContentToText(finalResponse.content ?? '').trim()))
  ) {
    // The provider billed the prompt and the capped output (reasoning included)
    // even though no answer came back, so the call is settled - budget and row,
    // whatever `logFailures` says - before the error leaves.
    const limitError = buildLimitError(state, outputTokenLimit, native.rawFinishReason);
    const cost = settleUsage(state, 'log-chat-usage', usage, {
      requestId,
      route: state.route,
      status: 'error',
      providerRequest: sanitizeForLogging({
        model: modelKey,
        messages: state.loggedMessages,
        overrides,
        stream: false,
        ...describeRequestContract(wire),
        ...replicaTrace(model, servingReplica, completed.failed),
      }),
      providerResponse: sanitizeForLogging({
        finish_reason: 'length',
        output_token_limit: true,
        ...(limitError.rawFinishReason ? { raw_finish_reason: limitError.rawFinishReason } : {}),
      }),
      errorMessage: limitError.message,
      latencyMs,
      cacheHit: false,
      finishReason: 'length',
    }, usageEstimated);
    throw buildLimitError(state, outputTokenLimit, native.rawFinishReason, { usage, cost, usageBooked: true });
  }

  if (native.toolCalls.length > 0) usage.toolCalls = native.toolCalls.length;
  const wireFinish = finishWithToolCalls(
    client.driver,
    wireFinishReason(client.driver, native.rawFinishReason, native.finishReason),
    native.toolCalls.length > 0,
  );

  const wireResponse = toOpenAIChatResponse(state.managedCall ? withoutUpstreamFields(finalResponse) : finalResponse, {
    // The MODEL's id, never the replica's: the caller asked for this model and
    // must not be able to tell which deployment answered.
    model: model.modelId,
    usage,
    wireFinishReason: wireFinish,
    includeReasoning: state.includeReasoning,
  });

  settleUsage(state, 'log-chat-usage', usage, {
    requestId,
    route: state.route,
    status: 'success',
    providerRequest: sanitizeForLogging({
      model: modelKey,
      messages: state.loggedMessages,
      overrides,
      stream: false,
      ...describeRequestContract(wire),
      ...replicaTrace(model, servingReplica, completed.failed),
    }),
    providerResponse: sanitizeForLogging(wireResponse),
    latencyMs,
    cacheHit: false,
    finishReason: wireFinish,
  }, usageEstimated);

  // Output guardrails: check the assistant response before returning it
  // (streamed responses are gated in real time and audited post-hoc after the
  // stream completes). `outputGuardrailKeys` was resolved before the cache
  // lookup, because it is part of the cache key.
  let finalWire: AnyRecord = wireResponse;
  if (state.outputGuardrailKeys.length > 0) {
    const outputOutcome = await enforceModelGuardrailChain({
      tenantDbName,
      tenantId: model.tenantId,
      projectId,
      guardrailKeys: state.outputGuardrailKeys,
      text: finalResponse.content ?? '',
      phase: 'output',
      requestId,
      source: state.route,
    });
    if (outputOutcome.redactedText !== undefined) {
      finalResponse = { ...finalResponse, content: outputOutcome.redactedText };
      const withChoices = finalWire as { choices?: Array<{ message?: AnyRecord }> };
      if (withChoices.choices?.[0]?.message) {
        finalWire = {
          ...withChoices,
          choices: withChoices.choices.map((choice, index) =>
            index === 0 && choice.message
              ? { ...choice, message: { ...choice.message, content: outputOutcome.redactedText } }
              : choice,
          ),
        };
      }
    }
    const annotation = foldGuardrailAnnotation(outputOutcome.results);
    if (annotation) state.guardrailAnnotations.output = annotation;
  }

  finalWire = annotateResponseWithGuardrails(finalWire, state.guardrailAnnotations) as AnyRecord;

  // Semantic cache: store the response for future lookups - the FINAL one,
  // redacted and annotated, never the raw provider message. A cache hit returns
  // before any output guardrail runs, so a raw entry would hand the next
  // semantically-similar caller the exact text the guardrail removed - with
  // `cacheHit: true` and no evaluation row. The variant key carries the output
  // policy, so the entry is only ever served under the policy that produced it.
  if (state.cacheEnabled && tenantId && model.semanticCache) {
    storeInCache({
      tenantDbName,
      tenantId,
      projectId,
      config: model.semanticCache,
      messages: wire.messages as unknown[],
      response: finalWire,
      variantKey: state.cacheVariantKey,
    }).catch((err) => logger.warn('Failed to store response in cache', { error: err }));
  }

  return {
    requestId,
    wire: finalWire,
    result: {
      response: finalResponse,
      guardrails: state.guardrailAnnotations,
      wireFinishReason: wireFinish,
    },
    usage,
    latencyMs,
    cacheHit: false,
    // Visible text the limit cut off: handed back as it is, flagged for a caller that cares (an agent).
    ...(lengthFinish ? { truncated: true } : {}),
    wireModel: model.modelId,
    includeReasoning: state.includeReasoning,
  };
}

// ── Streamed call ─────────────────────────────────────────────────────────

async function openStream(state: CallState): Promise<ModelCallOutcome> {
  const { model, context, tenantDbName, projectId, requestId } = state;

  // Aborting THIS controller is how the core ends the upstream on its own
  // initiative (a guardrail block). The caller's own signal is separate: that one
  // means "the caller walked away", which is logged as a cancellation.
  const blockCtl = new AbortController();

  // FAILOVER ENDS HERE. Opening the stream is the last moment a different
  // replica can serve this request: once a byte has reached the client, the
  // answer is half-written and retrying elsewhere would splice two different
  // completions together. So the pool covers connection and handshake
  // failures (the first provider event is awaited inside the attempt), and a
  // mid-stream fault stays a mid-stream fault.
  if (isManagedModel(model)) state.managedCall = true;
  // Whether the current attempt's request has reached the network. Set by the client's transport right before the
  // real fetch, with a live signal (`NativeTransport.onDispatch`); reset before every attempt, so local preparation,
  // the outbound guard's checks and an abort before the fetch leave it false.
  let dispatched = false;
  const markDispatched = () => { dispatched = true; };
  const opened = await runAcrossReplicas(model, 'chat-stream', tenantDbName, async (activeModel, replica) => {
    dispatched = false;
    try {
      return await openAttempt(activeModel, replica);
    } catch (error) {
      // The caller left while the upstream was reading the prompt: booked at its estimate, not returned. Otherwise
      // (the request never left, or the attempt failed) this attempt's hold goes back before the next replica
      // reserves its own.
      if (!(dispatched && failureReason(state) === 'cancelled' && bookCancelledPrompt(state))) {
        releaseLease(state, failureReason(state));
      }
      throw error;
    }
  }).catch((error) => { throw managedSafeError(state, error); });

  async function openAttempt(activeModel: IModel, replica: ResolvedReplica) {
    const prepared = await prepareCall(state, activeModel, replica, markDispatched);

    if (prepared.disableProviderStreaming) {
      const response = await withResilience(
        (signal) => {
          dispatched = false;
          return prepared.client.complete({ ...prepared.request, signal });
        },
        {
          key: replicaBreakerKey('chat', state.tenantDbName, replica),
          countFailure: notContentFilter,
          ...deviceCallResilience(activeModel),
          ...(context.signal ? { signal: context.signal } : {}),
        },
      );
      const gen = replayAsStream(response);
      return { activeModel, prepared, gen, first: await gen.next() };
    }

    const { gen, first } = await withResilience(
      async (signal) => {
        // The resilience timeout, the caller's cancellation and the core's own
        // abort all end the upstream request; a retry gets a fresh attempt signal.
        const signals = [signal, blockCtl.signal, ...(context.signal ? [context.signal] : [])];
        dispatched = false;
        const generator = prepared.client.stream({ ...prepared.request, signal: AbortSignal.any(signals) });
        return { gen: generator, first: await generator.next() };
      },
      {
        key: replicaBreakerKey('chat-stream', state.tenantDbName, replica),
        countFailure: notContentFilter,
        ...deviceCallResilience(activeModel),
        ...(context.signal ? { signal: context.signal } : {}),
      },
    );
    return { activeModel, prepared, gen, first };
  }

  const completionId = newCompletionId();
  const created = Math.floor(Date.now() / 1000);

  // ── Real-time streaming enforcement ──────────────────────────────────────
  // The gate withholds a streamed answer behind a release frontier, adjudicates
  // a window that overlaps what was already released - so a secret split across
  // two provider chunks is still caught - and only then lets the characters out.
  //
  // Only the DETERMINISTIC families run per window; the gate enforces that
  // itself. The LLM judge and the webhook family stay post-hoc, because a 4K
  // answer is ~17 windows and nobody wants 17 judge calls on the token path.
  //
  // `audit: false` because `auditStreamedOutput` still owns the terminal
  // `output.pre` pass on every exit - success, block and client hang-up alike.
  // Nothing is gated when the model binds no guardrail to the stream hook.
  //
  // The two hooks are resolved SEPARATELY because a multi-binding model can
  // scope a guardrail to the real-time gate and not to the terminal audit, or
  // the other way round.
  const streamGuardrailKeys = context.skipModelGuardrails ? [] : resolveBindings(model, 'output.stream.delta');
  const auditGuardrailKeys = context.skipModelGuardrails ? [] : resolveBindings(model, 'output.pre');

  const streamHeaders: Record<string, string> = {};
  const gate = streamGuardrailKeys.length > 0
    ? createStreamGate({
      scope: {
        tenantId: model.tenantId,
        tenantDbName,
        projectId,
        actor: gatewayActor(),
        surface: 'gateway',
        source: `${state.route}:stream`,
        requestId,
        // The evaluation log has no traceId column; this ties one stream's
        // window verdicts together and fills the block message's {{traceId}}.
        traceId: requestId,
      } satisfies HookScope,
      guardrailKeys: streamGuardrailKeys,
      // The gate cannot forward the provider's own chunk once it has delayed or
      // rewritten that chunk's content, so it asks for the envelope those
      // characters should arrive in.
      makeChunk: (text: string) => openAIStreamDeltaChunk(
        { model: model.modelId, completionId, created },
        { content: text },
      ),
      audit: false,
    })
    : null;

  const generator = streamEvents({
    state,
    opened,
    blockCtl,
    gate,
    streamGuardrailKeys,
    auditGuardrailKeys,
    streamHeaders,
    completionId,
    created,
  });

  // The generator's try/finally only runs once it is started: a consumer that drops the outcome before the first
  // next() would leave the credit hold frozen and the upstream open (return() on an unstarted generator skips the
  // body). This wrapper releases and aborts in that case.
  let started = false;
  const dropUnstarted = () => {
    if (started) return;
    started = true;
    blockCtl.abort();
    // The upstream answered (the stream is open): a managed hold is booked at the prompt estimate, not returned.
    bookCancelledPrompt(state);
  };
  const guarded: AsyncGenerator<ModelStreamEvent, void, void> = {
    next: (...a: [] | [void]) => { started = true; return generator.next(...a); },
    return: (value?: void | PromiseLike<void>) => {
      dropUnstarted();
      return generator.return(value as void);
    },
    throw: (err?: unknown) => {
      dropUnstarted();
      return generator.throw(err);
    },
    [Symbol.asyncIterator]() { return guarded; },
  } as AsyncGenerator<ModelStreamEvent, void, void>;

  return {
    requestId,
    stream: guarded,
    streamHeaders,
    wireModel: model.modelId,
    includeReasoning: state.includeReasoning,
    wireCompletion: { id: completionId, created },
  };
}

type OpenedStream = {
  activeModel: IModel;
  prepared: Prepared;
  gen: AsyncGenerator<ChatCompletionChunk, void, unknown>;
  first: IteratorResult<ChatCompletionChunk, void>;
};

async function* streamEvents(args: {
  state: CallState;
  opened: { value: OpenedStream; replica: ResolvedReplica; failed: ResolvedReplica[] };
  blockCtl: AbortController;
  gate: ReturnType<typeof createStreamGate> | null;
  streamGuardrailKeys: string[];
  auditGuardrailKeys: string[];
  streamHeaders: Record<string, string>;
  completionId: string;
  created: number;
}): AsyncGenerator<ModelStreamEvent, void, void> {
  const { state, opened, blockCtl, gate, streamGuardrailKeys, auditGuardrailKeys, streamHeaders, completionId, created } = args;
  const { model, context, tenantDbName, projectId, requestId, wire, modelKey } = state;
  const { prepared } = opened.value;
  const { overrides, outputTokenLimit, includeStreamUsage, client } = prepared;
  const driver = client.driver;
  const servingReplica = opened.replica;
  const external = context.signal;
  // The request's own clock, as for a non-streamed call. The stream was opened by awaiting its first chunk, so a clock
  // started here would leave the wait for the first token out of every streamed row's latency.
  const startedAt = state.start;
  /** A credit-charged call: a prompt or completion count its upstream left out is filled in (see `withEstimatedCounts`). */
  const creditCharged = state.creditLease !== undefined;
  /**
   * The ONE reading of this stream's usage (as for a non-streamed call): the done event, the usage row, the agent's
   * cost estimate and the credit settlement all take it from here.
   */
  const gatewayUsage = (native: StreamAssembler['usage']): TokenUsage => toGatewayUsage(driver, native);

  const assembler = new StreamAssembler();
  // Upstreams that leak a reasoning model's chain-of-thought into `content`
  // (Bedrock's `/openai/v1` gpt-oss shim among them) do it across delta
  // boundaries, so one splitter carries the state for this whole completion.
  const splitter = createInlineReasoningSplitter();
  const gateFramer = gate ? new OpenAiStreamFramer({ model: model.modelId, completionId, created }) : null;

  let emittedContent = '';
  let inlineReasoning = '';
  let pendingFinish: string | undefined;
  let hasFinalOutput = false;
  let outputLimitError: OutputTokenLimitError | null = null;
  /** The terminal chunk said `length`: the output limit (or the context window) ended the answer. */
  let lengthFinish = false;
  let rawLengthFinish: string | undefined;
  /**
   * The terminal chunk was the provider's own error finish (a malformed tool call ...): the call fails. Nothing
   * more of it is delivered, and the stream is read on to its end only for the usage that trails that chunk.
   */
  let finishFailure: UpstreamFinishError | undefined;
  /** True once gated characters actually reached the caller. */
  let releasedGatedText = false;

  const toolCallCount = () => assembler.toolCallCount || undefined;
  const emptyNativeUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0, cachedWriteTokens: 0, cachedOutputTokens: 0, reasoningTokens: 0 };

  // A cancelled stream almost never carries provider usage: the counts ride on
  // the terminal chunk, which is precisely the chunk the client did not stay for.
  // Reporting zero there writes off a prompt and output the provider billed us
  // for, so fall back to an estimate - the same chars/4 rule the quota
  // pre-flight uses: the request we sent for the input (booked as uncached, a
  // conservative over-count for a cached prompt) and what we saw streamed for the
  // output (text, reasoning summary and tool-call arguments). The log marks it
  // `usage_estimated` (and `output_tokens_estimated`) so a measured count and a
  // guessed one stay distinguishable downstream.
  const estimatedOutputTokens = (): number => estimateTokensFromText(
    assembler.content
    + assembler.reasoningSummary
    + assembler.toolCalls().map((call) => call.arguments).join(''),
  );
  const estimatedUsage = (): TokenUsage => {
    const inputTokens = estimateInputTokens(wire.messages, wire.tools);
    const outputTokens = estimatedOutputTokens();
    return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, toolCalls: toolCallCount() };
  };
  /** The provider sent a terminal chunk (a finish reason, or its own error finish): its usage is the final count. */
  const finishArrived = () => pendingFinish !== undefined || finishFailure !== undefined;
  /**
   * The provider's own count says the output limit this call sent is spent. For a stream with no finish
   * reason that count is the only word on how it ended; no usage, or no limit sent, says nothing.
   */
  const outputLimitSpent = (): boolean => {
    if (!assembler.usage || outputTokenLimit === undefined) return false;
    const spent = gatewayUsage(assembler.usage).outputTokens ?? 0;
    return spent > 0 && spent >= outputTokenLimit;
  };
  // A credit-charged upstream that reported usage without a prompt or completion count still billed it:
  // each missing count is filled and flagged (as for a non-streamed call). Measured counts and an
  // unmanaged call's usage stay as they are.
  const withCreditEstimate = (booking: { usage: TokenUsage; estimated: boolean }): { usage: TokenUsage; estimated: boolean } => {
    if (!creditCharged) return booking;
    const filled = withEstimatedCounts(booking.usage, {
      inputTokens: () => estimateInputTokens(wire.messages, wire.tools),
      outputTokens: estimatedOutputTokens,
    }, { input: assembler.usage?.inputTokensReported, output: assembler.usage?.outputTokensReported });
    return filled.estimated ? { usage: filled.usage, estimated: true } : booking;
  };
  // What a stream that stopped short is booked at (a hang-up, a failure, a guardrail block). The
  // provider's usage chunks are cumulative, and an early one (Anthropic's `message_start`) holds the
  // exact prompt with an output of about 1 - so for a stream with no terminal chunk that count is only
  // a floor: the booked output is the larger of it and the estimate from what was streamed, and the
  // log is flagged only when the estimate won. A stream that finished keeps the provider's own usage.
  const partialBooking = (): { usage: TokenUsage; estimated: boolean } => {
    if (!assembler.usage) return { usage: estimatedUsage(), estimated: true };
    const provider = { ...gatewayUsage(assembler.usage), toolCalls: toolCallCount() };
    if (finishArrived()) return withCreditEstimate({ usage: provider, estimated: false });
    return withCreditEstimate(floorOutputAtEstimate(provider, estimatedOutputTokens()));
  };
  // A stream that completed carries the provider's usage; an upstream that never
  // sent it (it ignored or rejected `stream_options.include_usage`) still billed
  // the call, so that is estimated rather than booked as free.
  const finalUsage = (): { usage: TokenUsage; estimated: boolean } => (
    assembler.usage
      ? withCreditEstimate({ usage: { ...gatewayUsage(assembler.usage), toolCalls: toolCallCount() }, estimated: false })
      : { usage: estimatedUsage(), estimated: true }
  );

  const partialMessage = () => ({
    role: 'assistant',
    content: assembler.content || null,
    ...(assembler.toolCallCount > 0
      ? {
        tool_calls: assembler.toolCalls().map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        })),
      }
      : {}),
    ...(assembler.reasoningSummary ? { reasoning_content: assembler.reasoningSummary } : {}),
  });

  // Output guardrails (streaming): the text has already reached the client, so
  // this is a post-hoc audit - violations land in the evaluation log and alert
  // metrics rather than blocking the stream. It runs on a cancelled stream too:
  // those tokens were delivered, and auditing only completed answers would let a
  // caller skip the audit by hanging up.
  //
  // One evaluation row PER BOUND GUARDRAIL; a legacy row still produces exactly
  // one. They are started together rather than in sequence because these are
  // independent audits: `evaluateGuardrail` throws for a key whose record is
  // gone, and a sequential loop would let that one misconfiguration erase the
  // audit trail of every guardrail behind it.
  const auditStreamedOutput = (source: string) => {
    if (auditGuardrailKeys.length === 0) return;
    const streamedText = guardrailContentToText(assembler.content);
    if (!streamedText.trim()) return;

    fireAndForget('guardrail-stream-output-audit', async () => {
      await Promise.all(
        auditGuardrailKeys.map((guardrailKey) =>
          evaluateGuardrail({
            tenantDbName,
            tenantId: model.tenantId,
            projectId,
            guardrailKey,
            text: streamedText,
            phase: 'output',
            requestId,
            source,
          }),
        ),
      );
    });
  };

  const requestLog = (extra: AnyRecord = {}) => sanitizeForLogging({
    model: modelKey,
    messages: state.loggedMessages,
    overrides,
    stream: true,
    ...extra,
  });

  // The gate hands back the frames that are safe NOW: whatever it has cleared,
  // plus this step's non-content residual (tool-call deltas, finish_reason) in
  // order. It never throws.
  // The gate adjudicates OpenAI-shaped text frames, and that shape has no room for
  // what only a native consumer (the agent loop) needs: a Gemini tool call's
  // `thoughtSignature`, the provider's response fields. A frame it releases is
  // converted back to a native step, and those are put back from what the assembler
  // saw - a signature on the first released fragment of its call, the response
  // fields on the first released step - so a gated stream replays like an ungated one.
  const signatureSent = new Set<number>();
  let heldProviderFields: ProviderResponseFields | undefined;
  const restoreNativeExtras = (event: ModelStreamDelta): ModelStreamDelta => {
    let restored = event;
    if (event.toolCalls?.length) {
      restored = {
        ...restored,
        toolCalls: event.toolCalls.map((call) => {
          if (call.index === undefined || signatureSent.has(call.index)) return call;
          const thoughtSignature = assembler.thoughtSignatureAt(call.index);
          if (!thoughtSignature) return call;
          signatureSent.add(call.index);
          return { ...call, thoughtSignature };
        }),
      };
    }
    if (heldProviderFields) {
      restored = { ...restored, providerFields: heldProviderFields };
      heldProviderFields = undefined;
    }
    return restored;
  };

  const emit = async (
    step: ModelStreamDelta,
  ): Promise<{ events: ModelStreamEvent[]; blocked?: StreamGateEmission['verdict'] | null }> => {
    if (!gate || !gateFramer) return { events: [step] };
    if (step.providerFields) heldProviderFields = { ...(heldProviderFields ?? {}), ...step.providerFields };
    const frame = toGateFrame(step, gateFramer);
    if (!frame) return { events: [] };
    const gated = await gate.push(frame);
    const events = gated.emit.map((released) => {
      if (frameHasContent(released)) releasedGatedText = true;
      return restoreNativeExtras(fromGateFrame(released));
    });
    return gated.blocked ? { events, blocked: gated.verdict ?? null } : { events };
  };

  // Set the moment a window blocks; checked in the catch below BEFORE the
  // cancellation test - the block path aborts the upstream on purpose, so without
  // this a policy block would be filed as a client hang-up.
  let blockedByGuardrail = false;
  let blockVerdict: StreamGateEmission['verdict'] | null | undefined;
  let blockFinalized = false;
  let donePending = false;
  let settled = false;

  let exitedEarly = true;
  const settleCancelled = () => {
    settled = true;
    const latencyMs = Date.now() - startedAt;
    // The stream is open, so the upstream has read the prompt and bills it: a stream left before its first token is
    // booked at the estimated prompt too (a managed call at least at the call minimum), never as free.
    const booking = partialBooking();
    settleUsage(state, 'log-stream-cancelled', booking.usage, {
      requestId,
      route: state.route,
      status: 'cancelled',
      providerRequest: sanitizeForLogging({
        model: modelKey,
        messages: state.loggedMessages,
        overrides,
        stream: true,
      }),
      providerResponse: sanitizeForLogging({
        cancelled: 'client_disconnected',
        partial: partialMessage(),
        ...(booking.estimated ? { output_tokens_estimated: true, usage_estimated: true } : {}),
      }),
      latencyMs,
    }, booking.estimated);
    auditStreamedOutput(`${state.route}:stream:cancelled`);
  };

  const finalizeBlock = () => {
    if (blockFinalized || !blockedByGuardrail) return;
    blockFinalized = true;
    const verdict = blockVerdict ?? undefined;
    const blockMessage = verdict?.message?.body ?? 'Response blocked by an output guardrail.';
    const blockedKey = verdict?.guardrailKey ?? streamGuardrailKeys[0];

    // ONLY NOW. The consumer has written the terminal frames and closed. Aborting
    // first would make the provider iterator throw into the catch below, which
    // tests for a caller cancellation: none of the frames would ever be written,
    // a policy block would be reported as a user pressing stop, and the usage row
    // would be wrong with it.
    blockCtl.abort();

    // The provider generated and billed these tokens whether or not they were delivered.
    const blocked = partialBooking();
    // A stream that already settled (a limit hit that completed before the block
    // landed) has had its budget debit: the row is written, the debit is not repeated.
    const blockRow = {
      requestId,
      route: state.route,
      // 'error' rather than a new status: the non-streaming path throws
      // GuardrailBlockError and lands here as an error too, and the two halves
      // of one feature must not report differently.
      status: 'error',
      providerRequest: requestLog({ ...describeRequestContract(wire), ...replicaTrace(model, servingReplica, opened.failed) }),
      providerResponse: sanitizeForLogging({
        guardrail_blocked: true,
        guardrail_key: blockedKey,
        codes: verdict?.codes,
        risk_score: verdict?.riskScore,
        partial_delivery: releasedGatedText,
        // The provider produced this whether or not we delivered it.
        partial: partialMessage(),
        ...(blocked.estimated ? { output_tokens_estimated: true, usage_estimated: true } : {}),
      }),
      errorMessage: blockMessage,
      latencyMs: Date.now() - startedAt,
      finishReason: 'content_filter',
    } satisfies Omit<Parameters<typeof logModelUsage>[2], 'usage'>;
    if (!settled) {
      settled = true;
      // The same estimator the cancel path uses, for the same reason.
      settleUsage(state, 'log-stream-guardrail-block', blocked.usage, blockRow, blocked.estimated);
    } else {
      // Whatever settled first already wrote the tokens on its own row.
      usageRow(state, 'log-stream-guardrail-block', { ...blockRow, usage: {} });
    }

    // The gate was built with `audit: false`, so this is still the single
    // post-hoc `output.pre` row for the answer - and it audits the aggregated
    // provider text, which INCLUDES the withheld characters that caused the block.
    auditStreamedOutput(`${state.route}:stream`);
  };

  const beginBlock = function* (verdict: StreamGateEmission['verdict'] | null): Generator<ModelStreamEvent, void, void> {
    blockedByGuardrail = true;
    blockVerdict = verdict;
    // A verdict is normally present, but `StreamGateEmission` types it as
    // optional (a latched gate replays a block whose verdict it never had), and
    // "blocked with no reason at all" is the one thing worse than blocking.
    const message = verdict?.message?.body ?? 'Response blocked by an output guardrail.';
    // Characters already rendered cannot be recalled, so say so on both channels:
    // a header for the transport and a frame for the client holding the prefix.
    if (releasedGatedText) streamHeaders['x-guardrail-partial'] = 'true';
    yield {
      type: 'blocked',
      message,
      guardrailKey: verdict?.guardrailKey ?? streamGuardrailKeys[0],
      code: verdict?.message?.reasonClass,
      discardPrior: releasedGatedText,
    };
    finalizeBlock();
  };

  const settleSuccess = (finish: string) => {
    if (settled) return;
    settled = true;
    const latencyMs = Date.now() - startedAt;
    const { usage, estimated } = finalUsage();

    settleUsage(state, 'log-stream-usage', usage, {
      requestId,
      route: state.route,
      status: outputLimitError ? 'error' : 'success',
      providerRequest: requestLog({ ...describeRequestContract(wire), ...replicaTrace(model, servingReplica, opened.failed) }),
      providerResponse: sanitizeForLogging({
        ...partialMessage(),
        finish_reason: finish,
        ...(estimated ? { usage_estimated: true } : {}),
      }),
      errorMessage: outputLimitError?.message,
      latencyMs,
      finishReason: finish,
    }, estimated);

    auditStreamedOutput(`${state.route}:stream`);
  };

  let finishForSettle = 'stop';

  try {
    yield { type: 'start' };

    for await (const chunk of withFirst(opened.value.first, opened.value.gen)) {
      assembler.push(chunk);
      // The provider's own error finish (a malformed tool call ...): the call fails, so nothing more of
      // it is delivered. The stream is still read to its end, for the usage that trails the terminal chunk.
      if (!finishFailure && isProviderErrorFinish(chunk.rawFinishReason, chunk.finishReason)) {
        finishFailure = buildFinishError(state, chunk.rawFinishReason);
      }
      if (finishFailure) continue;
      const delta = chunk.delta ?? {};

      let contentText: string | undefined = delta.content || undefined;
      let inline: string | undefined;
      if (delta.content) {
        // A leaked `<reasoning>` block arrives split across deltas.
        const split = splitter.push(delta.content);
        contentText = split.content.length > 0 ? split.content : undefined;
        inline = split.reasoning.length > 0 ? split.reasoning : undefined;
      }
      if (inline) inlineReasoning += inline;
      const reasoningDelta = `${delta.reasoning?.summary ?? ''}${inline ?? ''}`;

      // A chunk that says `length` is terminal even without a raw reason (a Responses-API
      // `incomplete` arrives that way); any other normalized value only counts with its raw
      // reason, because OpenAI chat chunks carry `stop` on every chunk.
      if (typeof chunk.rawFinishReason === 'string' || chunk.finishReason === 'length') {
        // The terminal frame is said LAST (after the splitter tail and the
        // argument repairs), so it is held here.
        pendingFinish = wireFinishReason(driver, chunk.rawFinishReason, chunk.finishReason);
        lengthFinish = chunk.finishReason === 'length';
        rawLengthFinish = lengthFinish && typeof chunk.rawFinishReason === 'string' ? chunk.rawFinishReason : undefined;
        // No answer (nothing visible), or a tool call the limit cut off in the agent loop, is a limit
        // hit; visible text, or a client's partial tool call, is a truncated answer the caller keeps.
        if (
          lengthFinish
          && (assembler.toolCallCount > 0
            ? runsToolCalls(state.route)
            : !hasFinalOutput && !contentText?.trim())
        ) {
          outputLimitError = buildLimitError(state, outputTokenLimit, rawLengthFinish);
        }
      }
      if (contentText?.trim() || (delta.toolCalls && delta.toolCalls.length > 0)) hasFinalOutput = true;
      if (outputLimitError) continue;

      // The reasoning splitter can consume a whole delta while it waits for the
      // rest of a tag. What is left carries nothing - it is dropped.
      if (!contentText && !reasoningDelta && !(delta.toolCalls && delta.toolCalls.length > 0)) continue;

      const step: ModelStreamDelta = {
        type: 'delta',
        ...(contentText ? { content: contentText } : {}),
        ...(reasoningDelta ? { reasoning: reasoningDelta } : {}),
        ...(delta.reasoning ? { reasoningPayload: delta.reasoning } : {}),
        ...(delta.toolCalls && delta.toolCalls.length > 0 ? { toolCalls: delta.toolCalls } : {}),
        ...(chunk.providerFields ? { providerFields: chunk.providerFields } : {}),
      };
      const out = await emit(step);
      for (const event of out.events) {
        if (event.type === 'delta' && event.content) emittedContent += event.content;
        yield event;
      }
      if (out.blocked !== undefined) {
        yield* beginBlock(out.blocked);
        return;
      }
    }

    // The call fails as an upstream error. What the provider burned is booked once, by the catch below.
    if (finishFailure) throw finishFailure;

    // A stream that ended with no terminal chunk at all (the upstream dropped the connection, a proxy closed
    // it) has no finish reason to tell a limit hit from a clean end - its usage does. When the provider's own
    // count says the output limit this call sent is spent, the answer was cut off, and it is judged exactly as
    // a `length` finish is: no visible text (or, in the agent loop, a tool call) is a limit hit; otherwise the
    // text is delivered with finish `length`, flagged truncated. No usage, or no limit sent, keeps the
    // synthetic finish below.
    if (pendingFinish === undefined && outputLimitSpent()) {
      pendingFinish = 'length';
      lengthFinish = true;
      if (assembler.toolCallCount > 0 ? runsToolCalls(state.route) : !hasFinalOutput) {
        outputLimitError = buildLimitError(state, outputTokenLimit, undefined);
      }
    }

    // A stream that ended mid-tag - or mid-thought, when the model was cut off
    // inside its reasoning - leaves text in the splitter. Release it instead of
    // truncating the answer.
    const tail = splitter.flush();
    if (!outputLimitError && (tail.content || tail.reasoning)) {
      if (tail.reasoning) inlineReasoning += tail.reasoning;
      const out = await emit({
        type: 'delta',
        ...(tail.content ? { content: tail.content } : {}),
        ...(tail.reasoning ? { reasoning: tail.reasoning } : {}),
      });
      for (const event of out.events) {
        if (event.type === 'delta' && event.content) emittedContent += event.content;
        yield event;
      }
      if (out.blocked !== undefined) {
        yield* beginBlock(out.blocked);
        return;
      }
    }

    // Arguments that do not parse on their own - empty, or the lone `{` Bedrock's
    // Qwen tool parser emits for a no-argument tool - are completed with the
    // missing fragment, so a strict client (and the agent loop) can parse them. Never on a
    // `length` finish: those arguments are cut off, not blank, and completing them would hide it.
    if (!outputLimitError && !lengthFinish) {
      for (const blank of assembler.blankToolCalls()) {
        assembler.complete(blank.index, blank.completion);
        const out = await emit({ type: 'delta', toolCalls: [{ index: blank.index, arguments: blank.completion }] });
        for (const event of out.events) yield event;
        if (out.blocked !== undefined) {
          yield* beginBlock(out.blocked);
          return;
        }
      }
    }

    // The terminal frame the provider sent.
    if (!outputLimitError && pendingFinish !== undefined) {
      pendingFinish = finishWithToolCalls(driver, pendingFinish, assembler.toolCallCount > 0);
      const out = await emit({ type: 'delta', finishReason: pendingFinish });
      for (const event of out.events) yield event;
      if (out.blocked !== undefined) {
        yield* beginBlock(out.blocked);
        return;
      }
    }

    if (gate) {
      // An upstream that never sends a finish_reason leaves the gate holding its
      // hold-back tail, with no terminal chunk to trigger the final window - this
      // is what releases it. It is also the LAST chance for a window to block, so
      // it can come back blocked exactly like a push.
      const end = await gate.end();
      for (const released of end.emit) {
        if (frameHasContent(released)) releasedGatedText = true;
        const event = restoreNativeExtras(fromGateFrame(released));
        if (event.content) emittedContent += event.content;
        yield event;
      }
      if (end.blocked) {
        yield* beginBlock(end.verdict ?? null);
        return;
      }
    }

    if (outputLimitError) {
      yield {
        type: 'output_limit',
        error: normalizeInferenceError(outputLimitError).error,
        ...(outputLimitError.limit !== undefined ? { limit: outputLimitError.limit } : {}),
        ...(outputLimitError.rawFinishReason ? { rawFinishReason: outputLimitError.rawFinishReason } : {}),
        ...(outputLimitError.hardCap ? { hardCap: true } : {}),
      };
    }

    // Some upstreams never send a terminal finish_reason. Clients that wait for
    // one would hang until the socket closed. A completion that ended in tool
    // calls must say so, or an agent client reads it as a finished answer and
    // never dispatches them.
    const syntheticFinish = !outputLimitError && pendingFinish === undefined
      ? (assembler.toolCallCount > 0 ? 'tool_calls' : 'stop')
      : undefined;
    if (syntheticFinish) yield { type: 'finish', finishReason: syntheticFinish };

    const { usage, estimated: usageEstimated } = finalUsage();

    // `usage` is only allowed on the wire when the caller asked for it with
    // `stream_options.include_usage`, and then only on a dedicated final frame.
    if (!outputLimitError && includeStreamUsage && assembler.usage) {
      yield { type: 'usage', usage, wire: toWireUsage(usage) };
    }

    finishForSettle = pendingFinish ?? syntheticFinish ?? 'stop';
    const assembled = assembler.toResponse(emptyNativeUsage);
    const reasoning = mergeReasoning(assembler.reasoning(), inlineReasoning || undefined);
    const response: ChatCompletionResponse = {
      ...assembled,
      content: emittedContent.length > 0 ? emittedContent : null,
      // The assembler only learns a finish reason from a chunk that carries a raw one.
      ...(lengthFinish ? { finishReason: 'length' as const } : {}),
      // Tool calls cut off by the limit are never handed on: the `output_limit` event above is the answer.
      ...(outputLimitError ? { toolCalls: [] } : {}),
      ...(reasoning ? { reasoning } : {}),
    };
    donePending = true;
    yield {
      type: 'done',
      response,
      usage,
      ...(assembler.usage ? { nativeUsage: assembler.usage } : {}),
      ...(usageEstimated ? { usageEstimated: true } : {}),
      wireFinishReason: finishForSettle,
      outputLimitReached: Boolean(outputLimitError),
      // Visible text the limit cut off: delivered as it is, flagged.
      ...(lengthFinish && !outputLimitError ? { truncated: true } : {}),
    };
    settleSuccess(finishForSettle);
    exitedEarly = false;
  } catch (error: unknown) {
    exitedEarly = false;
    // CHECKED FIRST, and before the cancellation branch below: a guardrail block
    // aborts the upstream itself, so the provider iterator can still throw its way
    // out of `for await`'s `return()` afterwards. Everything that had to be
    // written was written by `beginBlock`.
    if (blockedByGuardrail) return;

    const latencyMs = Date.now() - startedAt;

    // Only the caller's own signal means the caller walked away. That is not a
    // provider failure, and recording it as one blamed us for every user who
    // pressed stop: the error rate rose, alerting fired, and the tokens the
    // provider had already generated (and bills us for) were written as zero.
    if (external?.aborted) {
      settleCancelled();
      yield { type: 'cancelled' };
      return;
    }

    const normalized = normalizeInferenceError(managedSafeError(state, error));
    // The provider bills what it generated before it failed, so a stream that had
    // already produced output (or reported usage) is booked. One that failed
    // before its first chunk generated nothing: no estimate of an input it never
    // billed. A call the provider ended in its own error finish was billed whole.
    const produced = Boolean(
      finishFailure || assembler.usage || assembler.content || assembler.reasoningSummary || assembler.toolCallCount > 0,
    );
    const booking = produced ? partialBooking() : undefined;
    const errorRow = {
      requestId,
      route: state.route,
      status: 'error',
      providerRequest: requestLog({ ...describeRequestContract(wire), ...replicaTrace(model, servingReplica, opened.failed) }),
      providerResponse: sanitizeForLogging({
        error: normalized.error.message,
        ...(finishFailure?.rawFinishReason ? { raw_finish_reason: finishFailure.rawFinishReason } : {}),
        ...(booking?.estimated ? { usage_estimated: true } : {}),
      }),
      errorMessage: normalized.error.message,
      latencyMs,
      finishReason: finishFailure
        ? (finishFailure.rawFinishReason ?? 'error')
        : (assembler.finishReason === 'error' ? undefined : assembler.finishReason),
    } satisfies Omit<Parameters<typeof logModelUsage>[2], 'usage'>;
    if (booking && !settled && !donePending) {
      settled = true;
      settleUsage(state, 'log-stream-error', booking.usage, errorRow, booking.estimated);
    } else {
      // Nothing was produced: the hold goes back (a stream that already settled has no hold left).
      if (!booking && !settled && !donePending) releaseLease(state, 'error');
      usageRow(state, 'log-stream-error', { ...errorRow, usage: {} });
    }
    yield {
      type: 'failed',
      error: normalized.error,
      status: normalized.status,
    };
  } finally {
    // A consumer that stopped reading right after a terminal event still gets its
    // bookkeeping: the block's abort + row, or the success row.
    if (blockedByGuardrail) finalizeBlock();
    else if (donePending) settleSuccess(finishForSettle);
    else if (exitedEarly && !settled) {
      // The consumer walked away without a terminal event or a signal: stop the
      // upstream and book what was generated, as for a cancellation.
      blockCtl.abort();
      settleCancelled();
    }
  }
}
