/**
 * A provider record may leave a runtime setting unset that the module which published it can still answer: a model
 * provider an older publish created without `serverType`. `buildModelRuntime` asks the registered resolver (none in the
 * community edition) and builds the runtime with what it derives UNDER the stored settings: an explicit value always
 * wins, a failing resolver never fails the call, and a managed connection is built from the route as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  loaded: null as null | Record<string, unknown>,
  created: [] as Array<{ driver: string; settings: Record<string, unknown> }>,
}));

vi.mock('@/lib/services/availability/serviceAvailability', () => ({ assertServiceEnabled: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/services/providers/providerService', () => ({
  assertProviderEnabled: vi.fn(),
  loadProviderRuntimeData: vi.fn(async () => h.loaded),
}));
vi.mock('@/lib/providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/providers')>();
  return {
    ...actual,
    providerRegistry: {
      createRuntime: vi.fn(async (driver: string, context: { settings: Record<string, unknown> }) => {
        h.created.push({ driver, settings: context.settings });
        return { driver };
      }),
    },
  };
});

import { buildModelRuntime } from '@/lib/services/models/runtimeService';
import { withDerivedProviderSettings } from '@/lib/services/providers/derivedProviderSettings';
import {
  __resetProviderSettingsResolverForTests,
  registerProviderSettingsResolver,
} from '@/enterprise/provider-settings';

const derive = (serverType: string) => ({ settings: { serverType }, source: 'device-center' });
/** A pool whose members need different requests: no server type, the types found. */
const conflict = (serverTypes: string[]) => ({ settings: {}, source: 'device-center', conflicts: { serverType: serverTypes } });

let seq = 0;
function provider(settings: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  seq += 1;
  const record = {
    key: `pool-provider-${seq}`, type: 'model', driver: 'openai-compatible', status: 'active',
    settings, metadata: { source: 'gpu-fleet', poolKey: `pool-${seq}` },
  };
  h.loaded = { record, credentials: { apiKey: 'k' }, ...extra };
  return record;
}
const lastSettings = () => h.created[h.created.length - 1]?.settings;

beforeEach(() => {
  h.created = [];
});
afterEach(() => {
  __resetProviderSettingsResolverForTests();
});

describe('provider settings seam in buildModelRuntime', () => {
  it('without a resolver (community edition) the stored settings are used as they are', async () => {
    provider({ baseUrl: 'http://pool/v1' });
    await buildModelRuntime('tenant_db', 't1', 'k', 'p1');
    expect(lastSettings()).toEqual({ baseUrl: 'http://pool/v1' });
  });

  it('a derived setting fills what the record leaves unset', async () => {
    const resolver = vi.fn(async () => derive('mlx'));
    registerProviderSettingsResolver(resolver);
    const record = provider({ baseUrl: 'http://pool/v1' });
    await buildModelRuntime('tenant_db', 't1', record.key, 'p1');
    expect(lastSettings()).toEqual({ baseUrl: 'http://pool/v1', serverType: 'mlx' });
    expect(resolver).toHaveBeenCalledWith({ tenantDbName: 'tenant_db', tenantId: 't1', record });
  });

  it('an explicit stored value wins over the derived one', async () => {
    registerProviderSettingsResolver(async () => derive('mlx'));
    provider({ baseUrl: 'http://pool/v1', serverType: 'vllm' });
    await buildModelRuntime('tenant_db', 't1', 'k', 'p1');
    expect(lastSettings()).toEqual({ baseUrl: 'http://pool/v1', serverType: 'vllm' });
  });

  it('a value stored as null or empty (Mongo keeps undefined as null) is unset: the derived one fills it', async () => {
    registerProviderSettingsResolver(async () => derive('mlx'));
    for (const empty of [null, '']) {
      provider({ baseUrl: 'http://pool/v1', serverType: empty });
      await buildModelRuntime('tenant_db', 't1', 'k', 'p1');
      expect(lastSettings()).toEqual({ baseUrl: 'http://pool/v1', serverType: 'mlx' });
    }
  });

  it('a resolver that fails leaves the stored settings; the call goes on', async () => {
    registerProviderSettingsResolver(async () => { throw new Error('db down'); });
    provider({ baseUrl: 'http://pool/v1' });
    await expect(buildModelRuntime('tenant_db', 't1', 'k', 'p1')).resolves.toBeDefined();
    expect(lastSettings()).toEqual({ baseUrl: 'http://pool/v1' });
  });

  it('a managed connection is built from the route alone: the resolver is not asked', async () => {
    const resolver = vi.fn(async () => derive('mlx'));
    registerProviderSettingsResolver(resolver);
    provider({}, { managedConnection: { id: 'c1', driver: 'openai-compatible', settings: { baseUrl: 'http://route/v1' } } });
    await buildModelRuntime('tenant_db', 't1', 'k', 'p1', { allowManaged: true });
    expect(lastSettings()).toEqual({ baseUrl: 'http://route/v1' });
    expect(resolver).not.toHaveBeenCalled();
  });

  it('a changed derived value builds a new runtime instead of reusing the pooled one', async () => {
    let type = 'mlx';
    registerProviderSettingsResolver(async () => derive(type));
    const record = provider({ baseUrl: 'http://pool/v1' });
    await buildModelRuntime('tenant_db', 't1', record.key, 'p1');
    type = 'vllm';
    await buildModelRuntime('tenant_db', 't1', record.key, 'p1');
    expect(h.created.map((c) => c.settings.serverType)).toEqual(['mlx', 'vllm']);
  });

  it('a setting reported as a conflict is not derived: the stored settings decide the call', async () => {
    registerProviderSettingsResolver(async () => conflict(['vllm', 'ollama']));
    provider({ baseUrl: 'http://pool/v1' });
    await buildModelRuntime('tenant_db', 't1', 'k', 'p1');
    expect(lastSettings()).toEqual({ baseUrl: 'http://pool/v1' });
  });
});

/** The Model Hub's provider list reads the same seam through the same helper, so the form says what a call does. */
describe('provider settings seam in the provider list', () => {
  const row = (key: string, settings: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    key, driver: 'openai-compatible', settings, metadata: { source: 'gpu-fleet', poolKey: key }, ...extra,
  });

  it('without a resolver (community edition) the rows come back as they are', async () => {
    const rows = [row('a', {})];
    expect(await withDerivedProviderSettings('tenant_db', 't1', rows)).toEqual(rows);
  });

  it('a row gets derivedSettings for what it leaves unset; settings stay as stored; a stored value wins', async () => {
    registerProviderSettingsResolver(async () => derive('mlx'));
    const [unset, stored] = await withDerivedProviderSettings('tenant_db', 't1', [
      row('a', { baseUrl: 'http://a/v1' }),
      row('b', { baseUrl: 'http://b/v1', serverType: 'vllm' }),
    ]);
    expect(unset).toEqual({ ...row('a', { baseUrl: 'http://a/v1' }), derivedSettings: derive('mlx') });
    expect(stored).not.toHaveProperty('derivedSettings');
  });

  it('a platform provider is not asked; a failing resolver leaves the list as it is', async () => {
    const resolver = vi.fn(async () => derive('mlx'));
    registerProviderSettingsResolver(resolver);
    const [platform] = await withDerivedProviderSettings('tenant_db', 't1', [row('p', {}, { platform: true })]);
    expect(platform).not.toHaveProperty('derivedSettings');
    expect(resolver).not.toHaveBeenCalled();

    registerProviderSettingsResolver(async () => { throw new Error('db down'); });
    await expect(withDerivedProviderSettings('tenant_db', 't1', [row('a', {})])).resolves.toEqual([row('a', {})]);
  });

  it('a conflict on a setting the row leaves unset is listed although nothing is derived; a stored value drops it', async () => {
    registerProviderSettingsResolver(async () => conflict(['vllm', 'ollama']));
    const [unset, stored] = await withDerivedProviderSettings('tenant_db', 't1', [
      row('a', { baseUrl: 'http://a/v1' }),
      row('b', { baseUrl: 'http://b/v1', serverType: 'vllm' }),
    ]);
    expect(unset.derivedSettings).toEqual(conflict(['vllm', 'ollama']));
    expect(stored).not.toHaveProperty('derivedSettings');
  });
});
