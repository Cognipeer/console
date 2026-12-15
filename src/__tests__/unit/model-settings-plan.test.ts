/**
 * Unit tests — which sections the model page's Settings tab shows for each kind of model, and how each is edited
 *
 *  - a model of the project: every section has its own Edit (the edit form on that section alone); chat-only sections
 *    for chat models only; prompt caching editable only where a request marks the cache; Upstream API only on the
 *    OpenAI-family drivers;
 *  - a Dynamic LLM: its general settings and routing in the Dynamic LLM editor, guardrails in their overlay;
 *  - a Personal Devices model: everything read-only, and no danger zone (it cannot be deleted here);
 *  - a platform model: read-only, and it can only leave the project.
 * Plus the page's small helpers: the tab a link opens, the endpoint per category, the spec line's numbers, the chart's
 * date labels, and the "Used by" rows of one resource merged.
 */

import { describe, expect, it } from 'vitest';
import {
  chartBucketLabel,
  formatTokenCount,
  formatUnitPrice,
  initialDetailTab,
  modelEndpointPath,
  modelManagement,
  modelSettingsPlan,
  settingsSectionDomId,
  type ModelPlanInput,
} from '@/components/models/detail/modelSettingsPlan';
import { groupEdges, type ResourceEdgeView } from '@/components/resources/ResourceUsagePanel';
import { en } from '@/lib/i18n/messages/en';
import { tr } from '@/lib/i18n/messages/tr';

const plan = (model: ModelPlanInput) => modelSettingsPlan(model).map((section) => `${section.id}:${section.edit}`);

const DYNAMIC = { strategy: 'rule-based', defaultModelKey: 'small', rules: [] };

describe('modelManagement', () => {
  it('tells who may change the model', () => {
    expect(modelManagement({ category: 'llm', providerDriver: 'openai' })).toBe('tenant');
    expect(modelManagement({ category: 'llm', providerDriver: 'dynamic', settings: { dynamic: DYNAMIC } })).toBe('dynamic');
    expect(modelManagement({ category: 'llm', providerDriver: 'device' })).toBe('device');
    expect(modelManagement({ category: 'llm', providerDriver: 'openai', platform: true })).toBe('platform');
    // A platform flag wins; a dynamic config without a strategy is not a router.
    expect(modelManagement({ category: 'llm', providerDriver: 'openai', settings: { dynamic: {} } })).toBe('tenant');
  });
});

describe('modelSettingsPlan', () => {
  it('a chat model on OpenAI: every section editable, prompt caching automatic (read-only), Upstream API offered', () => {
    expect(plan({ category: 'llm', providerDriver: 'openai', modelId: 'gpt-5' })).toEqual([
      'general:section', 'provider:section', 'capabilities:section', 'pricing:section', 'reasoning:section',
      'promptCaching:none', 'upstreamApi:section', 'requestParams:section', 'semanticCache:section',
      'guardrails:guardrails', 'pii:section', 'danger:danger',
    ]);
  });

  it('a Claude model: prompt caching editable, no Upstream API', () => {
    const ids = plan({ category: 'llm', providerDriver: 'anthropic', modelId: 'claude-sonnet-4-5' });
    expect(ids).toContain('promptCaching:section');
    expect(ids.some((id) => id.startsWith('upstreamApi'))).toBe(false);
  });

  it('a model of another category: the sections its edit form has, nothing chat-only', () => {
    for (const category of ['embedding', 'stt', 'tts', 'ocr', 'image', 'rerank', 'decision', 'moderation'] as const) {
      expect(plan({ category, providerDriver: 'openai' }), category).toEqual([
        'general:section', 'provider:section', 'capabilities:section', 'pricing:section', 'danger:danger',
      ]);
    }
  });

  it('a Dynamic LLM: its editor for general and routing, the overlay for guardrails', () => {
    expect(plan({ category: 'llm', providerDriver: 'dynamic', settings: { dynamic: DYNAMIC } })).toEqual([
      'general:dynamic', 'routing:dynamic', 'guardrails:guardrails', 'danger:danger',
    ]);
  });

  it('a Personal Devices model: read-only throughout, and no danger zone', () => {
    const sections = modelSettingsPlan({ category: 'llm', providerDriver: 'device', modelId: 'qwen3:8b' });
    expect(sections.length).toBeGreaterThan(4);
    expect(sections.every((section) => section.edit === 'none')).toBe(true);
    expect(sections.some((section) => section.id === 'danger')).toBe(false);
  });

  it('a platform model: read-only, removable from the project', () => {
    expect(plan({ category: 'llm', providerDriver: 'openai', platform: true })).toEqual([
      'general:none', 'provider:none', 'capabilities:none', 'pricing:none', 'danger:danger',
    ]);
  });

  it('section ids are the DOM ids the Overview rows scroll to', () => {
    expect(settingsSectionDomId('reasoning')).toBe('model-settings-reasoning');
  });

  it('every section a plan can hold has its title and description in English and Turkish', () => {
    // The tab builds these keys at run time, which the key scan cannot see; Turkish falls back to English silently.
    const ids = new Set([
      ...modelSettingsPlan({ category: 'llm', providerDriver: 'openai', modelId: 'gpt-5' }),
      ...modelSettingsPlan({ category: 'llm', providerDriver: 'dynamic', settings: { dynamic: DYNAMIC } }),
    ].map((section) => section.id));
    expect(ids.size).toBe(13);
    for (const id of ids) {
      const english = en.modelDetail.settingsTab.sections[id];
      const turkish = tr.modelDetail.settingsTab.sections[id];
      expect(english.title && english.description, `en ${id}`).toBeTruthy();
      expect(turkish.title && turkish.description, `tr ${id}`).toBeTruthy();
      expect(turkish.description, `tr ${id} translated`).not.toBe(english.description);
    }
    expect(tr.modelEdit.scoped.save).not.toBe(en.modelEdit.scoped.save);
  });
});

describe('the tab a link opens', () => {
  it('keeps the old names working', () => {
    expect(initialDetailTab('logs')).toBe('logs');
    expect(initialDetailTab('usage')).toBe('api');
    expect(initialDetailTab('api')).toBe('api');
    expect(initialDetailTab('configure')).toBe('settings');
    expect(initialDetailTab('settings')).toBe('settings');
    expect(initialDetailTab(null)).toBe('overview');
    expect(initialDetailTab('bogus')).toBe('overview');
  });
});

describe('the endpoint of a model', () => {
  it('is the client API path of its category', () => {
    expect(modelEndpointPath('llm')).toBe('/api/client/v1/chat/completions');
    expect(modelEndpointPath('embedding')).toBe('/api/client/v1/embeddings');
    expect(modelEndpointPath('stt')).toBe('/api/client/v1/audio/transcriptions');
    expect(modelEndpointPath('tts')).toBe('/api/client/v1/audio/speech');
    expect(modelEndpointPath('ocr')).toBe('/api/client/v1/ocr');
    expect(modelEndpointPath('image')).toBe('/api/client/v1/images/generations');
    expect(modelEndpointPath('decision')).toBe('/api/client/v1/decisions');
    expect(modelEndpointPath('moderation')).toBe('/api/client/v1/moderations');
    // A reranker model is called through a reranker definition, not by its own key.
    expect(modelEndpointPath('rerank')).toBeUndefined();
  });
});

describe('numbers of the spec line', () => {
  it('token counts', () => {
    expect(formatTokenCount(1_048_576)).toBe('1.05M');
    expect(formatTokenCount(200_000)).toBe('200K');
    expect(formatTokenCount(8192)).toBe('8,192');
    expect(formatTokenCount(0)).toBeUndefined();
    expect(formatTokenCount(undefined)).toBeUndefined();
  });

  it('prices', () => {
    expect(formatUnitPrice(3, 'USD')).toBe('3.00 USD/1M');
    expect(formatUnitPrice(0, undefined)).toBe('0.00 USD/1M');
    expect(formatUnitPrice(0.4, 'EUR', '1K s')).toBe('0.40 EUR/1K s');
    expect(formatUnitPrice(undefined, 'USD')).toBeUndefined();
  });
});

describe('chart labels', () => {
  it('shows a day bucket as a date in the viewer’s language, not as an ISO timestamp', () => {
    expect(chartBucketLabel('2026-11-22T00:00:00.000Z', 'en-US')).toBe('Nov 22');
    expect(chartBucketLabel('2026-11-22', 'en-US')).toBe('Nov 22');
    expect(chartBucketLabel('2026-11-22T00:00:00.000Z', 'tr-TR')).toBe('22 Kas');
    // An hour bucket keeps its time; anything else is shown as it is.
    expect(chartBucketLabel('2026-11-22T14:00:00.000Z', 'en-US')).toMatch(/Nov 22/);
    expect(chartBucketLabel('week 47')).toBe('week 47');
  });
});

describe('"Used by" rows', () => {
  const ref = (id: string, name = id) => ({
    type: 'agent', id, key: id, name, projectId: 'p', projectName: 'P', projectDisplay: null, crn: null,
  });
  const edge = (id: string, field: string, status: ResourceEdgeView['status'] = 'ok'): ResourceEdgeView => ({
    kind: 'agent.model', field, direction: 'in', status, severity: null, other: ref(id),
  });

  it('one resource referring the same way from several fields is one row with a count', () => {
    const rows = groupEdges([edge('a1', 'config.modelKey'), edge('a2', 'config.modelKey'), edge('a1', 'config.fallbackModelKey')]);
    expect(rows.map((row) => [row.edge.other.id, row.count])).toEqual([['a1', 2], ['a2', 1]]);
  });

  it('keeps rows apart when the relationship or the status differs, or nothing identifies the resource', () => {
    const anonymous = { ...edge('x', 'f'), other: { ...ref('x'), id: null, key: null } };
    const rows = groupEdges([edge('a1', 'f'), edge('a1', 'g', 'inactive'), anonymous, anonymous]);
    expect(rows.map((row) => row.count)).toEqual([1, 1, 1, 1]);
  });
});
