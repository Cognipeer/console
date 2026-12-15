/**
 * Unit tests — the default Upstream API of a model, and `store: false` on the Responses requests
 *
 * A model's saved `upstreamApi` always wins. A model without one is called on Responses when it is served by OpenAI
 * itself or by Azure on an api-version that has the route, and on Chat Completions everywhere else (an OpenAI-compatible
 * server may not serve `/v1/responses`). No network: provider specs and scripted upstreams only.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mergeSettings } from '@/server/api/plugins/models-shared';
import {
  AzureModelProviderContract,
  OpenAiModelProviderContract,
  OpenAiCompatibleModelProviderContract,
  TogetherModelProviderContract,
} from '@/lib/providers/contracts/modelContracts';
import { buildTransformRequest } from '@/lib/providers/contracts/nativeClients';
import type { ModelProviderRuntime } from '@/lib/providers/domains/model';
import { reasoningForcedNoneOnChat } from '@/lib/providers/unsupportedParams';
import {
  defaultUpstreamApi,
  knownUpstreamApi,
  reasoningTextNeedsResponses,
  resolveUpstreamApi,
  upstreamApiForUpdate,
  upstreamTargetOf,
} from '@/lib/services/models/upstreamApi';
import { buildModelUpdate } from '@/components/models/modelUpdateBody';
import { json, openAiDefaultRuntime, stubUpstream } from '../helpers/nativeGateway';

afterEach(() => vi.unstubAllGlobals());

const logger = { info() {}, warn() {}, error() {}, debug() {} };

async function runtimeOf(contract: { createRuntime: unknown }, credentials: Record<string, unknown>, settings: Record<string, unknown>) {
  return (contract.createRuntime as (ctx: unknown) => Promise<ModelProviderRuntime>)({
    tenantId: 't', projectId: 'p', providerKey: 'prov', credentials, settings, metadata: {}, logger,
  });
}

/** The `api` the provider spec of this provider hands the SDK for a model of these settings. */
async function specApi(
  contract: { createRuntime: unknown },
  credentials: Record<string, unknown>,
  providerSettings: Record<string, unknown>,
  modelSettings: Record<string, unknown> = {},
  modelId = 'gpt-5',
) {
  const runtime = await runtimeOf(contract, credentials, providerSettings);
  const spec = runtime.createNativeProviderSpec!({ modelId, category: 'llm', modelSettings } as never);
  return (spec.provider as { api?: string }).api;
}

const azure = (apiVersion: string) => ({ instanceName: 'res', deploymentName: 'dep', apiVersion });

describe('defaultUpstreamApi', () => {
  it('OpenAI itself: Responses, with no base URL or the api.openai.com one', () => {
    expect(defaultUpstreamApi({ driver: 'openai' })).toBe('responses');
    expect(defaultUpstreamApi({ driver: 'openai', baseUrl: '' })).toBe('responses');
    expect(defaultUpstreamApi({ driver: 'openai', baseUrl: 'https://api.openai.com/v1' })).toBe('responses');
    expect(defaultUpstreamApi({ driver: 'openai', baseUrl: 'https://API.OpenAI.com/v1/' })).toBe('responses');
  });

  it('the openai driver behind any other base URL (a self-hosted server, a router, a mock): Chat Completions', () => {
    for (const baseUrl of ['http://localhost:1234/v1', 'https://llm.internal.test/v1', 'https://api.openai.com.evil.test/v1', 'not a url']) {
      expect(defaultUpstreamApi({ driver: 'openai', baseUrl })).toBe('chat');
    }
  });

  it('OpenAI itself: the models only Chat Completions serves stay there', () => {
    for (const modelId of ['gpt-4o-search-preview', 'gpt-4o-mini-search-preview', 'gpt-4o-audio-preview', 'gpt-audio', 'gpt-realtime']) {
      expect(defaultUpstreamApi({ driver: 'openai', modelId })).toBe('chat');
    }
    for (const modelId of ['gpt-5', 'gpt-5-mini', 'gpt-4.1', 'gpt-4o', 'o3', 'o4-mini', 'codex-mini-latest']) {
      expect(defaultUpstreamApi({ driver: 'openai', modelId })).toBe('responses');
    }
  });

  it('Azure: Responses from an api-version that has the route (the v1 path included), Chat Completions before it', () => {
    for (const apiVersion of ['2025-03-01-preview', '2025-04-01-preview', '2025-11-01', 'preview', 'latest', 'v1']) {
      expect(defaultUpstreamApi({ driver: 'azure', apiVersion, modelId: 'gpt-5' })).toBe('responses');
    }
    for (const apiVersion of ['2024-10-21', '2024-12-01-preview', '2025-02-28']) {
      expect(defaultUpstreamApi({ driver: 'azure', apiVersion, modelId: 'gpt-5' })).toBe('chat');
    }
    // Nothing known about the version: stay on the safe API.
    expect(defaultUpstreamApi({ driver: 'azure', modelId: 'gpt-5' })).toBe('chat');
  });

  it('Azure: only a deployment of a family Azure serves over Responses gets it; any other deployment stays on Chat', () => {
    const at = (modelId?: string) => defaultUpstreamApi({ driver: 'azure', apiVersion: '2025-04-01-preview', modelId });
    for (const modelId of ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-nano', 'gpt-5', 'gpt-5.1', 'gpt-5-codex', 'o1', 'o3-mini', 'o4-mini', 'codex-mini']) {
      expect(at(modelId)).toBe('responses');
    }
    // Older GPT deployments, other vendors' models behind the Azure driver, a name that says nothing, an audio model.
    for (const modelId of ['gpt-35-turbo', 'gpt-4', 'gpt-4-32k', 'Llama-3.3-70B-Instruct', 'Mistral-Large-2411', 'DeepSeek-R1', 'chat-prod', 'gpt-4o-audio-preview']) {
      expect(at(modelId)).toBe('chat');
    }
    // No deployment known: the safe API.
    expect(at(undefined)).toBe('chat');
    // A saved choice still wins.
    expect(resolveUpstreamApi({ upstreamApi: 'responses' }, { driver: 'azure', apiVersion: '2025-04-01-preview', modelId: 'chat-prod' })).toBe('responses');
  });

  it('Azure: the deployment\'s own api-version override decides, not the provider\'s', () => {
    expect(defaultUpstreamApi({ driver: 'azure', apiVersion: '2024-10-21', modelId: 'gpt-5' }, { azureApiVersion: '2025-04-01-preview' })).toBe('responses');
    expect(defaultUpstreamApi({ driver: 'azure', apiVersion: '2025-04-01-preview', modelId: 'gpt-5' }, { azureApiVersion: '2024-10-21' })).toBe('chat');
  });

  it('knownUpstreamApi says nothing when an Azure model\'s default cannot be told (a hint then stays quiet)', () => {
    expect(knownUpstreamApi({}, { driver: 'azure', modelId: 'gpt-5' })).toBeUndefined();
    expect(knownUpstreamApi({}, { driver: 'azure', apiVersion: '2025-04-01-preview' })).toBeUndefined();
    expect(knownUpstreamApi({}, { driver: 'azure', apiVersion: '2025-04-01-preview', modelId: 'gpt-5' })).toBe('responses');
    expect(knownUpstreamApi({}, { driver: 'azure', apiVersion: '2024-10-21' })).toBe('chat');
    expect(knownUpstreamApi({}, { driver: 'azure', modelId: 'gpt-35-turbo' })).toBe('chat');
    expect(knownUpstreamApi({ upstreamApi: 'chat' }, { driver: 'azure' })).toBe('chat');
    expect(knownUpstreamApi({}, { driver: 'openai' })).toBe('responses');
    expect(knownUpstreamApi({}, { driver: 'openai-compatible' })).toBe('chat');
  });

  it('the reasoning hints follow what is known: an Azure model with no api-version at hand gets none', () => {
    // GPT-5 on Azure, the list knows no api-version: no "reasoning text needs Responses", no "forced none on Chat".
    expect(reasoningTextNeedsResponses('azure', 'gpt-5', {})).toBe(false);
    expect(reasoningForcedNoneOnChat('azure', 'gpt-5.1', {})).toBe(false);
    // With the provider's settings at hand the hint is exact.
    expect(reasoningTextNeedsResponses('azure', 'gpt-5', {}, upstreamTargetOf('azure', { apiVersion: '2024-10-21' }))).toBe(true);
    expect(reasoningTextNeedsResponses('azure', 'gpt-5', {}, upstreamTargetOf('azure', { apiVersion: '2025-04-01-preview' }))).toBe(false);
    expect(reasoningForcedNoneOnChat('azure', 'gpt-5.1', {}, upstreamTargetOf('azure', { apiVersion: '2024-10-21' }))).toBe(true);
    // A saved Chat choice is known without the provider.
    expect(reasoningTextNeedsResponses('azure', 'gpt-5', { upstreamApi: 'chat' })).toBe(true);
    // OpenAI itself defaults to Responses: no hint.
    expect(reasoningTextNeedsResponses('openai', 'gpt-5', {})).toBe(false);
  });

  it('every other driver, and an unknown target: Chat Completions', () => {
    for (const driver of ['openai-compatible', 'together', 'anthropic', 'bedrock', 'vertex', undefined, null]) {
      expect(defaultUpstreamApi({ driver })).toBe('chat');
    }
    expect(defaultUpstreamApi(undefined)).toBe('chat');
    // Even at api.openai.com: an openai-compatible provider is the operator's own statement that it is not OpenAI.
    expect(defaultUpstreamApi({ driver: 'openai-compatible', baseUrl: 'https://api.openai.com/v1' })).toBe('chat');
  });

  it('upstreamTargetOf reads the two provider settings', () => {
    expect(upstreamTargetOf('azure', { apiVersion: '2025-04-01-preview', baseUrl: 5 })).toEqual({
      driver: 'azure', apiVersion: '2025-04-01-preview', baseUrl: undefined,
    });
    expect(upstreamTargetOf('openai', undefined)).toEqual({ driver: 'openai', apiVersion: undefined, baseUrl: undefined });
  });
});

describe('resolveUpstreamApi', () => {
  it('a saved choice wins over every default, case-insensitively', () => {
    expect(resolveUpstreamApi({ upstreamApi: 'chat' }, { driver: 'openai' })).toBe('chat');
    expect(resolveUpstreamApi({ upstreamApi: 'Responses' }, { driver: 'openai-compatible' })).toBe('responses');
    expect(resolveUpstreamApi({ upstreamApi: 'responses' }, { driver: 'azure', apiVersion: '2024-10-21' })).toBe('responses');
  });

  it('an unknown value is no choice: the default applies', () => {
    expect(resolveUpstreamApi({ upstreamApi: 'banana' }, { driver: 'openai' })).toBe('responses');
    expect(resolveUpstreamApi({ upstreamApi: 'banana' }, { driver: 'together' })).toBe('chat');
    expect(resolveUpstreamApi(undefined)).toBe('chat');
  });
});

describe('the provider spec of each driver', () => {
  it('openai: Responses by default, a saved choice wins', async () => {
    expect(await specApi(OpenAiModelProviderContract, { apiKey: 'sk' }, {})).toBe('responses');
    expect(await specApi(OpenAiModelProviderContract, { apiKey: 'sk' }, {}, { upstreamApi: 'chat' })).toBe('chat');
  });

  it('openai: a base URL on the provider that is not OpenAI keeps Chat Completions', async () => {
    expect(await specApi(OpenAiModelProviderContract, { apiKey: 'sk' }, { baseUrl: 'http://localhost:1234/v1' })).toBe('chat');
    expect(await specApi(OpenAiModelProviderContract, { apiKey: 'sk' }, { baseUrl: 'http://localhost:1234/v1' }, { upstreamApi: 'responses' })).toBe('responses');
    expect(await specApi(OpenAiModelProviderContract, { apiKey: 'sk' }, { baseUrl: 'https://api.openai.com/v1' })).toBe('responses');
  });

  it('openai-compatible and together stay on Chat Completions unless a model says otherwise', async () => {
    const compatible = { apiKey: 'k' };
    expect(await specApi(OpenAiCompatibleModelProviderContract, compatible, { baseUrl: 'https://llm.internal.test/v1' })).toBe('chat');
    expect(await specApi(OpenAiCompatibleModelProviderContract, compatible, { baseUrl: 'https://api.openai.com/v1' })).toBe('chat');
    expect(await specApi(OpenAiCompatibleModelProviderContract, compatible, { baseUrl: 'https://llm.internal.test/v1' }, { upstreamApi: 'responses' })).toBe('responses');
    expect(await specApi(TogetherModelProviderContract, compatible, {})).toBe('chat');
  });

  it('azure: by the api-version of the provider, and of the deployment when it names one', async () => {
    const key = { apiKey: 'az' };
    expect(await specApi(AzureModelProviderContract, key, azure('2025-04-01-preview'))).toBe('responses');
    expect(await specApi(AzureModelProviderContract, key, azure('v1'))).toBe('responses');
    expect(await specApi(AzureModelProviderContract, key, azure('2024-10-21'))).toBe('chat');
    expect(await specApi(AzureModelProviderContract, key, azure('2024-10-21'), { azureApiVersion: '2025-04-01-preview' })).toBe('responses');
    expect(await specApi(AzureModelProviderContract, key, azure('2025-04-01-preview'), { upstreamApi: 'chat' })).toBe('chat');
    // An explicit Responses pick on an old provider version still gets the version that has the route (unchanged).
    expect(await specApi(AzureModelProviderContract, key, azure('2024-10-21'), { upstreamApi: 'responses' })).toBe('responses');
  });

  it('azure: the deployment the request goes to decides the family (the provider\'s default one when the model names none)', async () => {
    const key = { apiKey: 'az' };
    const recent = { instanceName: 'res', deploymentName: 'dep', apiVersion: '2025-04-01-preview' };
    expect(await specApi(AzureModelProviderContract, key, recent, {}, 'gpt-35-turbo')).toBe('chat');
    expect(await specApi(AzureModelProviderContract, key, recent, {}, 'Llama-3.3-70B-Instruct')).toBe('chat');
    expect(await specApi(AzureModelProviderContract, key, recent, {}, 'gpt-4.1-mini')).toBe('responses');
    expect(await specApi(AzureModelProviderContract, key, recent, { upstreamApi: 'responses' }, 'chat-prod')).toBe('responses');
    // No model id: the provider's default deployment is called, and its name decides.
    expect(await specApi(AzureModelProviderContract, key, { ...recent, deploymentName: 'gpt-5-mini' }, {}, '')).toBe('responses');
    expect(await specApi(AzureModelProviderContract, key, { ...recent, deploymentName: 'dep' }, {}, '')).toBe('chat');
  });
});

describe('store: false on a Responses request', () => {
  const request = (extra?: Record<string, unknown>) =>
    ({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }], ...(extra ? { extra } : {}) }) as never;
  const extraOf = (out: unknown) => (out as { extra?: Record<string, unknown> }).extra;

  it('is added for OpenAI on Responses only', async () => {
    const onResponses = buildTransformRequest({ driver: 'openai', modelId: 'gpt-5', settings: {}, api: 'responses' });
    expect(extraOf(await onResponses(request()))).toEqual({ store: false });
    const onChat = buildTransformRequest({ driver: 'openai', modelId: 'gpt-5', settings: {}, api: 'chat' });
    expect(extraOf(await onChat(request()))).toBeUndefined();
  });

  it('is left out for Azure: its provider replays items by id, which only a stored response resolves', async () => {
    for (const api of ['responses', 'chat'] as const) {
      const transform = buildTransformRequest({ driver: 'azure', modelId: 'gpt-5', settings: {}, api });
      expect(extraOf(await transform(request()))).toBeUndefined();
    }
  });

  it('without an api from the spec, an OpenAI model is still known to be on Responses', async () => {
    const transform = buildTransformRequest({ driver: 'openai', modelId: 'gpt-5', settings: {} });
    expect(extraOf(await transform(request()))).toEqual({ store: false });
  });

  it('is left out for a self-hosted server, even when its model is pinned to Responses', async () => {
    const transform = buildTransformRequest({ driver: 'openai-compatible', modelId: 'gpt-5', settings: { upstreamApi: 'responses' } });
    expect(extraOf(await transform(request()))).toBeUndefined();
  });

  it('keeps the operator\'s own extra body: a store they set wins, the rest is untouched', async () => {
    const transform = buildTransformRequest({ driver: 'openai', modelId: 'gpt-5', settings: {}, api: 'responses' });
    expect(extraOf(await transform(request({ store: true, metadata: { a: '1' } })))).toEqual({ store: true, metadata: { a: '1' } });
    expect(extraOf(await transform(request({ metadata: { a: '1' } })))).toEqual({ store: false, metadata: { a: '1' } });
  });

  it('is dropped when the model\'s rules list store as unsupported', async () => {
    const transform = buildTransformRequest({
      driver: 'openai', modelId: 'gpt-5', settings: { unsupportedParams: ['store'] }, api: 'responses',
    });
    expect(extraOf(await transform(request()))).toBeUndefined();
  });
});

describe('why store: false is safe: a tool loop sends everything it needs on every call', () => {
  const functionCallAnswer = () => json({
    id: 'resp_1', object: 'response', status: 'completed', model: 'gpt-5',
    output: [
      { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'ENC_BLOB' },
      { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' },
    ],
    usage: { input_tokens: 5, output_tokens: 20, total_tokens: 25 },
  });
  const finalAnswer = () => json({
    id: 'resp_2', object: 'response', status: 'completed', model: 'gpt-5',
    output: [{ type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }],
    usage: { input_tokens: 9, output_tokens: 3, total_tokens: 12 },
  });

  it('turn two replays the reasoning by its encrypted content, never by reference, and stores nothing', async () => {
    const runtime = await openAiDefaultRuntime({});
    const upstream = stubUpstream((_call, index) => (index === 0 ? functionCallAnswer() : finalAnswer()));
    const client = await runtime.createNativeChatClient!(
      { modelId: 'gpt-5', category: 'llm', modelSettings: { reasoning: { effort: 'low' } } } as never,
    );
    const tools = [{ name: 'lookup', description: 'look up', parameters: { type: 'object', properties: { q: { type: 'string' } } } }];
    const first = await client.complete({ messages: [{ role: 'user', content: 'find x' }], tools } as never);
    expect(first.toolCalls?.[0]?.name).toBe('lookup');

    await client.complete({
      messages: [
        { role: 'user', content: 'find x' },
        { role: 'assistant', content: first.content ?? '', toolCalls: first.toolCalls, reasoning: first.reasoning },
        { role: 'tool', toolCallId: 'call_1', content: 'result' },
      ],
      tools,
    } as never);

    expect(upstream.calls).toHaveLength(2);
    for (const call of upstream.calls) {
      expect(call.url).toMatch(/\/responses$/);
      expect(call.body.store).toBe(false);
      expect(call.body).not.toHaveProperty('previous_response_id');
      expect(call.body.include).toContain('reasoning.encrypted_content');
    }
    const input = upstream.calls[1].body.input as Array<Record<string, unknown>>;
    expect(JSON.stringify(input)).not.toContain('item_reference');
    const reasoning = input.find((item) => item.type === 'reasoning');
    // The OpenAI provider replays the item without its stored id: only the self-contained payload goes back.
    expect(reasoning).toMatchObject({ type: 'reasoning', encrypted_content: 'ENC_BLOB' });
    expect(reasoning).not.toHaveProperty('id');
    const call = input.find((item) => item.type === 'function_call');
    expect(call).toMatchObject({ call_id: 'call_1', name: 'lookup' });
    expect(call).not.toHaveProperty('id');
    expect(input.some((item) => item.type === 'function_call_output' && item.call_id === 'call_1')).toBe(true);
  });
});

describe('going back to Default in the edit form', () => {
  const stored = { upstreamApi: 'chat', temperature: 0.2, unsupportedParams: ['top_p'], reasoning: { effort: 'low' } };
  // What the form holds after Default was picked: the choice is gone, every other setting is still there.
  const formSettings: Record<string, unknown> = { ...stored };
  delete formSettings.upstreamApi;

  it('sends null, which the settings merge reads as "remove the key", and keeps every other setting', () => {
    const incoming = { ...formSettings, upstreamApi: upstreamApiForUpdate(formSettings) };
    expect(incoming.upstreamApi).toBeNull();
    const saved = mergeSettings(stored, incoming);
    expect(saved).not.toHaveProperty('upstreamApi');
    expect(saved).toMatchObject({ temperature: 0.2, unsupportedParams: ['top_p'], reasoning: { effort: 'low' } });

    // The next call follows the provider's default again, on both providers.
    expect(resolveUpstreamApi(saved, { driver: 'openai', modelId: 'gpt-5' })).toBe('responses');
    expect(resolveUpstreamApi(saved, { driver: 'azure', apiVersion: '2025-04-01-preview', modelId: 'gpt-5' })).toBe('responses');
  });

  it('would keep the earlier choice if the key were left out: why the form sends null', () => {
    const saved = mergeSettings(stored, formSettings);
    expect(resolveUpstreamApi(saved, { driver: 'openai', modelId: 'gpt-5' })).toBe('chat');
  });

  it('sends an explicit pick as it is', () => {
    expect(upstreamApiForUpdate({ upstreamApi: 'chat' })).toBe('chat');
    expect(upstreamApiForUpdate({ upstreamApi: 'Responses' })).toBe('responses');
    expect(upstreamApiForUpdate({})).toBeNull();
    expect(upstreamApiForUpdate(undefined)).toBeNull();
    const saved = mergeSettings({ temperature: 0.2 }, { temperature: 0.2, upstreamApi: upstreamApiForUpdate({ upstreamApi: 'chat' }) });
    expect(saved).toMatchObject({ upstreamApi: 'chat', temperature: 0.2 });
  });

  it('the edit form puts it in the update of a language model (whole form or its own section), never another', () => {
    const values = {
      name: 'm', key: 'm', providerKey: 'p', modelId: 'gpt-5',
      pricing: { currency: 'USD', inputTokenPer1M: 1, outputTokenPer1M: 2, cachedTokenPer1M: '' as const, cacheWriteTokenPer1M: '' as const },
      settings: { upstreamApi: 'chat' }, isMultimodal: false, supportsToolCalls: false, contextWindow: '' as const,
      maxOutputTokens: '' as const, supportsReasoning: false, supportsStructuredOutputs: false, semanticCacheEnabled: false,
      semanticCacheVectorProviderKey: '', semanticCacheVectorIndexKey: '', semanticCacheEmbeddingModelKey: '',
      semanticCacheSimilarityThreshold: 0.92, semanticCacheTtlSeconds: 3600, piiPolicyKey: '',
    };
    const ctx = (category: 'llm' | 'embedding') => ({
      category, storedPricing: {}, storedPiiProtection: null, driver: 'openai', requestDefaultsText: '',
      inputModalities: null, inferredModalities: ['text' as const],
    });
    const settingsOf = (body: Record<string, unknown>) => body.settings as Record<string, unknown> | undefined;
    expect(settingsOf(buildModelUpdate('all', values, ctx('llm')))?.upstreamApi).toBe('chat');
    expect(buildModelUpdate('upstreamApi', values, ctx('llm'))).toEqual({ settings: { upstreamApi: 'chat' } });
    // Back to the default sends null: the saved choice is removed, not kept.
    expect(buildModelUpdate('upstreamApi', { ...values, settings: {} }, ctx('llm'))).toEqual({ settings: { upstreamApi: null } });
    // An embedding model has no such choice: the update never writes the key for it.
    expect(settingsOf(buildModelUpdate('all', { ...values, settings: {} }, ctx('embedding')))).not.toHaveProperty('upstreamApi');
    expect(buildModelUpdate('upstreamApi', values, ctx('embedding'))).toEqual({});
  });
});
