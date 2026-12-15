/**
 * The purposes the create form offers for an agent. A purpose is only a starting point: its values are written into the
 * new agent's `runtime` and are ordinary Runtime settings from then on. The purpose itself is not stored, so changing
 * this table never changes an agent that exists.
 */

import type { IAgentRuntimeConfig } from '@/lib/database/provider/types.domain';

export const AGENT_PURPOSES = ['assistant', 'quickTask', 'multiStep', 'research', 'longRunning'] as const;
export type AgentPurpose = (typeof AGENT_PURPOSES)[number];

interface PurposeValues {
  /** Also decides how many tools run at once (3, 8 or 10). */
  profile: NonNullable<IAgentRuntimeConfig['profile']>;
  planning: 'off' | 'todo';
  maxToolCalls: number;
  maxContextTokens: number;
  summaryTriggerTokens: number;
}

/** `assistant` has no values: it is an agent with the platform defaults. */
const PURPOSE_VALUES: Record<Exclude<AgentPurpose, 'assistant'>, PurposeValues> = {
  quickTask: { profile: 'fast', planning: 'off', maxToolCalls: 12, maxContextTokens: 32_000, summaryTriggerTokens: 24_000 },
  multiStep: { profile: 'deep', planning: 'todo', maxToolCalls: 40, maxContextTokens: 128_000, summaryTriggerTokens: 96_000 },
  research: { profile: 'research', planning: 'todo', maxToolCalls: 80, maxContextTokens: 200_000, summaryTriggerTokens: 150_000 },
  // A smaller context than `research` on purpose: it is sent again with each of hundreds of steps. The plan and the
  // summary carry the work.
  longRunning: { profile: 'deep', planning: 'todo', maxToolCalls: 300, maxContextTokens: 128_000, summaryTriggerTokens: 96_000 },
};

/** The context an agent gets when none is set (`CONSOLE_AGENT_DEFAULTS.maxContextTokens`; a test keeps them equal). */
export const DEFAULT_CONTEXT_TOKENS = 48_000;

/**
 * Whether the purpose's context is left out for this model. A run fits the context to the model's window, but only when
 * Model Hub knows the window; otherwise a 200K context could be sent to a model that takes 32K.
 */
export function keepsDefaultContext(purpose: AgentPurpose, contextWindow: number | undefined): boolean {
  return purpose !== 'assistant' && !contextWindow && PURPOSE_VALUES[purpose].maxContextTokens > DEFAULT_CONTEXT_TOKENS;
}

/** The `runtime` of a new agent with this purpose, on a model with this context window (`undefined` = not known). */
export function purposeRuntime(purpose: AgentPurpose, contextWindow: number | undefined): IAgentRuntimeConfig | undefined {
  if (purpose === 'assistant') return undefined;
  const values = PURPOSE_VALUES[purpose];
  const context = !keepsDefaultContext(purpose, contextWindow);
  return {
    profile: values.profile,
    planning: { mode: values.planning },
    limits: { maxToolCalls: values.maxToolCalls, ...(context ? { maxContextTokens: values.maxContextTokens } : {}) },
    ...(context ? { summarization: { summaryTriggerTokens: values.summaryTriggerTokens, maxTokens: values.maxContextTokens } } : {}),
  };
}
