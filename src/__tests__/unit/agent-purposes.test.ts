/**
 * The purposes of the create agent form: what a run gets from the settings each one writes into the new agent.
 */
import { describe, expect, it } from 'vitest';

import { AGENT_PURPOSES, DEFAULT_CONTEXT_TOKENS, purposeRuntime, type AgentPurpose } from '@/components/agents/agentPurposes';
import type { IAgentConfig } from '@/lib/database/provider/types.domain';
import { validateAgentConfigShape } from '@/lib/services/agents/agentConfigValidation';
import { CONSOLE_AGENT_DEFAULTS, resolveAgentRuntimeOptions } from '@/lib/services/agents/agentRuntimeConfig';

/** Profile, tool calls, context, summary trigger, summary budget and planning of a run. */
function run(purpose: AgentPurpose, contextWindow?: number) {
  const options = resolveAgentRuntimeOptions({ modelKey: 'm', runtime: purposeRuntime(purpose, contextWindow) } as IAgentConfig);
  const summary = options.summarization as { maxTokens?: number; summaryTriggerTokens?: number };
  return [
    options.runtimeProfile, options.limits?.maxToolCalls, options.limits?.maxContextTokens,
    summary.summaryTriggerTokens, summary.maxTokens, options.planning?.mode,
  ];
}

describe('agent purposes', () => {
  it.each([
    ['assistant', ['balanced', 12, 48_000, 32_000, 48_000, 'off']],
    ['quickTask', ['fast', 12, 32_000, 24_000, 32_000, 'off']],
    ['multiStep', ['deep', 40, 128_000, 96_000, 128_000, 'todo']],
    ['research', ['research', 80, 200_000, 150_000, 200_000, 'todo']],
    ['longRunning', ['deep', 300, 128_000, 96_000, 128_000, 'todo']],
  ] as const)('%s', (purpose, expected) => {
    expect(run(purpose, 1_000_000)).toEqual(expected);
  });

  it('Assistant writes nothing: the agent is the one the form always made', () => {
    expect(purposeRuntime('assistant', 1_000_000)).toBeUndefined();
  });

  it('a model whose window is not known keeps the default context; a smaller context is still used', () => {
    expect(run('research')).toEqual(['research', 80, 48_000, 32_000, 48_000, 'todo']);
    expect(run('quickTask')).toEqual(['fast', 12, 32_000, 24_000, 32_000, 'off']);
    expect(DEFAULT_CONTEXT_TOKENS).toBe(CONSOLE_AGENT_DEFAULTS.maxContextTokens);
  });

  it('every purpose is a config the server accepts', () => {
    for (const purpose of AGENT_PURPOSES) {
      const config = { kind: 'native', modelKey: 'm', runtime: purposeRuntime(purpose, 1_000_000) } as IAgentConfig;
      expect(validateAgentConfigShape(config).errors, purpose).toEqual([]);
    }
  });
});
