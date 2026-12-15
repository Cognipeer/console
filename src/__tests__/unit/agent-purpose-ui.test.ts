// @vitest-environment jsdom
/**
 * The purpose cards of the create agent form and what they save (the values themselves: agent-purposes.test.ts).
 * (createElement, not JSX: the suite only collects `.test.ts`.)
 */
import { createElement as h, type ComponentProps } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buttonByText, click, installApiMock, installDomStubs, q, qa, setInput, settle, text, type Mounted } from '../helpers/iamCenterUi';
import { renderWithQuery } from '../helpers/renderWithQuery';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/dashboard/agents',
}));

import { AGENT_PURPOSES, type AgentPurpose } from '@/components/agents/agentPurposes';
import CreateAgentModal from '@/components/agents/CreateAgentModal';
import { LauncherProvider, type LauncherContextValue } from '@/components/layout/launcher/LauncherContext';
import { en } from '@/lib/i18n/messages/en';
import { tr } from '@/lib/i18n/messages/tr';

beforeAll(() => installDomStubs());
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let mounted: Mounted | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  vi.unstubAllGlobals();
});

describe('create agent form', () => {
  const launcher: LauncherContextValue = {
    pinned: new Set(),
    recents: [],
    togglePin: () => {},
    recordVisit: () => {},
    services: [],
    pinnedServices: [],
    recentServices: [],
    isTenantAdmin: false,
    openLauncher: () => {},
    hydrated: true,
    canUseService: () => true,
    canWriteService: () => false,
  };
  const MODELS = [
    { key: 'large', name: 'Large', modelId: 'large-1', capabilities: { contextWindow: 1_000_000 } },
    { key: 'unknown', name: 'Unknown', modelId: 'unknown-1', capabilities: {} },
  ];
  const card = (purpose: AgentPurpose) =>
    qa('.form-source-card').find((el) => el.querySelector('.form-source-name')?.textContent === en.agents.purpose[purpose].title);

  async function open() {
    const api = installApiMock([
      ['GET', '/api/agents/execution/limits', () => ({ syncWaitSeconds: 600, maxDurationMinutes: 30 })],
      ['POST', '/api/agents', () => ({ agent: { _id: 'a1' } })],
    ]);
    mounted = await renderWithQuery(
      h(LauncherProvider, { value: launcher } as ComponentProps<typeof LauncherProvider>,
        h(CreateAgentModal, { opened: true, onClose: () => {}, models: MODELS, onCreated: () => {} })),
      { locale: 'en' },
    );
    await settle(50);
    return api;
  }
  async function pickModel(modelId: string) {
    await click(q(`input[placeholder="${en.agents.createModal.modelPlaceholder}"]`));
    await settle(50);
    await click(qa('[role="option"]').find((option) => option.textContent?.includes(modelId)));
    await settle(20);
  }
  async function create(api: Awaited<ReturnType<typeof open>>) {
    await setInput(q<HTMLInputElement>(`input[placeholder="${en.agents.createModal.namePlaceholder}"]`)!, 'Mover');
    await click(buttonByText(en.agents.createModal.create));
    await settle(50);
    return (api.to('POST', '/api/agents')[0].body as { config: Record<string, unknown> }).config;
  }

  it('offers every purpose with Assistant chosen, which saves the agent as before', async () => {
    const api = await open();
    for (const purpose of AGENT_PURPOSES) expect(card(purpose), purpose).toBeTruthy();
    expect(card('assistant')!.className).toContain('selected');
    await pickModel('large-1');
    expect(await create(api)).toEqual({ kind: 'native', modelKey: 'large', temperature: 0.7 });
  });

  it('writes the settings of the chosen purpose into the new agent', async () => {
    const api = await open();
    await click(card('research'));
    await pickModel('large-1');
    expect(text()).not.toContain('does not know this model');
    expect(await create(api)).toEqual({
      kind: 'native',
      modelKey: 'large',
      temperature: 0.7,
      runtime: {
        profile: 'research',
        planning: { mode: 'todo' },
        limits: { maxToolCalls: 80, maxContextTokens: 200_000 },
        summarization: { summaryTriggerTokens: 150_000, maxTokens: 200_000 },
      },
    });
  });

  it('says so when the model\'s window is not known, and leaves the context to the default', async () => {
    const api = await open();
    await click(card('multiStep'));
    await pickModel('unknown-1');
    expect(text()).toContain('starts with the default context of 48,000 tokens');
    expect((await create(api)).runtime).toEqual({ profile: 'deep', planning: { mode: 'todo' }, limits: { maxToolCalls: 40 } });
  });

  it('a long-running job says how to start it and when the platform stops it', async () => {
    await open();
    expect(text()).not.toContain(en.agents.purpose.longRunningNote);
    await click(card('longRunning'));
    await settle(50);
    expect(q('[data-testid="agent-purpose-long-running-note"]')!.textContent)
      .toBe(`${en.agents.purpose.longRunningNote} A background run here stops after 30 minutes.`);
  });

  it('Turkish has its own text for every key, with the same placeholders', () => {
    const flat = (value: unknown, path = ''): Array<[string, string]> => (typeof value === 'string'
      ? [[path, value]]
      : Object.entries(value as object).flatMap(([key, child]) => flat(child, `${path}.${key}`)));
    const turkish = new Map(flat(tr.agents.purpose));
    const placeholders = (value: string) => (value.match(/\{\w+\}/g) ?? []).sort();
    for (const [path, english] of flat(en.agents.purpose)) {
      expect(turkish.get(path), path).not.toBe(english);
      expect(placeholders(turkish.get(path)!), path).toEqual(placeholders(english));
    }
  });
});
