/**
 * The chat model of an agent: ONE agent-sdk `BaseChatModel` whose every call is a
 * call into the gateway core (`executeModelCall`), in process, in agent-sdk
 * native terms.
 *
 * Why: everything an operator configured on a model in Model Hub - guardrails
 * (input, output, stream), semantic cache, replica pool, Dynamic LLM routing,
 * unsupported-parameter rules and request defaults, the reasoning default and its
 * hide switch, usage and cost logging - must apply whoever calls the model. An
 * agent used to build its own provider client and skip all of it. Main model,
 * additional models, sub-agents, titles, the model check and Dynamic LLM models
 * all come through here.
 *
 * What the agent adds on top of a plain call:
 *  - **Attribution.** The usage row carries the agent's route (`agent.chat`,
 *    `agent.subagent`, `agent.title`, ...), its key and session, and the user. The
 *    core writes ONE row per model call; the agent side writes none.
 *  - **Spend.** `onUsageSettled` is the one place a request's realized cost
 *    arrives (a Dynamic LLM child's own price included): the tenant's spend limit
 *    is debited there and the run's token tally (quota) grows there.
 *  - **Abort.** The agent loop's signal ends the upstream request; the core logs the
 *    call `cancelled`.
 *  - **Reasoning.** The agent's own pick is the in-process override (above the
 *    Model Hub default); an API request's value is the lowest rung. A side pass
 *    that names its purpose (a summary, a reflection) brings a pick of its own,
 *    which wins for that call. Reasoning blocks and their signatures stay inside
 *    the loop (the next request replays them); the Model Hub "return reasoning"
 *    switch removes only the TEXT.
 *  - **One input verdict per turn.** The model object lives for one run; its turn key
 *    makes the core evaluate the latest user message once, not at every step of the
 *    tool loop.
 *  - **Guardrail blocks** surface as `AgentGuardrailBlockedError`, which every agent
 *    endpoint already answers as a 400 `guardrail_block`.
 */

import crypto from 'crypto';
import type {
  BaseChatModel,
  BaseProvider,
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
} from '@cognipeer/agent-sdk';
import type { IModel, IPiiProtectionConfig } from '@/lib/database';
import type { NativeReasoning } from '@/lib/providers/domains/model';
import { normalizeNativeReasoning } from '@/lib/providers/contracts/nativeClients';
import { executeModelCall } from '@/lib/services/models/gatewayCore';
import { GuardrailBlockError } from '@/lib/services/models/gatewayGuardrails';
import { CONTEXT_WINDOW_EXCEEDED_REASON, OutputTokenLimitError } from '@/lib/services/models/openaiErrors';
import { modelMaxOutputTokens } from '@/lib/services/models/outputLimits';
import { getDynamicRoutingConfig } from '@/lib/services/models/dynamicRouting';
import { nativeRequestToWire } from '@/lib/services/models/openaiAdapter';
import type { GatewayCallContext, GatewayChatRequest, ModelCallInput, ModelCallOutcome, ModelCallReport } from '@/lib/services/models/gatewayTypes';
import type { TokenUsage as GatewayUsage, UsageCostResult } from '@/lib/services/models/usageLogger';
import { isSyntheticActor } from './syntheticActor';
import { addRunUsage } from './runUsage';
import {
  contextWindowNotice,
  outputLimitNotice,
  outputLimitRetrySeparator,
  type OutputLimitReport,
  type OutputLimitTap,
} from './outputLimitNotice';

export { normalizeNativeReasoning };

/** The normalized reasoning value (`unset = send nothing`). */
export type NativeAgentReasoning = NativeReasoning;

type AnyRecord = Record<string, unknown>;

/** The router module, loaded once on first use (a lazy import keeps it out of the agent's static graph). */
let routingModule: Promise<typeof import('@/lib/services/models/gatewayRouting')> | undefined;
const loadRouting = () => (routingModule ??= import('@/lib/services/models/gatewayRouting'));

export function isDynamicModel(model: IModel | undefined): boolean {
  return Boolean(model && getDynamicRoutingConfig(model));
}

/** Marks a chat model that goes through the gateway (tests and callers can tell). */
export const GATEWAY_MODEL_MARK = '__gatewayModel';

export interface GatewayChatModelInput {
  tenantDbName: string;
  tenantId: string;
  projectId: string;
  model: IModel;
  /** Per-call settings in gateway names (`temperature`, `top_p`, `max_tokens`). */
  overrides?: Record<string, unknown>;
  /** What the AGENT selected for this model. Wins over everything else; unset falls through. */
  reasoning?: NativeAgentReasoning;
  /**
   * What the API request asked for. Lowest rung: agent selection > Model Hub
   * default > this > nothing sent (agentReasoning.ts has the full rule).
   */
  requestReasoning?: NativeAgentReasoning;
  /** false: the agent hides its reasoning, so the provider is not asked for thought text. */
  showReasoning?: boolean;
  /**
   * Called with each piece of thought text as the provider streams it, for a caller
   * that renders reasoning live. Only fires while reasoning is visible; never fails a request.
   */
  onReasoning?: (text: string) => void;
  /** The usage row's `route`: tells an agent call apart from a gateway call. */
  route?: string;
  agentKey?: string;
  /** The Session / API conversation this call belongs to. */
  sessionId?: string;
  userId?: string;
  /**
   * The agent's reversible PII protection. Its tokens are scoped to the session
   * (else the agent), so the history re-sent on every call gets the same tokens.
   */
  piiProtection?: IPiiProtectionConfig | null;
  /** What the call is for when it is not the agent answering (`title`, `model-check`). */
  purpose?: string;
  /**
   * Called once per model request with what it cost: the one place every request
   * of an agent passes through, so this is where the tenant's spend limit is
   * debited (agentSpendLimits.ts). Never allowed to fail a request.
   */
  onCost?: (cost: { currency: string; totalCost: number }) => void;
  /** A Dynamic LLM call reports the concrete model it was routed to. */
  onRouted?: (modelKey: string) => void;
  /**
   * Told which concrete model answers each call of the agent's own loop (not a side pass that names its purpose): the
   * person's device or its fallback for a personal-device model. Never allowed to fail a request.
   */
  onModelCall?: (call: ModelCallReport) => void;
  /** The run's `limits.maxTotalOutputTokens`: a raised-limit retry never plans past what is left of it. */
  maxTotalOutputTokens?: number;
  /**
   * Told how each call ends at its output limit (a notice instead of an answer, or an
   * answer cut off), for the turn's outcome. Absent = the turn only gets the text.
   */
  outputLimitTap?: OutputLimitTap;
}

/**
 * The limit to retry with after a model hit `limit` (the limit that call ran with)
 * without answering: double, capped by the model's maximum output (what the record
 * declares, else the built-in table) and by what is left of the run's output-token
 * budget. Where nothing was configured (`limit` is undefined: the provider's own
 * default applied) `observed`, the output tokens the failed attempt burned
 * (reasoning included), stands in for it: that is where the model was stopped. With
 * neither, the model's maximum is the one thing left to try. `undefined` when no
 * larger limit is available.
 */
export function raisedOutputLimit(
  limit: number | undefined,
  model: IModel,
  budgetLeft?: number,
  observed?: number,
): number | undefined {
  const max = modelMaxOutputTokens(model);
  const sent = limit && limit > 0 ? limit : undefined;
  const floor = sent ?? (observed && observed > 0 ? observed : undefined);
  let next = floor !== undefined ? floor * 2 : max;
  if (next === undefined) return undefined;
  if (max) next = Math.min(next, max);
  if (budgetLeft !== undefined) next = Math.min(next, budgetLeft);
  return next > (floor ?? 0) ? Math.floor(next) : undefined;
}

/** A provider's 400 about the output limit it was sent (a raised value the model does not accept). */
function rejectsOutputLimit(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { status, statusCode, param, message } = error as { status?: unknown; statusCode?: unknown; param?: unknown; message?: unknown };
  const code = status ?? statusCode;
  if (code !== undefined && code !== 400) return false;
  if (typeof param === 'string' && /^max_(completion_|output_)?tokens$/.test(param)) return true;
  return typeof message === 'string'
    && /max_(completion_|output_)?tokens|max(imum)? (output|completion) tokens|output (token|length)/i.test(message);
}

/** What a call says it is for, when it says (the SDK names its side passes, e.g. a summary); an older SDK sends nothing. */
function requestPurpose(request: ChatCompletionRequest): string | undefined {
  const purpose = (request as unknown as { purpose?: unknown }).purpose;
  return typeof purpose === 'string' && purpose.trim() ? purpose.trim() : undefined;
}

/** What one attempt of a call learns about the Dynamic LLM it ran through (per attempt: concurrent calls never share it). */
interface RouteNotes {
  /** Run on this child and decide nothing: the retry of an attempt that ran there. */
  pin?: string;
  /** The child the attempt ran on, once the router chose it (also when the attempt then failed). */
  routed?: string;
}

/** The SDK provider family whose capabilities (structured output, strict tools) fit the model's driver. */
function providerFamily(model: IModel): 'openai' | 'azure' | 'anthropic' | 'bedrock' | 'vertex' | 'openai-compatible' {
  switch (model.providerDriver) {
    case 'openai':
    case 'azure':
    case 'anthropic':
    case 'bedrock':
    case 'vertex':
      return model.providerDriver;
    default:
      return 'openai-compatible';
  }
}

/** agent-sdk's own usage shape (what the SDK ledger, its budgets and message usage are built from). */
type SdkUsage = ChatCompletionResponse['usage'];

/**
 * What the attempts of a streamed call that hit the output limit leave behind. `usage`: what they
 * burned (it rides on the retry's final chunk, or on the limit notice). `streamed`: pieces of an
 * attempt already reached the SDK, which must drop them. `reasoned`: some of those pieces were
 * thinking text, which a live view has shown and cannot take back.
 */
interface CarriedAttempts {
  usage?: SdkUsage;
  streamed?: boolean;
  reasoned?: boolean;
}

/**
 * What the agent-sdk is handed as a call's usage: the CORE's canonical gateway usage
 * (`inputTokens` = the whole prompt, cache read + write included; `outputTokens` = the
 * whole completion, reasoning included; cache / reasoning counts are subsets;
 * `totalTokens` = input + output), already converted by `toGatewayUsage` with the
 * driver that SERVED the call (a Dynamic LLM hands back its child's usage). It is never
 * re-folded here: the provider's own (native) numbers differ in basis per driver.
 */
function sdkUsage(usage: GatewayUsage): SdkUsage {
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: usage.totalTokens || input + output,
    cachedInputTokens: usage.cachedInputTokens ?? 0,
    cachedWriteTokens: usage.cachedWriteTokens ?? 0,
    cachedOutputTokens: 0,
    reasoningTokens: usage.reasoningTokens ?? 0,
  };
}

/** Field-wise sum of two SDK usages; absent when both are. */
function addSdkUsage(a: SdkUsage | undefined, b: SdkUsage | undefined): SdkUsage | undefined {
  if (!a || !b) return a ?? b;
  return {
    inputTokens: (a.inputTokens ?? 0) + (b.inputTokens ?? 0),
    outputTokens: (a.outputTokens ?? 0) + (b.outputTokens ?? 0),
    totalTokens: (a.totalTokens ?? 0) + (b.totalTokens ?? 0),
    cachedInputTokens: (a.cachedInputTokens ?? 0) + (b.cachedInputTokens ?? 0),
    cachedWriteTokens: (a.cachedWriteTokens ?? 0) + (b.cachedWriteTokens ?? 0),
    cachedOutputTokens: (a.cachedOutputTokens ?? 0) + (b.cachedOutputTokens ?? 0),
    reasoningTokens: (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0),
  };
}

/** The OpenAI-shaped reasoning an API request carried (the lowest rung of the precedence). */
function reasoningWire(reasoning: NativeReasoning | ChatCompletionRequest['reasoning']): AnyRecord {
  if (!reasoning) return {};
  const out: AnyRecord = {};
  if (reasoning.effort) out.effort = reasoning.effort;
  if (reasoning.budgetTokens) out.budget_tokens = reasoning.budgetTokens;
  if (typeof reasoning.includeThoughts === 'boolean') out.include_thoughts = reasoning.includeThoughts;
  return Object.keys(out).length > 0 ? { reasoning: out } : {};
}

function withoutReasoningText<T extends { reasoning?: { summary?: string; blocks?: unknown } }>(value: T): T {
  const reasoning = value.reasoning;
  if (!reasoning || reasoning.summary === undefined) return value;
  const { summary: _summary, ...rest } = reasoning;
  void _summary;
  const next = { ...value } as T;
  if (Object.keys(rest).length > 0) next.reasoning = rest;
  else delete next.reasoning;
  return next;
}

/** The core's guardrail block, as the agent endpoints already know a block. */
async function asAgentBlock(error: unknown, hook?: 'output.stream.delta'): Promise<unknown> {
  if (!(error instanceof GuardrailBlockError)) return error;
  const { AgentGuardrailBlockedError } = await import('./agentService');
  return new AgentGuardrailBlockedError(error.message, {
    guardrailKey: error.guardrailKey,
    reason: error.message,
    ...(hook ? { hook } : {}),
  });
}

/** A provider (agent-sdk shape) whose HTTP call is the gateway core. */
function createGatewayProvider(input: GatewayChatModelInput): BaseProvider {
  const { model } = input;
  // One model object serves one run: its turn key lets the core judge the user's
  // message once however many steps the tool loop takes.
  const turnKey = crypto.randomUUID();
  const overrides = input.overrides ?? {};
  const piiProtection = input.piiProtection?.policyKey
    ? {
      policyKey: input.piiProtection.policyKey,
      scope: input.sessionId ? `session:${input.sessionId}` : `agent:${input.projectId}:${input.agentKey ?? model.key}`,
    }
    : undefined;
  // A synthetic actor (the system, an agent, a public A2A caller) is no user row: nothing to attribute to.
  const actorId = input.userId && !isSyntheticActor(input.userId) ? input.userId : undefined;
  const agentPick = normalizeNativeReasoning(input.reasoning);
  const requestPick = normalizeNativeReasoning(input.requestReasoning);

  const settle = (cost: UsageCostResult, usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }) => {
    // A call that produced no usage settles nothing; a cost with no usage attached
    // (a Dynamic LLM's decider) is settled as it is.
    if (usage) {
      spentOutputTokens += usage.outputTokens ?? 0;
      if (!usage.inputTokens && !usage.outputTokens) return;
      addRunUsage(usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0));
    }
    if (!input.onCost || !(cost.totalCost > 0 || usage)) return;
    try {
      input.onCost(cost);
    } catch {
      /* spend settlement never fails a model call */
    }
  };

  // Output tokens this run's calls have spent (for the budget check of a retry).
  let spentOutputTokens = 0;

  const callInput = async (
    request: ChatCompletionRequest,
    stream: boolean,
    limitOverride?: number,
    notes?: RouteNotes,
  ): Promise<ModelCallInput> => {
    const native: GatewayChatRequest = {
      messages: request.messages,
      ...(request.tools?.length ? { tools: request.tools } : {}),
      ...(request.toolChoice !== undefined ? { toolChoice: request.toolChoice } : {}),
      ...(request.responseFormat ? { responseFormat: request.responseFormat } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.topP !== undefined ? { topP: request.topP } : {}),
      ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
      ...(request.stop ? { stop: request.stop } : {}),
      ...(request.presencePenalty !== undefined ? { presencePenalty: request.presencePenalty } : {}),
      ...(request.frequencyPenalty !== undefined ? { frequencyPenalty: request.frequencyPenalty } : {}),
      ...(request.seed !== undefined ? { seed: request.seed } : {}),
      ...(request.parallelToolCalls !== undefined ? { parallelToolCalls: request.parallelToolCalls } : {}),
    };
    // The agent's configured sampling first, the call's own on top. The reasoning an
    // API request carried sits on the wire (lowest rung); the agent's pick does not:
    // it rides beside it as the in-process override, which a caller can never claim.
    const wire: AnyRecord = {
      ...overrides,
      ...nativeRequestToWire(native, { streamUsage: true }),
      ...reasoningWire(requestPick ?? request.reasoning),
    };
    if (limitOverride !== undefined) {
      // The raised limit wins over every spelling the request carried (the core reads
      // max_completion_tokens before max_tokens), so both say the same number.
      wire.max_tokens = limitOverride;
      wire.max_completion_tokens = limitOverride;
    }
    // A call that names its purpose is a side pass of the SDK (a summary, a reflection): what it asks
    // for is its own, so the reasoning it carries beats the agent's pick for that call. A main-loop
    // call carries the loop's preset instead of anyone's choice and stays below the agent's pick.
    const callPurpose = requestPurpose(request);
    const callPick = callPurpose ? normalizeNativeReasoning(request.reasoning) : undefined;
    const reasoningPick = callPick ?? agentPick;
    // The call's own purpose over what the agent built the model for (a title, a model check); the route stays.
    const purpose = callPurpose ?? input.purpose;
    const context: GatewayCallContext = {
      route: input.route ?? 'agent.chat',
      signal: request.signal,
      ...(actorId ? { attribution: { userId: actorId } } : {}),
      // Who is asking comes from the run's own routing scope; the agent adds its key.
      ...(input.agentKey ? { callerContext: { agentKey: input.agentKey } } : {}),
      ...(reasoningPick ? { reasoningOverride: reasoningPick } : {}),
      ...(input.showReasoning === false ? { showReasoning: false } : {}),
      requestTags: {
        ...(input.agentKey ? { agentKey: input.agentKey } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(purpose ? { purpose } : {}),
      },
      logFailures: true,
      guardrailTurnKey: turnKey,
      onUsageSettled: settle,
      // (a side pass - a summary, a reflection - is not what answered the person)
      ...(input.onModelCall && !callPurpose && !input.purpose ? { onModelCall: input.onModelCall } : {}),
      ...(piiProtection ? { piiProtection } : {}),
    };
    // A Dynamic LLM decides once per call: the retry of an attempt runs on the child that attempt ran
    // on (no second decision), and every attempt says which child it ran on, a failed one included.
    let routed = context;
    if (notes && isDynamicModel(model)) {
      const sink = notes;
      const { withRouterHandoff } = await loadRouting();
      routed = withRouterHandoff(context, {
        ...(sink.pin ? { pin: sink.pin } : {}),
        onChild: (modelKey) => { sink.routed = modelKey; },
      });
    }
    return {
      tenantDbName: input.tenantDbName,
      tenantId: input.tenantId,
      projectId: input.projectId,
      modelKey: model.key,
      request: native,
      wire,
      stream,
      context: routed,
    };
  };

  const noteRoute = (outcome: ModelCallOutcome, notes: RouteNotes) => {
    const routed = outcome.routing?.chosenModelKey;
    if (!routed) return;
    notes.routed = routed;
    input.onRouted?.(routed);
  };

  const provider = {
    providerName: providerFamily(model),
    defaultModel: model.key,
    // Every number this provider reports is already inclusive (see `sdkUsage`). agent-sdk
    // >= 0.21 reads this to skip its own fold; 0.20 ignores it.
    usageBasis: {},

    async complete(request: ChatCompletionRequest): Promise<ChatCompletionResponse> {
      input.outputLimitTap?.clear();
      // What the attempts that hit the output limit burned: the provider bills them, so
      // the SDK ledger (budgets, cost) must see them next to the answer the retry gives.
      const carried: { usage?: SdkUsage } = {};
      const carry = (error: OutputTokenLimitError) => {
        if (error.usage) carried.usage = addSdkUsage(carried.usage, sdkUsage(error.usage));
      };
      // The child a Dynamic LLM ran the first attempt on: the retry runs there too.
      const first: RouteNotes = {};
      try {
        return await completeOnce(request, undefined, first);
      } catch (error) {
        if (!(error instanceof OutputTokenLimitError)) throw error;
        carry(error);
        const raised = await nextLimit(error, first, carried.usage);
        if (raised === undefined) return limitResponse(error, error.limit, carried.usage);
        try {
          const retried = await completeOnce(request, raised, { pin: first.routed });
          const usage = addSdkUsage(carried.usage, retried.usage);
          return usage ? { ...retried, usage } : retried;
        } catch (retryError) {
          if (retryError instanceof OutputTokenLimitError) {
            carry(retryError);
            return limitResponse(retryError, retryError.limit ?? raised, carried.usage);
          }
          // The model refuses the raised limit: the first attempt's ending stands.
          if (rejectsOutputLimit(retryError)) return limitResponse(error, error.limit, carried.usage);
          throw retryError;
        }
      }
    },

    async *completeStream(request: ChatCompletionRequest): AsyncGenerator<ChatCompletionChunk, void, unknown> {
      input.outputLimitTap?.clear();
      // The usage of the attempts that hit the output limit (their `done` chunk is not
      // forwarded): it rides on the retry's final chunk, or on the limit notice.
      const carried: CarriedAttempts = {};
      // The child a Dynamic LLM ran the first attempt on: the retry runs there too.
      const first: RouteNotes = {};
      try {
        yield* streamOnce(request, undefined, carried, first);
        return;
      } catch (error) {
        if (!(error instanceof OutputTokenLimitError)) throw error;
        const raised = await nextLimit(error, first, carried.usage);
        let ending = error;
        let endingLimit = error.limit;
        if (raised !== undefined) {
          // The failed attempt's text, tool-call pieces and thinking are an abandoned answer.
          yield resetChunk();
          const showedThinking = carried.reasoned;
          carried.streamed = false;
          carried.reasoned = false;
          // A live view still shows that attempt's thinking (a stream cannot take it back):
          // tell it where the retry's begins.
          if (showedThinking) {
            yield retrySeparatorChunk();
            carried.streamed = true;
          }
          try {
            yield* streamOnce(request, raised, carried, { pin: first.routed });
            return;
          } catch (retryError) {
            if (retryError instanceof OutputTokenLimitError) {
              ending = retryError;
              endingLimit = retryError.limit ?? raised;
            } else if (!rejectsOutputLimit(retryError)) {
              throw retryError;
            }
          }
        }
        if (carried.streamed) yield resetChunk();
        yield limitChunk(ending, endingLimit, carried.usage);
      }
    },
  };

  /** The record of the child a Dynamic LLM routed to, whose output ceiling is the one that applies; `null` when it cannot be read. */
  const routedModel = async (modelKey: string): Promise<IModel | null> => {
    try {
      const { getModelByKey } = await import('@/lib/services/models/modelService');
      return await getModelByKey(input.tenantDbName, modelKey, input.projectId);
    } catch {
      return null;
    }
  };

  /**
   * The limit to retry a call with after `error` (the failed attempt `notes` describes; `burned`: what the
   * attempts so far used), or `undefined` when no retry should be made.
   */
  const nextLimit = async (error: OutputTokenLimitError, notes: RouteNotes, burned?: SdkUsage): Promise<number | undefined> => {
    // A full context window is not cured by a larger output limit.
    if (error.rawFinishReason === CONTEXT_WINDOW_EXCEEDED_REASON) return undefined;
    // A hard ceiling (a managed provider's credit cap) clamps a raised retry to the same number: the retry would be
    // charged again for the same cut-off answer.
    if (error.hardCap) return undefined;
    const budgetLeft = input.maxTotalOutputTokens !== undefined
      ? Math.max(0, input.maxTotalOutputTokens - spentOutputTokens)
      : undefined;
    // A Dynamic LLM has no ceiling of its own: the child that ran has one, and the retry runs on that
    // child. A child that cannot be read leaves the ceiling unknown, so nothing is raised blind.
    const capped = notes.routed && isDynamicModel(model) ? await routedModel(notes.routed) : model;
    if (!capped) return undefined;
    // Nothing configured (the error names no limit): the failed attempt's own output tokens say where it stopped.
    return raisedOutputLimit(error.limit, capped, budgetLeft, error.usage?.outputTokens ?? burned?.outputTokens);
  };

  const emptyUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0, cachedWriteTokens: 0, cachedOutputTokens: 0, reasoningTokens: 0 };

  /** What the turn says and reports for a call that ended at a limit (`burned`: what the failed attempts used). */
  const limitEnding = (error: OutputTokenLimitError, limit?: number): { text: string; report: OutputLimitReport } => {
    const contextWindow = error.rawFinishReason === CONTEXT_WINDOW_EXCEEDED_REASON;
    const report: OutputLimitReport = { kind: 'notice', ...(limit ? { limit } : {}), ...(contextWindow ? { contextWindow: true } : {}) };
    input.outputLimitTap?.record(report);
    return { text: contextWindow ? contextWindowNotice() : outputLimitNotice(limit), report };
  };

  /**
   * The graceful end of a turn whose model cannot fit an answer in its output limit. It finishes
   * `length`, not `stop`: the text is the console's notice, no answer of the model's, and a reader
   * of the finish reason (a summarizer) must be able to tell. With no tool call the SDK's loop ends
   * the turn on `length` as it does on `stop`; the turn's outcome and the stored message are
   * flagged through the tap (`limitEnding`), never from the text or the finish reason.
   */
  const limitResponse = (error: OutputTokenLimitError, limit?: number, burned?: SdkUsage): ChatCompletionResponse => ({
    id: `limit_${crypto.randomUUID()}`,
    model: model.modelId,
    content: limitEnding(error, limit).text,
    toolCalls: [],
    usage: burned ?? emptyUsage,
    finishReason: 'length',
    raw: null,
  });

  const limitChunk = (error: OutputTokenLimitError, limit?: number, burned?: SdkUsage): ChatCompletionChunk => ({
    id: `limit_${crypto.randomUUID()}`,
    model: model.modelId,
    delta: { content: limitEnding(error, limit).text },
    ...(burned ? { usage: burned } : {}),
    finishReason: 'length',
  });

  /**
   * One thinking delta that says "the thinking above belonged to an attempt that ran out of output
   * tokens; the retry's follows": the live protocol has no event that takes shown thinking back, so
   * the separator is part of the thinking stream (and of the message's assembled thinking text).
   */
  const retrySeparatorChunk = (): ChatCompletionChunk => {
    const separator = outputLimitRetrySeparator();
    if (input.onReasoning) {
      try { input.onReasoning(separator); } catch { /* a display callback must not fail the run */ }
    }
    return {
      id: `retry_${crypto.randomUUID()}`,
      model: model.modelId,
      delta: { reasoning: { summary: separator } },
    };
  };

  /**
   * "Forget what this call streamed so far": agent-sdk >= 0.21 clears its accumulated
   * content, tool calls and reasoning on it (the thinking blocks of an abandoned attempt
   * must not be replayed with the next answer); older SDKs ignore the field.
   */
  const resetChunk = (): ChatCompletionChunk => ({
    id: `reset_${crypto.randomUUID()}`,
    model: model.modelId,
    delta: {},
    reset: true,
  } as unknown as ChatCompletionChunk);

  const completeOnce = async (
    request: ChatCompletionRequest,
    limitOverride?: number,
    notes: RouteNotes = {},
  ): Promise<ChatCompletionResponse> => {
    {
      let outcome: ModelCallOutcome;
      try {
        outcome = await executeModelCall(await callInput(request, false, limitOverride, notes));
      } catch (error) {
        throw await asAgentBlock(error);
      }
      noteRoute(outcome, notes);
      const response = outcome.result?.response;
      if (!response) throw new Error('The gateway returned no answer');
      const named = response.toolCalls?.some((call) => !call.id)
        ? { ...response, toolCalls: response.toolCalls.map((call, index) => (call.id ? call : { ...call, id: `call_${index}_${crypto.randomUUID()}` })) }
        : response;
      // The core's canonical usage, not the provider's native one (the response's own is
      // only the fallback when the outcome carries none).
      const own = outcome.usage ? sdkUsage(outcome.usage) : named.usage;
      // A Dynamic LLM primary that hit its output limit before the fallback answered: billed, so counted.
      const usage = outcome.burnedUsage ? addSdkUsage(own, sdkUsage(outcome.burnedUsage)) : own;
      const counted = usage ? { ...named, usage } : named;
      // An answer cut off at the limit: the text is the model's own, the turn is partial.
      if (outcome.truncated) input.outputLimitTap?.record({ kind: 'truncated', ...(limitOverride ? { limit: limitOverride } : {}) });
      return outcome.includeReasoning === false ? withoutReasoningText(counted) : counted;
    }
  };

  async function* streamOnce(
    request: ChatCompletionRequest,
    limitOverride?: number,
    carried?: CarriedAttempts,
    notes: RouteNotes = {},
  ): AsyncGenerator<ChatCompletionChunk, void, unknown> {
    {
      let outcome: ModelCallOutcome;
      try {
        outcome = await executeModelCall(await callInput(request, true, limitOverride, notes));
      } catch (error) {
        throw await asAgentBlock(error);
      }
      noteRoute(outcome, notes);
      const events = outcome.stream;
      if (!events) throw new Error('The gateway returned no stream');

      const showReasoning = outcome.includeReasoning !== false;
      const id = outcome.wireCompletion?.id ?? outcome.requestId;
      const modelName = model.modelId;
      // A tool-call fragment names its call by index; the SDK joins fragments by id.
      const idByIndex = new Map<number, { id: string; name?: string }>();
      let lastCall: { id: string; name?: string } | undefined;
      let limit: OutputTokenLimitError | undefined;

      let finished = false;
      try {
      for (;;) {
        const next = await events.next();
        if (next.done) break;
        const event = next.value;

        if (event.type === 'delta') {
          const toolCalls = event.toolCalls?.map((call) => {
            const known = (call.index !== undefined ? idByIndex.get(call.index) : undefined) ?? (call.id ? undefined : lastCall);
            // Some OpenAI-compatible upstreams send no tool-call id; the SDK joins
            // fragments by id, so mint one per index and reuse it for every fragment.
            const index = call.index ?? 0;
            let callId = call.id || known?.id;
            if (!callId) {
              callId = `call_${index}_${crypto.randomUUID()}`;
            }
            const callName = call.name ?? known?.name;
            lastCall = { id: callId, name: callName };
            idByIndex.set(index, lastCall);
            return { ...call, id: callId, ...(callName ? { name: callName } : {}) };
          });
          const blocks = event.reasoningPayload?.blocks;
          const summary = showReasoning ? event.reasoning : undefined;
          if (carried) {
            carried.streamed = true;
            // Thinking text a live view now shows (and cannot take back if this attempt is abandoned).
            if (summary) carried.reasoned = true;
          }
          if (summary && input.onReasoning) {
            try { input.onReasoning(summary); } catch { /* a display callback must not fail the run */ }
          }
          yield {
            id,
            model: modelName,
            delta: {
              ...(event.content ? { content: event.content } : {}),
              ...(toolCalls?.length ? { toolCalls } : {}),
              ...(summary || blocks?.length
                ? { reasoning: { ...(blocks?.length ? { blocks } : {}), ...(summary ? { summary } : {}) } }
                : {}),
            },
            ...(event.providerFields ? { providerFields: event.providerFields } : {}),
          };
          continue;
        }

        if (event.type === 'done') {
          // The whole set of provider reasoning blocks, once: the SDK keeps the last
          // blocks it saw, and the signed set is what the next request replays.
          const blocks = event.response.reasoning?.blocks;
          // The core's canonical usage, only when the stream had one (the provider's, or an
          // estimate the core flagged); a stream with none reports none.
          const own = event.nativeUsage || event.usageEstimated
            ? sdkUsage(event.usage)
            : undefined;
          if (event.outputLimitReached && carried) {
            // An attempt that hit the output limit: its chunk (finish reason, reasoning
            // blocks) belongs to an abandoned answer. Only its usage lives on.
            carried.usage = addSdkUsage(carried.usage, own);
            continue;
          }
          const usage = addSdkUsage(carried?.usage, own);
          // An answer cut off at the limit: the text is the model's own, the turn is partial.
          if (event.truncated) input.outputLimitTap?.record({ kind: 'truncated', ...(limitOverride ? { limit: limitOverride } : {}) });
          yield {
            id,
            model: modelName,
            delta: blocks?.length ? { reasoning: { blocks } } : {},
            ...(event.response.providerFields ? { providerFields: event.response.providerFields } : {}),
            ...(usage ? { usage } : {}),
            finishReason: event.response.finishReason,
            ...(event.response.rawFinishReason ? { rawFinishReason: event.response.rawFinishReason } : {}),
          };
          continue;
        }

        if (event.type === 'blocked') {
          // The core aborts the upstream only after this consumer lets it go on.
          const blocked = new GuardrailBlockError(event.message, event.guardrailKey ?? '', 'block');
          await events.next().catch(() => undefined);
          throw await asAgentBlock(blocked, 'output.stream.delta');
        }

        if (event.type === 'failed') {
          const failure = Object.assign(new Error(event.error.message), {
            status: event.status,
            type: event.error.type,
            code: event.error.code ?? undefined,
            param: event.error.param ?? undefined,
          });
          throw failure;
        }

        if (event.type === 'output_limit') {
          // The limit the call ran with and the provider's own stop reason ride on the event.
          limit = Object.assign(
            new OutputTokenLimitError(event.limit, {
              ...(event.rawFinishReason ? { rawFinishReason: event.rawFinishReason } : {}),
              ...(event.hardCap ? { hardCap: true } : {}),
            }),
            { message: event.error.message },
          );
          continue;
        }

        if (event.type === 'cancelled') return;
        // 'start', 'finish' and 'usage' say nothing the chunks above do not.
      }

      finished = true;
      if (limit) throw limit;
      } finally {
        // Stopped reading early (a consumer error or break): close the core so it
        // aborts the upstream and books the partial usage.
        if (!finished) await events.return?.(undefined).catch(() => undefined);
      }
    }
  }

  return provider as unknown as BaseProvider;
}

/** The agent-sdk chat model of an agent run: every call is a gateway call. */
export async function buildGatewayChatModel(input: GatewayChatModelInput): Promise<BaseChatModel> {
  const { fromNativeProvider } = await import('@cognipeer/agent-sdk');
  const chatModel = fromNativeProvider(createGatewayProvider(input), { model: input.model.key });
  return markGateway(chatModel);
}

function markGateway(model: BaseChatModel): BaseChatModel {
  const marked = model as BaseChatModel & Record<string, unknown>;
  marked[GATEWAY_MODEL_MARK] = true;
  const bindTools = model.bindTools?.bind(model);
  if (bindTools) marked.bindTools = (tools, options) => markGateway(bindTools(tools, options));
  return marked;
}
