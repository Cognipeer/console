/**
 * Managed text to speech through the operator's routes: one hold before the first upstream call, for the characters of
 * the text (the same count books it); the TTS runtime built from the route's connection; the hold returned on a
 * failure; the next route tried on a capacity fault; a failure reaching the caller as a generic message; the route never
 * shown to the tenant; the realtime (streamed) engine refused before anything is reserved or dialled.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleSpeechRequest, handleSpeechStreamRequest } from '@/lib/services/models/inferenceService';
import { PlanLimitError } from '@/lib/limits/errors';
import {
  registerManagedCreditsHost,
  resetManagedCreditsHostForTests,
  type ManagedCallInfo,
  type ManagedCreditLease,
  type ManagedRoute,
} from '@/enterprise/managed-credits';
import { flush } from '../helpers/nativeGateway';

vi.mock('@/lib/services/models/modelService', () => ({ getModelByKey: vi.fn() }));
vi.mock('@/lib/services/models/runtimeService', () => ({ buildModelRuntime: vi.fn() }));
vi.mock('@/lib/services/models/usageLogger', () => ({
  logModelUsage: vi.fn().mockResolvedValue(undefined),
  calculateCost: () => ({ currency: 'USD', inputCost: 0, outputCost: 0, cachedCost: 0, cacheWriteCost: 0, totalCost: 0 }),
  costOfCreditQuote: (quote: { credits: number; usd: number; usdPerCredit: number }) => ({
    currency: 'USD', inputCost: 0, outputCost: 0, cachedCost: 0, cacheWriteCost: 0, totalCost: quote.usd, credits: quote.credits,
  }),
}));

import { getModelByKey } from '@/lib/services/models/modelService';
import { buildModelRuntime } from '@/lib/services/models/runtimeService';
import { logModelUsage } from '@/lib/services/models/usageLogger';
import { resetAllCircuits } from '@/lib/core/resilience';

const speechModel = () => ({
  _id: 'm1',
  tenantId: 'tenant-1',
  projectId: 'proj-1',
  name: 'Speak',
  key: 'managed.speak',
  providerKey: 'managed',
  providerDriver: 'virtual',
  category: 'tts' as const,
  modelId: 'speak',
  settings: {},
});

const ROUTE_A: ManagedRoute = { id: 'route-a', connectionId: 'conn-a', driver: 'up-a', modelId: 'upstream-a', settings: { defaultVoice: 'tr-TR-EmelNeural' } };
const ROUTE_B: ManagedRoute = { id: 'route-b', connectionId: 'conn-b', driver: 'up-b', modelId: 'upstream-b' };

let routes: ManagedRoute[] = [];
let reserveCalls: ManagedCallInfo[] = [];
let lease: ManagedCreditLease & { settle: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn>; quote: ReturnType<typeof vi.fn> };

function installHost(options: { refuse?: Error } = {}) {
  const reserve = vi.fn(async (call: ManagedCallInfo) => {
    reserveCalls.push(call);
    if (options.refuse) throw options.refuse;
    return lease;
  });
  registerManagedCreditsHost({ isManagedProvider: (ref) => ref.key === 'managed', reserve, listRoutes: () => routes });
  return reserve;
}

/** One TTS runtime per connection, so a test can see which route a call went through. */
function wireSynthesizers(synthesize: Record<string, ReturnType<typeof vi.fn>>) {
  const built: Array<{ connectionId?: string; modelId: string; modelSettings?: unknown }> = [];
  (buildModelRuntime as ReturnType<typeof vi.fn>).mockImplementation(
    async (_db: string, _tenant: string, _key: string, _project: string, options?: { managedConnectionId?: string; allowManaged?: boolean }) => ({
      record: { key: 'managed', driver: 'virtual', type: 'model' },
      runtime: {
        createTtsRuntime: vi.fn(async (config: { modelId: string; modelSettings?: unknown }) => {
          if (!options?.allowManaged) throw new Error('managed runtime built without allowManaged');
          built.push({ connectionId: options.managedConnectionId, modelId: config.modelId, modelSettings: config.modelSettings });
          return { synthesize: synthesize[options.managedConnectionId ?? ''] };
        }),
      },
    }),
  );
  return built;
}

const TEXT = 'Merhaba dünya, bu bir deneme.';
const call = (over: Record<string, unknown> = {}) => handleSpeechRequest({
  tenantDbName: 'tenant_acme', modelKey: 'managed.speak', projectId: 'proj-1', input: { text: TEXT }, ...over,
} as never);
const ok = (reportedCharacters?: number) => vi.fn().mockResolvedValue({
  audio: Buffer.from('mp3-bytes'),
  contentType: 'audio/mpeg',
  format: 'mp3',
  ...(reportedCharacters !== undefined ? { usage: { inputCharacters: reportedCharacters } } : {}),
  raw: { secret: 'upstream-a' },
});
const fail = (status: number, message: string) => vi.fn().mockRejectedValue(Object.assign(new Error(message), { status }));

beforeEach(() => {
  vi.clearAllMocks();
  resetAllCircuits();
  routes = [ROUTE_A];
  reserveCalls = [];
  lease = {
    id: 'l1',
    settle: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
    quote: vi.fn((usage: { characters?: number }) => ({ credits: (usage.characters ?? 0) / 100, usdPerCredit: 0.002, usd: ((usage.characters ?? 0) / 100) * 0.002 })),
  };
  (getModelByKey as ReturnType<typeof vi.fn>).mockResolvedValue(speechModel());
});
afterEach(() => resetManagedCreditsHostForTests());

describe('managed text to speech through routes', () => {
  it('holds and settles the same characters, builds the runtime from the route and prices the call at its credits', async () => {
    const reserve = installHost();
    const built = wireSynthesizers({ 'conn-a': ok() });

    const result = await call();
    await flush();

    expect(reserve).toHaveBeenCalledTimes(1);
    expect(reserveCalls[0]).toMatchObject({
      kind: 'tts', providerKey: 'managed', modelKey: 'managed.speak', modelId: 'speak', routeId: 'route-a', estimate: { characters: TEXT.length },
    });
    // The route's settings (the default voice) reach the runtime.
    expect(built).toEqual([{ connectionId: 'conn-a', modelId: 'upstream-a', modelSettings: { defaultVoice: 'tr-TR-EmelNeural' } }]);
    expect(lease.settle).toHaveBeenCalledWith({ characters: TEXT.length });
    expect(lease.release).not.toHaveBeenCalled();
    expect(result.audio.toString()).toBe('mp3-bytes');
    expect(result.creditCost).toMatchObject({ totalCost: (TEXT.length / 100) * 0.002 });
    const row = (logModelUsage as ReturnType<typeof vi.fn>).mock.calls[0][2] as Record<string, unknown>;
    expect(row).toMatchObject({
      route: 'audio.speech', status: 'success', usage: { inputCharacters: TEXT.length }, costOverride: { totalCost: (TEXT.length / 100) * 0.002 },
    });
    // The operator's route and the provider's raw answer never reach the tenant.
    expect(JSON.stringify([result.rawUsage, row])).not.toMatch(/upstream-a|conn-a|route-a|up-a/);
  });

  it('books the text length even when the provider reports another count', async () => {
    installHost();
    wireSynthesizers({ 'conn-a': ok(5) });
    await call();
    await flush();
    expect(lease.settle).toHaveBeenCalledWith({ characters: TEXT.length });
  });

  it('moves to the next route on a capacity fault under one hold', async () => {
    const reserve = installHost();
    routes = [ROUTE_A, ROUTE_B];
    const built = wireSynthesizers({ 'conn-a': fail(503, 'upstream a down'), 'conn-b': ok() });
    await call();
    await flush();
    expect(built.map((b) => b.connectionId)).toEqual(['conn-a', 'conn-b']);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(lease.settle).toHaveBeenCalledWith({ characters: TEXT.length });
  });

  it('returns the hold and hides the upstream text when every route fails', async () => {
    installHost();
    wireSynthesizers({ 'conn-a': fail(401, 'bad key for upstream-a at conn-a') });
    const error = await call().catch((e: unknown) => e);
    await flush();
    expect(error).toMatchObject({ status: 503, message: 'This model is not available right now.' });
    expect(lease.release).toHaveBeenCalledWith('error');
    expect(lease.settle).not.toHaveBeenCalled();
  });

  it('books the characters when the caller leaves after the provider has synthesized the speech', async () => {
    installHost();
    const controller = new AbortController();
    const synthesize = vi.fn((input: { onSynthesized?: () => void; signal?: AbortSignal }) => new Promise((_resolve, reject) => {
      // Answered 200; the audio is still being read when the caller leaves.
      input.onSynthesized?.();
      input.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    }));
    wireSynthesizers({ 'conn-a': synthesize });
    const pending = call({ input: { text: TEXT, signal: controller.signal } });
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalled());
    controller.abort();
    await expect(pending).rejects.toBeTruthy();
    await flush();
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(lease.settle).toHaveBeenCalledWith({ characters: TEXT.length });
    expect(lease.release).not.toHaveBeenCalled();
  });

  it('a failure while the synthesized audio is read is not retried or sent to another route, and books the characters', async () => {
    installHost();
    routes = [ROUTE_A, ROUTE_B];
    const cutOff = vi.fn(async (input: { onSynthesized?: () => void }) => {
      input.onSynthesized?.();
      throw Object.assign(new Error('socket hang up while reading upstream-a audio'), { status: 503 });
    });
    const other = ok();
    wireSynthesizers({ 'conn-a': cutOff, 'conn-b': other });
    const error = await call().catch((e: unknown) => e);
    await flush();
    expect(String((error as Error).message)).not.toContain('upstream-a');
    expect(cutOff).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
    expect(lease.settle).toHaveBeenCalledTimes(1);
    expect(lease.settle).toHaveBeenCalledWith({ characters: TEXT.length });
    expect(lease.release).not.toHaveBeenCalled();
  });

  it('a refused hold surfaces as it is, with nothing dialled', async () => {
    const refusal = new PlanLimitError({ code: 'insufficient_credits', message: 'no credits', kind: 'credits' });
    installHost({ refuse: refusal });
    const synthesize = ok();
    const built = wireSynthesizers({ 'conn-a': synthesize });
    await expect(call()).rejects.toBe(refusal);
    expect(built).toEqual([]);
    expect(synthesize).not.toHaveBeenCalled();
  });

  it('refuses with nothing reserved when no route is live', async () => {
    const reserve = installHost();
    routes = [];
    await expect(call()).rejects.toMatchObject({ status: 503 });
    expect(reserve).not.toHaveBeenCalled();
  });

  it('the streamed (realtime) engine refuses a managed model before reserving or dialling anything', async () => {
    const reserve = installHost();
    const synthesize = ok();
    const built = wireSynthesizers({ 'conn-a': synthesize });
    await expect(handleSpeechStreamRequest({
      tenantDbName: 'tenant_acme', modelKey: 'managed.speak', projectId: 'proj-1', input: { text: TEXT },
    })).rejects.toMatchObject({ status: 400, code: 'managed_provider_restricted', message: 'This model can only be used through the model gateway.' });
    expect(reserve).not.toHaveBeenCalled();
    expect(buildModelRuntime).not.toHaveBeenCalled();
    expect(built).toEqual([]);
    expect(synthesize).not.toHaveBeenCalled();
  });

  it('an own (unmanaged) speech model is served as before, with no hold', async () => {
    const reserve = installHost();
    (getModelByKey as ReturnType<typeof vi.fn>).mockResolvedValue({ ...speechModel(), providerKey: 'mine', providerDriver: 'openai' });
    const synthesize = ok();
    (buildModelRuntime as ReturnType<typeof vi.fn>).mockResolvedValue({
      record: { key: 'mine', driver: 'openai', type: 'model' },
      runtime: { createTtsRuntime: vi.fn(async () => ({ synthesize })) },
    });
    const result = await call();
    expect(reserve).not.toHaveBeenCalled();
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(result.creditCost).toBeUndefined();
    expect(result.audio.toString()).toBe('mp3-bytes');
  });
});
