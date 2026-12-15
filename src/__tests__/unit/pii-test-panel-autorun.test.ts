// @vitest-environment jsdom
/**
 * PiiTestPanel auto-run: debounce, stale-result guard, empty-text reset, and a manual action winning over a
 * pending debounced run. The scan hook is mocked (no network); (createElement, not JSX.)
 */
import React, { createElement as h } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MantineProvider } from '@mantine/core';
import { I18nProvider } from '@/lib/i18n';
import PiiTestPanel from '@/components/pii/PiiTestPanel';

(globalThis as { React?: typeof React }).React = React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Call = { op: string; text: string; resolve: (v: unknown) => void };
const calls: Call[] = [];

vi.mock('@/lib/api/queries/pii', () => ({
  usePiiScan: () => ({
    mutateAsync: ({ op, body }: { op: string; body: { text: string } }) =>
      new Promise((resolve) => {
        calls.push({ op, text: body.text, resolve });
      }),
  }),
}));
vi.mock('@mantine/notifications', () => ({ notifications: { show: vi.fn() } }));

const reply = (call: Call, outputText: string) =>
  act(async () => {
    call.resolve({ findings: [], outputText, inputLength: call.text.length });
  });

const mount = () =>
  render(
    h(MantineProvider, null, h(I18nProvider, { locale: 'en', children: h(PiiTestPanel, {
      categories: {},
      customPatterns: [],
      languages: ['en'],
      engine: 'pattern' as never,
      minConfidence: 0,
      contextBoost: false,
    }) })),
  );

const box = () => screen.getByRole('textbox') as HTMLTextAreaElement;
const type = (value: string) => act(async () => { fireEvent.change(box(), { target: { value } }); });
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  calls.length = 0;
  vi.useFakeTimers();
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
    });
  }
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('PiiTestPanel auto-run', () => {
  it('debounces typing into one redact call and shows only the latest result when answers arrive out of order', async () => {
    mount();
    await tick(400); // the preloaded example runs once
    expect(calls.map((c) => c.op)).toEqual(['redact']);
    const first = calls[0];

    await type('first draft');
    await tick(399);
    expect(calls).toHaveLength(1); // still debouncing
    await tick(1);
    const second = calls[1];
    await type('second draft');
    await tick(400);
    const third = calls[2];
    expect(calls.map((c) => c.text)).toEqual([first.text, 'first draft', 'second draft']);

    await reply(third, 'LATEST-OUTPUT');
    await reply(second, 'STALE-OUTPUT');
    await reply(first, 'OLDEST-OUTPUT');
    expect(screen.queryByText('LATEST-OUTPUT')).not.toBeNull();
    expect(screen.queryByText('STALE-OUTPUT')).toBeNull();
    expect(screen.queryByText('OLDEST-OUTPUT')).toBeNull();
  });

  it('clearing the text fires no request and resets the result', async () => {
    mount();
    await tick(400);
    await reply(calls[0], 'SHOWN-OUTPUT');
    expect(screen.queryByText('SHOWN-OUTPUT')).not.toBeNull();

    await type('');
    await tick(1000);
    expect(calls).toHaveLength(1);
    expect(screen.queryByText('SHOWN-OUTPUT')).toBeNull();
  });

  it('a manual action cancels the pending auto-run instead of being overwritten by it', async () => {
    mount();
    await tick(400);
    await reply(calls[0], 'INITIAL');

    await type('some text');
    await tick(100); // inside the debounce window
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^mask/i })); });
    expect(calls.map((c) => c.op)).toEqual(['redact', 'mask']);
    await tick(1000);
    expect(calls.map((c) => c.op)).toEqual(['redact', 'mask']); // the timer never fired
    await reply(calls[1], 'MASKED-OUTPUT');
    expect(screen.queryByText('MASKED-OUTPUT')).not.toBeNull();
  });
});
