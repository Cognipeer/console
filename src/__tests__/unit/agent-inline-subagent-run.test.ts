/**
 * One runner for background sub-agents (agentInlineSubagentRun.ts): the config an inline sub-agent's background run
 * runs with (derived from its parent's inline entry and pinned at the delegation), and how it reaches an agent that
 * only some surfaces may run.
 */

import { describe, expect, it } from 'vitest';
import type { IAgentConfig } from '@/lib/database/provider/types.domain';
import {
  InlineSubagentMissingError,
  applyInlineSubagentTarget,
  findInlineSubagent,
  inlineSubagentReachContext,
  inlineSubagentReachOf,
  inlineSubagentRunConfig,
  isInlineSubagentTarget,
  type InlineSubagentTarget,
} from '@/lib/services/agents/agentInlineSubagentRun';
import { assertOwnedAgentReachable } from '@/lib/services/agents/agentSubagents';

const PARENT: IAgentConfig = {
  modelKey: 'gpt-main',
  reasoningEffort: 'low',
  temperature: 0.3,
  maxTokens: 2000,
  systemPrompt: 'You are the lead. {{company}}',
  promptVariables: { company: 'Acme' },
  guardrails: [{ key: 'pii-guard' } as never],
  piiProtection: { enabled: true } as never,
  humanInTheLoop: { enabled: true } as never,
  toolBindings: [{ source: 'mcp', sourceKey: 'crm' } as never],
  knowledgeEngineKey: 'lead-kb',
  backgroundSubagents: { enabled: true },
  reminders: { enabled: true } as never,
  canvas: { enabled: true } as never,
  callback: { url: 'https://hooks.example/x' } as never,
  clientTools: [{ name: 'open_ticket' } as never],
  subagents: [
    {
      kind: 'inline',
      name: 'summarizer',
      title: 'Summarizer',
      header: 'Summarises threads',
      systemPrompt: 'Summarise for {{company}}.',
      toolBindings: [{ source: 'system', sourceKey: 'web_search' } as never],
      knowledgeEngineKey: 'docs-kb',
      limits: { maxToolCalls: 4 },
      outputSchema: { type: 'object', properties: { summary: { type: 'string' } } },
    },
    { kind: 'inline', name: 'bare', header: 'Does small things' },
    { kind: 'inline', name: 'own-model', header: 'Own model', modelKey: 'gpt-small' },
    { kind: 'inline', name: 'off', header: 'Switched off', enabled: false },
    { kind: 'ref', name: 'researcher', header: 'Finds sources', agentKey: 'research-agent' },
  ],
};

describe('inlineSubagentRunConfig', () => {
  it('runs the entry\'s own prompt, tools, knowledge, limits and output on the parent\'s model', () => {
    const config = inlineSubagentRunConfig(PARENT, 'summarizer');
    expect(config).toMatchObject({
      modelKey: 'gpt-main',
      reasoningEffort: 'low',
      temperature: 0.3,
      maxTokens: 2000,
      systemPrompt: 'Summarise for {{company}}.',
      promptVariables: { company: 'Acme' },
      toolBindings: [{ source: 'system', sourceKey: 'web_search' }],
      knowledgeEngineKey: 'docs-kb',
      runtime: { limits: { maxToolCalls: 4 } },
      structuredOutput: { enabled: true, schema: { type: 'object', properties: { summary: { type: 'string' } } } },
    });
  });

  it('keeps the parent\'s safety settings', () => {
    const config = inlineSubagentRunConfig(PARENT, 'summarizer');
    expect(config.guardrails).toEqual(PARENT.guardrails);
    expect(config.piiProtection).toEqual(PARENT.piiProtection);
    expect(config.humanInTheLoop).toEqual(PARENT.humanInTheLoop);
  });

  it('starts no more work and reaches nobody else: no sub-agents, background, reminders, canvas, callback or client tools', () => {
    const config = inlineSubagentRunConfig(PARENT, 'summarizer');
    for (const key of ['subagents', 'subagentPolicy', 'backgroundSubagents', 'reminders', 'canvas', 'cowork', 'callback', 'clientTools', 'memory', 'sandbox', 'skills', 'session', 'busy'] as const) {
      expect(config[key]).toBeUndefined();
    }
    // the parent's own tools and knowledge are not the child's
    expect(config.toolBindings).not.toEqual(PARENT.toolBindings);
    expect(config.knowledgeEngineKey).not.toBe('lead-kb');
  });

  it('a child without instructions runs on its name and header, as the SDK makes of it', () => {
    const config = inlineSubagentRunConfig(PARENT, 'bare');
    expect(config.systemPrompt).toBe('You are bare. Does small things');
    expect(config.toolBindings).toBeUndefined();
    expect(config.knowledgeEngineKey).toBeUndefined();
  });

  it('a child with a model of its own does not take the parent\'s sampling or reasoning settings', () => {
    const config = inlineSubagentRunConfig(PARENT, 'own-model');
    expect(config.modelKey).toBe('gpt-small');
    expect(config.reasoningEffort).toBeUndefined();
    expect(config.temperature).toBeUndefined();
  });

  it('refuses an entry that is not an enabled inline sub-agent of this version', () => {
    expect(() => inlineSubagentRunConfig(PARENT, 'off')).toThrow(InlineSubagentMissingError);
    expect(() => inlineSubagentRunConfig(PARENT, 'researcher')).toThrow(InlineSubagentMissingError);
    expect(() => inlineSubagentRunConfig(PARENT, 'gone')).toThrow(InlineSubagentMissingError);
    expect(() => inlineSubagentRunConfig({ ...PARENT, subagentPolicy: { mode: 'off' } as never }, 'summarizer')).toThrow(InlineSubagentMissingError);
    expect(findInlineSubagent(PARENT, 'summarizer')?.name).toBe('summarizer');
  });
});

const TARGET: InlineSubagentTarget = { name: 'summarizer', agentKey: 'lead', config: inlineSubagentRunConfig(PARENT, 'summarizer') };

describe('applyInlineSubagentTarget', () => {
  it('changes nothing for a run that is not an inline sub-agent\'s', () => {
    expect(applyInlineSubagentTarget(PARENT, undefined)).toBe(PARENT);
  });

  it('runs the config pinned at the delegation, whatever the agent\'s config says now', () => {
    expect(applyInlineSubagentTarget(PARENT, TARGET).systemPrompt).toBe('Summarise for {{company}}.');
    // the draft was edited after the delegation: the entry renamed away, the prompt changed
    const edited: IAgentConfig = { ...PARENT, systemPrompt: 'Changed', subagents: [{ kind: 'inline', name: 'renamed', header: 'x' }] };
    expect(applyInlineSubagentTarget(edited, TARGET)).toBe(TARGET.config);
  });

  it('takes only a well-formed target out of a seal', () => {
    expect(isInlineSubagentTarget(TARGET)).toBe(true);
    expect(isInlineSubagentTarget({ ...TARGET, reach: { source: 'portal', userId: 'u1', portalId: 'p1' } })).toBe(true);
    expect(isInlineSubagentTarget('summarizer')).toBe(false);
    expect(isInlineSubagentTarget({ name: 'summarizer', agentKey: 'lead' })).toBe(false);
    expect(isInlineSubagentTarget({ ...TARGET, agentKey: '' })).toBe(false);
    expect(isInlineSubagentTarget({ ...TARGET, reach: { source: 'api' } })).toBe(false);
  });
});

describe('the reach of an owned agent\'s inline child', () => {
  const FLOW_AGENT = { key: 'lead', owner: { kind: 'flow', flowId: 'flow-1' } } as never;
  const PERSON_AGENT = { key: 'lead', owner: { kind: 'person', userId: 'u1', portalId: 'p1' } } as never;
  const CHILD_CONTEXT = { source: 'subagent' as const, userId: 'u1' };

  it('keeps the surfaces an owned agent may run on, and nothing else', () => {
    expect(inlineSubagentReachOf({ source: 'flow' })).toEqual({ source: 'flow' });
    expect(inlineSubagentReachOf({ source: 'playground', userId: 'u1' })).toEqual({ source: 'playground' });
    expect(inlineSubagentReachOf({ source: 'portal', userId: 'u1', metadata: { portalId: 'p1' } })).toEqual({ source: 'portal', userId: 'u1', portalId: 'p1' });
    expect(inlineSubagentReachOf({ source: 'api', userId: 'u1' })).toBeUndefined();
    expect(inlineSubagentReachOf(undefined)).toBeUndefined();
  });

  it('a flow-owned agent\'s inline child reaches it as its parent\'s turn did', () => {
    expect(() => assertOwnedAgentReachable(FLOW_AGENT, CHILD_CONTEXT)).toThrow('not found');
    const target = { ...TARGET, reach: { source: 'playground' as const } };
    expect(() => assertOwnedAgentReachable(FLOW_AGENT, inlineSubagentReachContext('lead', target, CHILD_CONTEXT))).not.toThrow();
  });

  it('a person\'s own agent\'s inline child reaches it for that person in that portal only', () => {
    const target = { ...TARGET, reach: { source: 'portal' as const, userId: 'u1', portalId: 'p1' } };
    expect(() => assertOwnedAgentReachable(PERSON_AGENT, inlineSubagentReachContext('lead', target, CHILD_CONTEXT))).not.toThrow();
    const otherPerson = { ...TARGET, reach: { source: 'portal' as const, userId: 'u2', portalId: 'p1' } };
    expect(() => assertOwnedAgentReachable(PERSON_AGENT, inlineSubagentReachContext('lead', otherPerson, CHILD_CONTEXT))).toThrow('not found');
  });

  it('gives nothing to a run of another agent, or to a target without a reach', () => {
    const target = { ...TARGET, reach: { source: 'flow' as const } };
    expect(inlineSubagentReachContext('other-agent', target, CHILD_CONTEXT)).toBe(CHILD_CONTEXT);
    expect(inlineSubagentReachContext('lead', TARGET, CHILD_CONTEXT)).toBe(CHILD_CONTEXT);
    expect(inlineSubagentReachContext('lead', undefined, CHILD_CONTEXT)).toBe(CHILD_CONTEXT);
    expect(() => assertOwnedAgentReachable({ key: 'other-agent', owner: { kind: 'flow', flowId: 'f' } } as never, inlineSubagentReachContext('other-agent', target, CHILD_CONTEXT))).toThrow('not found');
  });
});
