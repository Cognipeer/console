/**
 * Per-model request rules: the console's thin adapter over the agent-sdk rule table.
 *
 * What a model reasons with, which efforts it takes, whether sampling parameters
 * and `max_tokens` pass, the GPT "tools + reasoning" limit, how reasoning is
 * turned off - all of it lives in the SDK's rule table and nowhere else. The SDK
 * applies the rules (and maps/learns at request time); this module only maps a
 * console driver to an SDK provider and derives what the places that decide BEFORE
 * a request exists need: the pickers, the Model Hub form, the "detected
 * unsupported parameters" list. It imports the client-safe `model-rules` subpath
 * (no Node built-ins), so it is safe in client components.
 */

import {
  MODEL_RULES,
  SERVER_TYPES,
  describeServingReasoning,
  effortBudget,
  modelIdCandidates,
  normalizeServerType,
  resolveModelRule,
  resolveReasoningProfile,
  type ModelRule,
  type ReasoningEffort,
  type ReasoningProfile,
  type ResolvedModelRule,
  type ServerType,
} from '@cognipeer/agent-sdk/model-rules';

export type ModelRuleView = ModelRule;
export type ResolvedRuleView = ResolvedModelRule;
export { modelIdCandidates };
/** What answers an OpenAI-compatible provider's base URL (its `settings.serverType`): the SDK's list, unset = generic. */
export { SERVER_TYPES, normalizeServerType, type ReasoningProfile, type ServerType };

/** none < minimal < low < medium < high < xhigh < max. */
export const EFFORT_LADDER: readonly ReasoningEffort[] = MODEL_RULES.effortLadder;
/** Thinking-token budget per effort for budget-style engines. */
export const EFFORT_BUDGETS: Readonly<Record<Exclude<ReasoningEffort, 'none'>, number>> = MODEL_RULES.budgets;
export const GEMINI_EFFORT_BUDGETS: Readonly<Record<Exclude<ReasoningEffort, 'none'>, number>> = MODEL_RULES.geminiBudgets;
export { effortBudget };

/** Console driver -> the SDK provider name its client is built with. Unlisted drivers have no reasoning control. */
const SDK_PROVIDER_BY_DRIVER: Readonly<Record<string, string>> = {
  openai: 'openai',
  azure: 'azure',
  'openai-compatible': 'openai-compatible',
  together: 'together',
  anthropic: 'anthropic',
  bedrock: 'bedrock',
  vertex: 'vertex',
};

export function sdkProviderForDriver(driver: string | undefined): string | undefined {
  return driver ? SDK_PROVIDER_BY_DRIVER[driver] : undefined;
}

/** The rule of a model behind a console driver, or undefined for a driver without reasoning/parameter rules. */
export function resolveRuleForDriver(driver: string | undefined, modelId: string | undefined, scope?: string): ResolvedRuleView | undefined {
  const provider = sdkProviderForDriver(driver);
  if (!provider) return undefined;
  return resolveModelRule({ provider, model: modelId, scope });
}

/**
 * The efforts a picker offers for a rule: exactly what the rule takes, plus Off
 * when the rule has a way to turn reasoning off. A permissive default rule lists
 * the whole ladder (the SDK maps at request time).
 */
export function effortsOfRule(rule: ModelRuleView): ReasoningEffort[] {
  if (rule.reasoning.style === 'none') return [];
  if (rule.reasoning.style === 'toggle') return ['none', 'medium'];
  const set = new Set<ReasoningEffort>(rule.reasoning.efforts);
  if (rule.reasoning.off) set.add('none');
  return EFFORT_LADDER.filter((effort) => set.has(effort));
}

/** The wire names a model refuses outright, derived from its rule (sampling group, token param, learned drops). */
export function unsupportedParamsOfRule(rule: ModelRuleView): string[] {
  const out: string[] = [];
  if (rule.sampling.temperature !== 'any' && rule.sampling.temperature !== 'thinking-requires-1') out.push('temperature');
  if (!rule.sampling.topP) out.push('top_p');
  if (!rule.sampling.penalties) out.push('presence_penalty', 'frequency_penalty');
  if (!rule.sampling.logprobs) out.push('logprobs', 'top_logprobs', 'logit_bias');
  if (rule.maxTokensParam === 'max_completion_tokens') out.push('max_tokens');
  for (const name of rule.dropParams ?? []) out.push(name);
  return [...new Set(out)];
}

/* ── Open-weight reasoning profiles and the server that serves them ─────── */

/** Drivers whose wire is OpenAI Chat Completions: the only place open-weight families are served from. */
const OPENAI_WIRE_DRIVERS: ReadonlySet<string> = new Set(['openai', 'openai-compatible', 'azure', 'together']);

/**
 * The SDK's reasoning profile of an open-weight model (hybrid Qwen3 = toggle, Qwen3 Instruct / Coder = none, QwQ /
 * DeepSeek-R1 / Qwen3 Thinking = always, gpt-oss = effort) behind a console driver, or undefined. Only OpenAI-wire
 * drivers: Bedrock's Qwen / DeepSeek carry their own envelope and rules.
 */
export function modelReasoningProfile(driver: string | undefined, modelId: string | undefined): ReasoningProfile | undefined {
  if (!driver || !OPENAI_WIRE_DRIVERS.has(driver)) return undefined;
  return resolveReasoningProfile(modelId);
}

/**
 * What the Model Hub says about a model's reasoning setting on its provider, from the SDK's own description of the
 * wire (`describeServingReasoning`): `fixed` (the model always or never thinks: nothing to switch), `server` (an
 * OpenAI-compatible provider whose server type is not known to read this model's switch: pick the server type) or
 * `ok`. Only an OpenAI-compatible provider has a server type to pick; another OpenAI-wire driver is `ok` unless fixed.
 */
export function servingReasoningNotice(input: {
  driver: string | undefined;
  modelId: string | undefined;
  serverType: unknown;
  /**
   * The server types behind the provider when they are several and none is stored (a provider list's
   * `derivedSettings.conflicts.serverType`): `conflict` when they need different requests for this model.
   */
  servedBy?: readonly unknown[];
}): 'ok' | 'server' | 'fixed' | 'conflict' {
  if (!modelReasoningProfile(input.driver, input.modelId)) return 'ok';
  const compatible = input.driver === 'openai-compatible';
  if (compatible && input.servedBy && servingTypeForServers(input.modelId, input.servedBy).conflict) return 'conflict';
  const info = describeServingReasoning(compatible ? input.serverType : undefined, input.modelId);
  if (info.effective === 'no') return 'fixed';
  return compatible && info.effective === 'unknown' ? 'server' : 'ok';
}

/**
 * The one server type to call a model with when several kinds of server answer the same address (one is picked after
 * the request is built, e.g. a pool): one that sends the model the same reasoning request each of them needs, per
 * the SDK's `describeServingReasoning`. A server on which the model has no switch at all does not count. `generic` when
 * the generic request is that request (nothing server-specific is applied); otherwise the first fitting type in the
 * SDK's order (vLLM + MLX for a hybrid Qwen3: both read `chat_template_kwargs`). `conflict` lists the types, in the
 * SDK's order, when they need different requests: no one request reaches them all.
 */
export function servingTypeForServers(
  modelId: string | undefined,
  serverTypes: readonly unknown[],
): { serverType: ServerType; conflict?: ServerType[] } {
  const normalized = new Set(serverTypes.map((type) => normalizeServerType(type)));
  const distinct = SERVER_TYPES.filter((type) => normalized.has(type));
  if (distinct.length <= 1) return { serverType: distinct[0] ?? 'generic' };
  const wireOf = (type: ServerType) => describeServingReasoning(type, modelId).wire;
  const wires = new Set(
    distinct.filter((type) => describeServingReasoning(type, modelId).effective !== 'no').map(wireOf),
  );
  if (wires.size > 1) return { serverType: 'generic', conflict: distinct };
  const [wire] = [...wires];
  if (wire === undefined || wireOf('generic') === wire) return { serverType: 'generic' };
  return { serverType: distinct.find((type) => wireOf(type) === wire) ?? 'generic' };
}
