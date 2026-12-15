// @vitest-environment jsdom
/**
 * The model page, for every kind of model:
 *  - the Overview monitors the model: a spec line under the header and one Configuration card whose rows open the
 *    Settings tab at their section (no Endpoint card, no settings dump, no dead Pin button);
 *  - the Settings tab reads every section; a section's Edit opens the edit form on that section alone, and its save
 *    sends only that section's fields;
 *  - a Dynamic LLM edits in its own editor, a Personal Devices model and a platform model are read-only;
 *  - the API tab shows the endpoint of the model's category (no embedding samples on a speech model);
 *  - old `?tab=usage` / `?tab=configure` links still land on the renamed tabs.
 * (createElement, not JSX: the suite only collects `.test.ts`.)
 */
import { createElement as h } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DocsDrawerProvider } from '@/components/docs/DocsDrawerContext';
import ModelDetailPage from '@/app/dashboard/models/[id]/page';
import {
  buttonByText,
  click,
  installApiMock,
  installDomStubs,
  jsonResponse,
  q,
  qa,
  setInput,
  settle,
  text,
  type ApiMock,
  type Mounted,
  type RouteHandler,
} from '../helpers/iamCenterUi';
import { renderWithQuery } from '../helpers/renderWithQuery';

let search = new URLSearchParams();
const router = { push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() };
vi.mock('next/navigation', () => ({
  useSearchParams: () => search,
  useParams: () => ({ id: 'm1' }),
  useRouter: () => router,
  usePathname: () => '/dashboard/models/m1',
}));

let mounted: Mounted | undefined;

beforeAll(() => installDomStubs());
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  search = new URLSearchParams();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const record = (extra: Record<string, unknown> = {}) => ({
  _id: 'm1',
  key: 'gpt-5',
  name: 'GPT 5',
  description: 'Main chat model',
  providerKey: 'openai-main',
  providerDriver: 'openai',
  category: 'llm',
  modelId: 'gpt-5',
  settings: { reasoning: { effort: 'medium' }, maxTokens: 4096 },
  pricing: { inputTokenPer1M: 1.25, outputTokenPer1M: 10, currency: 'USD' },
  supportsToolCalls: true,
  capabilities: {
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    inputModalities: ['text', 'image'],
    supportsReasoning: true,
    supportsStructuredOutputs: true,
    supportsToolCalls: true,
  },
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-20T10:00:00.000Z',
  ...extra,
});

async function show(
  model: Record<string, unknown>,
  usage: RouteHandler = () => ({ usage: null }),
): Promise<ApiMock> {
  const api = installApiMock([
    ['GET', '/api/models/m1', () => ({ model })],
    ['GET', '/api/models/m1/usage', usage],
    ['GET', '/api/models/m1/logs', () => ({ logs: [] })],
    ['GET', '/api/models/m1/usage/breakdown', () => ({ breakdown: null })],
    ['GET', '/api/models/providers', () => ({
      providers: [{ key: 'openai-main', label: 'OpenAI', driver: 'openai', status: 'active', settings: {} }],
    })],
    ['GET', '/api/guardrails', () => ({ guardrails: [] })],
    ['GET', '/api/models', () => ({ models: [] })],
    ['PUT', '/api/models/m1', (call) => ({ model: { ...model, ...(call.body as object) } })],
  ]);
  mounted = await renderWithQuery(h(DocsDrawerProvider, { value: { openDocs: vi.fn() }, children: h(ModelDetailPage) }));
  await settle(120);
  return api;
}

const tabButton = (label: string) => buttonByText(label);
const editButtons = () => qa('[data-testid^="model-settings-edit-"]').map((el) => el.getAttribute('data-testid')!.slice(20));

describe('a model of the project (chat, OpenAI)', () => {
  it('Overview: spec line, Configuration card, the renamed tabs, an Edit button and no Pin', async () => {
    await show(record());
    const spec = q('[data-testid="model-spec-strip"]')!;
    expect(spec.textContent).toContain('400K');
    expect(spec.textContent).toContain('128K');
    expect(spec.textContent).toContain('1.25 USD/1M');
    expect(spec.textContent).toContain('medium');
    expect(q('[data-testid="model-config-card"]')).not.toBeNull();
    expect(tabButton('Settings')).toBeTruthy();
    expect(tabButton('API')).toBeTruthy();
    expect(tabButton('Configure')).toBeUndefined();
    expect(q('[data-testid="model-header-edit"]')?.textContent).toContain('Edit settings');
    expect(text()).not.toContain('Pin to favorites');
    // The settings are summarised once, in the card: no Endpoint card and no raw settings dump.
    expect(text()).not.toContain('Copy curl');
    expect(text()).not.toContain('maxTokens');
  });

  it('a Configuration row opens the Settings tab at its section', async () => {
    await show(record());
    await click(q('[data-testid="model-config-row-reasoning"]'));
    await settle(50);
    expect(q('[data-testid="model-settings-tab"]')).not.toBeNull();
    expect(q('[data-testid="model-settings-section-reasoning"]')?.textContent).toContain('medium');
  });

  it('Settings: every section has its Edit, except prompt caching (automatic on OpenAI)', async () => {
    search = new URLSearchParams('tab=settings');
    await show(record());
    expect(editButtons()).toEqual([
      'general', 'provider', 'capabilities', 'pricing', 'reasoning', 'upstreamApi', 'requestParams', 'semanticCache',
      'guardrails', 'pii',
    ]);
    const capabilities = q('[data-testid="model-settings-section-capabilities"]')!.textContent;
    expect(capabilities).toContain('400K');
    expect(capabilities).toContain('4,096');
    expect(q('[data-testid="model-settings-section-danger"]')?.textContent).toContain('Delete model');
  });

  it('a section\'s Edit opens the form on that section alone, and its save sends only that section', async () => {
    search = new URLSearchParams('tab=settings');
    const api = await show(record());
    await click(q('[data-testid="model-settings-edit-reasoning"]'));
    await settle(150);
    expect(text()).toContain('Edit Reasoning · GPT 5');
    expect(text()).toContain('Only this section is saved.');
    // Only the Reasoning section is on screen: no name field, no pricing.
    expect(text()).not.toContain('Fill from catalog');
    expect(q('[data-testid="model-edit-no-changes"]')).not.toBeNull();

    // "Return reasoning" off: a change of the section.
    const toggles = qa<HTMLInputElement>('input[type="checkbox"]');
    expect(toggles.length).toBeGreaterThan(0);
    await click(toggles[toggles.length - 1]);
    await settle(50);
    expect(qa('[data-testid="model-edit-change"]').length).toBeGreaterThan(0);

    await click(buttonByText('Save Reasoning'));
    await settle(150);
    const puts = api.to('PUT', '/api/models/m1');
    expect(puts).toHaveLength(1);
    const body = puts[0].body as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(['settings']);
    expect(Object.keys(body.settings as object).sort()).toEqual(['reasoning', 'returnReasoning']);
    expect(body.settings).toMatchObject({ reasoning: { effort: 'medium' }, returnReasoning: false });
  });

  it('the Pricing section save sends the whole pricing object and nothing else', async () => {
    search = new URLSearchParams('tab=settings');
    const api = await show(record({ pricing: { inputTokenPer1M: 1.25, outputTokenPer1M: 10, currency: 'USD', imagePer1K: 4 } }));
    await click(q('[data-testid="model-settings-edit-pricing"]'));
    await settle(150);
    expect(text()).toContain('Edit Pricing · GPT 5');
    const input = qa<HTMLInputElement>('input').find((el) => el.value === '1.25');
    expect(input).toBeTruthy();
    await setInput(input!, '2');
    await settle(50);
    await click(buttonByText('Save Pricing'));
    await settle(150);
    const body = api.to('PUT', '/api/models/m1')[0]?.body as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(['pricing']);
    // The price the form does not edit is sent back as it was.
    expect(body.pricing).toMatchObject({ inputTokenPer1M: 2, outputTokenPer1M: 10, imagePer1K: 4 });
  });

  it('old links: ?tab=usage opens API, ?tab=configure opens Settings', async () => {
    search = new URLSearchParams('tab=usage');
    await show(record());
    expect(q('[data-testid="model-api-tab"]')).not.toBeNull();
    await mounted!.unmount();
    mounted = undefined;
    search = new URLSearchParams('tab=configure');
    await show(record());
    expect(q('[data-testid="model-settings-tab"]')).not.toBeNull();
  });
});

describe('a Dynamic LLM', () => {
  const dynamic = record({
    key: 'router',
    name: 'Router',
    providerKey: 'dynamic',
    providerDriver: 'dynamic',
    modelId: 'dynamic',
    settings: { dynamic: { strategy: 'rule-based', defaultModelKey: 'gpt-5', fallbackModelKey: 'mini', rules: [{}, {}] } },
    capabilities: { inputModalities: ['text'] },
  });

  it('Settings: general and routing in its own editor, guardrails in their overlay, no model sections', async () => {
    search = new URLSearchParams('tab=settings');
    await show(dynamic);
    expect(editButtons()).toEqual(['general', 'routing', 'guardrails']);
    const routing = q('[data-testid="model-settings-section-routing"]')!.textContent;
    expect(routing).toContain('Rule based');
    expect(routing).toMatch(/Rules\s*2/);
    expect(routing).toContain('mini');
    expect(q('[data-testid="model-settings-section-pricing"]')).toBeNull();
    expect(tabButton('Routing')).toBeTruthy();
    expect(tabButton('Replicas')).toBeUndefined();
    // The spec line has nothing of a real model to show.
    expect(q('[data-testid="model-spec-strip"]')).toBeNull();
  });

  it('the header Edit opens the Dynamic LLM editor', async () => {
    const api = await show(dynamic);
    await click(q('[data-testid="model-header-edit"]'));
    await settle(150);
    // The editor reads the models it can route to.
    expect(api.to('GET', '/api/models').length).toBeGreaterThan(0);
  });
});

describe('a Personal Devices model', () => {
  it('is read-only: no Edit anywhere, no danger zone, the notice points to Personal Devices', async () => {
    search = new URLSearchParams('tab=settings');
    await show(record({ providerKey: 'device-pk', providerDriver: 'device', modelId: 'qwen3:8b', key: 'qwen3' }));
    expect(q('[data-testid="device-managed-notice"]')).not.toBeNull();
    expect(q('[data-testid="model-header-edit"]')).toBeNull();
    expect(editButtons()).toEqual([]);
    expect(q('[data-testid="model-settings-section-reasoning"]')).not.toBeNull();
    expect(q('[data-testid="model-settings-section-danger"]')).toBeNull();
    expect(tabButton('Replicas')).toBeUndefined();
  });
});

describe('a platform model', () => {
  it('is read-only and can only leave the project; its price is in credits', async () => {
    search = new URLSearchParams('tab=settings');
    await show(record({ platform: true, credits: { inputPer1K: 1.25, outputPer1K: 5 } }));
    expect(q('[data-testid="model-settings-platform-notice"]')).not.toBeNull();
    expect(q('[data-testid="model-header-edit"]')).toBeNull();
    expect(editButtons()).toEqual([]);
    expect(q('[data-testid="model-settings-section-danger"]')?.textContent).toContain('Remove from project');
    expect(q('[data-testid="model-settings-section-pricing"]')?.textContent).toContain('credits');
    expect(q('[data-testid="model-settings-section-pricing"]')?.textContent).not.toContain('USD/1M');
  });
});

describe('a model of another category', () => {
  const stt = record({
    key: 'whisper',
    name: 'Whisper',
    category: 'stt',
    modelId: 'whisper-1',
    settings: {},
    pricing: { inputTokenPer1M: 0, outputTokenPer1M: 0, currency: 'USD', inputSecondPer1K: 0.1 },
    capabilities: { inputModalities: ['audio'] },
  });

  it('Settings: the sections of its edit form only', async () => {
    search = new URLSearchParams('tab=settings');
    await show(stt);
    expect(editButtons()).toEqual(['general', 'provider', 'capabilities', 'pricing']);
    expect(q('[data-testid="model-settings-section-pricing"]')?.textContent).toContain('0.10 USD/1K s');
  });

  it('API: the endpoint of its category, and no embedding samples', async () => {
    search = new URLSearchParams('tab=api');
    await show(stt);
    expect(q('[data-testid="model-api-endpoint"]')?.textContent).toContain('/api/client/v1/audio/transcriptions');
    expect(text()).not.toContain('Embeddings');
    expect(text()).not.toContain('/api/client/v1/embeddings');
  });
});

describe('the usage aggregate loads apart from the model', () => {
  // On a busy model the aggregate can take a minute or time out (all-time range): the page must not wait for it.
  const metric = (label: string) =>
    qa('.ds-card *').find((el) => el.children.length === 0 && el.textContent === label)?.parentElement?.textContent;

  it('the page opens while the aggregate is still loading, its metrics unknown rather than zero', async () => {
    await show(record(), () => new Promise(() => undefined));
    expect(q('[data-testid="model-header-edit"]')).not.toBeNull();
    expect(q('[data-testid="model-spec-strip"]')).not.toBeNull();
    expect(q('[data-testid="model-config-card"]')).not.toBeNull();
    expect(metric('Total calls')).toContain('—');
    expect(metric('Total calls')).not.toContain('0');
    expect(q('[data-testid="model-usage-failed"]')).toBeNull();
  });

  it('a failed aggregate says so with a retry, and the retry loads it', async () => {
    let fail = true;
    const api = await show(record(), () => (fail
      ? jsonResponse({ error: 'connection timed out' }, 500)
      : {
        usage: {
          modelKey: 'gpt-5',
          totalCalls: 4321,
          successCalls: 4300,
          errorCalls: 21,
          totalInputTokens: 0,
          totalOutputTokens: 0,
          totalTokens: 98765,
          timeseries: [],
        },
      }));
    expect(q('[data-testid="model-header-edit"]')).not.toBeNull();
    expect(q('[data-testid="model-usage-failed"]')?.textContent).toContain('could not be loaded');
    expect(metric('Total calls')).toContain('—');

    fail = false;
    await click(buttonByText('Try again'));
    await settle(80);
    expect(api.to('GET', '/api/models/m1/usage')).toHaveLength(2);
    expect(q('[data-testid="model-usage-failed"]')).toBeNull();
    expect(metric('Total calls')).toContain('4.3K');
    // The model itself was read once: a usage retry does not reload the page.
    expect(api.to('GET', '/api/models/m1')).toHaveLength(1);
  });
});

describe('the date range', () => {
  const activePeriod = () =>
    qa('.ds-period-btn.active').map((el) => el.textContent).find((label) => ['24h', '7d', '30d', 'All'].includes(label ?? ''));

  it('opens on the last 24 hours: usage and logs ask for that range', async () => {
    const api = await show(record());
    expect(activePeriod()).toBe('24h');
    expect(text()).toContain('Performance · last 24h');
    expect(api.to('GET', '/api/models/m1/usage').map((call) => call.query.period)).toEqual(['last_day']);
    expect(api.to('GET', '/api/models/m1/logs').map((call) => call.query.period)).toEqual(['last_day']);
  });

  it('All is written to the URL, and a link naming a period opens on it', async () => {
    router.replace.mockClear();
    const api = await show(record());
    await click(buttonByText('All'));
    await settle(80);
    expect(router.replace).toHaveBeenLastCalledWith('/dashboard/models/m1?period=total', { scroll: false });
    expect(api.to('GET', '/api/models/m1/usage').map((call) => call.query.period)).toEqual(['last_day', 'total']);

    await click(buttonByText('24h'));
    expect(router.replace).toHaveBeenLastCalledWith('/dashboard/models/m1', { scroll: false });

    await mounted?.unmount();
    mounted = undefined;
    search = new URLSearchParams('period=total');
    const linked = await show(record());
    expect(activePeriod()).toBe('All');
    expect(linked.to('GET', '/api/models/m1/usage').map((call) => call.query.period)).toEqual(['total']);
  });
});
