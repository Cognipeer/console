/**
 * Unit tests — what the model edit form sends to `PUT /api/models/:id`
 *
 * The whole form ("Edit all settings") sends the body it always sent. A section opened on its own (the "Edit" of a
 * section on the model page's Settings tab) sends only the fields it owns, so saving one section cannot write back a
 * value someone changed in another one meanwhile. `pricing` and `capabilities` are replaced as a whole by the API, so a
 * section touching them sends the whole object, rebuilt from the stored record.
 */

import { describe, expect, it } from 'vitest';
import {
  buildModelUpdate,
  changedFields,
  isModelEditSection,
  MODEL_EDIT_SECTIONS,
  type ModelFormValues,
  type ModelUpdateContext,
} from '@/components/models/modelUpdateBody';
import { mergeSettings } from '@/server/api/plugins/models-shared';
import { modelFeatureKeysFor, storedModelFeatures, withModelFeature } from '@/components/models/modelFeatures';

const values = (patch: Partial<ModelFormValues> = {}): ModelFormValues => ({
  name: 'Sonnet',
  description: 'Main model',
  key: 'sonnet',
  providerKey: 'anthropic-main',
  modelId: 'claude-sonnet-4-5',
  pricing: { currency: 'USD', inputTokenPer1M: 3, outputTokenPer1M: 15, cachedTokenPer1M: 0.3, cacheWriteTokenPer1M: '' },
  settings: {
    temperature: 0.2,
    maxTokens: 4096,
    reasoning: { effort: 'medium' },
    promptCaching: { enabled: false },
    unsupportedParams: ['top_p'],
    autoDropUnsupportedParams: true,
  },
  isMultimodal: true,
  supportsToolCalls: true,
  contextWindow: 200_000,
  maxOutputTokens: 64_000,
  supportsReasoning: true,
  supportsStructuredOutputs: false,
  semanticCacheEnabled: false,
  semanticCacheVectorProviderKey: '',
  semanticCacheVectorIndexKey: '',
  semanticCacheEmbeddingModelKey: '',
  semanticCacheSimilarityThreshold: 0.92,
  semanticCacheTtlSeconds: 3600,
  piiPolicyKey: '',
  ...patch,
});

const ctx = (patch: Partial<ModelUpdateContext> = {}): ModelUpdateContext => ({
  category: 'llm',
  // A stored per-second price the form does not edit: it must survive a pricing save.
  storedPricing: { currency: 'USD', inputTokenPer1M: 3, outputTokenPer1M: 15, inputSecondPer1K: 0.4 },
  storedPiiProtection: null,
  driver: 'anthropic',
  requestDefaultsText: '{"top_k": 5}',
  inputModalities: null,
  inferredModalities: ['text', 'image'],
  ...patch,
});

describe('one section at a time', () => {
  it('General sends the name, description and key only', () => {
    expect(buildModelUpdate('general', values(), ctx())).toEqual({ name: 'Sonnet', description: 'Main model', key: 'sonnet' });
  });

  it('Provider sends the provider and the model id only', () => {
    expect(buildModelUpdate('provider', values(), ctx())).toEqual({ providerKey: 'anthropic-main', modelId: 'claude-sonnet-4-5' });
    expect(buildModelUpdate('provider', values({ providerKey: '' }), ctx())).toEqual({ providerKey: undefined, modelId: 'claude-sonnet-4-5' });
  });

  it('Limits & capabilities sends the whole capabilities object and the default max tokens', () => {
    const body = buildModelUpdate('capabilities', values(), ctx());
    expect(Object.keys(body).sort()).toEqual(['capabilities', 'isMultimodal', 'settings', 'supportsToolCalls']);
    expect(body.capabilities).toMatchObject({
      contextWindow: 200_000,
      maxOutputTokens: 64_000,
      supportsReasoning: true,
      supportsStructuredOutputs: false,
      supportsToolCalls: true,
      outputModalities: ['text'],
    });
    // A detected input type list is not pinned: only an explicit choice is stored.
    expect(body.capabilities).not.toHaveProperty('inputModalities');
    expect(body.settings).toEqual({ maxTokens: 4096 });
    // A cleared default is null: the key is removed.
    expect(buildModelUpdate('capabilities', values({ settings: { maxTokens: '' } }), ctx()).settings).toEqual({ maxTokens: null });
    // An explicit choice is stored.
    const chosen = buildModelUpdate('capabilities', values(), ctx({ inputModalities: ['text'] }));
    expect((chosen.capabilities as Record<string, unknown>).inputModalities).toEqual(['text']);
    expect(chosen.isMultimodal).toBe(false);
  });

  it('Pricing sends the whole pricing object, keeping the stored prices the form does not edit', () => {
    expect(buildModelUpdate('pricing', values(), ctx())).toEqual({
      pricing: {
        currency: 'USD',
        inputTokenPer1M: 3,
        outputTokenPer1M: 15,
        cachedTokenPer1M: 0.3,
        cacheWriteTokenPer1M: undefined,
        inputSecondPer1K: 0.4,
      },
    });
  });

  it('Reasoning sends the reasoning settings only, and "not set" removes them', () => {
    const body = buildModelUpdate('reasoning', values(), ctx());
    expect(Object.keys(body)).toEqual(['settings']);
    const settings = body.settings as Record<string, unknown>;
    expect(settings.reasoning).toEqual({ effort: 'medium' });
    expect(settings).not.toHaveProperty('temperature');
    expect(settings).not.toHaveProperty('maxTokens');
    const cleared = buildModelUpdate('reasoning', values({ settings: {} }), ctx()).settings as Record<string, unknown>;
    expect(cleared.reasoning).toBeNull();
    // Saved through the API's merge: only the reasoning key changes.
    const stored = { temperature: 0.2, reasoning: { effort: 'low' }, upstreamApi: 'chat' };
    expect(mergeSettings(stored, settings)).toMatchObject({ temperature: 0.2, upstreamApi: 'chat', reasoning: { effort: 'medium' } });
  });

  it('Prompt caching sends its setting and the pricing it can fill, and nothing for a model that is not a chat model', () => {
    const body = buildModelUpdate('promptCaching', values(), ctx());
    expect(Object.keys(body).sort()).toEqual(['pricing', 'settings']);
    expect(Object.keys(body.settings as object)).toEqual(['promptCaching']);
    expect((body.pricing as Record<string, unknown>).inputSecondPer1K).toBe(0.4);
    expect(buildModelUpdate('promptCaching', values(), ctx({ category: 'embedding' }))).toEqual({});
    expect(buildModelUpdate('reasoning', values(), ctx({ category: 'embedding' }))).toEqual({});
  });

  it('Request parameters sends its four settings only', () => {
    const body = buildModelUpdate('requestParams', values(), ctx());
    expect(body).toEqual({
      settings: {
        requestDefaults: { top_k: 5 },
        unsupportedParams: ['top_p'],
        autoDropUnsupportedParams: true,
        allowUnknownPassthrough: undefined,
      },
    });
    // Emptied: the stored defaults and list are removed, not stored empty.
    const cleared = buildModelUpdate('requestParams', values({ settings: {} }), ctx({ requestDefaultsText: '  ' }));
    expect(cleared.settings).toMatchObject({ requestDefaults: null, unsupportedParams: null });
  });

  it('Semantic cache sends the cache config only', () => {
    expect(buildModelUpdate('semanticCache', values({ semanticCacheEnabled: true, semanticCacheVectorProviderKey: 'vp' }), ctx()))
      .toEqual({
        semanticCache: {
          enabled: true,
          vectorProviderKey: 'vp',
          vectorIndexKey: '',
          embeddingModelKey: '',
          similarityThreshold: 0.92,
          ttlSeconds: 3600,
        },
      });
  });

  it('PII protection is sent only when the policy changed', () => {
    expect(buildModelUpdate('pii', values(), ctx())).toEqual({});
    expect(buildModelUpdate('pii', values({ piiPolicyKey: 'strict' }), ctx())).toEqual({ piiProtection: { policyKey: 'strict' } });
    expect(buildModelUpdate('pii', values({ piiPolicyKey: '' }), ctx({ storedPiiProtection: { policyKey: 'strict' } })))
      .toEqual({ piiProtection: null });
  });

  it('no section sends a guardrail field (the bindings overlay owns them)', () => {
    for (const section of [...MODEL_EDIT_SECTIONS, 'all'] as const) {
      const body = buildModelUpdate(section, values(), ctx());
      for (const field of ['guardrails', 'inputGuardrailKey', 'outputGuardrailKey']) {
        expect(body, `${section} ${field}`).not.toHaveProperty(field);
      }
    }
  });

  it('knows its sections', () => {
    expect(isModelEditSection('reasoning')).toBe(true);
    expect(isModelEditSection('guardrails')).toBe(false);
    expect(isModelEditSection(undefined)).toBe(false);
  });
});

describe('the whole form ("Edit all settings")', () => {
  it('sends every field, as before', () => {
    const body = buildModelUpdate('all', values(), ctx());
    expect(Object.keys(body).sort()).toEqual([
      'capabilities', 'description', 'isMultimodal', 'key', 'modelId', 'name', 'pricing', 'providerKey', 'semanticCache',
      'settings', 'supportsToolCalls',
    ]);
    expect(body.settings).toMatchObject({
      temperature: 0.2,
      maxTokens: 4096,
      requestDefaults: { top_k: 5 },
      unsupportedParams: ['top_p'],
      reasoning: { effort: 'medium' },
    });
  });

  it('is what the sections send, put together', () => {
    // As the API reads it: an undefined field is absent.
    const clean = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));
    const all = buildModelUpdate('all', values(), ctx());
    const merged: Record<string, unknown> = {};
    for (const section of MODEL_EDIT_SECTIONS) {
      const part = buildModelUpdate(section, values(), ctx());
      for (const [key, value] of Object.entries(part)) {
        merged[key] = key === 'settings' ? { ...(merged.settings as object), ...(value as object) } : value;
      }
    }
    for (const key of Object.keys(merged)) {
      if (key === 'settings') {
        expect(clean(all.settings), key).toMatchObject(clean(merged.settings));
      } else {
        expect(clean(all[key]), key).toEqual(clean(merged[key]));
      }
    }
  });

  it('leaves the chat-only settings out for another kind of model', () => {
    const settings = buildModelUpdate('all', values({ settings: { maxTokens: 10 } }), ctx({ category: 'embedding' })).settings;
    expect(settings).not.toHaveProperty('reasoning');
    expect(settings).not.toHaveProperty('promptCaching');
    expect(settings).not.toHaveProperty('upstreamApi');
  });
});

describe('changedFields: the "Changes" list of a one-section edit', () => {
  it('lists the leaves that differ', () => {
    expect(changedFields(
      { settings: { reasoning: { effort: 'low' }, keep: 1 } },
      { settings: { reasoning: { effort: 'high' }, keep: 1 } },
    )).toEqual([{ path: 'settings.reasoning.effort', before: 'low', after: 'high' }]);
  });

  it('is empty when nothing changed, and a missing key equals undefined', () => {
    expect(changedFields({ a: 1, b: undefined }, { a: 1 })).toEqual([]);
    const loaded = buildModelUpdate('pricing', values(), ctx());
    expect(changedFields(loaded, buildModelUpdate('pricing', values(), ctx()))).toEqual([]);
  });

  it('counts an object that appears or disappears as one change, and arrays as a whole', () => {
    expect(changedFields({ settings: { reasoning: null } }, { settings: { reasoning: { effort: 'high' } } }))
      .toEqual([{ path: 'settings.reasoning', before: null, after: { effort: 'high' } }]);
    expect(changedFields({ list: ['a'] }, { list: ['a', 'b'] })).toEqual([{ path: 'list', before: ['a'], after: ['a', 'b'] }]);
  });
});

describe('per-model features (Capabilities)', () => {
  const image = ctx({ category: 'image', inputModalities: null, inferredModalities: ['text'] });

  it('sends the features the form holds with the capabilities, so a save keeps them', () => {
    const features = storedModelFeatures({ capabilities: { features: { 'image.supports.edit': true, 'image.supports.mask': false } } });
    for (const section of ['capabilities', 'all'] as const) {
      const body = buildModelUpdate(section, values({ features }), image);
      expect((body.capabilities as Record<string, unknown>).features).toEqual({ 'image.supports.edit': true, 'image.supports.mask': false });
    }
  });

  it('"Provider default" removes the key; no feature left sends no `features`', () => {
    const one = withModelFeature({ 'image.supports.edit': true }, 'image.supports.mask', false);
    const back = withModelFeature(one, 'image.supports.edit', undefined);
    expect(back).toEqual({ 'image.supports.mask': false });
    const none = withModelFeature(back, 'image.supports.mask', undefined);
    expect(buildModelUpdate('capabilities', values({ features: none }), image).capabilities).not.toHaveProperty('features');
    expect(buildModelUpdate('capabilities', values(), image).capabilities).not.toHaveProperty('features');
  });

  it('reads only well-formed stored features', () => {
    expect(storedModelFeatures({ capabilities: { features: { 'image.supports.mask': 'yes', other: true, 'image.supports.edit': true } } }))
      .toEqual({ 'image.supports.edit': true });
    expect(storedModelFeatures(undefined)).toEqual({});
  });

  it("shows the features of the model's category, by key prefix", () => {
    expect(modelFeatureKeysFor('image')).toEqual(['image.supports.edit', 'image.supports.mask']);
    expect(modelFeatureKeysFor('llm')).toEqual([]);
    expect(modelFeatureKeysFor('stt')).toEqual([]);
  });
});

describe('unit prices (an image, speech or OCR model)', () => {
  const imageCtx = ctx({
    category: 'image',
    storedPricing: { currency: 'USD', inputTokenPer1M: 5, outputTokenPer1M: 0, imagePer1K: 40, inputSecondPer1K: 0.4 },
  });

  it('saves the unit prices the form holds, removes a cleared one and keeps those it does not show', () => {
    const body = buildModelUpdate('pricing', values({
      pricing: {
        currency: 'USD', inputTokenPer1M: 5, outputTokenPer1M: 0, cachedTokenPer1M: '', cacheWriteTokenPer1M: '',
        imagePer1K: '', imageInputTokenPer1M: 8, imageOutputTokenPer1M: 30,
      },
    }), imageCtx);
    const pricing = JSON.parse(JSON.stringify(body.pricing)) as Record<string, unknown>;
    expect(pricing).toEqual({ currency: 'USD', inputTokenPer1M: 5, outputTokenPer1M: 0, imageInputTokenPer1M: 8, imageOutputTokenPer1M: 30, inputSecondPer1K: 0.4 });
  });

  it('keeps the stored unit prices when the form holds none (a chat model)', () => {
    const body = buildModelUpdate('pricing', values(), imageCtx);
    expect((body.pricing as Record<string, unknown>).imagePer1K).toBe(40);
  });
});
