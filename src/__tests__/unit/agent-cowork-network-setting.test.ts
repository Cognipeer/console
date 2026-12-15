/**
 * The agent's internet setting for its Cowork commands (`config.cowork.network`): what a save accepts
 * (agentConfigValidation.ts) and what a run reads from it (enterprise/cowork.ts `coworkNetworkChoice`: only with the
 * commands group and only when on; Restricted unless another scope is set; a list only with its id).
 */

import { describe, expect, it } from 'vitest';
import { COWORK_RESTRICTED_HOSTS, coworkNetworkChoice } from '@/enterprise/cowork';
import type { IAgentConfig, IAgentCoworkConfig } from '@/lib/database/provider/types.domain';
import { validateAgentConfigShape } from '@/lib/services/agents/agentConfigValidation';

const SHELL = { read: true, write: false, shell: true };

function errorsOf(network: unknown): Array<{ field: string }> {
  const config = { modelKey: 'gpt', cowork: { enabled: true, tools: SHELL, network } } as unknown as IAgentConfig;
  return validateAgentConfigShape(config).errors.filter((issue) => issue.field.startsWith('cowork.network'));
}

describe('saving the setting', () => {
  it('accepts none, off, each scope, and a list with its id', () => {
    expect(errorsOf(undefined)).toEqual([]);
    expect(errorsOf({ enabled: false })).toEqual([]);
    expect(errorsOf({ enabled: true })).toEqual([]);
    expect(errorsOf({ enabled: true, scope: 'restricted' })).toEqual([]);
    expect(errorsOf({ enabled: true, scope: 'all' })).toEqual([]);
    expect(errorsOf({ enabled: true, scope: 'list', listId: 'nl_Ab3-x_9' })).toEqual([]);
    // Off, a list scope may wait for its list.
    expect(errorsOf({ enabled: false, scope: 'list' })).toEqual([]);
  });

  it('refuses what is not a setting: another shape, an unknown key or scope, a list without a usable id', () => {
    expect(errorsOf('all')).toEqual([expect.objectContaining({ field: 'cowork.network' })]);
    expect(errorsOf({ enabled: true, hosts: ['a.example'] })).toEqual([expect.objectContaining({ field: 'cowork.network.hosts' })]);
    expect(errorsOf({ enabled: 'yes' })).toEqual([expect.objectContaining({ field: 'cowork.network.enabled' })]);
    expect(errorsOf({ enabled: true, scope: 'everything' })).toEqual([expect.objectContaining({ field: 'cowork.network.scope' })]);
    expect(errorsOf({ enabled: true, scope: 'list' })).toEqual([expect.objectContaining({ field: 'cowork.network.listId' })]);
    expect(errorsOf({ enabled: true, scope: 'list', listId: '../other' })).toEqual([expect.objectContaining({ field: 'cowork.network.listId' })]);
    expect(errorsOf({ enabled: true, scope: 'list', listId: 'x'.repeat(65) })).toEqual([expect.objectContaining({ field: 'cowork.network.listId' })]);
  });
});

describe('what a run reads from it', () => {
  const choice = (network: IAgentCoworkConfig['network'], tools = SHELL) => coworkNetworkChoice({ enabled: true, tools, network });

  it('nothing unless the agent asks for commands and switched internet on', () => {
    expect(coworkNetworkChoice(undefined)).toBeNull();
    expect(choice(undefined)).toBeNull();
    expect(choice({ enabled: false, scope: 'all' })).toBeNull();
    expect(choice({ enabled: true, scope: 'all' }, { read: true, write: true, shell: false })).toBeNull();
    expect(coworkNetworkChoice({ enabled: false, tools: SHELL, network: { enabled: true, scope: 'all' } })).toBeNull();
  });

  it('Restricted unless another scope is set; a list only with its id', () => {
    expect(choice({ enabled: true })).toEqual({ scope: 'restricted' });
    expect(choice({ enabled: true, scope: 'bogus' as never })).toEqual({ scope: 'restricted' });
    expect(choice({ enabled: true, scope: 'all', listId: 'nl_1' })).toEqual({ scope: 'all' });
    expect(choice({ enabled: true, scope: 'list', listId: 'nl_1' })).toEqual({ scope: 'list', listId: 'nl_1' });
    expect(choice({ enabled: true, scope: 'list' })).toBeNull();
  });

  it('Restricted reaches the Python package index only', () => {
    expect(COWORK_RESTRICTED_HOSTS).toEqual(['pypi.org', 'files.pythonhosted.org']);
    expect(Object.isFrozen(COWORK_RESTRICTED_HOSTS)).toBe(true);
  });
});
