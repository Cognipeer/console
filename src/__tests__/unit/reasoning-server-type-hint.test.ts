// @vitest-environment jsdom
/**
 * The Model Hub's Reasoning section says when Off / On cannot reach a self-hosted model: a hybrid Qwen3 on an
 * OpenAI-compatible provider whose server type is generic is sent `reasoning_effort`, which its chat template
 * ignores; the operator is told to pick the server type. A model that always (or never) thinks says so instead of
 * "this provider has no reasoning controls".
 * (createElement, not JSX: the suite only collects `.test.ts`.)
 */

import React, { createElement as h } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MantineProvider } from '@mantine/core';
import { ReasoningSection } from '@/components/models/modelFormSections';
import { EMPTY_REASONING_FORM } from '@/components/models/reasoningForm';
import { I18nProvider } from '@/lib/i18n';
import { en } from '@/lib/i18n/messages/en';
import { tr } from '@/lib/i18n/messages/tr';

(globalThis as { React?: typeof React }).React = React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  window.matchMedia = window.matchMedia || ((query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => undefined, removeListener: () => undefined,
    addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false,
  }) as unknown as MediaQueryList);
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView = vi.fn();
});

let root: Root | undefined;
let container: HTMLDivElement | undefined;
function cleanup() {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
}
afterEach(cleanup);

interface SectionProps {
  driver: string;
  modelId: string;
  serverType?: string;
  derivedSettings?: { settings: Record<string, unknown>; source: string; conflicts?: Record<string, string[]> };
}

function section(props: SectionProps, locale: 'en' | 'tr' = 'en') {
  cleanup();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const element = h(ReasoningSection, { number: 1, value: EMPTY_REASONING_FORM, onChange: () => undefined, ...props });
  act(() => root!.render(h(MantineProvider, null, h(I18nProvider, { locale, children: element }))));
  return container;
}
const hint = (el: HTMLElement) => el.querySelector('[data-testid="reasoning-server-type-hint"]');
const noControl = (el: HTMLElement) => el.querySelector('[data-testid="reasoning-no-control"]')?.textContent;
const derivedLine = (el: HTMLElement) => el.querySelector('[data-testid="reasoning-server-type-derived"]')?.textContent ?? null;
const conflictLine = (el: HTMLElement) => el.querySelector('[data-testid="reasoning-server-type-conflict"]')?.textContent ?? null;

describe('Reasoning section: server type hint', () => {
  it('a hybrid Qwen3 on a generic OpenAI-compatible server is told to pick the server type, in both locales', () => {
    expect(hint(section({ driver: 'openai-compatible', modelId: 'mlx-community/Qwen3.5-9B-4bit' }))?.textContent)
      .toBe(en.modelReasoning.hint.serverType);
    expect(hint(section({ driver: 'openai-compatible', modelId: 'Qwen/Qwen3-8B', serverType: 'generic' }, 'tr'))?.textContent)
      .toBe(tr.modelReasoning.hint.serverType);
  });

  it('no hint once the server type can carry the switch, nor for a model without one', () => {
    for (const serverType of ['mlx', 'vllm', 'ollama']) {
      expect(hint(section({ driver: 'openai-compatible', modelId: 'Qwen/Qwen3-8B', serverType })), serverType).toBeNull();
    }
    expect(hint(section({ driver: 'openai', modelId: 'gpt-5' }))).toBeNull();
  });

  it('a model that always or never thinks says so instead of "no reasoning controls"', () => {
    expect(noControl(section({ driver: 'openai-compatible', modelId: 'Qwen/QwQ-32B', serverType: 'vllm' }))).toBe(en.modelReasoning.fixedByModel);
    expect(noControl(section({ driver: 'openai-compatible', modelId: 'Qwen/Qwen3-Coder-30B-A3B-Instruct' }))).toBe(en.modelReasoning.fixedByModel);
    // A driver with no reasoning rules at all keeps its own message.
    expect(noControl(section({ driver: 'cohere', modelId: 'command-r' }))).toBe(en.modelReasoning.unsupportedDriver);
  });
});

/**
 * A pool provider published before the server type existed stores none; the model call derives it from the pool
 * (provider-settings seam) and the provider list carries the same derived value. The form takes it into account: no
 * false "pick the server type" hint, and the value is shown as derived, not as if it were stored.
 */
describe('Reasoning section: a server type derived by the module that published the provider', () => {
  const qwen = { driver: 'openai-compatible', modelId: 'mlx-community/Qwen3.5-9B-4bit' };
  const fromPool = (serverType: string) => ({ settings: { serverType }, source: 'device-center' });

  it('no hint; the derived value is shown as derived, in both locales', () => {
    const el = section({ ...qwen, derivedSettings: fromPool('mlx') });
    expect(hint(el)).toBeNull();
    expect(derivedLine(el)).toBe(
      en.modelReasoning.hint.serverTypeDerived.replaceAll('{serverType}', 'MLX').replaceAll('{source}', 'Device Center'),
    );
    const trEl = section({ ...qwen, derivedSettings: fromPool('vllm') }, 'tr');
    expect(hint(trEl)).toBeNull();
    expect(derivedLine(trEl)).toBe(
      tr.modelReasoning.hint.serverTypeDerived.replaceAll('{serverType}', 'vLLM').replaceAll('{source}', 'Device Center'),
    );
  });

  it('a stored server type wins: the derived one is neither used nor shown', () => {
    const el = section({ ...qwen, serverType: 'generic', derivedSettings: fromPool('mlx') });
    expect(hint(el)?.textContent).toBe(en.modelReasoning.hint.serverType);
    expect(derivedLine(el)).toBeNull();
    expect(derivedLine(section({ ...qwen, serverType: 'vllm', derivedSettings: fromPool('mlx') }))).toBeNull();
  });

  it('a derived generic server cannot carry the switch: the hint stays', () => {
    const el = section({ ...qwen, derivedSettings: fromPool('generic') });
    expect(hint(el)).not.toBeNull();
    expect(derivedLine(el)).toBeNull();
  });

  it('nothing is shown where the server type does not matter for the model', () => {
    expect(derivedLine(section({ driver: 'openai-compatible', modelId: 'llama-3.1-8b', derivedSettings: fromPool('mlx') }))).toBeNull();
    expect(derivedLine(section({ driver: 'openai-compatible', modelId: 'Qwen/QwQ-32B', derivedSettings: fromPool('mlx') }))).toBeNull();
  });
});

/**
 * A pool mixed before attaching checked the members' servers: they need different requests, so no server type is
 * derived and the provider list reports the conflict. The form says Off / On reaches only some members, instead of
 * the "pick the server type" hint (no single type would fix it).
 */
describe('Reasoning section: a provider served by servers that need different requests', () => {
  const qwen = { driver: 'openai-compatible', modelId: 'mlx-community/Qwen3.5-9B-4bit' };
  const mixed = { settings: {}, source: 'device-center', conflicts: { serverType: ['vllm', 'ollama'] } };

  it('the conflict is said instead of the hint, in both locales', () => {
    const el = section({ ...qwen, derivedSettings: mixed });
    expect(hint(el)).toBeNull();
    expect(derivedLine(el)).toBeNull();
    expect(conflictLine(el)).toBe(
      en.modelReasoning.hint.serverTypeConflict.replaceAll('{serverTypes}', 'vLLM, Ollama').replaceAll('{source}', 'Device Center'),
    );
    expect(conflictLine(section({ ...qwen, derivedSettings: mixed }, 'tr'))).toBe(
      tr.modelReasoning.hint.serverTypeConflict.replaceAll('{serverTypes}', 'vLLM, Ollama').replaceAll('{source}', 'Device Center'),
    );
  });

  it('a stored server type wins, and a model without a switch says nothing', () => {
    expect(conflictLine(section({ ...qwen, serverType: 'vllm', derivedSettings: mixed }))).toBeNull();
    expect(conflictLine(section({ driver: 'openai-compatible', modelId: 'llama-3.1-8b', derivedSettings: mixed }))).toBeNull();
  });
});
