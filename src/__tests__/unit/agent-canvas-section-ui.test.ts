// @vitest-environment jsdom
/**
 * The agent's Canvas section in Build (studio/AgentCanvasPanel.tsx) and the status it reads (studio/useCanvasStatus.ts):
 * the switch, the platform limits, and the locked state when the workspace's package (or the platform) leaves
 * canvases out. (createElement, not JSX: the suite only collects `.test.ts`.)
 */

import React, { createElement as h } from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { MantineProvider } from '@mantine/core';
import { I18nProvider } from '@/lib/i18n';
import AgentCanvasPanel, { AgentCanvasBadge, canvasLocked, formatCanvasSize } from '@/components/agents/studio/AgentCanvasPanel';
import { canvasStatusFromBody, resetCanvasStatusCache, useCanvasStatus, type CanvasStatusView } from '@/components/agents/studio/useCanvasStatus';

(globalThis as { React?: typeof React }).React = React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LIMITS = { maxContentBytes: 262144, maxPerConversation: 20, maxVersions: 100, maxBytesPerOwner: 52428800 };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
    });
  }
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  resetCanvasStatusCache();
  vi.unstubAllGlobals();
});

function render(node: React.ReactNode) {
  act(() => {
    root.render(h(MantineProvider, null, h(I18nProvider, { locale: 'en', children: node })));
  });
}

const switchInput = () => container.querySelector<HTMLInputElement>('[data-testid="canvas-switch"]');

describe('the status answer', () => {
  it('reads available, the reason and the limits', () => {
    expect(canvasStatusFromBody({ available: true, limits: LIMITS })).toEqual({ state: 'ready', available: true, limits: LIMITS });
    expect(canvasStatusFromBody({ available: false, reason: 'platform', limits: LIMITS })).toMatchObject({ available: false, reason: 'platform' });
    // An unknown reason is the package's (the license is what a workspace can change).
    expect(canvasStatusFromBody({ available: false, reason: 'other' })).toEqual({ state: 'ready', available: false, reason: 'package' });
    // Limits are shown only when all four are there.
    expect(canvasStatusFromBody({ available: true, limits: { maxContentBytes: 1 } })).toEqual({ state: 'ready', available: true });
  });

  it('says why canvases are locked', () => {
    expect(canvasLocked({ state: 'loading' })).toBeNull();
    expect(canvasLocked({ state: 'unknown' })).toBeNull();
    expect(canvasLocked({ state: 'ready', available: true })).toBeNull();
    expect(canvasLocked({ state: 'ready', available: false, reason: 'package' })).toBe('package');
    expect(canvasLocked({ state: 'ready', available: false, reason: 'platform' })).toBe('platform');
  });

  it('formats the limits', () => {
    expect(formatCanvasSize(262144)).toBe('256 KB');
    expect(formatCanvasSize(52428800)).toBe('50 MB');
    expect(formatCanvasSize(1536 * 1024)).toBe('1.5 MB');
  });

  it('a missing route (community edition) leaves the section out; a refusal is the package; an error is unknown', async () => {
    const seen: CanvasStatusView[] = [];
    const Probe = () => {
      seen.push(useCanvasStatus());
      return null;
    };
    const answer = async (status: number) => {
      resetCanvasStatusCache();
      seen.length = 0;
      vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status })));
      // A new key mounts the hook again: the answer is read once per mount (and cached per page load).
      render(h(Probe, { key: status }));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      return seen[seen.length - 1];
    };
    expect(await answer(404)).toEqual({ state: 'missing' });
    expect(await answer(402)).toEqual({ state: 'ready', available: false, reason: 'package' });
    expect(await answer(500)).toEqual({ state: 'unknown' });
  });
});

describe('the Canvas section', () => {
  it('switches canvases on and off, and shows the platform limits', () => {
    const onChange = vi.fn();
    render(h(AgentCanvasPanel, { value: undefined, onChange, status: { state: 'ready', available: true, limits: LIMITS } }));
    expect(container.querySelector('[data-testid="canvas-locked"]')).toBeNull();
    expect(switchInput()?.disabled).toBe(false);
    act(() => switchInput()!.click());
    expect(onChange).toHaveBeenLastCalledWith({ enabled: true });
    const limits = container.querySelector('[data-testid="canvas-limits"]')?.textContent ?? '';
    expect(limits).toContain('256 KB');
    expect(limits).toContain('50 MB');
    expect(limits).toContain('20');
  });

  it('switching off clears the setting', () => {
    const onChange = vi.fn();
    render(h(AgentCanvasPanel, { value: { enabled: true }, onChange, status: { state: 'ready', available: true } }));
    act(() => switchInput()!.click());
    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });

  it('is locked when the package leaves canvases out, says so, and keeps a saved "on"', () => {
    render(h(AgentCanvasPanel, { value: { enabled: true }, onChange: vi.fn(), status: { state: 'ready', available: false, reason: 'package' } }));
    const locked = container.querySelector('[data-testid="canvas-locked"]')?.textContent ?? '';
    expect(locked).toContain('not in your package');
    expect(locked).toContain('starts working as soon as Canvas is available');
    expect(container.querySelector('a[href="/dashboard/license"]')).not.toBeNull();
    expect(switchInput()?.disabled).toBe(true);
    expect(switchInput()?.checked).toBe(true);
  });

  it('is locked without a license link when the platform switched canvases off', () => {
    render(h(AgentCanvasPanel, { value: undefined, onChange: vi.fn(), status: { state: 'ready', available: false, reason: 'platform' } }));
    expect(container.querySelector('[data-testid="canvas-locked"]')?.textContent).toContain('off on this platform');
    expect(container.querySelector('a[href="/dashboard/license"]')).toBeNull();
    expect(switchInput()?.disabled).toBe(true);
  });

  it('stays usable when the status could not be read (a run checks the service itself)', () => {
    render(h(AgentCanvasPanel, { value: undefined, onChange: vi.fn(), status: { state: 'unknown' } }));
    expect(container.querySelector('[data-testid="canvas-locked"]')).toBeNull();
    expect(switchInput()?.disabled).toBe(false);
  });

  it('a read-only viewer cannot switch it', () => {
    render(h(AgentCanvasPanel, { value: undefined, onChange: vi.fn(), status: { state: 'ready', available: true }, readOnly: true }));
    expect(switchInput()?.disabled).toBe(true);
  });

  it('badges the section: On, or the lock', () => {
    const badge = () => container.querySelector('[data-testid="canvas-badge"]')?.textContent ?? null;
    render(h(AgentCanvasBadge, { value: { enabled: true }, status: { state: 'ready', available: true } }));
    expect(badge()).toBe('On');
    render(h(AgentCanvasBadge, { value: { enabled: true }, status: { state: 'ready', available: false, reason: 'package' } }));
    expect(badge()).toBe('Not in your package');
    render(h(AgentCanvasBadge, { value: undefined, status: { state: 'ready', available: true } }));
    expect(badge()).toBeNull();
  });
});
