/**
 * A conversation title whose request the upstream refuses is asked for again, once, plainly.
 *
 * The title call is tuned for a few words: a 40-token cap, a low temperature and the lowest reasoning the model's rule
 * allows (`effort: none` for GPT-6). An upstream that refuses one of those (an OpenAI-compatible GPT-6.1 on the Responses
 * API can) used to leave every conversation with its first message as its title. A request
 * the upstream refuses as such (400/422) is now sent once more without the tuning, the way the agent's own turns reach
 * the model; an outage, a limit or a filtered message is not retried. Only the status and the model are logged.
 *
 * The real gateway core and the real agent-sdk provider run; only the network is scripted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAiCompatibleModelProviderContract } from '@/lib/providers/contracts/modelContracts';
import { completion, json, stubUpstream, flush, type Upstream, type UpstreamCall } from '../helpers/nativeGateway';

const hoisted = vi.hoisted(() => ({
  getModelByKey: vi.fn(),
  logModelUsage: vi.fn(),
  titleLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/core/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/logger')>();
  return { ...actual, createLogger: (scope: string) => (scope === 'agents:title' ? hoisted.titleLog : actual.createLogger(scope)) };
});
vi.mock('@/lib/core/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/config')>();
  return {
    ...actual,
    getConfig: () => {
      const config = actual.getConfig();
      return { ...config, gateway: { ...config.gateway, retryEnabled: false, circuitBreakerEnabled: false } };
    },
  };
});
vi.mock('@/lib/database', () => ({ getDatabase: vi.fn() }));
vi.mock('@/lib/services/models/modelService', () => ({ getModelByKey: hoisted.getModelByKey }));
vi.mock('@/lib/services/models/usageLogger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/models/usageLogger')>()),
  logModelUsage: hoisted.logModelUsage,
}));
vi.mock('@/lib/services/agents/agentSpendLimits', () => ({
  resolveAgentSpendScope: vi.fn().mockResolvedValue(undefined),
  assertAgentSpendAllowed: vi.fn().mockResolvedValue(undefined),
  agentSpendSettler: vi.fn().mockReturnValue(vi.fn()),
}));
vi.mock('@/lib/services/models/runtimeService', () => ({
  buildModelRuntime: async () => ({
    runtime: await (OpenAiCompatibleModelProviderContract.createRuntime as (ctx: unknown) => unknown)({
      tenantId: 't', projectId: 'p', providerKey: 'prov', credentials: { apiKey: 'k' }, settings: { baseUrl: 'https://llm.internal/v1' }, metadata: {},
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    }),
    record: { key: 'prov', driver: 'openai-compatible' },
  }),
}));

import { generateConversationTitle } from '@/lib/services/agents/conversationTitle';

/** A GPT-6.1 behind an OpenAI-compatible upstream on the Responses API. */
const SOL = {
  _id: 'sol', tenantId: 't', projectId: 'p', name: 'sol', key: 'sol', providerKey: 'prov', providerDriver: 'openai-compatible',
  category: 'llm', modelId: 'gpt-6.1-sol', settings: { upstreamApi: 'responses' }, pricing: {},
};
/** A chat model on Chat Completions. */
const CHAT = { ...SOL, _id: 'chat', key: 'chat', name: 'chat', modelId: 'acme-chat', settings: {} };

const responsesReply = (text: string) => ({
  id: 'resp_1', object: 'response', created_at: 1, model: 'gpt-6.1-sol', status: 'completed',
  output: [{ type: 'message', id: 'm1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }],
  usage: { input_tokens: 30, output_tokens: 4, total_tokens: 34 },
});
const answer = (call: UpstreamCall, text = 'Web search help') =>
  json(call.url.endsWith('/responses') ? responsesReply(text) : completion({ content: text, usage: { prompt_tokens: 30, completion_tokens: 4, total_tokens: 34 } }));

const SECRET_WORDS = 'deployment sol-eu-7 at https://upstream.internal';
const refusal = (status = 400, extra: Record<string, unknown> = {}) =>
  json({ error: { message: `Unsupported value for this model (${SECRET_WORDS})`, type: 'invalid_request_error', ...extra } }, status);

/** Did this request carry the title tuning (a tight cap, low thinking, a temperature)? */
const tuned = (body: UpstreamCall['body']) =>
  body.max_output_tokens !== undefined || body.max_tokens !== undefined || body.max_completion_tokens !== undefined
  || body.reasoning?.effort === 'none' || body.reasoning_effort === 'none' || body.temperature !== undefined;

const input = (modelKey: string, extra: Record<string, unknown> = {}) => ({
  tenantDbName: 'tenant_x', tenantId: 't', projectId: 'p', modelKey, agentKey: 'daily',
  exchange: { user: 'Hi, can you search the internet?', assistant: '' }, ...extra,
});

let upstream: Upstream;
beforeEach(() => {
  vi.clearAllMocks();
  hoisted.logModelUsage.mockResolvedValue(undefined);
  hoisted.getModelByKey.mockImplementation(async (_db: string, key: string) => (key === 'sol' ? SOL : key === 'chat' ? CHAT : null));
});
afterEach(() => vi.unstubAllGlobals());

describe('a title request the upstream refuses', () => {
  it('is asked again once, without the title tuning, on the Responses API (effort none refused)', async () => {
    upstream = stubUpstream((call) => (tuned(call.body) ? refusal(400, { param: 'reasoning.effort' }) : answer(call)));

    expect(await generateConversationTitle(input('sol'))).toBe('Web search help');

    expect(upstream.calls).toHaveLength(2);
    const [first, second] = upstream.calls;
    expect(first.url).toBe('https://llm.internal/v1/responses');
    expect(first.body).toMatchObject({ model: 'gpt-6.1-sol', max_output_tokens: 40, reasoning: { effort: 'none' } });
    // The second is the request the agent's own turns send: no cap, no reasoning override, no temperature.
    expect(second.url).toBe('https://llm.internal/v1/responses');
    expect(second.body.model).toBe('gpt-6.1-sol');
    expect(tuned(second.body)).toBe(false);
    // The same messages both times.
    expect(second.body.input).toEqual(first.body.input);

    // Both calls are recorded as title usage: the refused one as an error.
    await vi.waitFor(() => expect(hoisted.logModelUsage).toHaveBeenCalledTimes(2));
    await flush();
    const rows = hoisted.logModelUsage.mock.calls.map((c) => c[2]);
    expect(rows.map((r) => [r.route, r.status])).toEqual([['agent.title', 'error'], ['agent.title', 'success']]);
  });

  it('is asked again on Chat Completions too (a temperature the model does not take)', async () => {
    upstream = stubUpstream((call) => (call.body.temperature !== undefined ? refusal(400, { param: 'temperature' }) : answer(call, 'Internet search')));

    expect(await generateConversationTitle(input('chat'))).toBe('Internet search');
    expect(upstream.calls).toHaveLength(2);
    expect(upstream.calls[0].body).toMatchObject({ temperature: 0.2, max_tokens: 40 });
    expect(tuned(upstream.calls[1].body)).toBe(false);
  });

  it('is asked again on a 422 as well', async () => {
    upstream = stubUpstream((call) => (tuned(call.body) ? refusal(422) : answer(call)));
    expect(await generateConversationTitle(input('sol'))).toBe('Web search help');
    expect(upstream.calls).toHaveLength(2);
  });

  it('is asked again only once: refused twice is no title', async () => {
    upstream = stubUpstream(() => refusal(400));
    expect(await generateConversationTitle(input('sol'))).toBeNull();
    expect(upstream.calls).toHaveLength(2);
  });

  it('logs the model and the status of the failure, never what the upstream or the person wrote', async () => {
    upstream = stubUpstream(() => refusal(400));
    await generateConversationTitle(input('sol'));
    const logged = JSON.stringify([...hoisted.titleLog.info.mock.calls, ...hoisted.titleLog.warn.mock.calls]);
    expect(hoisted.titleLog.info).toHaveBeenCalledWith('No generated title', { modelKey: 'sol', status: 400 });
    expect(logged).not.toContain('sol-eu-7');
    expect(logged).not.toContain('upstream.internal');
    expect(logged).not.toContain('search the internet');
  });
});

describe('a title failure that is not a refused request is not retried', () => {
  it.each([
    ['an upstream outage (500)', () => new Response('{"error":{"message":"boom"}}', { status: 500, headers: { 'content-type': 'application/json' } })],
    ['a rate limit (429)', () => json({ error: { message: 'slow down', type: 'rate_limit_error' } }, 429)],
    ['a filtered message (400 content_filter)', () => refusal(400, { code: 'content_filter' })],
  ])('%s: one call, no title', async (_label, respond) => {
    upstream = stubUpstream(() => respond());
    expect(await generateConversationTitle(input('sol'))).toBeNull();
    expect(upstream.calls).toHaveLength(1);
  });

  it('a request that is answered is sent once, tuned', async () => {
    upstream = stubUpstream((call) => answer(call));
    expect(await generateConversationTitle(input('sol'))).toBe('Web search help');
    expect(upstream.calls).toHaveLength(1);
    expect(tuned(upstream.calls[0].body)).toBe(true);
  });

  it('the time limit covers both requests', async () => {
    upstream = stubUpstream((call, index) => {
      if (index === 0) return refusal(400);
      // The plain request never answers: only the title's own time limit ends it.
      return new Promise<Response>((_, reject) => {
        call.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
    });
    const started = Date.now();
    expect(await generateConversationTitle(input('sol', { timeoutMs: 150 }))).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(upstream.calls).toHaveLength(2);
  });
});
