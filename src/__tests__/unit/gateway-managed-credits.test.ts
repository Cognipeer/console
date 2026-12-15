/**
 * Managed-provider credits in the gateway core and the embeddings handler: one reservation per attempt,
 * the real usage booked once, the hold returned on every failure, the output cap applied, and an exact
 * no-op when no host is registered.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeModelCall, handleEmbeddingRequest } from '@/lib/services/models/inferenceService';
import { normalizeInferenceError, OutputTokenLimitError } from '@/lib/services/models/openaiErrors';
import type { ModelStreamEvent } from '@/lib/services/models/gatewayTypes';
import { PlanLimitError } from '@/lib/limits/errors';
import {
  registerManagedCreditsHost,
  resetManagedCreditsHostForTests,
  type ManagedCallInfo,
  type ManagedCreditLease,
  type ManagedRoute,
  type ManagedRouteQuery,
} from '@/enterprise/managed-credits';
import { flush } from '../helpers/nativeGateway';

vi.mock('@/lib/services/models/modelService', () => ({ getModelByKey: vi.fn() }));
vi.mock('@/lib/services/models/runtimeService', () => ({ buildModelRuntime: vi.fn() }));
vi.mock('@/lib/services/models/semanticCacheService', () => ({
  buildCacheVariantKey: vi.fn().mockReturnValue('variant-key'),
  isSemanticCacheEnabled: vi.fn().mockReturnValue(false),
  lookupCache: vi.fn().mockResolvedValue({ hit: false, response: null }),
  storeInCache: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/services/models/usageLogger', () => ({
  logModelUsage: vi.fn().mockResolvedValue(undefined),
  calculateCost: () => ({ currency: 'USD', inputCost: 0, outputCost: 0, cachedCost: 0, cacheWriteCost: 0, totalCost: 0 }),
  costOfCreditQuote: (quote: { credits: number; usd: number; usdPerCredit: number }) => ({
    currency: 'USD', inputCost: 0, outputCost: 0, cachedCost: 0, cacheWriteCost: 0, totalCost: quote.usd, credits: quote.credits, usdPerCredit: quote.usdPerCredit,
  }),
}));
vi.mock('@/lib/services/models/dynamicRoutingState', () => ({
  getConversationState: vi.fn().mockResolvedValue({}),
  getConversationCostUsd: vi.fn().mockResolvedValue(0),
  getRouterSpendUsd: vi.fn().mockResolvedValue(0),
  getSegmentIoRatio: vi.fn().mockReturnValue(undefined),
  getModelProfiles: vi.fn().mockResolvedValue(new Map()),
  recordRoutedUsage: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/services/guardrail/hooks/recordCache', () => ({ getCachedGuardrail: vi.fn().mockResolvedValue(null) }));
vi.mock('@/lib/services/guardrail', () => ({
  evaluateGuardrail: vi.fn().mockResolvedValue({
    passed: true, blocked: false, action: 'allow', findings: [], guardrailKey: 'g', guardrailName: 'g',
  }),
  createStreamGate: vi.fn(),
}));

import { getModelByKey } from '@/lib/services/models/modelService';
import { buildModelRuntime } from '@/lib/services/models/runtimeService';
import { logModelUsage } from '@/lib/services/models/usageLogger';
import { resetAllCircuits } from '@/lib/core/resilience';

const model = (overrides: object = {}) => ({
  _id: 'm1',
  tenantId: 'tenant-1',
  projectId: 'proj-1',
  name: 'M',
  key: 'm',
  providerKey: 'prov',
  providerDriver: 'openai',
  category: 'llm' as const,
  modelId: 'gpt-4o',
  settings: { maxTokens: 512 },
  pricing: { inputTokenPer1M: 10, outputTokenPer1M: 30 },
  ...overrides,
});

const BASE = { tenantDbName: 'tenant_acme', tenantId: 'tenant-1', projectId: 'proj-1', modelKey: 'm' };
const ASK = { messages: [{ role: 'user' as const, content: 'hello there' }] };
/** The gateway's estimate of ASK's prompt: 11 characters, chars/4 rounded up. */
const ASK_ESTIMATE = 3;
const stubModel = (m: object) => (getModelByKey as ReturnType<typeof vi.fn>).mockResolvedValue(m);
const nativeUsage = { inputTokens: 40, outputTokens: 12, totalTokens: 52, cachedInputTokens: 0, cachedWriteTokens: 0, cachedOutputTokens: 0, reasoningTokens: 0 };

// ── host + client doubles ────────────────────────────────────────────────

type Lease = ManagedCreditLease & { settle: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> };
let leases: Lease[] = [];
let reserveCalls: ManagedCallInfo[] = [];

const ROUTE_A: ManagedRoute = { id: 'route-a', connectionId: 'conn-a', driver: 'openai' };
const ROUTE_B: ManagedRoute = { id: 'route-b', connectionId: 'conn-b', driver: 'anthropic', modelId: 'upstream-b' };

function installHost(options: {
  cap?: number;
  promptCacheTtl?: '5m';
  refuse?: Error;
  managed?: (ref: { driver?: string; key?: string }) => boolean;
  routes?: ManagedRoute[];
} = {}) {
  const reserve = vi.fn(async (call: ManagedCallInfo) => {
    reserveCalls.push(call);
    if (options.refuse) throw options.refuse;
    const lease: Lease = {
      id: `lease-${leases.length + 1}`,
      ...(options.cap !== undefined ? { maxOutputTokens: options.cap } : {}),
      ...(options.promptCacheTtl ? { promptCacheTtl: options.promptCacheTtl } : {}),
      settle: vi.fn(async () => {}),
      release: vi.fn(async () => {}),
    };
    leases.push(lease);
    return lease;
  });
  const isManagedProvider = vi.fn(options.managed ?? (() => true));
  const listRoutes = vi.fn((_query: ManagedRouteQuery) => options.routes ?? [ROUTE_A]);
  registerManagedCreditsHost({ isManagedProvider, reserve, listRoutes });
  return { reserve, isManagedProvider, listRoutes };
}

type Chunk = Record<string, unknown>;
const completeResult = (extra: Record<string, unknown> = {}) => ({
  id: 'r1', model: 'gpt-4o', content: 'hi', toolCalls: [], usage: nativeUsage, finishReason: 'stop', raw: null, ...extra,
});

/**
 * A native client with scripted answers, wired in as the runtime of every replica (the `record` says which provider it
 * is). Like the real transport, it reports a request reaching the network (`NativeTransport.onDispatch`): `complete`
 * and the default stream do so first; a scripted stream or `complete` entry decides itself (`dispatch`).
 */
function wire(script: {
  complete?: Array<Record<string, unknown> | Error | ((dispatch: () => void) => Promise<Record<string, unknown>>)>;
  stream?: (signal?: AbortSignal, dispatch?: () => void) => AsyncGenerator<Chunk, void, unknown>;
  record?: Record<string, unknown> | null;
} = {}) {
  const completes = [...(script.complete ?? [])];
  let transport: { onDispatch?: () => void } | undefined;
  const dispatch = () => transport?.onDispatch?.();
  const client = {
    driver: 'openai',
    modelId: 'gpt-4o',
    provider: {},
    normalizeInlineReasoning: false,
    prepare: vi.fn(async (request: unknown) => request),
    complete: vi.fn(async () => {
      const next = completes.length > 1 ? completes.shift() : completes[0];
      if (typeof next === 'function') return next(dispatch);
      dispatch();
      if (next instanceof Error) throw next;
      return completeResult(next as Record<string, unknown> | undefined);
    }),
    stream: vi.fn((request: { signal?: AbortSignal }) => (script.stream ?? (async function* () {
      dispatch();
      yield { id: 'c1', model: 'gpt-4o', delta: { content: 'hi' } };
      yield { id: 'c1', model: 'gpt-4o', delta: {}, finishReason: 'stop', rawFinishReason: 'stop', usage: nativeUsage };
    }))(request.signal, dispatch)),
  };
  // The config is read loosely by the assertions (`mock.calls[0][0].modelSettings...`), as the untyped mock was.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const createNativeChatClient = vi.fn(async (_config: Record<string, any>, t?: { onDispatch?: () => void }) => {
    transport = t;
    return client;
  });
  (buildModelRuntime as ReturnType<typeof vi.fn>).mockResolvedValue({
    runtime: { createNativeChatClient },
    ...(script.record === null ? {} : { record: script.record ?? { key: 'prov', driver: 'openai', type: 'model' } }),
  });
  return { client, createNativeChatClient };
}

async function collect(stream: AsyncGenerator<ModelStreamEvent, void, void>) {
  const events: ModelStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

const sentRequest = (client: { complete: ReturnType<typeof vi.fn>; stream: ReturnType<typeof vi.fn> }, via: 'complete' | 'stream' = 'complete') =>
  client[via].mock.calls[0][0] as Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  leases = [];
  reserveCalls = [];
  resetManagedCreditsHostForTests();
  stubModel(model());
});
afterEach(() => resetManagedCreditsHostForTests());

// ── no host: nothing changes ─────────────────────────────────────────────

describe('without a registered host', () => {
  it('sends the request exactly as before: no clamp, nothing reserved, passthrough limit keys untouched', async () => {
    stubModel(model({ settings: { maxTokens: 512, requestDefaults: { top_k: 5 } } }));
    const { client, createNativeChatClient } = wire();

    const outcome = await executeModelCall({ ...BASE, request: { ...ASK, maxTokens: 9999 } as never });
    await flush();

    expect(outcome.result?.response.content).toBe('hi');
    expect(sentRequest(client)).not.toHaveProperty('maxTokens');
    // The model settings the client is built from carry the caller's value, as always.
    expect(createNativeChatClient.mock.calls[0][0].modelSettings).toMatchObject({ requestMaxTokens: 9999 });
    expect(leases).toHaveLength(0);
  });

  it('a provider record that looks managed is not managed without a host', async () => {
    wire({ record: { key: 'prov', driver: 'managed-driver', type: 'model' } });
    await executeModelCall({ ...BASE, request: ASK });
    await flush();
    expect(reserveCalls).toHaveLength(0);
  });

  it('a host that says the provider is not managed changes nothing either', async () => {
    const host = installHost({ managed: () => false, cap: 10 });
    const { client } = wire();
    await executeModelCall({ ...BASE, request: ASK });
    await flush();
    expect(host.reserve).not.toHaveBeenCalled();
    expect(sentRequest(client)).not.toHaveProperty('maxTokens');
  });

  it('a record-less runtime (older mocks, dynamic routers) is never managed', async () => {
    const host = installHost();
    wire({ record: null });
    await executeModelCall({ ...BASE, request: ASK });
    await flush();
    expect(host.reserve).not.toHaveBeenCalled();
  });
});

// ── non-streamed ─────────────────────────────────────────────────────────

describe('managed chat call', () => {
  it('reserves once before the provider call and settles once with the real usage', async () => {
    const host = installHost();
    const order: string[] = [];
    host.reserve.mockImplementationOnce(async (call: ManagedCallInfo) => {
      order.push('reserve');
      reserveCalls.push(call);
      const lease: Lease = { id: 'l', settle: vi.fn(async () => {}), release: vi.fn(async () => {}) };
      leases.push(lease);
      return lease;
    });
    const { client } = wire();
    client.complete.mockImplementation(async () => { order.push('provider'); return completeResult(); });

    const outcome = await executeModelCall({
      ...BASE,
      request: ASK,
      context: { requestTags: { agentKey: 'helper' }, callerContext: { run: { runId: 'run-9' } }, route: 'agent.turn' } as never,
    });
    await flush();

    expect(outcome.result?.response.content).toBe('hi');
    expect(order).toEqual(['reserve', 'provider']);
    expect(host.reserve).toHaveBeenCalledTimes(1);
    expect(reserveCalls[0]).toMatchObject({
      kind: 'chat',
      tenantId: 'tenant-1',
      tenantDbName: 'tenant_acme',
      projectId: 'proj-1',
      providerKey: 'prov',
      driver: 'openai',
      modelKey: 'm',
      modelId: 'gpt-4o',
      attribution: { agentKey: 'helper', runId: 'run-9', route: 'agent.turn' },
    });
    expect(reserveCalls[0].estimate.inputTokens).toBeGreaterThan(0);
    expect(reserveCalls[0].estimate.maxOutputTokens).toBe(512);
    expect(typeof reserveCalls[0].requestId).toBe('string');
    expect(leases[0].settle).toHaveBeenCalledTimes(1);
    expect(leases[0].settle).toHaveBeenCalledWith({ inputTokens: 40, outputTokens: 12 });
    expect(leases[0].release).not.toHaveBeenCalled();
  });

  it('a refusal surfaces with its status and code, and no provider call is made', async () => {
    installHost({ refuse: new PlanLimitError({ code: 'insufficient_credits', message: 'Not enough credits.', kind: 'credits' as never }) });
    const { client } = wire();

    const failure = await executeModelCall({ ...BASE, request: ASK }).catch((error) => error);

    expect(failure).toBeInstanceOf(PlanLimitError);
    expect(failure).toMatchObject({ status: 402, code: 'insufficient_credits' });
    expect(client.complete).not.toHaveBeenCalled();
    expect(normalizeInferenceError(failure)).toMatchObject({ status: 402, error: { code: 'insufficient_credits', type: 'insufficient_quota' } });
  });

  it('a 413 refusal does not fail over to the next replica', async () => {
    installHost({ refuse: new PlanLimitError({ code: 'context_over_credit_cap', message: 'Too big.', kind: 'credits' as never }) });
    stubModel(model({ replicas: [{ providerKey: 'a', modelId: 'gpt-4o', weight: 1 }, { providerKey: 'b', modelId: 'gpt-4o', weight: 1 }] }));
    wire();

    await expect(executeModelCall({ ...BASE, request: ASK })).rejects.toMatchObject({ code: 'context_over_credit_cap', status: 413 });
    expect(reserveCalls).toHaveLength(1);
  });

  it('retries inside one attempt (withResilience) share a single reservation', async () => {
    installHost();
    const { client } = wire({ complete: [Object.assign(new Error('blip'), { status: 503 }), completeResult()] });

    const outcome = await executeModelCall({ ...BASE, request: ASK });
    await flush();

    expect(outcome.result?.response.content).toBe('hi');
    expect(client.complete.mock.calls.length).toBeGreaterThan(1);
    expect(reserveCalls).toHaveLength(1);
    expect(leases[0].settle).toHaveBeenCalledTimes(1);
    expect(leases[0].release).not.toHaveBeenCalled();
  });

  it('a failed route releases its hold before the next route reserves its own; only the serving one settles', async () => {
    installHost({ routes: [ROUTE_A, ROUTE_B] });
    const originalRandom = Math.random;
    Math.random = () => 0;
    try {
      const down = wire({ complete: [Object.assign(new Error('overloaded'), { status: 503 })] });
      const up = wire();
      (buildModelRuntime as ReturnType<typeof vi.fn>).mockImplementation(async (
        _db: string, _tenant: string, _providerKey: string, _project: unknown, options?: { managedConnectionId?: string },
      ) => ({
        runtime: { createNativeChatClient: vi.fn().mockResolvedValue(options?.managedConnectionId === 'conn-a' ? down.client : up.client) },
        record: { key: 'prov', driver: 'openai', type: 'model' },
      }));

      const outcome = await executeModelCall({ ...BASE, request: ASK });
      await flush();

      expect(outcome.result?.response.content).toBe('hi');
    } finally {
      Math.random = originalRandom;
    }
    // The hold is made under the PUBLIC identity; the route that serves it rides separately.
    expect(reserveCalls.map((call) => [call.providerKey, call.modelId, call.routeId])).toEqual([
      ['prov', 'gpt-4o', 'route-a'],
      ['prov', 'gpt-4o', 'route-b'],
    ]);
    expect(leases).toHaveLength(2);
    expect(leases[0].release).toHaveBeenCalledWith('error');
    expect(leases[0].settle).not.toHaveBeenCalled();
    expect(leases[1].settle).toHaveBeenCalledTimes(1);
    expect(leases[1].release).not.toHaveBeenCalled();
  });

  it('a provider failure releases the hold with "error"', async () => {
    installHost();
    wire({ complete: [Object.assign(new Error('bad request'), { status: 400 })] });
    await expect(executeModelCall({ ...BASE, request: ASK })).rejects.toBeTruthy();
    await flush();
    expect(leases).toHaveLength(1);
    expect(leases[0].release).toHaveBeenCalledWith('error');
    expect(leases[0].settle).not.toHaveBeenCalled();
  });

  it('a call that hit its output limit is billed (settled once) and flags the limit as a hard cap when it is the credit cap', async () => {
    installHost({ cap: 64 });
    wire({ complete: [{ content: null, finishReason: 'length', usage: { ...nativeUsage, outputTokens: 64 } }] });

    const failure = await executeModelCall({ ...BASE, request: ASK, context: { route: 'agent.turn' } }).catch((error) => error);
    await flush();

    expect(failure).toBeInstanceOf(OutputTokenLimitError);
    expect(failure).toMatchObject({ limit: 64, hardCap: true });
    expect(leases[0].settle).toHaveBeenCalledTimes(1);
    expect(leases[0].release).not.toHaveBeenCalled();
  });
});

// ── the credit policy's call rules ───────────────────────────────────────

describe('managed credit rules', () => {
  // User messages: the OpenAI-schema client test double sends a system message as plain text.
  const CACHED_ASK = {
    messages: [
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'long system prompt', cacheControl: { type: 'ephemeral' as const, ttl: '1h' as const } }] },
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'hello', cacheControl: { type: 'ephemeral' as const } }] },
    ],
  };
  const sentParts = (client: { complete: ReturnType<typeof vi.fn>; stream: ReturnType<typeof vi.fn> }) =>
    (sentRequest(client).messages as Array<{ content: Array<Record<string, unknown>> }>).map((m) => m.content[0]);

  it('sends a client\'s cache marks at the 5-minute lifetime when the lease says so: the mark stays, its ttl goes', async () => {
    installHost({ promptCacheTtl: '5m' });
    const { client } = wire();
    await executeModelCall({ ...BASE, request: CACHED_ASK as never });
    await flush();
    expect(sentParts(client)).toEqual([
      { type: 'text', text: 'long system prompt', cacheControl: { type: 'ephemeral' } },
      { type: 'text', text: 'hello', cacheControl: { type: 'ephemeral' } },
    ]);
    // The caller's request is not mutated.
    expect(CACHED_ASK.messages[0].content[0].cacheControl).toEqual({ type: 'ephemeral', ttl: '1h' });
  });

  it('leaves the marks as written when the lease does not limit the cache, and for a model that is not managed', async () => {
    installHost();
    let { client } = wire();
    await executeModelCall({ ...BASE, request: CACHED_ASK as never });
    await flush();
    expect(sentParts(client)[0]).toMatchObject({ cacheControl: { type: 'ephemeral', ttl: '1h' } });
    installHost({ promptCacheTtl: '5m', managed: () => false });
    ({ client } = wire());
    await executeModelCall({ ...BASE, request: CACHED_ASK as never });
    await flush();
    expect(sentParts(client)[0]).toMatchObject({ cacheControl: { type: 'ephemeral', ttl: '1h' } });
  });

  it('drops the caller\'s prompt-cache lifetime fields on a managed call and keeps the routing key; an unmanaged call keeps all three', async () => {
    const cacheFields = {
      prompt_cache_key: 'tenant-session-1',
      prompt_cache_retention: '24h',
      prompt_cache_options: { ttl: '12h' },
    };
    const body = { messages: [{ role: 'user', content: 'hello there' }], ...cacheFields };
    installHost({ promptCacheTtl: '5m' });
    let { createNativeChatClient } = wire();
    await executeModelCall({ ...BASE, request: ASK, wire: body });
    await flush();
    expect(createNativeChatClient.mock.calls[0][0].modelSettings.extraBody).toEqual({ prompt_cache_key: 'tenant-session-1' });

    installHost({ promptCacheTtl: '5m', managed: () => false });
    ({ createNativeChatClient } = wire());
    await executeModelCall({ ...BASE, request: ASK, wire: body });
    await flush();
    expect(createNativeChatClient.mock.calls[0][0].modelSettings.extraBody).toEqual(cacheFields);
  });

  it('refuses a provider-hosted tool on a managed model before anything is reserved or sent', async () => {
    const host = installHost();
    const { client } = wire();
    const hosted = { messages: [{ role: 'user', content: 'search the web' }], tools: [{ type: 'web_search_preview' }] };
    const outcome = await executeModelCall({ ...BASE, request: ASK, wire: hosted }).catch((error: unknown) => ({ error }));
    await flush();
    const error = 'error' in outcome ? outcome.error : (outcome as { error?: unknown }).error;
    expect(normalizeInferenceError(error).status).toBe(400);
    expect(host.reserve).not.toHaveBeenCalled();
    expect(client.complete).not.toHaveBeenCalled();
  });

  it('lets function tools through, and hosted tools on a model that is not managed', async () => {
    const host = installHost();
    wire();
    const functions = { messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: { name: 'f', parameters: {} } }] };
    await executeModelCall({ ...BASE, request: ASK, wire: functions });
    await flush();
    expect(host.reserve).toHaveBeenCalledTimes(1);
    installHost({ managed: () => false });
    const { client } = wire();
    await executeModelCall({ ...BASE, request: ASK, wire: { messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'web_search_preview' }] } });
    await flush();
    expect(client.complete).toHaveBeenCalledTimes(1);
  });

  it('settles with the cache-write and reasoning counts, and reserves with the calling user', async () => {
    installHost();
    wire({ complete: [{ usage: { ...nativeUsage, cachedInputTokens: 10, cachedWriteTokens: 5, reasoningTokens: 4 } }] });
    await executeModelCall({ ...BASE, request: ASK, context: { attribution: { userId: 'user-7', actorType: 'user' } } as never });
    await flush();
    expect(reserveCalls[0].attribution).toMatchObject({ userId: 'user-7', source: 'dashboard' });
    expect(leases[0].settle).toHaveBeenCalledWith({
      inputTokens: 40, outputTokens: 12, cachedInputTokens: 10, cachedWriteTokens: 5, reasoningTokens: 4,
    });
  });
});

// ── the output cap ───────────────────────────────────────────────────────

describe('managed output cap', () => {
  it('lowers a larger explicit max_tokens to the cap', async () => {
    installHost({ cap: 100 });
    const { client } = wire();
    await executeModelCall({ ...BASE, request: { ...ASK, maxTokens: 5000 } as never });
    await flush();
    expect(sentRequest(client).maxTokens).toBe(100);
  });

  it('applies the cap when the request names no limit and the model default is higher', async () => {
    installHost({ cap: 100 });
    const { client } = wire();
    await executeModelCall({ ...BASE, request: ASK });
    await flush();
    expect(sentRequest(client).maxTokens).toBe(100);
  });

  it('applies the cap when no limit would have been sent at all', async () => {
    installHost({ cap: 100 });
    stubModel(model({ settings: {} }));
    const { client } = wire();
    await executeModelCall({ ...BASE, request: ASK });
    await flush();
    expect(sentRequest(client).maxTokens).toBe(100);
  });

  it('leaves a lower limit alone, and sets no hard cap on it', async () => {
    installHost({ cap: 1000 });
    const { client } = wire({ complete: [{ content: null, finishReason: 'length' }] });
    const failure = await executeModelCall({ ...BASE, request: ASK, context: { route: 'agent.turn' } }).catch((error) => error);
    await flush();
    expect(sentRequest(client)).not.toHaveProperty('maxTokens');
    expect(failure).toBeInstanceOf(OutputTokenLimitError);
    expect(failure.limit).toBe(512);
    expect(failure.hardCap).toBeUndefined();
  });

  it('ignores the tenant passthrough limit and thinking-budget keys', async () => {
    installHost({ cap: 100 });
    stubModel(model({
      settings: {
        maxTokens: 512,
        allowUnknownPassthrough: true,
        requestDefaults: { top_k: 5, max_tokens: 99999, max_completion_tokens: 99999, thinking: { type: 'enabled', budget_tokens: 50000 }, budget_tokens: 5 },
      },
    }));
    const { createNativeChatClient } = wire();
    await executeModelCall({ ...BASE, request: ASK });
    await flush();
    const extraBody = createNativeChatClient.mock.calls[0][0].modelSettings.extraBody as Record<string, unknown> | undefined;
    expect(extraBody ?? {}).not.toHaveProperty('max_tokens');
    expect(extraBody ?? {}).not.toHaveProperty('max_completion_tokens');
    expect(extraBody ?? {}).not.toHaveProperty('thinking');
    expect(extraBody ?? {}).not.toHaveProperty('budget_tokens');
    expect(extraBody).toMatchObject({ top_k: 5 });
  });
});

// ── streamed ─────────────────────────────────────────────────────────────

describe('managed streamed call', () => {
  it('settles once on success with the provider usage', async () => {
    installHost();
    wire();
    const outcome = await executeModelCall({ ...BASE, request: ASK, stream: true });
    await collect(outcome.stream!);
    await flush();
    expect(reserveCalls).toHaveLength(1);
    expect(leases[0].settle).toHaveBeenCalledTimes(1);
    expect(leases[0].settle).toHaveBeenCalledWith({ inputTokens: 40, outputTokens: 12 });
    expect(leases[0].release).not.toHaveBeenCalled();
  });

  it('marks a settle estimated when the upstream sent no usage', async () => {
    installHost();
    wire({
      stream: async function* () {
        yield { id: 'c1', model: 'gpt-4o', delta: { content: 'hello' } };
        yield { id: 'c1', model: 'gpt-4o', delta: {}, finishReason: 'stop', rawFinishReason: 'stop' };
      },
    });
    const outcome = await executeModelCall({ ...BASE, request: ASK, stream: true });
    await collect(outcome.stream!);
    await flush();
    expect(leases[0].settle).toHaveBeenCalledTimes(1);
    expect(leases[0].settle.mock.calls[0][0]).toMatchObject({ estimated: true });
  });

  it('a stream cancelled after it opened, before its first token, settles at the estimated prompt, never as free', async () => {
    installHost();
    const controller = new AbortController();
    wire({
      stream: async function* () {
        yield { id: 'c1', model: 'gpt-4o', delta: {} };
        controller.abort();
        throw new Error('aborted');
      },
    });
    const outcome = await executeModelCall({ ...BASE, request: ASK, stream: true, context: { signal: controller.signal } });
    const events = await collect(outcome.stream!);
    await flush();
    expect(events.some((event) => event.type === 'cancelled')).toBe(true);
    expect(leases[0].settle).toHaveBeenCalledTimes(1);
    expect(leases[0].settle).toHaveBeenCalledWith({ inputTokens: ASK_ESTIMATE, outputTokens: 0, estimated: true });
    expect(leases[0].release).not.toHaveBeenCalled();
  });

  it('a stream cancelled while its first event is awaited (the request was sent) settles at the estimated prompt, with one cancelled row', async () => {
    installHost();
    const controller = new AbortController();
    wire({
      stream: async function* (_signal, dispatch) {
        dispatch!();
        controller.abort();
        throw new Error('aborted');
      },
    });
    await expect(executeModelCall({ ...BASE, request: ASK, stream: true, context: { signal: controller.signal } })).rejects.toBeTruthy();
    await flush();
    expect(leases[0].settle).toHaveBeenCalledTimes(1);
    expect(leases[0].settle).toHaveBeenCalledWith({ inputTokens: ASK_ESTIMATE, outputTokens: 0, estimated: true });
    expect(leases[0].release).not.toHaveBeenCalled();
    const rows = (logModelUsage as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[2]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'cancelled', usage: { inputTokens: ASK_ESTIMATE, outputTokens: 0 } });
  });

  it('a stream cancelled before its request was sent gives the hold back, and a failover attempt after a cancel leaks no hold', async () => {
    installHost({ routes: [ROUTE_A, ROUTE_B] });
    const controller = new AbortController();
    wire({
      stream: async function* (_signal, dispatch) {
        dispatch!();
        controller.abort();
        throw new Error('aborted');
      },
    });
    await expect(executeModelCall({ ...BASE, request: ASK, stream: true, context: { signal: controller.signal } })).rejects.toBeTruthy();
    await flush();
    // The first attempt sent its request: booked. The failover attempt is refused before it sends: its hold goes back.
    expect(leases).toHaveLength(2);
    expect(leases[0].settle).toHaveBeenCalledTimes(1);
    expect(leases[0].release).not.toHaveBeenCalled();
    expect(leases[1].release).toHaveBeenCalledWith('cancelled');
    expect(leases[1].settle).not.toHaveBeenCalled();
  });

  it('a stream cancelled while the client still prepares its request (nothing reached the network) gives the hold back', async () => {
    installHost();
    const controller = new AbortController();
    wire({
      // The client was called and its generator started, but the transport never was (PR Master's repro, sev 4).
      stream: async function* () {
        controller.abort();
        throw new Error('aborted');
      },
    });
    await expect(executeModelCall({ ...BASE, request: ASK, stream: true, context: { signal: controller.signal } })).rejects.toBeTruthy();
    await flush();
    expect(leases).toHaveLength(1);
    expect(leases[0].settle).not.toHaveBeenCalled();
    expect(leases[0].release).toHaveBeenCalledWith('cancelled');
  });

  it('a stream served by one non-streamed request (replay) books a cancel only once that request was sent', async () => {
    const tools = [{ type: 'function', function: { name: 'f', parameters: {} } }];
    const request = { ...ASK, tools };
    const wireBody = { messages: ASK.messages, tools };
    stubModel(model({ settings: { maxTokens: 512, disableStreamingWithTools: true } }));
    for (const sent of [false, true]) {
      installHost();
      leases = [];
      const controller = new AbortController();
      const { client } = wire({
        complete: [async (dispatch) => {
          if (sent) dispatch();
          controller.abort();
          throw new Error('aborted');
        }],
      });
      await expect(executeModelCall({ ...BASE, request, wire: wireBody, stream: true, context: { signal: controller.signal } } as never)).rejects.toBeTruthy();
      await flush();
      expect(client.complete, String(sent)).toHaveBeenCalledTimes(1);
      expect(client.stream, String(sent)).not.toHaveBeenCalled();
      expect(leases, String(sent)).toHaveLength(1);
      if (sent) {
        expect(leases[0].settle).toHaveBeenCalledWith(expect.objectContaining({ outputTokens: 0, estimated: true }));
        expect(leases[0].release).not.toHaveBeenCalled();
      } else {
        expect(leases[0].settle).not.toHaveBeenCalled();
        expect(leases[0].release).toHaveBeenCalledWith('cancelled');
      }
    }
  });

  it('a stream that is not managed books nothing on a cancel before its first token (no hold)', async () => {
    installHost({ managed: () => false });
    const controller = new AbortController();
    wire({
      stream: async function* () {
        controller.abort();
        throw new Error('aborted');
      },
    });
    await expect(executeModelCall({ ...BASE, request: ASK, stream: true, context: { signal: controller.signal } })).rejects.toBeTruthy();
    await flush();
    expect(leases).toHaveLength(0);
    const rows = (logModelUsage as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[2]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'cancelled', usage: {} });
  });

  it('a stream cancelled after output settles on the estimate', async () => {
    installHost();
    const controller = new AbortController();
    wire({
      stream: async function* () {
        yield { id: 'c1', model: 'gpt-4o', delta: { content: 'some partial answer text' } };
        controller.abort();
        throw new Error('aborted');
      },
    });
    const outcome = await executeModelCall({ ...BASE, request: ASK, stream: true, context: { signal: controller.signal } });
    await collect(outcome.stream!);
    await flush();
    expect(leases[0].settle).toHaveBeenCalledTimes(1);
    expect(leases[0].settle.mock.calls[0][0]).toMatchObject({ estimated: true });
    expect(leases[0].settle.mock.calls[0][0].outputTokens).toBeGreaterThan(0);
    expect(leases[0].release).not.toHaveBeenCalled();
  });

  it('a stream that fails before producing anything releases the hold with "error"', async () => {
    installHost();
    wire({
      stream: async function* () {
        yield { id: 'c1', model: 'gpt-4o', delta: {} };
        throw Object.assign(new Error('upstream died'), { status: 500 });
      },
    });
    const outcome = await executeModelCall({ ...BASE, request: ASK, stream: true });
    const events = await collect(outcome.stream!);
    await flush();
    expect(events.some((event) => event.type === 'failed')).toBe(true);
    expect(leases[0].release).toHaveBeenCalledTimes(1);
    expect(leases[0].release).toHaveBeenCalledWith('error');
    expect(leases[0].settle).not.toHaveBeenCalled();
  });

  it('a stream that fails after output is billed on what it produced', async () => {
    installHost();
    wire({
      stream: async function* () {
        yield { id: 'c1', model: 'gpt-4o', delta: { content: 'partial text before the fault' } };
        throw Object.assign(new Error('upstream died'), { status: 500 });
      },
    });
    const outcome = await executeModelCall({ ...BASE, request: ASK, stream: true });
    await collect(outcome.stream!);
    await flush();
    expect(leases[0].settle).toHaveBeenCalledTimes(1);
    expect(leases[0].release).not.toHaveBeenCalled();
  });

  it('a failure while opening the stream releases the hold', async () => {
    installHost();
    const { client } = wire();
    client.stream.mockImplementation(() => (async function* () { throw Object.assign(new Error('refused'), { status: 400 }); })());
    await expect(executeModelCall({ ...BASE, request: ASK, stream: true })).rejects.toBeTruthy();
    await flush();
    expect(leases[0].release).toHaveBeenCalledWith('error');
    expect(leases[0].settle).not.toHaveBeenCalled();
  });

  it('clamps a streamed call too', async () => {
    installHost({ cap: 100 });
    const { client } = wire();
    const outcome = await executeModelCall({ ...BASE, request: { ...ASK, maxTokens: 5000 } as never, stream: true });
    await collect(outcome.stream!);
    expect(sentRequest(client, 'stream').maxTokens).toBe(100);
  });
});

// ── credit-paid cost ─────────────────────────────────────────────────────

describe('cost of a credit-paid call', () => {
  /** A host whose leases price a usage at 2 credits per 10 output tokens, $0.006 per credit. */
  function installQuotingHost(quote: ManagedCreditLease['quote']) {
    const host = installHost();
    host.reserve.mockImplementation(async (call: ManagedCallInfo) => {
      reserveCalls.push(call);
      const lease: Lease = { id: 'q', quote, settle: vi.fn(async () => {}), release: vi.fn(async () => {}) };
      leases.push(lease);
      return lease;
    });
    return host;
  }
  const usageRows = () => (logModelUsage as ReturnType<typeof vi.fn>).mock.calls.map((callArgs) => callArgs[2] as Record<string, unknown>);

  it('records the quoted USD as the call cost (usage row and budget), and still settles the credits', async () => {
    const quote = vi.fn(() => ({ credits: 4, usdPerCredit: 0.006, usd: 0.024 }));
    installQuotingHost(quote);
    wire();
    const settled: number[] = [];
    await executeModelCall({ ...BASE, request: ASK, context: { onUsageSettled: (cost: { totalCost: number }) => settled.push(cost.totalCost) } as never });
    await flush();

    expect(quote).toHaveBeenCalledWith({ inputTokens: 40, outputTokens: 12 });
    expect(leases[0].settle).toHaveBeenCalledWith({ inputTokens: 40, outputTokens: 12 });
    expect(settled).toEqual([0.024]);
    expect(usageRows().at(-1)?.costOverride).toMatchObject({ currency: 'USD', totalCost: 0.024, credits: 4, usdPerCredit: 0.006 });
  });

  it('a lease that cannot price the call (no rate) leaves the cost to the model pricing', async () => {
    installQuotingHost(() => null);
    wire();
    await executeModelCall({ ...BASE, request: ASK });
    await flush();
    expect(leases[0].settle).toHaveBeenCalledTimes(1);
    expect(usageRows().at(-1)).not.toHaveProperty('costOverride');
  });

  it('a quote that throws never fails the call or the settlement', async () => {
    installQuotingHost(() => { throw new Error('boom'); });
    wire();
    const outcome = await executeModelCall({ ...BASE, request: ASK });
    await flush();
    expect(outcome.result?.response.content).toBe('hi');
    expect(leases[0].settle).toHaveBeenCalledTimes(1);
    expect(usageRows().at(-1)).not.toHaveProperty('costOverride');
  });

  it('prices a credit-paid embedding the same way', async () => {
    stubModel({ ...model(), category: 'embedding' as const, modelId: 'text-embedding-3-small', key: 'emb', settings: {} });
    installQuotingHost((usage) => ({ credits: 0.01, usdPerCredit: 0.006, usd: 0.00006 * ((usage.inputTokens ?? 0) / 7) }));
    (buildModelRuntime as ReturnType<typeof vi.fn>).mockResolvedValue({
      runtime: { createNativeEmbedder: vi.fn().mockResolvedValue({ embed: vi.fn().mockResolvedValue({ vectors: [[0.1]], usage: { inputTokens: 7 } }) }) },
      record: { key: 'prov', driver: 'openai', type: 'embedding' },
    });
    await handleEmbeddingRequest({ tenantDbName: 'tenant_acme', modelKey: 'emb', projectId: 'proj-1', body: { input: 'abcdefgh' } });
    await flush();
    expect(leases[0].settle).toHaveBeenCalledWith({ inputTokens: 7, outputTokens: 0 });
    expect(usageRows().at(-1)?.costOverride).toMatchObject({ totalCost: 0.00006, credits: 0.01 });
  });
});

// ── embeddings ───────────────────────────────────────────────────────────

describe('managed embeddings', () => {
  const embeddingModel = () => ({ ...model(), category: 'embedding' as const, modelId: 'text-embedding-3-small', key: 'emb', settings: {} });
  function wireEmbedder(embed: ReturnType<typeof vi.fn>, record: Record<string, unknown> | null = { key: 'prov', driver: 'openai', type: 'embedding' }) {
    (buildModelRuntime as ReturnType<typeof vi.fn>).mockResolvedValue({
      runtime: { createNativeEmbedder: vi.fn().mockResolvedValue({ embed }) },
      ...(record ? { record } : {}),
    });
  }
  const call = (body: Record<string, unknown>) => handleEmbeddingRequest({
    tenantDbName: 'tenant_acme', modelKey: 'emb', projectId: 'proj-1', body: { input: 'abcdefgh', ...body },
  });

  beforeEach(() => stubModel(embeddingModel()));

  it('reserves with the text estimate (a caller-supplied count is ignored) and settles with the provider usage', async () => {
    const host = installHost();
    wireEmbedder(vi.fn().mockResolvedValue({ vectors: [[0.1]], usage: { inputTokens: 7 } }));

    const result = await call({ input_tokens: 1 });
    await flush();

    expect(host.reserve).toHaveBeenCalledTimes(1);
    expect(reserveCalls[0]).toMatchObject({ kind: 'embedding', providerKey: 'prov', modelId: 'text-embedding-3-small', estimate: { inputTokens: 2 } });
    expect(leases[0].settle).toHaveBeenCalledWith({ inputTokens: 7, outputTokens: 0 });
    expect(result.response.usage.prompt_tokens).toBe(7);
  });

  it('settles on the estimate (flagged) when the provider reports no usage, ignoring input_tokens', async () => {
    installHost();
    wireEmbedder(vi.fn().mockResolvedValue({ vectors: [[0.1]] }));
    await call({ input_tokens: 1 });
    await flush();
    expect(leases[0].settle).toHaveBeenCalledWith({ inputTokens: 2, outputTokens: 0, estimated: true });
  });

  it('a refusal makes no provider call', async () => {
    installHost({ refuse: new PlanLimitError({ code: 'credits_unavailable', message: 'Credits unavailable.', kind: 'credits' as never }) });
    const embed = vi.fn();
    wireEmbedder(embed);
    await expect(call({})).rejects.toMatchObject({ code: 'credits_unavailable', status: 503 });
    expect(embed).not.toHaveBeenCalled();
  });

  it('releases the hold when the provider fails, and as cancelled when the caller aborted', async () => {
    installHost();
    wireEmbedder(vi.fn().mockRejectedValue(Object.assign(new Error('nope'), { status: 400 })));
    await expect(call({})).rejects.toBeTruthy();
    await flush();
    expect(leases[0].release).toHaveBeenCalledWith('error');
    expect(leases[0].settle).not.toHaveBeenCalled();

    const controller = new AbortController();
    wireEmbedder(vi.fn().mockImplementation(async () => { controller.abort(); throw new Error('aborted'); }));
    await expect(handleEmbeddingRequest({
      tenantDbName: 'tenant_acme', modelKey: 'emb', projectId: 'proj-1', body: { input: 'abcdefgh' }, signal: controller.signal,
    })).rejects.toBeTruthy();
    await flush();
    expect(leases[1].release).toHaveBeenCalledWith('cancelled');
  });

  it('is unchanged without a host: the caller-supplied count still wins and nothing is reserved', async () => {
    wireEmbedder(vi.fn().mockResolvedValue({ vectors: [[0.1]], usage: { inputTokens: 7 } }));
    const result = await call({ input_tokens: 3 });
    expect(result.response.usage.prompt_tokens).toBe(3);
    expect(reserveCalls).toHaveLength(0);
  });
});

// ── follow-up hardening ──────────────────────────────────────────────────

describe('managed usage: one reading for every consumer', () => {
  /** What the SDK hands on for a cached call: the whole prompt, the cache reads and writes as its subsets. */
  const mappedNative = { ...nativeUsage, inputTokens: 4500, cachedInputTokens: 1000, cachedWriteTokens: 500, outputTokens: 500, totalTokens: 5000 };
  const whole = { inputTokens: 4500, outputTokens: 500, cachedInputTokens: 1000, cachedWriteTokens: 500 };
  const usageRows = () => (logModelUsage as ReturnType<typeof vi.fn>).mock.calls.map((callArgs) => callArgs[2] as { usage?: Record<string, unknown> });
  /** A 16000-character prompt: 4000 tokens by the gateway's estimate. */
  const LONG_ASK = { messages: [{ role: 'user' as const, content: 'x'.repeat(16_000) }] };

  it('the SDK\'s usage is taken as it is, once: settlement, budget callback, usage row and response agree', async () => {
    installHost();
    wire({ complete: [{ usage: mappedNative }] });
    const budget: unknown[] = [];
    const outcome = await executeModelCall({
      ...BASE, request: ASK, context: { onUsageSettled: (_cost: unknown, usage: unknown) => budget.push(usage) } as never,
    });
    await flush();
    expect(leases[0].settle).toHaveBeenCalledWith(whole);
    expect(outcome.usage).toMatchObject({ ...whole, totalTokens: 5000 });
    expect(budget).toEqual([expect.objectContaining(whole)]);
    expect(usageRows().at(-1)?.usage).toMatchObject(whole);
    expect(outcome.wire?.usage).toMatchObject({ prompt_tokens: 4500, completion_tokens: 500, total_tokens: 5000 });
  });

  it('a managed route\'s usageCounting reaches the native client; other calls are built as before', async () => {
    installHost({ routes: [{ ...ROUTE_A, usageCounting: 'exclusive' }] });
    const { createNativeChatClient } = wire();
    await executeModelCall({ ...BASE, request: ASK });
    expect(createNativeChatClient.mock.calls[0][0].options).toEqual({ maxRetries: 0, usageCounting: 'exclusive' });
    expect(createNativeChatClient.mock.calls[0][1]).toBeUndefined();

    installHost();
    createNativeChatClient.mockClear();
    await executeModelCall({ ...BASE, request: ASK });
    expect(createNativeChatClient.mock.calls[0][0].options).toEqual({ maxRetries: 0 });

    resetManagedCreditsHostForTests();
    createNativeChatClient.mockClear();
    await executeModelCall({ ...BASE, request: ASK });
    expect(createNativeChatClient.mock.calls[0][0].options).toEqual({ maxRetries: 0 });
    expect(createNativeChatClient.mock.calls[0][1]).toBeUndefined();
  });

  it('a prompt the SDK says was not reported is settled at the estimate even when the cache made it look measured', async () => {
    const cacheOnly = { ...nativeUsage, inputTokens: 1500, cachedInputTokens: 1000, cachedWriteTokens: 500, outputTokens: 500, totalTokens: 2000 };
    installHost();
    wire({ complete: [{ usage: { ...cacheOnly, inputTokensReported: false } }] });
    await executeModelCall({ ...BASE, request: LONG_ASK });
    await flush();
    expect(leases[0].settle).toHaveBeenCalledWith({ inputTokens: 4000, outputTokens: 500, cachedInputTokens: 1000, cachedWriteTokens: 500, estimated: true });

    // A reported uncached 0 with cache counts is a real count.
    wire({ complete: [{ usage: { ...cacheOnly, inputTokensReported: true } }] });
    await executeModelCall({ ...BASE, request: LONG_ASK });
    await flush();
    expect(leases[1].settle).toHaveBeenCalledWith({ inputTokens: 1500, outputTokens: 500, cachedInputTokens: 1000, cachedWriteTokens: 500 });

    wire({
      stream: async function* () {
        yield { id: 'c1', model: 'gpt-4o', delta: { content: 'hi' } };
        yield { id: 'c1', model: 'gpt-4o', delta: {}, finishReason: 'stop', rawFinishReason: 'stop', usage: { ...cacheOnly, inputTokensReported: false } };
      },
    });
    const outcome = await executeModelCall({ ...BASE, request: LONG_ASK, stream: true });
    await collect(outcome.stream!);
    await flush();
    expect(leases[2].settle).toHaveBeenCalledWith({ inputTokens: 4000, outputTokens: 500, cachedInputTokens: 1000, cachedWriteTokens: 500, estimated: true });
  });

  it('a non-streamed upstream that reports no prompt count is settled at the estimated prompt, flagged; the output stays measured', async () => {
    installHost();
    wire({ complete: [{ usage: { outputTokens: 500, totalTokens: 500 } }] });
    const outcome = await executeModelCall({ ...BASE, request: LONG_ASK });
    await flush();
    expect(reserveCalls[0].estimate.inputTokens).toBe(4000);
    expect(leases[0].settle).toHaveBeenCalledWith({ inputTokens: 4000, outputTokens: 500, estimated: true });
    expect(outcome.usage).toMatchObject({ inputTokens: 4000, outputTokens: 500, totalTokens: 4500 });
  });

  it('a streamed upstream whose usage has no prompt count is settled at the estimated prompt, flagged', async () => {
    installHost();
    wire({
      stream: async function* () {
        yield { id: 'c1', model: 'gpt-4o', delta: { content: 'hi' } };
        yield { id: 'c1', model: 'gpt-4o', delta: {}, finishReason: 'stop', rawFinishReason: 'stop', usage: { ...nativeUsage, inputTokens: 0, outputTokens: 500, totalTokens: 500 } };
      },
    });
    const outcome = await executeModelCall({ ...BASE, request: LONG_ASK, stream: true });
    const events = await collect(outcome.stream!);
    await flush();
    expect(leases[0].settle).toHaveBeenCalledWith({ inputTokens: 4000, outputTokens: 500, estimated: true });
    const done = events.find((event) => event.type === 'done') as Extract<ModelStreamEvent, { type: 'done' }>;
    expect(done.usage).toMatchObject({ inputTokens: 4000, outputTokens: 500 });
    expect(done.usageEstimated).toBe(true);
  });

  it('measured counts stay as they are, and a call that is not managed is never filled in', async () => {
    installHost();
    wire({ complete: [{ usage: { ...nativeUsage, inputTokens: 1000, outputTokens: 500, totalTokens: 1500 } }] });
    await executeModelCall({ ...BASE, request: LONG_ASK });
    await flush();
    expect(leases[0].settle).toHaveBeenCalledWith({ inputTokens: 1000, outputTokens: 500 });

    resetManagedCreditsHostForTests();
    wire({ complete: [{ usage: { outputTokens: 500, totalTokens: 500 } }] });
    const outcome = await executeModelCall({ ...BASE, request: LONG_ASK });
    await flush();
    expect(outcome.usage).toMatchObject({ inputTokens: 0, outputTokens: 500 });
  });
});

describe('managed accounting hardening', () => {
  it('a non-streamed upstream that sends no usage is settled at an estimate, flagged estimated', async () => {
    installHost();
    wire({ complete: [{ usage: undefined, content: 'a reply of some length' }] });
    await executeModelCall({ ...BASE, request: ASK });
    await flush();
    expect(leases[0].settle).toHaveBeenCalledTimes(1);
    const booked = leases[0].settle.mock.calls[0][0];
    expect(booked.inputTokens).toBeGreaterThan(0);
    expect(booked.outputTokens).toBeGreaterThan(0);
    expect(booked.estimated).toBe(true);
  });

  it('caller passthrough (vendor limit keys included) never reaches a managed provider', async () => {
    installHost({ cap: 50 });
    stubModel(model({ settings: { maxTokens: 512, allowUnknownPassthrough: true, requestDefaults: { top_k: 5, max_new_tokens: 999 } } }));
    const { createNativeChatClient } = wire();
    await executeModelCall({
      ...BASE,
      request: ASK,
      invocationBody: { max_new_tokens: 100000, num_predict: 100000, generation_config: { maxOutputTokens: 9e5 }, custom_flag: true },
    } as never);
    await flush();
    const extra = createNativeChatClient.mock.calls[0][0].modelSettings.extraBody ?? {};
    expect(extra).not.toHaveProperty('max_new_tokens');
    expect(extra).not.toHaveProperty('num_predict');
    expect(extra).not.toHaveProperty('generation_config');
    expect(extra).not.toHaveProperty('custom_flag');
  });

  it('a streamed outcome dropped before its first read settles the hold at the estimated prompt (never frozen, never free)', async () => {
    installHost();
    wire();
    const outcome = await executeModelCall({ ...BASE, request: ASK, stream: true });
    await outcome.stream!.return();
    await flush();
    expect(leases[0].settle).toHaveBeenCalledTimes(1);
    expect(leases[0].settle).toHaveBeenCalledWith({ inputTokens: ASK_ESTIMATE, outputTokens: 0, estimated: true });
    expect(leases[0].release).not.toHaveBeenCalled();
  });
});

describe('managed upstream error text', () => {
  const leaky = Object.assign(new Error('Upstream error: deployment ops-secret-east at https://ops.example.test failed'), { status: 429 });

  it('is not shown to the tenant for a non-streamed call', async () => {
    installHost();
    wire({ complete: [leaky] });
    const failure = await executeModelCall({ ...BASE, request: ASK }).catch((error) => error);
    const body = normalizeInferenceError(failure);
    expect(body.status).toBe(429);
    expect(JSON.stringify(body)).not.toMatch(/ops-secret|example\.test/i);
  });

  it('is not shown for a streamed failure either', async () => {
    installHost();
    wire({ stream: async function* () { yield { id: 'c1', model: 'gpt-4o', delta: { content: 'x' } }; throw leaky; } });
    const outcome = await executeModelCall({ ...BASE, request: ASK, stream: true });
    const events = await collect(outcome.stream!);
    expect(JSON.stringify(events)).not.toMatch(/ops-secret|example\.test/i);
  });

  it.each([401, 403, 404])('an upstream %i (operator setup) reaches the tenant as model unavailable, naming no credentials', async (status) => {
    installHost();
    resetAllCircuits(); // earlier failures of the same route must not open its breaker
    wire({ complete: [Object.assign(new Error('Incorrect API key provided'), { status })] });
    const body = normalizeInferenceError(await executeModelCall({ ...BASE, request: ASK }).catch((error) => error));
    expect(body).toMatchObject({ status: 503, error: { message: 'This model is not available right now.', type: 'server_error' } });
    expect(JSON.stringify(body)).not.toMatch(/credential|api.?key|authentication|permission|not_found/i);
  });

  it('keeps an upstream 401 as the provider authentication error for a model that is not managed', async () => {
    wire({ complete: [Object.assign(new Error('Incorrect API key provided'), { status: 401 })] });
    const body = normalizeInferenceError(await executeModelCall({ ...BASE, request: ASK }).catch((error) => error));
    expect(body).toMatchObject({ status: 401, error: { code: 'invalid_api_key' } });
  });

  it('is unchanged for a call that is not managed', async () => {
    wire({ complete: [leaky] });
    const failure = await executeModelCall({ ...BASE, request: ASK }).catch((error) => error);
    expect(normalizeInferenceError(failure).error.message).toMatch(/ops-secret/);
  });
});

// ── managed routes ───────────────────────────────────────────────────────

describe('managed routes', () => {
  const usageRows = () => (logModelUsage as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[2] as Record<string, unknown>);

  /**
   * Route A answers with `first` (an error or a result), route B with `second`. Each runtime is told apart by the
   * connection id it was built for; `created` records what each client was created for.
   */
  function wireRoutes(first: Record<string, unknown> | Error, second: Record<string, unknown> = {}) {
    const down = wire({ complete: [first] });
    const up = wire({ complete: [second] });
    const created: Array<{ connectionId?: string; modelId: string }> = [];
    (buildModelRuntime as ReturnType<typeof vi.fn>).mockImplementation(async (
      _db: string, _tenant: string, _providerKey: string, _project: unknown, options?: { managedConnectionId?: string },
    ) => ({
      runtime: {
        createNativeChatClient: vi.fn(async (args: { modelId: string }) => {
          created.push({ connectionId: options?.managedConnectionId, modelId: args.modelId });
          return options?.managedConnectionId === 'conn-a' ? down.client : up.client;
        }),
      },
      record: { key: 'prov', driver: 'openai', type: 'model' },
    }));
    return { created };
  }

  /** Route order is the host's order when the draw is 0. */
  async function callInOrder(request: Record<string, unknown> = ASK) {
    const originalRandom = Math.random;
    Math.random = () => 0;
    try {
      const outcome = await executeModelCall({ ...BASE, request: request as never });
      await flush();
      return outcome;
    } finally {
      Math.random = originalRandom;
    }
  }

  it('the first route fails with 429 and the second serves it, built from its own connection and upstream model id', async () => {
    installHost({ routes: [ROUTE_A, ROUTE_B] });
    const { created } = wireRoutes(Object.assign(new Error('rate limited'), { status: 429 }));

    const outcome = await callInOrder();

    expect(outcome.result?.response.content).toBe('hi');
    expect(created).toEqual([
      { connectionId: 'conn-a', modelId: 'gpt-4o' },
      { connectionId: 'conn-b', modelId: 'upstream-b' },
    ]);
    // Every build is the metered kind.
    for (const call of (buildModelRuntime as ReturnType<typeof vi.fn>).mock.calls) {
      expect(call[4]).toMatchObject({ allowManaged: true });
    }
    expect(reserveCalls.map((call) => [call.providerKey, call.modelId, call.routeId])).toEqual([
      ['prov', 'gpt-4o', 'route-a'],
      ['prov', 'gpt-4o', 'route-b'],
    ]);
  });

  it('an empty route list refuses with 503, makes no upstream call and reserves nothing', async () => {
    const host = installHost({ routes: [] });
    const { client } = wire();

    const failure = await executeModelCall({ ...BASE, request: ASK }).catch((error) => error);

    expect(failure).toMatchObject({ status: 503, message: 'This model is not available right now.' });
    expect(host.reserve).not.toHaveBeenCalled();
    expect(buildModelRuntime).not.toHaveBeenCalled();
    expect(client.complete).not.toHaveBeenCalled();

    const streamFailure = await executeModelCall({ ...BASE, request: ASK, stream: true }).catch((error) => error);
    expect(streamFailure).toMatchObject({ status: 503, message: 'This model is not available right now.' });
    expect(host.reserve).not.toHaveBeenCalled();
  });

  it('a runtime that cannot be built for a route never shows its cause', async () => {
    installHost();
    (buildModelRuntime as ReturnType<typeof vi.fn>).mockRejectedValue(
      Object.assign(new Error('connection conn-a refused at https://ops.example.test'), { status: 502 }),
    );

    const failure = await executeModelCall({ ...BASE, request: ASK }).catch((error) => error);

    expect(normalizeInferenceError(failure).error.message).toBe('Managed model provider request failed.');
    expect(JSON.stringify(normalizeInferenceError(failure))).not.toMatch(/conn-a|example\.test/);
  });

  it('usage rows and the wire response carry the public identity and nothing about the route', async () => {
    installHost({ routes: [ROUTE_A, ROUTE_B] });
    wireRoutes(
      Object.assign(new Error('overloaded'), { status: 503 }),
      { providerFields: { system_fingerprint: 'fp_upstream', service_tier: 'tier-x' } },
    );

    const outcome = await callInOrder();

    expect(JSON.stringify(usageRows())).not.toMatch(/route-a|route-b|conn-a|conn-b|upstream-b|fp_upstream|failedOver/);
    const wireBody = outcome.wire as Record<string, unknown>;
    expect(wireBody.model).toBe('gpt-4o');
    expect(wireBody.system_fingerprint).not.toBe('fp_upstream');
    expect(wireBody).not.toHaveProperty('service_tier');
    expect(usageRows().every((row) => (row.providerRequest as { model?: string }).model === 'm')).toBe(true);
  });

  it('stored replicas of a managed model are ignored', async () => {
    installHost({ routes: [ROUTE_A] });
    stubModel(model({ replicas: [{ providerKey: 'other', modelId: 'x', weight: 1 }] }));
    wire();

    await executeModelCall({ ...BASE, request: ASK });
    await flush();

    expect(reserveCalls.map((call) => call.providerKey)).toEqual(['prov']);
    expect(JSON.stringify(usageRows())).not.toMatch(/other|"replica"/);
  });

  it('a provider error finish of a managed call names no upstream reason', async () => {
    installHost();
    wire({ complete: [{ finishReason: 'error', rawFinishReason: 'MALFORMED_FUNCTION_CALL', content: null }] });

    const failure = await executeModelCall({ ...BASE, request: ASK }).catch((error) => error);
    await flush();

    expect(failure.message).toBe('The model stopped before completing the response.');
    expect(failure.code).toBe('provider_error');
    expect(JSON.stringify(usageRows())).not.toMatch(/MALFORMED|malformed_function_call/i);
  });

  it('an unmanaged model with stored replicas fails over as before and passes no connection id', async () => {
    installHost({ managed: () => false });
    stubModel(model({
      replicas: [{ providerKey: 'a', modelId: 'gpt-4o', weight: 1000 }, { providerKey: 'b', modelId: 'gpt-4o', weight: 1 }],
    }));
    const down = wire({ complete: [Object.assign(new Error('overloaded'), { status: 503 })] });
    const up = wire();
    (buildModelRuntime as ReturnType<typeof vi.fn>).mockImplementation(async (_db: string, _tenant: string, providerKey: string) => ({
      runtime: { createNativeChatClient: vi.fn().mockResolvedValue(providerKey === 'a' ? down.client : up.client) },
      record: { key: providerKey, driver: 'openai', type: 'model' },
    }));

    const outcome = await callInOrder();

    expect(outcome.result?.response.content).toBe('hi');
    const calls = (buildModelRuntime as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.map((call) => call[2])).toEqual(['a', 'b']);
    for (const call of calls) expect(call[4].managedConnectionId).toBeUndefined();
  });
});
