/**
 * Reasoning Off/On on a self-hosted model: the provider's server type decides the wire form.
 *
 * The platform resolves ONE reasoning value (agent > Model Hub > request) and hands the OpenAI-compatible provider's
 * `serverType` to the agent-sdk provider, which owns the model reasoning profiles, the wire form per server and the
 * blank line a template leaves after split-off thinking (`@cognipeer/agent-sdk/model-rules`, its own tests). What is
 * asserted here is the platform's side of that contract: the server type reaches the SDK, and what the platform's
 * callers get through the real OpenAI-compatible contract with an injected fetch (the wire request, precedence,
 * cross-spec translation, the parsed answer), plus the Model Hub pickers and notice built on the SDK's description.
 */
import { describe, expect, it } from 'vitest';
import { SERVER_TYPES } from '@cognipeer/agent-sdk/model-rules';
import {
  AnthropicModelProviderContract,
  OpenAiCompatibleModelProviderContract,
  OpenAiModelProviderContract,
} from '@/lib/providers/contracts/modelContracts';
import type { ModelProviderRuntime, NativeChatRequest } from '@/lib/providers/domains/model';
import { anthropicRequestToOpenAi } from '@/lib/services/models/anthropicWire';
import { resolveModelInvocationConfig } from '@/lib/services/models/gatewayRequest';
import { modelReasoningProfile, servingReasoningNotice, servingTypeForServers } from '@/lib/services/models/modelRules';
import { AGENT_REASONING_OVERRIDE, reasoningControlForDriver } from '@/lib/services/models/reasoning';

type WireBody = Record<string, unknown> & { thinking?: { type?: string } };
interface Call { url: string; body: WireBody }

function recorder(respond: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const raw = typeof init?.body === 'string' ? init.body : '';
    const call = { url: String(input), body: raw.trim().startsWith('{') ? JSON.parse(raw) : {} };
    calls.push(call);
    return respond(call);
  }) as unknown as typeof fetch;
  return { calls, fetch: fetchImpl };
}
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
const sse = (events: unknown[]) => new Response(
  `${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`,
  { status: 200, headers: { 'content-type': 'text/event-stream' } },
);
const completion = (message: Record<string, unknown>) => ({
  id: 'c1', object: 'chat.completion', created: 1, model: 'm',
  choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 148, total_tokens: 158 },
});
const delta = (d: Record<string, unknown>, finish: string | null = null) => ({
  id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm',
  choices: [{ index: 0, delta: d, finish_reason: finish }],
});

const logger = { info() {}, warn() {}, error() {}, debug() {} };
async function compatible(serverType?: string): Promise<ModelProviderRuntime> {
  return (OpenAiCompatibleModelProviderContract.createRuntime as unknown as (ctx: unknown) => Promise<ModelProviderRuntime>)({
    tenantId: 't', projectId: 'p', providerKey: 'self-hosted-qwen', credentials: { apiKey: 'k' },
    settings: { baseUrl: 'http://pool.local/v1', ...(serverType ? { serverType } : {}) }, metadata: {}, logger,
  });
}
const config = (modelId: string, modelSettings: Record<string, unknown> = {}) => ({ modelId, category: 'llm', modelSettings }) as never;
const USER: NativeChatRequest = { messages: [{ role: 'user', content: '2+2?' }] };
const QWEN_MLX = 'mlx-community/Qwen3.5-9B-4bit';

async function wireOf(serverType: string | undefined, modelId: string, modelSettings: Record<string, unknown>, request: Partial<NativeChatRequest> = {}) {
  const { calls, fetch } = recorder(() => json(completion({ content: 'ok' })));
  const client = await (await compatible(serverType)).createNativeChatClient!(config(modelId, modelSettings), { fetch });
  await client.complete({ ...USER, ...request });
  return calls[0].body;
}

/** A field of a contract's form, wherever its section puts it. */
function formField(form: unknown, name: string): { options?: Array<{ value: string }>; defaultValue?: unknown } | undefined {
  const seen: unknown[] = [form];
  while (seen.length > 0) {
    const node = seen.pop();
    if (Array.isArray(node)) seen.push(...node);
    else if (node && typeof node === 'object') {
      if ((node as { name?: unknown }).name === name && 'options' in (node as object)) return node as never;
      seen.push(...Object.values(node as object));
    }
  }
  return undefined;
}

/* ── The server type reaches the SDK provider ───────────────────────────── */

describe('server type handed to the SDK', () => {
  it('the provider\'s server type is the SDK provider\'s, every type the SDK knows included; unset or unknown is generic', async () => {
    for (const serverType of SERVER_TYPES) {
      const client = await (await compatible(serverType)).createNativeChatClient!(config(QWEN_MLX), { fetch: recorder(() => json(completion({}))).fetch });
      expect((client.provider as unknown as { serverType?: string }).serverType, serverType).toBe(serverType);
    }
    for (const serverType of [undefined, 'tgi']) {
      const client = await (await compatible(serverType)).createNativeChatClient!(config(QWEN_MLX), { fetch: recorder(() => json(completion({}))).fetch });
      expect((client.provider as unknown as { serverType?: string }).serverType, String(serverType)).toBe('generic');
    }
  });

  it('the provider form offers exactly the SDK\'s server types, generic by default', () => {
    const field = formField((OpenAiCompatibleModelProviderContract as unknown as { form: unknown }).form, 'serverType');
    expect(field?.options?.map((option) => option.value)).toEqual([...SERVER_TYPES]);
    expect(field?.defaultValue).toBe('generic');
  });
});

/* ── The wire, through the real contract and SDK provider ───────────────── */

describe('openai-compatible wire by server type', () => {
  it('MLX: the Model Hub Off default becomes enable_thinking=false and no reasoning_effort', async () => {
    const body = await wireOf('mlx', QWEN_MLX, { reasoning: { effort: 'none' } });
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('OpenRouter takes its reasoning object; Model Studio a top-level switch', async () => {
    expect((await wireOf('openrouter', 'qwen/qwen3-8b', { reasoning: { effort: 'none' } })).reasoning).toEqual({ enabled: false });
    const dashscope = await wireOf('dashscope', 'qwen3-8b', { reasoning: { effort: 'none' } });
    expect(dashscope.enable_thinking).toBe(false);
    expect(dashscope).not.toHaveProperty('reasoning_effort');
  });

  it('a request value turns it on; an operator default of the same key is overridden, its siblings kept', async () => {
    const body = await wireOf('vllm', 'Qwen/Qwen3-8B', { requestDefaults: { chat_template_kwargs: { enable_thinking: false, foo: 1 }, top_k: 20 } }, { reasoning: { effort: 'high' } });
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: true, foo: 1 });
    expect(body.top_k).toBe(20);
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('unset reasoning sends nothing: the operator default stays as written', async () => {
    const body = await wireOf('mlx', QWEN_MLX, { requestDefaults: { chat_template_kwargs: { enable_thinking: false } } });
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('generic (no server type) and Ollama keep reasoning_effort and get no template arguments', async () => {
    for (const server of [undefined, 'ollama']) {
      const body = await wireOf(server, 'qwen3:8b', { reasoning: { effort: 'none' } });
      expect(body.reasoning_effort, String(server)).toBe('none');
      expect(body, String(server)).not.toHaveProperty('chat_template_kwargs');
    }
  });

  it('a reasoning parameter the operator declared unsupported sends no switch either', async () => {
    const body = await wireOf('mlx', QWEN_MLX, { reasoning: { effort: 'none' }, unsupportedParams: ['reasoning_effort'] });
    expect(body).not.toHaveProperty('chat_template_kwargs');
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('a Responses upstream is left to the SDK: no template arguments in a Responses body', async () => {
    const { calls, fetch } = recorder(() => json({ id: 'r1', object: 'response', status: 'completed', model: 'm', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 1, output_tokens: 1 } }));
    const client = await (await compatible('vllm')).createNativeChatClient!(config('Qwen/Qwen3-8B', { reasoning: { effort: 'none' }, upstreamApi: 'responses' }), { fetch });
    await client.complete(USER);
    expect(calls[0].url).toBe('http://pool.local/v1/responses');
    expect(calls[0].body).not.toHaveProperty('chat_template_kwargs');
  });

  it('gpt-oss on MLX: the level travels as a template argument', async () => {
    const body = await wireOf('mlx', 'mlx-community/gpt-oss-20b-MXFP4-Q8', { reasoning: { effort: 'low' } });
    expect(body.chat_template_kwargs).toEqual({ reasoning_effort: 'low' });
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('OpenAI itself is untouched: reasoning_effort, never chat_template_kwargs', async () => {
    const runtime = await (OpenAiModelProviderContract.createRuntime as unknown as (ctx: unknown) => Promise<ModelProviderRuntime>)({
      tenantId: 't', projectId: 'p', providerKey: 'oa', credentials: { apiKey: 'sk' }, settings: {}, metadata: {}, logger,
    });
    const { calls, fetch } = recorder(() => json(completion({ content: 'ok' })));
    // Chat Completions pinned: OpenAI's default is Responses, whose body names the effort `reasoning.effort`.
    const client = await runtime.createNativeChatClient!(config('o4-mini', { upstreamApi: 'chat', reasoning: { effort: 'low' } }), { fetch });
    await client.complete(USER);
    expect(calls[0].body.reasoning_effort).toBe('low');
    expect(calls[0].body).not.toHaveProperty('chat_template_kwargs');
  });
});

/* ── Precedence: agent > Model Hub > request, as the gateway resolves it ── */

describe('precedence reaches the switch', () => {
  const model = (settings: Record<string, unknown>) => ({ settings, modelId: QWEN_MLX, providerDriver: 'openai-compatible' });
  /** What `gatewayCore.prepareCall` hands the native client. */
  async function gatewayWire(settings: Record<string, unknown>, body: Record<string, unknown>) {
    const call = resolveModelInvocationConfig(model(settings) as never, { messages: [{ role: 'user', content: 'hi' }], ...body });
    return wireOf('mlx', QWEN_MLX, { ...call.modelSettings, requestDefaults: undefined });
  }

  it('the Model Hub default beats the request', async () => {
    expect((await gatewayWire({ reasoning: { effort: 'none' } }, { reasoning_effort: 'high' })).chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  it('the agent pick beats the Model Hub default', async () => {
    const body = { reasoning_effort: 'none', [AGENT_REASONING_OVERRIDE]: { effort: 'medium' } };
    expect((await gatewayWire({ reasoning: { effort: 'none' } }, body)).chat_template_kwargs).toEqual({ enable_thinking: true });
  });

  it('with no Model Hub default the request decides, over the operator\'s requestDefaults for that key', async () => {
    const settings = { requestDefaults: { chat_template_kwargs: { enable_thinking: false } } };
    expect((await gatewayWire(settings, { reasoning_effort: 'high' })).chat_template_kwargs).toEqual({ enable_thinking: true });
    expect((await gatewayWire({}, { reasoning: { effort: 'none' } })).chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(await gatewayWire({}, {})).not.toHaveProperty('chat_template_kwargs');
  });
});

/* ── Cross-spec: Anthropic Messages in, Qwen on MLX out; OpenAI in, Claude out ── */

describe('cross-spec', () => {
  async function anthropicIn(thinking: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    const openAi = anthropicRequestToOpenAi({ model: 'qwen', max_tokens: 512, messages: [{ role: 'user', content: 'hi' }], thinking, ...extra } as never);
    const call = resolveModelInvocationConfig({ settings: {}, modelId: QWEN_MLX, providerDriver: 'openai-compatible' } as never, openAi);
    return wireOf('mlx', QWEN_MLX, { ...call.modelSettings, requestDefaults: undefined });
  }

  it('thinking disabled turns Qwen off; enabled and adaptive turn it on', async () => {
    expect((await anthropicIn({ type: 'disabled' })).chat_template_kwargs).toEqual({ enable_thinking: false });
    expect((await anthropicIn({ type: 'enabled', budget_tokens: 2048 })).chat_template_kwargs).toEqual({ enable_thinking: true });
    expect((await anthropicIn({ type: 'adaptive' }, { output_config: { effort: 'low' } })).chat_template_kwargs).toEqual({ enable_thinking: true });
  });

  it('OpenAI reasoning_effort on a Claude model keeps the Anthropic thinking translation, never template arguments', async () => {
    const runtime = await (AnthropicModelProviderContract.createRuntime as unknown as (ctx: unknown) => Promise<ModelProviderRuntime>)({
      tenantId: 't', projectId: 'p', providerKey: 'an', credentials: { apiKey: 'sk-ant' }, settings: {}, metadata: {}, logger,
    });
    const reply = { id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };
    // Thinking is opt-in on a budget-style Claude: Off sends no thinking block at all.
    for (const [effort, type] of [['none', undefined], ['high', 'enabled']] as const) {
      const call = resolveModelInvocationConfig({ settings: {}, modelId: 'claude-sonnet-4-5', providerDriver: 'anthropic' } as never, { messages: [{ role: 'user', content: 'hi' }], reasoning_effort: effort });
      const { calls, fetch } = recorder(() => json(reply));
      const client = await runtime.createNativeChatClient!(config('claude-sonnet-4-5', { ...call.modelSettings, requestDefaults: undefined }), { fetch });
      await client.complete(USER);
      expect(calls[0].body.thinking?.type, effort).toBe(type);
      expect(calls[0].body).not.toHaveProperty('chat_template_kwargs');
    }
  });
});

/* ── The answer: reasoning fields and the blank line after the thinking ── */

describe('reasoning output of self-hosted servers', () => {
  const thinking = 'The user asks 2+2. That is 4.';

  it('non-streamed: MLX `reasoning` and vLLM `reasoning_content` are the reasoning; the template\'s blank line is dropped', async () => {
    for (const field of ['reasoning', 'reasoning_content']) {
      const { fetch } = recorder(() => json(completion({ content: '\n\n4', [field]: thinking })));
      const client = await (await compatible('mlx')).createNativeChatClient!(config(QWEN_MLX), { fetch });
      const res = await client.complete(USER);
      expect(res.content, field).toBe('4');
      expect(res.reasoning?.summary, field).toBe(thinking);
      expect(res.usage.outputTokens).toBe(148);
    }
  });

  it('non-streamed without reasoning: the answer is left exactly as sent', async () => {
    const { fetch } = recorder(() => json(completion({ content: '\n\n4' })));
    const client = await (await compatible('mlx')).createNativeChatClient!(config(QWEN_MLX), { fetch });
    expect((await client.complete(USER)).content).toBe('\n\n4');
  });

  it('streamed: reasoning deltas stay reasoning, the leading blank line of the answer is dropped across chunks', async () => {
    for (const field of ['reasoning', 'reasoning_content']) {
      const { fetch } = recorder(() => sse([
        delta({ role: 'assistant', content: '' }),
        delta({ [field]: 'The user asks 2+2. ' }),
        delta({ [field]: 'That is 4.' }),
        delta({ content: '\n' }),
        delta({ content: '\n' }),
        delta({ content: '4' }),
        delta({ content: '\n\nDone.' }, 'stop'),
        { id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [], usage: { prompt_tokens: 10, completion_tokens: 148, total_tokens: 158 } },
      ]));
      const client = await (await compatible('mlx')).createNativeChatClient!(config(QWEN_MLX), { fetch });
      let content = '';
      let reasoning = '';
      let outputTokens = 0;
      for await (const chunk of client.stream(USER)) {
        content += chunk.delta.content ?? '';
        reasoning += chunk.delta.reasoning?.summary ?? '';
        if (chunk.usage) outputTokens = chunk.usage.outputTokens;
      }
      expect(content, field).toBe('4\n\nDone.');
      expect(reasoning, field).toBe(thinking);
      expect(outputTokens).toBe(148);
    }
  });

  it('streamed without reasoning: a leading newline is the model\'s own and is kept', async () => {
    const { fetch } = recorder(() => sse([delta({ content: '\n' }), delta({ content: 'Hi' }, 'stop')]));
    const client = await (await compatible('mlx')).createNativeChatClient!(config(QWEN_MLX), { fetch });
    let content = '';
    for await (const chunk of client.stream(USER)) content += chunk.delta.content ?? '';
    expect(content).toBe('\nHi');
  });

  async function streamedAnswer(serverType: string | undefined, contents: string[]): Promise<string> {
    const { fetch } = recorder(() => sse([
      delta({ reasoning_content: thinking }),
      ...contents.map((content, i) => delta({ content }, i === contents.length - 1 ? 'stop' : null)),
    ]));
    const client = await (await compatible(serverType)).createNativeChatClient!(config(QWEN_MLX), { fetch });
    let content = '';
    for await (const chunk of client.stream(USER)) content += chunk.delta.content ?? '';
    return content;
  }
  async function completedAnswer(serverType: string | undefined, content: string): Promise<string | null> {
    const { fetch } = recorder(() => json(completion({ content, reasoning_content: thinking })));
    const client = await (await compatible(serverType)).createNativeChatClient!(config(QWEN_MLX), { fetch });
    return (await client.complete(USER)).content;
  }

  it('only the blank line goes: indentation after it (spaces, tabs) is the answer\'s own, non-streamed', async () => {
    expect(await completedAnswer('vllm', '\n\n    print("hello")')).toBe('    print("hello")');
    expect(await completedAnswer('mlx', '\n\n\tindented')).toBe('\tindented');
    expect(await completedAnswer('mlx', '\r\n\r\n  - item')).toBe('  - item');
    // A third line break is the model's: the separator is one blank line.
    expect(await completedAnswer('mlx', '\n\n\n4')).toBe('\n4');
  });

  it('only the blank line goes, streamed: chunk-split separators and indentation', async () => {
    expect(await streamedAnswer('vllm', ['\n', '\n', '    print("hello")'])).toBe('    print("hello")');
    expect(await streamedAnswer('mlx', ['\n\n    ', 'print("hello")'])).toBe('    print("hello")');
    expect(await streamedAnswer('sglang', ['\n', '\n\t', 'x'])).toBe('\tx');
    expect(await streamedAnswer('mlx', ['\n', '  - item'])).toBe('  - item');
    expect(await streamedAnswer('mlx', ['\n', '\n', '\n', '4'])).toBe('\n4');
  });

  it('only on the servers that leave the separator: a generic or Ollama answer is left exactly as sent', async () => {
    for (const serverType of [undefined, 'generic', 'ollama']) {
      expect(await completedAnswer(serverType, '\n\n4'), String(serverType)).toBe('\n\n4');
      expect(await streamedAnswer(serverType, ['\n', '\n', '4']), String(serverType)).toBe('\n\n4');
    }
  });
});

/* ── What the Model Hub / agent pickers offer (the SDK's profiles, gated by driver) ── */

describe('reasoning control and notice', () => {
  it('a profile only on OpenAI-wire drivers: Bedrock\'s Qwen and OpenAI\'s own models have none', () => {
    expect(modelReasoningProfile('openai-compatible', 'qwen3-coder:30b')?.style).toBe('none');
    expect(modelReasoningProfile('together', 'deepseek-ai/DeepSeek-R1')?.style).toBe('always');
    expect(modelReasoningProfile('bedrock', 'qwen.qwen3-32b-v1:0')).toBeUndefined();
    expect(modelReasoningProfile('openai', 'gpt-4o')).toBeUndefined();
    expect(modelReasoningProfile(undefined, QWEN_MLX)).toBeUndefined();
  });

  it('pickers: hybrid Qwen3 is Off/On, instruct/coder and always-thinking models have nothing to pick', () => {
    expect(reasoningControlForDriver('openai-compatible', QWEN_MLX)).toMatchObject({ kind: 'toggle', efforts: ['none', 'medium'] });
    for (const id of ['Qwen/Qwen3-Coder-30B-A3B-Instruct-FP8', 'qwen3-coder:30b', 'Qwen/Qwen3-30B-A3B-Instruct-2507', 'Qwen/Qwen3-235B-A22B-Thinking-2507', 'Qwen/QwQ-32B', 'deepseek-ai/DeepSeek-R1']) {
      expect(reasoningControlForDriver('openai-compatible', id).kind, id).toBe('none');
    }
    expect(reasoningControlForDriver('openai-compatible', 'openai/gpt-oss-20b')).toMatchObject({ kind: 'effort', efforts: ['low', 'medium', 'high'] });
  });

  it('notice: a toggle model on a server not known to read its switch says pick the server type; a known one is fine', () => {
    for (const serverType of [undefined, 'generic', 'openai', 'lmstudio']) {
      expect(servingReasoningNotice({ driver: 'openai-compatible', modelId: QWEN_MLX, serverType }), String(serverType)).toBe('server');
    }
    for (const serverType of ['mlx', 'vllm', 'sglang', 'llamacpp', 'ollama', 'dashscope', 'openrouter']) {
      expect(servingReasoningNotice({ driver: 'openai-compatible', modelId: QWEN_MLX, serverType }), serverType).toBe('ok');
    }
    expect(servingReasoningNotice({ driver: 'openai-compatible', modelId: 'Qwen/QwQ-32B', serverType: 'vllm' })).toBe('fixed');
    expect(servingReasoningNotice({ driver: 'openai', modelId: 'gpt-5', serverType: undefined })).toBe('ok');
    // Only an OpenAI-compatible provider has a server type to pick.
    expect(servingReasoningNotice({ driver: 'together', modelId: 'Qwen/Qwen3-8B', serverType: undefined })).toBe('ok');
  });

  it('several servers behind one address: one server type only where they all get the same request', () => {
    // A hybrid Qwen3: vLLM and MLX read chat_template_kwargs, Ollama reads reasoning_effort.
    expect(servingTypeForServers(QWEN_MLX, ['mlx', 'vllm'])).toEqual({ serverType: 'vllm' });
    expect(servingTypeForServers(QWEN_MLX, ['ollama', 'vllm', 'ollama'])).toEqual({ serverType: 'generic', conflict: ['vllm', 'ollama'] });
    // gpt-oss: MLX takes the level as a template argument, vLLM as reasoning_effort.
    expect(servingTypeForServers('openai/gpt-oss-20b', ['vllm', 'mlx']).conflict).toEqual(['vllm', 'mlx']);
    // Nothing to switch (QwQ always thinks) or no profile (Llama): any mix; the generic request.
    expect(servingTypeForServers('Qwen/QwQ-32B', ['vllm', 'ollama'])).toEqual({ serverType: 'generic' });
    expect(servingTypeForServers('meta-llama/Llama-3.1-8B-Instruct', ['vllm', 'ollama'])).toEqual({ serverType: 'generic' });
    // One server, or an unknown name (generic).
    expect(servingTypeForServers(QWEN_MLX, ['mlx'])).toEqual({ serverType: 'mlx' });
    expect(servingTypeForServers(QWEN_MLX, ['tgi', 'ollama'])).toEqual({ serverType: 'generic' });

    expect(servingReasoningNotice({ driver: 'openai-compatible', modelId: QWEN_MLX, serverType: undefined, servedBy: ['vllm', 'ollama'] })).toBe('conflict');
    expect(servingReasoningNotice({ driver: 'openai-compatible', modelId: QWEN_MLX, serverType: undefined, servedBy: ['vllm', 'mlx'] })).toBe('server');
    expect(servingReasoningNotice({ driver: 'openai-compatible', modelId: 'Qwen/QwQ-32B', serverType: undefined, servedBy: ['vllm', 'ollama'] })).toBe('fixed');
  });
});
