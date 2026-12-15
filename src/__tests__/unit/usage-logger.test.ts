/**
 * Unit tests — Usage Logger
 * calculateCost is a pure function; logModelUsage is tested with mocked DB.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { IModel, IModelPricing } from '@/lib/database';

// ── Mocks ─────────────────────────────────────────────────────────────────────

vi.mock('@/lib/database', () => {
  const getDatabase = vi.fn();
  return {
    getDatabase,
    // Same shape as the real runWithTenantScope on a provider without runWithTenant: switch, then run.
    runWithTenantScope: async (tenant: string, fn: (db: unknown) => unknown) => {
      const db = await getDatabase() as { switchToTenant: (t: string) => Promise<void> };
      await db.switchToTenant(tenant);
      return fn(db);
    },
  };
});

vi.mock('@/lib/services/models/dynamicRoutingState', () => ({
  recordRoutedUsage: vi.fn().mockResolvedValue(undefined),
}));

import { getDatabase } from '@/lib/database';
import { createMockDb } from '../helpers/db.mock';
import { calculateCost, logModelUsage } from '@/lib/services/models/usageLogger';
import { recordRoutedUsage } from '@/lib/services/models/dynamicRoutingState';

// ── Fixtures ──────────────────────────────────────────────────────────────────

const PRICING: IModelPricing = {
  currency: 'USD',
  inputTokenPer1M: 5.0,
  outputTokenPer1M: 15.0,
  cachedTokenPer1M: 0.5,
};

const PRICING_NO_CACHE: IModelPricing = {
  currency: 'USD',
  inputTokenPer1M: 3.0,
  outputTokenPer1M: 12.0,
};

const MOCK_MODEL: IModel = {
  _id: 'model-1',
  tenantId: 'tenant-1',
  projectId: 'proj-1',
  key: 'gpt-4o',
  name: 'GPT-4o',
  modelId: 'gpt-4o',
  category: 'llm',
  providerKey: 'openai',
  status: 'active',
  pricing: PRICING,
  createdBy: 'user-1',
} as unknown as IModel;

// ── calculateCost (pure function) ─────────────────────────────────────────────

describe('calculateCost', () => {
  it('computes costs correctly for basic usage', () => {
    const result = calculateCost(PRICING, {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cachedInputTokens: 0,
    });
    expect(result.inputCost).toBeCloseTo(5.0);
    expect(result.outputCost).toBeCloseTo(15.0);
    expect(result.cachedCost).toBeCloseTo(0);
    expect(result.totalCost).toBeCloseTo(20.0);
    expect(result.currency).toBe('USD');
  });

  it('computes cached token cost', () => {
    const result = calculateCost(PRICING, {
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 2_000_000,
    });
    expect(result.cachedCost).toBeCloseTo(1.0);
  });

  it('does not bill cached tokens twice — they are a subset of the prompt count', () => {
    // OpenAI reports prompt_tokens=1M *including* cached_tokens=800k. Charging
    // the whole prompt at the input rate and then adding the cached portion
    // would price a cache hit above an uncached call.
    const result = calculateCost(PRICING, {
      inputTokens: 1_000_000,
      outputTokens: 0,
      cachedInputTokens: 800_000,
    });

    expect(result.inputCost).toBeCloseTo(1.0); // 200k uncached @ $5/1M
    expect(result.cachedCost).toBeCloseTo(0.4); // 800k cached @ $0.5/1M
    expect(result.totalCost).toBeCloseTo(1.4);
    expect(result.totalCost).toBeLessThan(
      calculateCost(PRICING, { inputTokens: 1_000_000, outputTokens: 0 }).totalCost,
    );
  });

  it('never lets a malformed cached count push the input cost negative', () => {
    const result = calculateCost(PRICING, {
      inputTokens: 1000,
      cachedInputTokens: 5000,
    });
    expect(result.inputCost).toBe(0);
  });

  it('handles zero usage gracefully', () => {
    const result = calculateCost(PRICING, {
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
    });
    expect(result.totalCost).toBe(0);
  });

  it('handles missing optional token fields', () => {
    const result = calculateCost(PRICING, {});
    expect(result.inputCost).toBe(0);
    expect(result.outputCost).toBe(0);
    expect(result.cachedCost).toBe(0);
    expect(result.totalCost).toBe(0);
  });

  it('handles pricing with no cachedTokenPer1M field', () => {
    const result = calculateCost(PRICING_NO_CACHE, {
      inputTokens: 1_000_000,
      outputTokens: 500_000,
    });
    expect(result.inputCost).toBeCloseTo(3.0);
    expect(result.outputCost).toBeCloseTo(6.0);
    expect(result.cachedCost).toBe(0); // defaults to 0
  });

  it('uses correct currency from pricing', () => {
    const eurPricing: IModelPricing = { ...PRICING, currency: 'EUR' };
    const result = calculateCost(eurPricing, { inputTokens: 1000 });
    expect(result.currency).toBe('EUR');
  });

  it('calculates partial million tokens proportionally', () => {
    const result = calculateCost(PRICING, {
      inputTokens: 500_000,  // half a million
      outputTokens: 250_000, // quarter million
    });
    expect(result.inputCost).toBeCloseTo(2.5);
    expect(result.outputCost).toBeCloseTo(3.75);
  });

  it('returns totalCost as sum of all costs', () => {
    const result = calculateCost(PRICING, {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cachedInputTokens: 1_000_000,
    });
    expect(result.totalCost).toBeCloseTo(result.inputCost + result.outputCost + result.cachedCost);
  });
});

describe('calculateCost — cache prices', () => {
  // Claude Sonnet 5.5 list prices: $2 input, $10 output, $0.10 cache read, $2.50 5-minute cache write.
  const SONNET: IModelPricing = {
    currency: 'USD',
    inputTokenPer1M: 2,
    outputTokenPer1M: 10,
    cachedTokenPer1M: 0.1,
    cacheWriteTokenPer1M: 2.5,
  };

  it('prices every slice of the prompt at its own rate (the prod incident turn)', () => {
    // 1,000 uncached + 418,987 read + 58,736 written = 478,723 prompt tokens; 16,100 out.
    const result = calculateCost(SONNET, {
      inputTokens: 478_723,
      cachedInputTokens: 418_987,
      cachedWriteTokens: 58_736,
      outputTokens: 16_100,
    });
    expect(result.inputCost).toBeCloseTo(0.002, 9);
    expect(result.cachedCost).toBeCloseTo(0.0418987, 9);
    expect(result.cacheWriteCost).toBeCloseTo(0.14684, 9);
    expect(result.outputCost).toBeCloseTo(0.161, 9);
    expect(result.totalCost).toBeCloseTo(0.3517387, 9);
    expect(result.totalCost).toBeCloseTo(result.inputCost + result.cachedCost + result.cacheWriteCost + result.outputCost, 12);
    expect(result.assumedRates).toBeUndefined();
  });

  it('bills cache reads at the input rate when no cache price was entered — never as free', () => {
    for (const cachedTokenPer1M of [undefined, 0, null as unknown as number, Number.NaN]) {
      const result = calculateCost({ ...SONNET, cachedTokenPer1M }, {
        inputTokens: 1_000_000,
        cachedInputTokens: 800_000,
      });
      expect(result.inputCost).toBeCloseTo(0.4); // 200k uncached @ $2
      expect(result.cachedCost).toBeCloseTo(1.6); // 800k read @ $2 (input rate)
      expect(result.totalCost).toBeCloseTo(2.0); // exactly the uncached price of the prompt
      expect(result.assumedRates).toEqual(['cacheRead']);
    }
  });

  it('bills cache writes at the input rate when no cache-write price was entered', () => {
    const result = calculateCost({ ...SONNET, cacheWriteTokenPer1M: undefined }, {
      inputTokens: 1_000_000,
      cachedWriteTokens: 300_000,
    });
    expect(result.inputCost).toBeCloseTo(1.4); // 700k uncached @ $2
    expect(result.cacheWriteCost).toBeCloseTo(0.6); // 300k written @ $2 (input rate)
    expect(result.totalCost).toBeCloseTo(2.0); // a write is a subset: no double billing
    expect(result.assumedRates).toEqual(['cacheWrite']);
  });

  it('bills a cache write at its premium rate when one was entered', () => {
    const result = calculateCost(SONNET, { inputTokens: 1_000_000, cachedWriteTokens: 1_000_000 });
    expect(result.inputCost).toBe(0);
    expect(result.cacheWriteCost).toBeCloseTo(2.5);
    expect(result.totalCost).toBeCloseTo(2.5);
  });

  it('assumes nothing for a free model', () => {
    const result = calculateCost({ inputTokenPer1M: 0, outputTokenPer1M: 0 }, {
      inputTokens: 1000,
      cachedInputTokens: 500,
      cachedWriteTokens: 200,
    });
    expect(result.totalCost).toBe(0);
    expect(result.assumedRates).toBeUndefined();
  });

  it('flags an assumed rate only for the cache slices the call actually had', () => {
    const noCachePrices: IModelPricing = { inputTokenPer1M: 2, outputTokenPer1M: 10 };
    expect(calculateCost(noCachePrices, { inputTokens: 1000, outputTokens: 10 }).assumedRates).toBeUndefined();
    expect(calculateCost(noCachePrices, { inputTokens: 1000, cachedInputTokens: 10, cachedWriteTokens: 10 }).assumedRates)
      .toEqual(['cacheRead', 'cacheWrite']);
  });

  it('keeps a malformed split from pushing the uncached input negative, and prices each slice in full', () => {
    const result = calculateCost(SONNET, { inputTokens: 100, cachedInputTokens: 10_000, cachedWriteTokens: 1_000 });
    expect(result.inputCost).toBe(0);
    expect(result.cachedCost).toBeCloseTo(0.001);
    expect(result.cacheWriteCost).toBeCloseTo(0.0025);
  });
});

describe('resolveTokenRates', () => {
  it('treats a blank, zero or null cache price as not entered', async () => {
    const { resolveTokenRates, hasCacheReadPrice, hasCacheWritePrice } = await import('@/lib/services/models/pricingRates');
    expect(resolveTokenRates({ inputTokenPer1M: 3, outputTokenPer1M: 15 })).toEqual({
      input: 3, output: 15, cacheRead: 3, cacheWrite: 3, cacheReadAssumed: true, cacheWriteAssumed: true,
    });
    expect(resolveTokenRates({ inputTokenPer1M: 3, outputTokenPer1M: 15, cachedTokenPer1M: 0.3, cacheWriteTokenPer1M: 3.75 })).toEqual({
      input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheReadAssumed: false, cacheWriteAssumed: false,
    });
    expect(hasCacheReadPrice({ cachedTokenPer1M: 0 })).toBe(false);
    expect(hasCacheReadPrice({ cachedTokenPer1M: null as unknown as number })).toBe(false);
    expect(hasCacheReadPrice({ cachedTokenPer1M: 0.1 })).toBe(true);
    expect(hasCacheReadPrice(undefined)).toBe(false);
    expect(hasCacheWritePrice({ cacheWriteTokenPer1M: 2.5 })).toBe(true);
    expect(hasCacheWritePrice({ cacheWriteTokenPer1M: -1 })).toBe(false);
  });
});

// ── logModelUsage ─────────────────────────────────────────────────────────────

describe('logModelUsage', () => {
  let db: ReturnType<typeof createMockDb>;

  beforeEach(() => {
    vi.clearAllMocks();
    db = createMockDb();
    (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  });

  it('stamps the agent run on the row: agent, channel, conversation, turn, run and trace session', async () => {
    await logModelUsage('tenant_acme', MOCK_MODEL, {
      requestId: 'req-run',
      route: 'agent.chat',
      status: 'success',
      providerRequest: {},
      providerResponse: {},
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      agentKey: 'helper',
      channel: 'dashboard',
      run: { conversationId: 'conv-1', turnId: 'turn-1', runId: 'run-1', traceSessionId: 'sess-1' },
    });
    expect(db.createModelUsageLog.mock.calls[0][0]).toMatchObject({
      agentKey: 'helper', channel: 'dashboard', conversationId: 'conv-1', turnId: 'turn-1', runId: 'run-1', traceSessionId: 'sess-1',
    });
    // A run that has not learned its turn yet stamps what it knows; nothing is written as undefined.
    await logModelUsage('tenant_acme', MOCK_MODEL, {
      requestId: 'req-early', route: 'agent.chat', status: 'success', providerRequest: {}, providerResponse: {},
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, run: { conversationId: 'conv-1' },
    });
    const early = db.createModelUsageLog.mock.calls[1][0];
    expect(early.conversationId).toBe('conv-1');
    expect('turnId' in early).toBe(false);
  });

  it('creates a model usage log with correct fields', async () => {
    await logModelUsage('tenant_acme', MOCK_MODEL, {
      requestId: 'req-001',
      route: '/api/chat',
      status: 'success',
      providerRequest: { messages: [] },
      providerResponse: { id: 'res-001' },
      latencyMs: 450,
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        cachedInputTokens: 10,
        totalTokens: 160,
        toolCalls: 1,
      },
    });

    expect(db.createModelUsageLog).toHaveBeenCalledTimes(1);
    const payload = db.createModelUsageLog.mock.calls[0][0];

    expect(payload.requestId).toBe('req-001');
    expect(payload.route).toBe('/api/chat');
    expect(payload.status).toBe('success');
    expect(payload.inputTokens).toBe(100);
    expect(payload.outputTokens).toBe(50);
    expect(payload.cachedInputTokens).toBe(10);
    expect(payload.totalTokens).toBe(160);
    expect(payload.toolCalls).toBe(1);
    expect(payload.latencyMs).toBe(450);
    expect(payload.modelKey).toBe('gpt-4o');
    expect(payload.tenantId).toBe('tenant-1');
    expect(payload.projectId).toBe('proj-1');
  });

  describe('Dynamic LLM attribution', () => {
    const childRouting = {
      role: 'child' as const,
      routerKey: 'router',
      strategy: 'rule-based' as const,
      decision: 'rule' as const,
      chosenModelKey: 'gpt-4o',
      reason: 'matched',
    };
    const BASELINE: IModelPricing = { inputTokenPer1M: 50, outputTokenPer1M: 150 };

    it('records the baseline cost of the same usage and feeds routing state', async () => {
      await logModelUsage('tenant_acme', MOCK_MODEL, {
        requestId: 'req-r1',
        route: 'chat.completions',
        status: 'success',
        providerRequest: {},
        providerResponse: {},
        usage: { inputTokens: 1_000_000, outputTokens: 0 },
        routing: childRouting,
        routingBaselinePricing: BASELINE,
      });
      const payload = db.createModelUsageLog.mock.calls[0][0];
      expect(payload.routing?.baselineCostUsd).toBeCloseTo(50);
      expect(payload.pricingSnapshot?.totalCost).toBeCloseTo(5);
      expect(recordRoutedUsage).toHaveBeenCalledWith(
        expect.objectContaining({ modelKey: 'gpt-4o', costUsd: expect.closeTo(5, 6) }),
      );
    });

    it('does not credit a semantic-cache hit as a routing saving', async () => {
      await logModelUsage('tenant_acme', MOCK_MODEL, {
        requestId: 'req-r2',
        route: 'chat.completions',
        status: 'success',
        providerRequest: {},
        providerResponse: {},
        usage: { inputTokens: 1000, outputTokens: 100 },
        cacheHit: true,
        routing: childRouting,
        routingBaselinePricing: BASELINE,
      });
      expect(db.createModelUsageLog.mock.calls[0][0].routing?.baselineCostUsd).toBeUndefined();
    });

    it('leaves router decision rows out of routing state', async () => {
      await logModelUsage('tenant_acme', MOCK_MODEL, {
        requestId: 'req-r3',
        route: 'chat.completions.router',
        status: 'success',
        providerRequest: {},
        providerResponse: {},
        usage: {},
        routing: { ...childRouting, role: 'router' },
      });
      expect(recordRoutedUsage).not.toHaveBeenCalled();
    });
  });

  it('switches to the correct tenant database', async () => {
    await logModelUsage('tenant_acme', MOCK_MODEL, {
      requestId: 'req-002',
      route: '/api/embed',
      status: 'success',
      providerRequest: {},
      providerResponse: {},
      usage: { inputTokens: 10, outputTokens: 0 },
    });

    expect(db.switchToTenant).toHaveBeenCalledWith('tenant_acme');
  });

  it('includes pricing snapshot in the log', async () => {
    await logModelUsage('tenant_acme', MOCK_MODEL, {
      requestId: 'req-003',
      route: '/api/chat',
      status: 'success',
      providerRequest: {},
      providerResponse: {},
      usage: { inputTokens: 1_000_000, outputTokens: 0 },
    });

    const payload = db.createModelUsageLog.mock.calls[0][0];
    expect(payload.pricingSnapshot).toBeDefined();
    const snap = payload.pricingSnapshot as unknown as Record<string, unknown>;
    expect(snap['inputCost']).toBeCloseTo(5.0);
    expect(snap['currency']).toBe('USD');
  });

  it('persists the cache-write subset and never adds the cache counts into a missing total', async () => {
    await logModelUsage('tenant_acme', MOCK_MODEL, {
      requestId: 'req-cw',
      route: '/api/chat',
      status: 'success',
      providerRequest: {},
      providerResponse: {},
      usage: { inputTokens: 1000, outputTokens: 100, cachedInputTokens: 600, cachedWriteTokens: 300 },
    });
    const payload = db.createModelUsageLog.mock.calls[0][0];
    expect(payload.cachedInputTokens).toBe(600);
    expect(payload.cachedWriteTokens).toBe(300);
    expect(payload.totalTokens).toBe(1100);
    const snap = payload.pricingSnapshot as unknown as Record<string, number>;
    // PRICING has no cache-write price: the write slice bills at the $5 input rate.
    expect(snap.inputCost).toBeCloseTo((100 * 5) / 1e6, 12);
    expect(snap.cachedCost).toBeCloseTo((600 * 0.5) / 1e6, 12);
    expect(snap.cacheWriteCost).toBeCloseTo((300 * 5) / 1e6, 12);
    expect(snap.totalCost).toBeCloseTo((100 * 5 + 600 * 0.5 + 300 * 5 + 100 * 15) / 1e6, 12);
    expect((payload.pricingSnapshot as unknown as Record<string, unknown>).assumedRates).toEqual(['cacheWrite']);
  });

  it('writes a numeric cache-write count even when the usage has none (Mongo stores undefined as null)', async () => {
    await logModelUsage('tenant_acme', MOCK_MODEL, {
      requestId: 'req-cw0', route: '/api/chat', status: 'success', providerRequest: {}, providerResponse: {},
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    expect(db.createModelUsageLog.mock.calls[0][0].cachedWriteTokens).toBe(0);
  });

  it('defaults missing usage fields to 0', async () => {
    await logModelUsage('tenant_acme', MOCK_MODEL, {
      requestId: 'req-004',
      route: '/api/chat',
      status: 'error',
      providerRequest: {},
      providerResponse: {},
      errorMessage: 'timeout',
      usage: {},
    });

    const payload = db.createModelUsageLog.mock.calls[0][0];
    expect(payload.inputTokens).toBe(0);
    expect(payload.outputTokens).toBe(0);
    expect(payload.totalTokens).toBe(0);
    expect(payload.toolCalls).toBe(0);
    expect(payload.errorMessage).toBe('timeout');
    expect(payload.status).toBe('error');
  });

  it('records cacheHit flag when provided', async () => {
    await logModelUsage('tenant_acme', MOCK_MODEL, {
      requestId: 'req-005',
      route: '/api/chat',
      status: 'success',
      providerRequest: {},
      providerResponse: {},
      usage: {},
      cacheHit: true,
    });

    const payload = db.createModelUsageLog.mock.calls[0][0];
    expect(payload.cacheHit).toBe(true);
  });

  it('auto-calculates totalTokens when not provided', async () => {
    await logModelUsage('tenant_acme', MOCK_MODEL, {
      requestId: 'req-006',
      route: '/api/chat',
      status: 'success',
      providerRequest: {},
      providerResponse: {},
      usage: { inputTokens: 100, outputTokens: 50 },
    });

    const payload = db.createModelUsageLog.mock.calls[0][0];
    expect(payload.totalTokens).toBe(150);
  });

  it('redacts multimodal data URLs before persisting usage logs', async () => {
    const encodedImage = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
    await logModelUsage('tenant_acme', MOCK_MODEL, {
      requestId: 'req-007',
      route: '/api/chat',
      status: 'error',
      providerRequest: {
        messages: [{
          content: [{
            type: 'image_url',
            image_url: { url: `data:image/png;base64,${encodedImage}` },
          }],
        }],
      },
      providerResponse: { error: `Rejected data:image/png;base64,${encodedImage}` },
      errorMessage: `Rejected data:image/png;base64,${encodedImage}`,
      usage: {},
    });

    const payload = db.createModelUsageLog.mock.calls[0][0];
    expect(JSON.stringify(payload)).not.toContain(encodedImage);
    expect(JSON.stringify(payload)).toContain('data:[REDACTED];base64,[REDACTED]');
  });
});

describe('calculateCost — picture tokens of an image model', () => {
  const pricing: IModelPricing = {
    currency: 'USD',
    inputTokenPer1M: 5,
    outputTokenPer1M: 10,
    imageInputTokenPer1M: 8,
    imageOutputTokenPer1M: 30,
  };

  it('prices the picture tokens of the input and output at their own rate', () => {
    // An edit: 100 text + 1,000 picture tokens in, 4,000 picture tokens and 50 text tokens out.
    const cost = calculateCost(pricing, { inputTokens: 1_100, outputTokens: 4_050, imageInputTokens: 1_000, imageOutputTokens: 4_000 });
    expect(cost.inputCost).toBeCloseTo((100 * 5 + 1_000 * 8) / 1e6, 10);
    expect(cost.outputCost).toBeCloseTo((50 * 10 + 4_000 * 30) / 1e6, 10);
  });

  it('prices them at the text rate when the model has no picture-token price', () => {
    const cost = calculateCost({ currency: 'USD', inputTokenPer1M: 5, outputTokenPer1M: 10 }, {
      inputTokens: 1_000, outputTokens: 1_000, imageInputTokens: 600, imageOutputTokens: 1_000,
    });
    expect(cost.totalCost).toBeCloseTo((1_000 * 5 + 1_000 * 10) / 1e6, 10);
  });

  it('never counts more picture tokens than the call used', () => {
    const cost = calculateCost(pricing, { inputTokens: 10, outputTokens: 10, imageInputTokens: 500, imageOutputTokens: 500 });
    expect(cost.totalCost).toBeCloseTo((10 * 8 + 10 * 30) / 1e6, 10);
  });
});
