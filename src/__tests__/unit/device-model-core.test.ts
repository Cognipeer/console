/**
 * Personal-device models, community core: identity of the caller (`resolveCallerPerson`, `isPersonId`,
 * `mergeRoutingCaller`), served info on usage rows, the Model Hub guard and the gateway / inference hooks.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const findApiTokenById = vi.fn();
const createModelUsageLog = vi.fn();
const getModelByKey = vi.fn();

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    runWithTenantScope: (_tenant: string, fn: (db: unknown) => unknown) => fn({ findApiTokenById, createModelUsageLog }),
  };
});
vi.mock('@/lib/services/models/modelService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/models/modelService')>();
  return { ...actual, getModelByKey: (...args: unknown[]) => getModelByKey(...args) };
});
vi.mock('@/lib/services/usage/usageRollup', () => ({ bufferUsageIncrement: vi.fn() }));
vi.mock('@/lib/services/entityMetrics/entityMetricsRollup', () => ({ recordEntityMetric: vi.fn() }));

import { runWithRequestContext } from '@/lib/core/requestContext';
import { isPersonId } from '@/lib/iam/consoleIdentity';
import { mergeRoutingCaller, runWithRoutingCaller } from '@/lib/services/models/routingCallerContext';
import { clearCallerPersonCacheForTests, resolveCallerPerson } from '@/lib/services/usage/usageEvents';
import { logModelUsage } from '@/lib/services/models/usageLogger';
import {
  __resetDeviceModelRouterForTests,
  registerDeviceModelRouter,
  runWithServed,
  type DeviceModelRouter,
  type ServedInfo,
} from '@/enterprise/device-models';
import { assertNotDeviceManaged, ManagedByPersonalDevicesError, DeviceModelUnavailableError } from '@/lib/services/models/deviceModelErrors';
import { normalizeInferenceError } from '@/lib/services/models/openaiErrors';
import { executeModelCall } from '@/lib/services/models/gatewayCore';
import { handleEmbeddingRequest } from '@/lib/services/models/inferenceService';

beforeEach(() => {
  vi.clearAllMocks();
  clearCallerPersonCacheForTests();
  __resetDeviceModelRouterForTests();
});

const inCtx = <T>(ctx: Parameters<typeof runWithRequestContext>[0], fn: () => T) => runWithRequestContext(ctx, fn);

describe('isPersonId', () => {
  it('rejects the synthetic actors, including evaluation, redteam and flow runs', () => {
    for (const id of ['system:scheduler', 'agent:helper', 'a2a-public', 'evaluation', 'redteam', 'flow:node-1', '', '   ', undefined, 42]) {
      expect(isPersonId(id)).toBe(false);
    }
    for (const id of ['64f1c0ffee', 'user-1', 'evaluation-lead']) expect(isPersonId(id)).toBe(true);
  });
});

describe('resolveCallerPerson', () => {
  const base = { tenantDbName: 'db', tenantId: 't1' };

  it('a signed-in user is that user', async () => {
    await inCtx({ userId: 'u1', actorType: 'user', tenantId: 't1' }, async () => {
      expect(await resolveCallerPerson(base)).toEqual({ userId: 'u1' });
    });
  });

  it('a delegated call is the person it acts for', async () => {
    await inCtx({ userId: 'person-1', apiTokenId: 'app-token', actorType: 'api_token', via: { kind: 'delegated', issuer: 'idp' } }, async () => {
      expect(await resolveCallerPerson(base)).toEqual({ userId: 'person-1' });
    });
    expect(findApiTokenById).not.toHaveBeenCalled();
  });

  it('a self-service token is its owner; a token minted by another is a service', async () => {
    findApiTokenById.mockResolvedValueOnce({ userId: 'u1', createdBy: 'u1' });
    await inCtx({ userId: 'u1', apiTokenId: 'tok-self', actorType: 'api_token' }, async () => {
      expect(await resolveCallerPerson(base)).toEqual({ userId: 'u1' });
    });
    findApiTokenById.mockResolvedValueOnce({ userId: 'u2', createdBy: 'admin' });
    await inCtx({ userId: 'u2', apiTokenId: 'tok-admin', actorType: 'api_token' }, async () => {
      expect(await resolveCallerPerson(base)).toEqual({ reason: 'service-token' });
    });
  });

  it('caches the token lookup briefly', async () => {
    findApiTokenById.mockResolvedValue({ userId: 'u1', createdBy: 'u1' });
    await inCtx({ userId: 'u1', apiTokenId: 'tok-cached', actorType: 'api_token' }, async () => {
      await resolveCallerPerson(base);
      await resolveCallerPerson(base);
    });
    expect(findApiTokenById).toHaveBeenCalledTimes(1);
  });

  it('a failing token lookup is a service token, not a crash', async () => {
    findApiTokenById.mockRejectedValueOnce(new Error('db down'));
    await inCtx({ userId: 'u1', apiTokenId: 'tok-x', actorType: 'api_token' }, async () => {
      expect(await resolveCallerPerson(base)).toEqual({ reason: 'service-token' });
    });
  });

  it('triggers, evaluation, red team and flows are `trigger`', async () => {
    for (const userId of ['system:trigger:t1', 'system:schedule', 'evaluation', 'redteam', 'flow:n1']) {
      expect(await resolveCallerPerson({ ...base, context: { attribution: { userId } } })).toEqual({ reason: 'trigger' });
    }
    expect(await resolveCallerPerson({ ...base, context: { callerContext: { channel: 'schedule', userId: 'u1' } } })).toEqual({ reason: 'trigger' });
  });

  it('no user at all is `no-user`', async () => {
    expect(await resolveCallerPerson(base)).toEqual({ reason: 'no-user' });
    expect(await resolveCallerPerson()).toEqual({ reason: 'no-user' });
    expect(await resolveCallerPerson({ ...base, context: { attribution: { userId: 'system:cron' } } })).toEqual({ reason: 'no-user' });
  });

  it('explicit attribution wins over the ambient request', async () => {
    await inCtx({ userId: 'ambient', actorType: 'user' }, async () => {
      expect(await resolveCallerPerson({ ...base, context: { attribution: { userId: 'explicit' } } })).toEqual({ userId: 'explicit' });
    });
  });
});

describe('mergeRoutingCaller', () => {
  it('reads the request caller through; ambient routing scope and explicit values win', () => {
    expect(mergeRoutingCaller()).toBeUndefined();
    inCtx({ userId: 'u1', apiTokenId: 'tok', projectId: 'p1' }, () => {
      expect(mergeRoutingCaller()).toEqual({ userId: 'u1', apiTokenId: 'tok', projectId: 'p1' });
      expect(mergeRoutingCaller({ userId: 'explicit' })).toEqual({ userId: 'explicit', apiTokenId: 'tok', projectId: 'p1' });
      runWithRoutingCaller({ channel: 'portal', userId: 'scoped' }, () => {
        expect(mergeRoutingCaller()).toEqual({ userId: 'scoped', apiTokenId: 'tok', projectId: 'p1', channel: 'portal' });
      });
    });
  });
});

describe('served on usage rows', () => {
  const model = { _id: 'm1', key: 'mac-chat', tenantId: 't1', pricing: { currency: 'USD' } } as never;
  const payload = {
    requestId: 'r1',
    route: 'chat.completions',
    status: 'success' as const,
    providerRequest: {},
    providerResponse: {},
    usage: { inputTokens: 1, outputTokens: 1 },
  };
  const written = () => createModelUsageLog.mock.calls[0]?.[0] as Record<string, unknown>;

  it('writes served from the payload, and servedFor on a fallback row', async () => {
    const served: ServedInfo = { route: 'fallback', forModelKey: 'mac-chat', reason: 'offline' };
    await logModelUsage('db', model, { ...payload, served });
    expect(written()).toMatchObject({ served, servedFor: 'mac-chat' });
  });

  it('a device row has served but no servedFor', async () => {
    await logModelUsage('db', model, { ...payload, served: { route: 'device', deviceId: 'd1' } });
    expect(written().served).toEqual({ route: 'device', deviceId: 'd1' });
    expect(written()).not.toHaveProperty('servedFor');
  });

  it('defaults to the ambient served (non-chat calls) and omits both when there is none', async () => {
    await runWithServed({ route: 'device', deviceId: 'd9' }, () => logModelUsage('db', model, payload));
    expect(written().served).toEqual({ route: 'device', deviceId: 'd9' });
    createModelUsageLog.mockClear();
    await logModelUsage('db', model, payload);
    expect(written()).not.toHaveProperty('served');
    expect(written()).not.toHaveProperty('servedFor');
  });
});

describe('Model Hub guard', () => {
  it('refuses device records with 409 managed_by_personal_devices, unless the Personal Devices module is the caller', () => {
    expect(() => assertNotDeviceManaged({ driver: 'device' })).toThrow(ManagedByPersonalDevicesError);
    try {
      assertNotDeviceManaged({ driver: 'device' });
    } catch (error) {
      expect(error).toMatchObject({ status: 409, code: 'managed_by_personal_devices' });
    }
    expect(() => assertNotDeviceManaged({ driver: 'device' }, { managedBy: 'device-models' })).not.toThrow();
    expect(() => assertNotDeviceManaged({ driver: 'openai' })).not.toThrow();
    expect(() => assertNotDeviceManaged(null)).not.toThrow();
  });

  it('names what is managed: a model by default, a provider when the provider service asks', () => {
    expect(() => assertNotDeviceManaged({ driver: 'device' })).toThrow(/This model is managed by Personal Devices/);
    expect(() => assertNotDeviceManaged({ driver: 'device' }, undefined, 'provider')).toThrow(
      /This provider is managed by Personal Devices/,
    );
  });
});

describe('hooks', () => {
  const deviceModel = {
    _id: 'm1', key: 'mac-chat', tenantId: 't1', providerDriver: 'device', category: 'llm', settings: { deviceProfileId: 'p1' },
  };

  function router(overrides: Partial<DeviceModelRouter> = {}) {
    const impl: DeviceModelRouter = {
      handlesModel: (model) => model.providerDriver === 'device',
      answersOnDevice: vi.fn(async () => false),
      completeChat: vi.fn(async () => ({ kind: 'routed' }) as never),
      route: vi.fn(async ({ model, run }) => run(model)) as never,
      ...overrides,
    };
    registerDeviceModelRouter(impl);
    return impl;
  }

  const chat = (context?: Record<string, unknown>) => ({
    tenantDbName: 'db', tenantId: 't1', projectId: 'proj', modelKey: 'mac-chat',
    request: { messages: [{ role: 'user', content: 'hi' }] },
    ...(context ? { context } : {}),
  }) as never;

  it('chat: a device model goes to the router with depth and the gateway entry', async () => {
    getModelByKey.mockResolvedValue(deviceModel);
    const r = router();
    const outcome = await executeModelCall(chat({ routingDepth: 2 }));
    expect(outcome).toEqual({ kind: 'routed' });
    expect(r.completeChat).toHaveBeenCalledWith(expect.objectContaining({ model: deviceModel, depth: 2, execute: executeModelCall }));
  });

  it('chat: a call that carries `served` is a router try and is not handed back', async () => {
    // Not an llm model: the call stops right after the hook, before any provider work.
    getModelByKey.mockResolvedValue({ ...deviceModel, category: 'tts' });
    const r = router();
    await expect(executeModelCall(chat({ served: { route: 'device', deviceId: 'd1' } }))).rejects.toThrow(/not configured for chat/);
    expect(r.completeChat).not.toHaveBeenCalled();
  });

  it('chat: a device model with no router is a clean 400 model_unavailable', async () => {
    getModelByKey.mockResolvedValue(deviceModel);
    const error = await executeModelCall(chat()).catch((e) => e);
    expect(error).toBeInstanceOf(DeviceModelUnavailableError);
    expect(normalizeInferenceError(error)).toMatchObject({ status: 400, error: { code: 'model_unavailable' } });
  });

  it('embedding: routed with the modality; the fallback model is run by the router; ambient served bypasses it', async () => {
    // Not embedding models: whatever runs past the hook stops at the category check, before any provider work.
    const embeddingDevice = { ...deviceModel, key: 'mac-embed', category: 'llm' };
    const fallback = { _id: 'm2', key: 'cloud-embed', tenantId: 't1', providerDriver: 'openai', category: 'llm' };
    getModelByKey.mockImplementation(async (_db: string, key: string) => (key === 'mac-embed' ? embeddingDevice : fallback));
    const r = router({
      route: vi.fn(async ({ run }) => run(fallback as never)) as never,
    });
    // The fallback is served by a provider we do not build here: the call past the hook fails, but the hook was used.
    await handleEmbeddingRequest({ tenantDbName: 'db', modelKey: 'mac-embed', projectId: 'proj', body: { input: 'x' } as never }).catch(() => undefined);
    expect(r.route).toHaveBeenCalledWith(expect.objectContaining({ modality: 'embedding', tenantDbName: 'db', model: embeddingDevice }));
    expect(getModelByKey).toHaveBeenCalledWith('db', 'cloud-embed', 'proj');

    (r.route as ReturnType<typeof vi.fn>).mockClear();
    await runWithServed({ route: 'device', deviceId: 'd1' }, () =>
      handleEmbeddingRequest({ tenantDbName: 'db', modelKey: 'mac-embed', projectId: 'proj', body: { input: 'x' } as never }).catch(() => undefined));
    expect(r.route).not.toHaveBeenCalled();
  });

  it('embedding: a device model with no router is a clean 400 model_unavailable', async () => {
    getModelByKey.mockResolvedValue({ ...deviceModel, category: 'llm' });
    const error = await handleEmbeddingRequest({ tenantDbName: 'db', modelKey: 'mac-chat', projectId: 'proj', body: { input: 'x' } as never }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DeviceModelUnavailableError);
  });
});
