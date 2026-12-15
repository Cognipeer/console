/**
 * A connected agent's credentials follow the rules of the people who set them:
 * - naming a provider (`connection.credentialProviderKey`), or moving the endpoint to another origin while one is
 *   named, needs the right to decide where that provider's credentials go (`canUseProviderCredentials`), on create,
 *   update and import alike; it fails closed when no answer is passed and for a value that is not a plain string;
 * - an inline API key stays with its endpoint's origin: an update that moves the endpoint elsewhere drops it, and an
 *   encrypted key is never taken from the request body;
 * - at run time only a plain string names a provider.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const findAgentByKey = vi.fn();
const created = vi.fn();
const updated = vi.fn();
const db = {
  switchToTenant: vi.fn(),
  findAgentByKey,
  findSkillByKey: vi.fn(async () => null),
  findPromptByKey: vi.fn(async () => null),
  findMcpServerByKey: vi.fn(async () => null),
  findToolByKey: vi.fn(async () => null),
  findModelByKey: vi.fn(async () => ({ key: 'gpt' })),
  listConfigGroups: async () => [],
  listConfigItems: async () => [],
  findConfigItemById: async () => null,
  findConfigGroupById: async () => null,
  createAgent: async (data: Record<string, unknown>) => { created(data); return { _id: 'new', ...data }; },
  updateAgent: async (id: string, data: Record<string, unknown>) => { updated(data); return { _id: id, ...data }; },
};
const runWithTenantScope = vi.hoisted(() => vi.fn());
runWithTenantScope.mockImplementation(async (_name: string, fn: (d: typeof db) => unknown) => fn(db));
vi.mock('@/lib/database', () => ({ getDatabase: vi.fn(async () => db), runWithTenantScope }));
vi.mock('@/server/api/plugins/guardrail-bindings', () => ({
  carriedGuardrailFields: () => ({}),
  resolveConfigGuardrailBindings: async () => ({}),
}));
const validateAgentConfig = vi.hoisted(() => vi.fn(async () => ({ errors: [], warnings: [] })));
vi.mock('@/lib/services/agents/agentConfigValidation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/agents/agentConfigValidation')>()),
  validateAgentConfig,
}));

import { encryptObject } from '@/lib/utils/crypto';
import type { IAgent, IAgentConfig } from '@/lib/database';
import { prepareConnectionForStorage } from '@/lib/services/agents/externalAgent';
import { applyAgentManifest } from '@/lib/services/agents/agentManifest';
import {
  ProviderCredentialUseForbiddenError,
  WorkloadGrantUseForbiddenError,
  providerCredentialChange,
  workloadGrantChange,
} from '@/lib/services/agents/connectionCredentialUse';
import {
  connectedConfigForUpdate,
  connectedCredentialRefusal,
  prepareNewAgentConfig,
  type AgentConfigWriteScope,
} from '@/server/api/plugins/agent-config-write';

const external = (connection: Record<string, unknown>): IAgentConfig =>
  ({ kind: 'external', connection: { protocol: 'openai-chat', model: 'm', ...connection } }) as unknown as IAgentConfig;

const storedAgent = (connection: Record<string, unknown>): IAgent =>
  ({ _id: 'a1', key: 'support', config: external(connection) }) as unknown as IAgent;

let canUse: ReturnType<typeof vi.fn>;
const scope = (withAnswer = true): AgentConfigWriteScope => ({
  tenantDbName: 'tdb',
  tenantId: 't',
  projectId: 'p1',
  canNameBucket: async () => ({ allowed: true }),
  canReferenceConfig: async () => true,
  canUseSandbox: async () => true,
  ...(withAnswer ? { canUseProviderCredentials: canUse as never } : {}),
});

beforeEach(() => {
  vi.clearAllMocks();
  canUse = vi.fn().mockResolvedValue(false);
  findAgentByKey.mockResolvedValue(null);
});

describe('which writes decide where a provider credential goes', () => {
  const previous = external({ url: 'https://agents.example.com/v1', credentialProviderKey: 'openai' });

  it('naming a provider on a new connected agent', () => {
    expect(providerCredentialChange(external({ url: 'https://x.example/v1', credentialProviderKey: 'openai' }), undefined))
      .toBe('config.connection.credentialProviderKey');
  });

  it('naming another provider, or moving the endpoint to another origin', () => {
    expect(providerCredentialChange(external({ url: 'https://agents.example.com/v1', credentialProviderKey: 'anthropic' }), previous))
      .toBe('config.connection.credentialProviderKey');
    expect(providerCredentialChange(external({ url: 'https://other.example/v1', credentialProviderKey: 'openai' }), previous))
      .toBe('config.connection.url');
    expect(providerCredentialChange(external({ url: 'https://agents.example.com@other.example/v1', credentialProviderKey: 'openai' }), previous))
      .toBe('config.connection.url');
    expect(providerCredentialChange(external({ url: 'not a url', credentialProviderKey: 'openai' }), previous))
      .toBe('config.connection.url');
  });

  it('a value that is not a plain string always counts as a change', () => {
    expect(providerCredentialChange(external({ url: 'https://agents.example.com/v1', credentialProviderKey: { $ne: '' } }), previous))
      .toBe('config.connection.credentialProviderKey');
  });

  it('re-saving, a path change on the same server, or no provider asks nothing', () => {
    expect(providerCredentialChange(previous, previous)).toBeNull();
    expect(providerCredentialChange(external({ url: 'https://agents.example.com/v2/chat', credentialProviderKey: 'openai' }), previous)).toBeNull();
    expect(providerCredentialChange(external({ url: 'https://other.example/v1' }), previous)).toBeNull();
  });
});

describe('create and update routes', () => {
  it('a new connected agent naming a provider is refused without the right, before validation', async () => {
    const out = await prepareNewAgentConfig(external({ url: 'https://x.example/v1', credentialProviderKey: 'openai' }), scope());
    expect(out).toEqual({ forbidden: expect.objectContaining({ code: 'providers_admin_required', field: 'config.connection.credentialProviderKey' }) });
    expect(validateAgentConfig).not.toHaveBeenCalled();
  });

  it('fails closed when the route passes no answer', async () => {
    const out = await prepareNewAgentConfig(external({ url: 'https://x.example/v1', credentialProviderKey: 'openai' }), scope(false));
    expect(out).toEqual({ forbidden: expect.objectContaining({ code: 'providers_admin_required' }) });
  });

  it('is accepted with the right, and a connected agent without a provider asks nothing', async () => {
    canUse.mockResolvedValue(true);
    const withProvider = await prepareNewAgentConfig(external({ url: 'https://x.example/v1', credentialProviderKey: 'openai' }), scope());
    expect('config' in withProvider).toBe(true);
    canUse.mockClear();
    const inline = await prepareNewAgentConfig(external({ url: 'https://x.example/v1', apiKey: 'sk-own' }), scope());
    expect('config' in inline).toBe(true);
    expect(canUse).not.toHaveBeenCalled();
  });

  it('an update that moves the endpoint of a provider-backed agent is refused without the right', async () => {
    const existing = storedAgent({ url: 'https://agents.example.com/v1', credentialProviderKey: 'openai' });
    const next = connectedConfigForUpdate({ kind: 'external', connection: { protocol: 'openai-chat', model: 'm', url: 'https://other.example/v1', credentialProviderKey: 'openai' } }, existing);
    expect(await connectedCredentialRefusal(next, existing.config, canUse as never, undefined))
      .toEqual(expect.objectContaining({ code: 'providers_admin_required', field: 'config.connection.url' }));
    const same = connectedConfigForUpdate({ kind: 'external', connection: { protocol: 'openai-chat', model: 'other', url: 'https://agents.example.com/v1', credentialProviderKey: 'openai' } }, existing);
    expect(await connectedCredentialRefusal(same, existing.config, canUse as never, undefined)).toBeNull();
  });
});

describe('workload authorization grants (Agents admins only)', () => {
  const AS = 'https://auth.example.org';
  const grantAgent = (url = 'https://agents.example.com/v1', workloadGrant: Record<string, unknown> = { authorizationServer: AS }) =>
    external({ url, authType: 'workload_grant', workloadGrant });
  let canGrant: ReturnType<typeof vi.fn>;
  beforeEach(() => { canGrant = vi.fn().mockResolvedValue(false); });

  it('turning it on, changing its settings or moving its endpoint asks for the right', () => {
    expect(workloadGrantChange(grantAgent(), undefined)).toBe('config.connection.authType');
    expect(workloadGrantChange(grantAgent(), external({ url: 'https://agents.example.com/v1' }))).toBe('config.connection.authType');
    expect(workloadGrantChange(grantAgent('https://other.example/v1'), grantAgent())).toBe('config.connection.url');
    expect(workloadGrantChange(grantAgent(undefined, { authorizationServer: 'https://evil.example.org' }), grantAgent()))
      .toBe('config.connection.workloadGrant');
  });

  it('re-saving it as it is, or turning it off, asks nothing', () => {
    expect(workloadGrantChange(grantAgent(), grantAgent())).toBeNull();
    expect(workloadGrantChange(external({ url: 'https://agents.example.com/v1' }), grantAgent())).toBeNull();
  });

  it('a new connected agent using workload grants is refused without the right, and when the route passes no answer', async () => {
    const without = await prepareNewAgentConfig(grantAgent(), { ...scope(), canUseWorkloadGrant: canGrant as never });
    expect(without).toEqual({ forbidden: expect.objectContaining({ code: 'agents_admin_required', field: 'config.connection.authType' }) });
    const noAnswer = await prepareNewAgentConfig(grantAgent(), scope());
    expect(noAnswer).toEqual({ forbidden: expect.objectContaining({ code: 'agents_admin_required' }) });
    expect(validateAgentConfig).not.toHaveBeenCalled();
  });

  it('is accepted with the right, with the authorization server remembered in the config', async () => {
    canGrant.mockResolvedValue(true);
    const out = await prepareNewAgentConfig(grantAgent(), { ...scope(), canUseWorkloadGrant: canGrant as never });
    expect('config' in out).toBe(true);
    if ('config' in out) expect(out.config.connection?.workloadGrant).toMatchObject({ authorizationServer: AS });
  });

  it('an update is held to the same rule', async () => {
    const existing = storedAgent({ url: 'https://agents.example.com/v1', authType: 'workload_grant', workloadGrant: { authorizationServer: AS } });
    const moved = connectedConfigForUpdate({ kind: 'external', connection: { protocol: 'openai-chat', model: 'm', url: 'https://other.example/v1', authType: 'workload_grant', workloadGrant: { authorizationServer: AS } } }, existing);
    expect(await connectedCredentialRefusal(moved, existing.config, undefined, canGrant as never))
      .toEqual(expect.objectContaining({ code: 'agents_admin_required', field: 'config.connection.url' }));
    canGrant.mockResolvedValue(true);
    expect(await connectedCredentialRefusal(moved, existing.config, undefined, canGrant as never)).toBeNull();
  });

  it('a manifest import is held to it too', async () => {
    const manifest = {
      apiVersion: 'cognipeer.console/v1',
      kind: 'Agent',
      metadata: { key: 'support', name: 'Support', exportedAt: '2026-11-25T00:00:00Z' },
      spec: { kind: 'external', connection: { protocol: 'openai-chat', model: 'm', url: 'https://x.example/v1', authType: 'workload_grant', workloadGrant: { authorizationServer: AS } } },
      dependencies: [],
    } as never;
    await expect(applyAgentManifest('t', 't1', 'p1', 'u1', manifest, { canNameBucket: async () => ({ allowed: true }), canUseWorkloadGrant: canGrant } as never))
      .rejects.toBeInstanceOf(WorkloadGrantUseForbiddenError);
    expect(created).not.toHaveBeenCalled();
  });
});

describe('inline API key', () => {
  const enc = () => encryptObject('sk-stored');

  it('is kept on an update that stays on the same origin', () => {
    const stored = enc();
    const existing = storedAgent({ url: 'https://agents.example.com/v1', apiKeyEnc: stored });
    const next = connectedConfigForUpdate({ kind: 'external', connection: { protocol: 'openai-chat', model: 'm', url: 'https://agents.example.com/v2' } }, existing);
    expect(next.connection?.apiKeyEnc).toBe(stored);
  });

  it('is dropped when the endpoint moves to another origin', () => {
    const existing = storedAgent({ url: 'https://agents.example.com/v1', apiKeyEnc: enc() });
    const next = connectedConfigForUpdate({ kind: 'external', connection: { protocol: 'openai-chat', model: 'm', url: 'https://other.example/v1' } }, existing);
    expect(next.connection?.apiKeyEnc).toBeUndefined();
  });

  it('a new key sent with the move is stored', () => {
    const existing = storedAgent({ url: 'https://agents.example.com/v1', apiKeyEnc: enc() });
    const next = connectedConfigForUpdate({ kind: 'external', connection: { protocol: 'openai-chat', model: 'm', url: 'https://other.example/v1', apiKey: 'sk-new' } }, existing);
    expect(typeof next.connection?.apiKeyEnc).toBe('string');
  });

  it('an encrypted key in the request body is ignored', () => {
    const conn = prepareConnectionForStorage({ protocol: 'openai-chat', model: 'm', url: 'https://x.example/v1', apiKeyEnc: enc() });
    expect(conn.apiKeyEnc).toBeUndefined();
  });
});

describe('manifest import', () => {
  const manifest = (connection: Record<string, unknown>) => ({
    apiVersion: 'cognipeer.console/v1',
    kind: 'Agent',
    metadata: { key: 'support', name: 'Support', exportedAt: '2026-11-25T00:00:00Z' },
    spec: { kind: 'external', connection: { protocol: 'openai-chat', model: 'm', ...connection } },
    dependencies: [],
  }) as never;
  const apply = (m: never, over: Record<string, unknown> = {}) =>
    applyAgentManifest('t', 't1', 'p1', 'u1', m, { canNameBucket: async () => ({ allowed: true }), canUseProviderCredentials: canUse, ...over } as never);

  it('naming a provider is refused without the right, before anything is written', async () => {
    await expect(apply(manifest({ url: 'https://x.example/v1', credentialProviderKey: 'openai' })))
      .rejects.toBeInstanceOf(ProviderCredentialUseForbiddenError);
    expect(created).not.toHaveBeenCalled();
  });

  it('a provider value that is not a string is refused, and fails closed with no answer', async () => {
    await expect(apply(manifest({ url: 'https://x.example/v1', credentialProviderKey: { $ne: '' } })))
      .rejects.toBeInstanceOf(ProviderCredentialUseForbiddenError);
    await expect(apply(manifest({ url: 'https://x.example/v1', credentialProviderKey: 'openai' }), { canUseProviderCredentials: undefined }))
      .rejects.toBeInstanceOf(ProviderCredentialUseForbiddenError);
    expect(created).not.toHaveBeenCalled();
  });

  it('importing over an agent moves its endpoint only with the right', async () => {
    findAgentByKey.mockResolvedValue(storedAgent({ url: 'https://agents.example.com/v1', credentialProviderKey: 'openai' }));
    await expect(apply(manifest({ url: 'https://other.example/v1', credentialProviderKey: 'openai' }), { mode: 'update' }))
      .rejects.toBeInstanceOf(ProviderCredentialUseForbiddenError);
    expect(updated).not.toHaveBeenCalled();
    canUse.mockResolvedValue(true);
    await apply(manifest({ url: 'https://other.example/v1', credentialProviderKey: 'openai' }), { mode: 'update' });
    expect(updated).toHaveBeenCalledTimes(1);
  });

  it('a manifest without a provider imports without asking', async () => {
    await apply(manifest({ url: 'https://x.example/v1' }));
    expect(created).toHaveBeenCalledTimes(1);
    expect(canUse).not.toHaveBeenCalled();
  });
});
