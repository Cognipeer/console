/**
 * Token usage at the gateway boundary: one rule for every provider family
 * (prompt includes the cache-read and cache-write parts, completion includes the
 * reasoning, all subsets that never add on top), and the OpenAI `usage` object that
 * rule feeds.
 */

import { describe, expect, it } from 'vitest';
import {
  estimateInputTokens,
  estimateTokensFromText,
  fromWireUsage,
  toGatewayUsage,
  toWireUsage,
  withEstimatedCounts,
} from '@/lib/services/models/gatewayUsage';
import { wireFinishReason } from '@/lib/services/models/gatewayStream';
import { calculateCost } from '@/lib/services/models/usageLogger';

const native = (over: Record<string, number> = {}) => ({
  inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0, cachedWriteTokens: 0, cachedOutputTokens: 0, reasoningTokens: 0,
  ...over,
});

describe('toGatewayUsage', () => {
  it('OpenAI family: the provider already counts the prompt with its cached part and the completion with its reasoning', () => {
    for (const driver of ['openai', 'azure', 'together', 'openai-compatible']) {
      expect(toGatewayUsage(driver, native({ inputTokens: 100, outputTokens: 40, totalTokens: 140, cachedInputTokens: 60, reasoningTokens: 12 })))
        .toEqual({ inputTokens: 100, outputTokens: 40, totalTokens: 140, cachedInputTokens: 60, reasoningTokens: 12 });
    }
  });

  it('derives the total when the provider sent none', () => {
    expect(toGatewayUsage('openai', native({ inputTokens: 5, outputTokens: 7 }))).toMatchObject({ totalTokens: 12 });
  });

  it('Anthropic / Bedrock: the uncached prompt is topped up with the cache reads and writes, which stay subsets', () => {
    for (const driver of ['anthropic', 'bedrock']) {
      expect(toGatewayUsage(driver, native({ inputTokens: 20, outputTokens: 5, totalTokens: 25, cachedInputTokens: 500, cachedWriteTokens: 30 })))
        .toEqual({ inputTokens: 550, outputTokens: 5, totalTokens: 555, cachedInputTokens: 500, cachedWriteTokens: 30 });
    }
  });

  it('OpenAI family: a cache write a proxy reports (OpenRouter, LiteLLM) passes through as a subset of the prompt', () => {
    expect(toGatewayUsage('openai-compatible', native({ inputTokens: 1000, outputTokens: 10, totalTokens: 1010, cachedInputTokens: 200, cachedWriteTokens: 700 })))
      .toEqual({ inputTokens: 1000, outputTokens: 10, totalTokens: 1010, cachedInputTokens: 200, cachedWriteTokens: 700 });
  });

  it('Vertex Gemini: thinking tokens are billed as output, so they are in the completion and stay the reasoning subset', () => {
    expect(toGatewayUsage('vertex', native({ inputTokens: 30, outputTokens: 10, totalTokens: 90, cachedInputTokens: 5, reasoningTokens: 50 })))
      .toEqual({ inputTokens: 30, outputTokens: 60, totalTokens: 90, cachedInputTokens: 5, reasoningTokens: 50 });
  });

  it('omits the cached and reasoning keys when they are zero, and survives a missing usage', () => {
    const usage = toGatewayUsage('openai', native({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }));
    expect(usage).not.toHaveProperty('cachedInputTokens');
    expect(usage).not.toHaveProperty('cachedWriteTokens');
    expect(usage).not.toHaveProperty('reasoningTokens');
    expect(toGatewayUsage('openai', undefined)).toEqual({});
  });

  it('reasoning never reaches the cost: a cached prompt is billed once, the reasoning not at all on top', () => {
    const pricing = { inputTokenPer1M: 10, outputTokenPer1M: 30, cachedTokenPer1M: 1 };
    const withReasoning = calculateCost(pricing, toGatewayUsage('openai', native({ inputTokens: 1000, outputTokens: 400, totalTokens: 1400, cachedInputTokens: 600, reasoningTokens: 300 })));
    const without = calculateCost(pricing, toGatewayUsage('openai', native({ inputTokens: 1000, outputTokens: 400, totalTokens: 1400, cachedInputTokens: 600 })));
    expect(withReasoning).toEqual(without);
    // 400 uncached x $10/1M + 400 output x $30/1M + 600 cached x $1/1M
    expect(withReasoning.totalCost).toBeCloseTo(0.004 + 0.012 + 0.0006, 8);
  });

  it('an Anthropic cache read is billed at the cached rate, not as fresh input', () => {
    const pricing = { inputTokenPer1M: 3, outputTokenPer1M: 15, cachedTokenPer1M: 0.3 };
    const cost = calculateCost(pricing, toGatewayUsage('anthropic', native({ inputTokens: 100, outputTokens: 10, cachedInputTokens: 10_000 })));
    expect(cost.inputCost).toBeCloseTo(100 * 3 / 1e6, 10);
    expect(cost.cachedCost).toBeCloseTo(10_000 * 0.3 / 1e6, 10);
  });

  it('an Anthropic cache write is billed once, at the cache-write rate', () => {
    const pricing = { inputTokenPer1M: 2, outputTokenPer1M: 10, cachedTokenPer1M: 0.1, cacheWriteTokenPer1M: 2.5 };
    const cost = calculateCost(pricing, toGatewayUsage('anthropic', native({ inputTokens: 1000, outputTokens: 100, cachedInputTokens: 400_000, cachedWriteTokens: 60_000 })));
    expect(cost.inputCost).toBeCloseTo(1000 * 2 / 1e6, 12);
    expect(cost.cachedCost).toBeCloseTo(400_000 * 0.1 / 1e6, 12);
    expect(cost.cacheWriteCost).toBeCloseTo(60_000 * 2.5 / 1e6, 12);
    expect(cost.totalCost).toBeCloseTo((1000 * 2 + 400_000 * 0.1 + 60_000 * 2.5 + 100 * 10) / 1e6, 12);
  });
});

describe('the OpenAI usage object', () => {
  it('shows reasoning as a subset of completion tokens and the cached part of the prompt', () => {
    expect(toWireUsage({ inputTokens: 100, outputTokens: 40, totalTokens: 140, cachedInputTokens: 60, reasoningTokens: 12 })).toEqual({
      prompt_tokens: 100,
      completion_tokens: 40,
      cached_tokens: 60,
      total_tokens: 140,
      prompt_tokens_details: { cached_tokens: 60 },
      completion_tokens_details: { reasoning_tokens: 12 },
    });
  });

  it('round-trips through the stored form', () => {
    const usage = { inputTokens: 100, outputTokens: 40, totalTokens: 140, cachedInputTokens: 60, reasoningTokens: 12 };
    expect(fromWireUsage(toWireUsage(usage))).toEqual(usage);
    expect(fromWireUsage(undefined)).toEqual({});
  });

  it('carries a cache write in prompt_tokens_details.cache_write_tokens, round trip included', () => {
    const usage = { inputTokens: 1000, outputTokens: 10, totalTokens: 1010, cachedInputTokens: 200, cachedWriteTokens: 700 };
    expect(toWireUsage(usage)).toMatchObject({
      prompt_tokens: 1000,
      cached_tokens: 200,
      prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 700 },
    });
    expect(toWireUsage({ inputTokens: 5, outputTokens: 1, cachedWriteTokens: 3 })).toMatchObject({
      prompt_tokens_details: { cache_write_tokens: 3 },
    });
    expect(fromWireUsage(toWireUsage(usage))).toEqual(usage);
  });

  it('estimates a prompt at chars/4 over its text, tool-call arguments and tool definitions', () => {
    const tools = [{ type: 'function', function: { name: 'f', parameters: {} } }];
    const messages = [
      { role: 'system', content: 'abcd' },
      { role: 'user', content: [{ type: 'text', text: 'efgh' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ab', arguments: '{"x":1}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'ijkl' },
    ];
    const chars = 4 + 4 + 2 + '{"x":1}'.length + 4 + JSON.stringify(tools).length;
    expect(estimateInputTokens(messages, tools)).toBe(Math.ceil(chars / 4));
    expect(estimateInputTokens(undefined)).toBe(0);
    expect(estimateInputTokens([])).toBe(0);
  });

  it('estimates output at chars/4, the quota pre-flight rule', () => {
    expect(estimateTokensFromText('')).toBe(0);
    expect(estimateTokensFromText('abcd')).toBe(1);
    expect(estimateTokensFromText('abcde')).toBe(2);
  });
});

describe('withEstimatedCounts (a managed call\'s missing counts, each on its own)', () => {
  const estimate = { inputTokens: () => 4000, outputTokens: () => 300 };

  it('fills a missing prompt from the estimate and keeps a measured output, flagged', () => {
    expect(withEstimatedCounts({ inputTokens: 0, outputTokens: 500, totalTokens: 500 }, estimate))
      .toEqual({ usage: { inputTokens: 4000, outputTokens: 500, totalTokens: 4500 }, estimated: true });
    expect(withEstimatedCounts({ outputTokens: 500 }, estimate).usage.inputTokens).toBe(4000);
  });

  it('estimates both counts when neither was reported, and never goes below the cache counts the upstream did report', () => {
    expect(withEstimatedCounts({}, estimate).usage).toEqual({ inputTokens: 4000, outputTokens: 300, totalTokens: 4300 });
    expect(withEstimatedCounts({}, estimate, { input: false, output: false }).usage).toEqual({ inputTokens: 4000, outputTokens: 300, totalTokens: 4300 });
    expect(withEstimatedCounts({ cachedInputTokens: 5000, cachedWriteTokens: 100, outputTokens: 10 }, estimate).usage)
      .toMatchObject({ inputTokens: 5100, outputTokens: 10 });
  });

  it('an upstream that reported no prompt count is estimated even when the SDK made the prompt its cache counts', () => {
    // The SDK's mapping of {out 500, read 1000, write 500} without a prompt count.
    const mapped = { inputTokens: 1500, outputTokens: 500, totalTokens: 2000, cachedInputTokens: 1000, cachedWriteTokens: 500 };
    expect(withEstimatedCounts(mapped, estimate, { input: false, output: true })).toEqual({
      usage: { ...mapped, inputTokens: 4000, totalTokens: 4500 },
      estimated: true,
    });
    // Reported (an explicit uncached 0 with cache counts) or not known: the count stands.
    expect(withEstimatedCounts(mapped, estimate, { input: true, output: true })).toEqual({ usage: mapped, estimated: false });
    expect(withEstimatedCounts(mapped, estimate)).toEqual({ usage: mapped, estimated: false });
  });

  it('a reported prompt with no completion count takes the completion from the upstream\'s own total (PR Master: 10000 + total 20000)', () => {
    const mapped = { inputTokens: 10_000, outputTokens: 0, totalTokens: 20_000 };
    expect(withEstimatedCounts(mapped, { inputTokens: () => 1, outputTokens: () => 7 }, { input: true, output: false })).toEqual({
      usage: { inputTokens: 10_000, outputTokens: 10_000, totalTokens: 20_000 },
      estimated: true,
    });
  });

  it('with no total beyond the prompt, a missing completion is the estimate of what was generated; the prompt stays measured', () => {
    // No total (the SDK made it prompt + 0), or a total the SDK recomputed after folding the cache.
    expect(withEstimatedCounts({ inputTokens: 10_000, outputTokens: 0, totalTokens: 10_000 }, estimate, { input: true, output: false }))
      .toEqual({ usage: { inputTokens: 10_000, outputTokens: 300, totalTokens: 10_300 }, estimated: true });
    // A missing prompt and a missing completion: the total says nothing about the completion then.
    expect(withEstimatedCounts({ inputTokens: 1500, outputTokens: 0, totalTokens: 9000, cachedInputTokens: 1500 }, estimate, { input: false, output: false }).usage)
      .toMatchObject({ inputTokens: 4000, outputTokens: 300, totalTokens: 4300 });
  });

  it('a reported 0 completion stays 0, next to a reported or a missing prompt', () => {
    const usage = { inputTokens: 10_000, outputTokens: 0, totalTokens: 10_000 };
    expect(withEstimatedCounts(usage, estimate, { input: true, output: true })).toEqual({ usage, estimated: false });
    expect(withEstimatedCounts({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }, estimate, { input: false, output: true }).usage)
      .toEqual({ inputTokens: 4000, outputTokens: 0, totalTokens: 4000 });
  });

  it('leaves measured counts exactly as they are, without computing an estimate', () => {
    let asked = 0;
    const counting = { inputTokens: () => { asked += 1; return 4000; }, outputTokens: () => { asked += 1; return 1; } };
    const usage = { inputTokens: 1, outputTokens: 0, totalTokens: 1 };
    const out = withEstimatedCounts(usage, counting);
    expect(out).toEqual({ usage, estimated: false });
    expect(out.usage).toBe(usage);
    expect(withEstimatedCounts(usage, counting, { input: true, output: true }).usage).toBe(usage);
    expect(asked).toBe(0);
  });
});

describe('wireFinishReason', () => {
  it.each([
    // OpenAI-schema upstreams: their own word, including the ones only some servers invent.
    ['openai', 'stop', 'stop', 'stop'],
    ['openai', 'length', 'length', 'length'],
    ['openai', 'tool_calls', 'tool_calls', 'tool_calls'],
    ['openai', 'function_call', 'stop', 'function_call'],
    ['azure', 'content_filter', 'content_filter', 'content_filter'],
    ['openai-compatible', 'eos_token', 'stop', 'eos_token'],
    ['together', 'eos', 'stop', 'eos'],
    // Providers with their own vocabulary: OpenAI's.
    ['anthropic', 'end_turn', 'stop', 'stop'],
    ['anthropic', 'tool_use', 'tool_calls', 'tool_calls'],
    ['anthropic', 'max_tokens', 'length', 'length'],
    ['anthropic', 'stop_sequence', 'stop', 'stop'],
    ['anthropic', 'refusal', 'stop', 'content_filter'],
    ['bedrock', 'guardrail_intervened', 'stop', 'content_filter'],
    ['bedrock', 'content_filtered', 'content_filter', 'content_filter'],
    ['bedrock', 'tool_use', 'tool_calls', 'tool_calls'],
    ['vertex', 'STOP', 'stop', 'stop'],
    ['vertex', 'MAX_TOKENS', 'length', 'length'],
    ['vertex', 'SAFETY', 'stop', 'content_filter'],
    // Nothing from the upstream.
    ['openai', undefined, 'stop', 'stop'],
    ['anthropic', undefined, 'tool_calls', 'tool_calls'],
    ['anthropic', undefined, 'error', 'stop'],
  ] as const)('%s %s (SDK: %s) is %s on the wire', (driver, raw, sdk, wire) => {
    expect(wireFinishReason(driver, raw, sdk)).toBe(wire);
  });
});
