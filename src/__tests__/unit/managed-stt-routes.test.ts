/**
 * Managed speech to text through the operator's routes: one hold before the first upstream call, sized by the estimated
 * length of the audio; the STT runtime built from the route's connection; settled at the length the provider reports
 * (the estimate, flagged, when it reports none); the hold returned on a failure; the next route tried on a capacity
 * fault; a failure reaching the caller as a generic message; translation not sold; the route never shown to the tenant;
 * a caller abort (booked after the provider answered, returned before); realtime and streaming never paid with credits.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleTranscriptionRequest, handleTranscriptionStreamRequest } from '@/lib/services/models/inferenceService';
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
  name: 'Transcribe',
  key: 'managed.transcribe',
  providerKey: 'managed',
  providerDriver: 'virtual',
  category: 'stt' as const,
  modelId: 'transcribe',
  settings: {},
});

const ROUTE_A: ManagedRoute = { id: 'route-a', connectionId: 'conn-a', driver: 'up-a', modelId: 'upstream-a' };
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

/** One STT runtime per connection, so a test can see which route a call went through. */
function wireTranscribers(transcribe: Record<string, ReturnType<typeof vi.fn>>) {
  const built: Array<{ connectionId?: string; modelId: string }> = [];
  (buildModelRuntime as ReturnType<typeof vi.fn>).mockImplementation(
    async (_db: string, _tenant: string, _key: string, _project: string, options?: { managedConnectionId?: string; allowManaged?: boolean }) => ({
      record: { key: 'managed', driver: 'virtual', type: 'model' },
      runtime: {
        createSttRuntime: vi.fn(async (config: { modelId: string }) => {
          if (!options?.allowManaged) throw new Error('managed runtime built without allowManaged');
          built.push({ connectionId: options.managedConnectionId, modelId: config.modelId });
          return { transcribe: transcribe[options.managedConnectionId ?? ''] };
        }),
      },
    }),
  );
  return built;
}

/** 1 MB of compressed audio: estimated at 250 seconds. */
const AUDIO = { data: Buffer.alloc(1_000_000), fileName: 'call.mp3', contentType: 'audio/mpeg' };
const call = (over: Record<string, unknown> = {}) => handleTranscriptionRequest({
  tenantDbName: 'tenant_acme', modelKey: 'managed.transcribe', projectId: 'proj-1', input: { audio: AUDIO }, ...over,
});
const ok = (seconds?: number) => vi.fn().mockResolvedValue({
  text: 'merhaba', language: 'tr-TR', ...(seconds !== undefined ? { duration: seconds, usage: { inputSeconds: seconds } } : {}),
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
    quote: vi.fn((usage: { audioSeconds?: number }) => ({ credits: (usage.audioSeconds ?? 0) / 20, usdPerCredit: 0.006, usd: ((usage.audioSeconds ?? 0) / 20) * 0.006 })),
  };
  (getModelByKey as ReturnType<typeof vi.fn>).mockResolvedValue(speechModel());
});
afterEach(() => resetManagedCreditsHostForTests());

describe('managed speech to text through routes', () => {
  it('holds the estimated length, builds the runtime from the route and settles at the reported length', async () => {
    const reserve = installHost();
    const built = wireTranscribers({ 'conn-a': ok(61) });

    const result = await call();
    await flush();

    expect(reserve).toHaveBeenCalledTimes(1);
    expect(reserveCalls[0]).toMatchObject({
      kind: 'stt', providerKey: 'managed', modelKey: 'managed.transcribe', modelId: 'transcribe', routeId: 'route-a', estimate: { audioSeconds: 250 },
    });
    expect(built).toEqual([{ connectionId: 'conn-a', modelId: 'upstream-a' }]);
    expect(lease.settle).toHaveBeenCalledWith({ audioSeconds: 61 });
    expect(lease.release).not.toHaveBeenCalled();
    expect(result.response).toMatchObject({ text: 'merhaba', duration: 61, usage: { inputSeconds: 61 } });
    // The cost a caller's budget is settled with is the credits' USD.
    expect(result.creditCost).toMatchObject({ totalCost: 61 / 20 * 0.006 });
    const row = (logModelUsage as ReturnType<typeof vi.fn>).mock.calls[0][2] as Record<string, unknown>;
    expect(row).toMatchObject({ route: 'audio.transcriptions', status: 'success', usage: { inputSeconds: 61 }, costOverride: { totalCost: 61 / 20 * 0.006 } });
    // The operator's route and the provider's raw answer never reach the tenant.
    expect(JSON.stringify([result.response, row])).not.toMatch(/upstream-a|conn-a|route-a|up-a/);
  });

  it('settles at the estimate, flagged as one, when the provider reports no length', async () => {
    installHost();
    wireTranscribers({ 'conn-a': ok() });
    await call();
    await flush();
    expect(lease.settle).toHaveBeenCalledWith({ audioSeconds: 250, estimated: true });
  });

  it('moves to the next route on a capacity fault under one hold', async () => {
    const reserve = installHost();
    routes = [ROUTE_A, ROUTE_B];
    const built = wireTranscribers({ 'conn-a': fail(503, 'upstream a down'), 'conn-b': ok(30) });
    await call();
    await flush();
    expect(built.map((b) => b.connectionId)).toEqual(['conn-a', 'conn-b']);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(lease.settle).toHaveBeenCalledWith({ audioSeconds: 30 });
  });

  it('returns the hold and hides the upstream text when every route fails', async () => {
    installHost();
    wireTranscribers({ 'conn-a': fail(401, 'bad key for upstream-a at conn-a') });
    const error = await call().catch((e: unknown) => e);
    await flush();
    expect(error).toMatchObject({ status: 503, message: 'This model is not available right now.' });
    expect(lease.release).toHaveBeenCalledWith('error');
    expect(lease.settle).not.toHaveBeenCalled();
  });

  it('a refused hold surfaces as it is, with nothing dialled', async () => {
    const refusal = new PlanLimitError({ code: 'insufficient_credits', message: 'no credits', kind: 'credits' });
    installHost({ refuse: refusal });
    const transcribe = ok(10);
    const built = wireTranscribers({ 'conn-a': transcribe });
    await expect(call()).rejects.toBe(refusal);
    expect(built).toEqual([]);
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('refuses with nothing reserved when no route is live, and does not sell translation', async () => {
    const reserve = installHost();
    routes = [];
    await expect(call()).rejects.toMatchObject({ status: 503 });
    routes = [ROUTE_A];
    await expect(call({ translate: true })).rejects.toMatchObject({ status: 400 });
    expect(reserve).not.toHaveBeenCalled();
  });

  it('books the audio when the caller stops waiting after the provider has answered, and hands nothing over', async () => {
    installHost();
    const controller = new AbortController();
    const transcribe = vi.fn(async () => {
      controller.abort();
      return { text: 'merhaba', duration: 61, usage: { inputSeconds: 61 } };
    });
    wireTranscribers({ 'conn-a': transcribe });
    await expect(call({ signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    await flush();
    expect(lease.settle).toHaveBeenCalledTimes(1);
    expect(lease.settle).toHaveBeenCalledWith({ audioSeconds: 61 });
    expect(lease.release).not.toHaveBeenCalled();
    expect(logModelUsage).not.toHaveBeenCalled();
  });

  it('returns the hold as cancelled when the caller aborts while the provider is working', async () => {
    installHost();
    const controller = new AbortController();
    const transcribe = vi.fn(({ signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }));
    wireTranscribers({ 'conn-a': transcribe });
    const pending = call({ signal: controller.signal });
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalled());
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await flush();
    expect(lease.release).toHaveBeenCalledWith('cancelled');
    expect(lease.settle).not.toHaveBeenCalled();
  });

  it('a caller that refuses managed models (realtime) gets a refusal with nothing reserved or dialled', async () => {
    const reserve = installHost();
    const transcribe = ok(5);
    const built = wireTranscribers({ 'conn-a': transcribe });
    await expect(call({ refuseManaged: true })).rejects.toMatchObject({ status: 400, code: 'managed_provider_restricted' });
    expect(reserve).not.toHaveBeenCalled();
    expect(built).toEqual([]);
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('streaming transcription never opens a managed record as one (no allowManaged, no hold)', async () => {
    const reserve = installHost();
    const optionsSeen: unknown[] = [];
    (buildModelRuntime as ReturnType<typeof vi.fn>).mockImplementation(
      async (_db: string, _tenant: string, _key: string, _project: string, options?: { allowManaged?: boolean }) => {
        optionsSeen.push(options);
        // As runtimeService: a managed record is refused unless the gateway path asks for it.
        if (!options?.allowManaged) throw Object.assign(new Error('gateway only'), { status: 400, code: 'managed_provider_restricted' });
        throw new Error('streaming opened a managed record');
      },
    );
    await expect(handleTranscriptionStreamRequest({
      tenantDbName: 'tenant_acme', modelKey: 'managed.transcribe', projectId: 'proj-1', options: {} as never,
    })).rejects.toMatchObject({ code: 'managed_provider_restricted' });
    expect(optionsSeen).toHaveLength(1);
    expect(reserve).not.toHaveBeenCalled();
  });

  it('an own (unmanaged) speech model is served as before, with no hold', async () => {
    const reserve = installHost();
    (getModelByKey as ReturnType<typeof vi.fn>).mockResolvedValue({ ...speechModel(), providerKey: 'mine', providerDriver: 'openai' });
    const transcribe = ok(12);
    (buildModelRuntime as ReturnType<typeof vi.fn>).mockResolvedValue({
      record: { key: 'mine', driver: 'openai', type: 'model' },
      runtime: { createSttRuntime: vi.fn(async () => ({ transcribe })) },
    });
    const result = await call();
    expect(reserve).not.toHaveBeenCalled();
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(result.creditCost).toBeUndefined();
    expect(result.response.duration).toBe(12);
  });
});
