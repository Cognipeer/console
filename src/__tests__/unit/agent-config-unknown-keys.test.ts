import { describe, expect, it } from 'vitest';
import { stripLegacyExecutionConfig } from '@/lib/services/agents/agentCallbackConfig';
import { sealAgentConfigSecrets } from '@/lib/services/agents/agentSandboxSecrets';
import { buildAgentManifest } from '@/lib/services/agents/agentManifest';
import type { IAgentConfig } from '@/lib/database';

const stray = {
  modelKey: 'm',
  systemPrompt: 'hi',
  inputs: [{ name: 'a' }],
  routine: { cron: '* * * * *' },
  routines: [],
  execution: { mode: 'x' },
  bogusKey: 1,
} as unknown as IAgentConfig;

describe('unknown top-level agent config keys', () => {
  it('are dropped, known keys survive', () => {
    expect(stripLegacyExecutionConfig(stray)).toEqual({ modelKey: 'm', systemPrompt: 'hi' });
  });

  it('are dropped on every save through sealAgentConfigSecrets', () => {
    expect(Object.keys(sealAgentConfigSecrets(stray, undefined)).sort()).toEqual(['modelKey', 'systemPrompt']);
  });

  it('are never exported', () => {
    const manifest = buildAgentManifest({ key: 'a', name: 'A', description: '', status: 'active' }, stray);
    expect(Object.keys(manifest.spec).sort()).toEqual(['modelKey', 'systemPrompt']);
  });
});

describe('a stored room rotation (`session.rotate`, rooms no longer rotate)', () => {
  const rotating = {
    modelKey: 'm',
    session: { scope: 'workspace', rotate: { mode: 'daily', carrySummary: true }, participants: { mode: 'project_members' } },
  } as unknown as IAgentConfig;

  it('is dropped on save, the other session settings kept', () => {
    expect(stripLegacyExecutionConfig(rotating)).toEqual({ modelKey: 'm', session: { scope: 'workspace', participants: { mode: 'project_members' } } });
    expect((sealAgentConfigSecrets(rotating, undefined) as { session?: Record<string, unknown> }).session).not.toHaveProperty('rotate');
  });

  it('is never exported', () => {
    const manifest = buildAgentManifest({ key: 'a', name: 'A', description: '', status: 'active' }, rotating);
    expect((manifest.spec as { session?: Record<string, unknown> }).session).toEqual({ scope: 'workspace', participants: { mode: 'project_members' } });
  });

  it('leaves a config without one as it is', () => {
    const plain = { modelKey: 'm', session: { scope: 'user' } } as unknown as IAgentConfig;
    expect(stripLegacyExecutionConfig(plain)).toBe(plain);
  });
});
