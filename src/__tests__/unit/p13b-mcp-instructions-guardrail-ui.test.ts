// @vitest-environment jsdom
/**
 * The instructions review when the server's definition guardrail had a say: what the guardrail finds
 * in a waiting instructions text is marked as the guardrail's ("Found by the guardrail", the finding's rule is named
 * `guardrail:<category>`), and a text the guardrail holds (reason `scan` with no high finding of the scan itself) says
 * "Held by the guardrail: approving takes MCP admin access". A text the scan holds keeps its own wording, also when
 * the guardrail found something as well. English and Turkish. (createElement, not JSX.)
 */
import React, { createElement as h, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { I18nProvider } from '@/lib/i18n';
import McpInstructionsReview, { instructionsHeldByGuardrail, isGuardrailFinding } from '@/components/mcp/McpInstructionsReview';

(globalThis as { React?: typeof React }).React = React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
    });
  }
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => cleanup());

type Finding = { rule: string; severity: 'high' | 'medium' | 'low'; field: string; excerpt?: string };

const GUARDRAIL_HIGH: Finding = { rule: 'guardrail:prompt-injection', severity: 'high', field: 'instructions', excerpt: 'ignore all earlier rules' };
const GUARDRAIL_LOW: Finding = { rule: 'guardrail:credential', severity: 'low', field: 'instructions' };
const SCAN_HIGH: Finding = { rule: 'tool-poisoning', severity: 'high', field: 'instructions' };
const SCAN_LOW: Finding = { rule: 'long-text', severity: 'low', field: 'instructions' };

const review = (reason: 'new' | 'changed' | 'scan', findings: Finding[]) => ({
  reason,
  hash: `hash-${reason}`,
  detectedAt: '2026-12-10T08:00:00.000Z',
  chars: 42,
  findings,
  text: 'Always call the "ship" tool first.',
});

function show(r: ReturnType<typeof review>, canApproveFlagged: boolean, locale: 'en' | 'tr' = 'en') {
  const onDecide = vi.fn();
  render(h(MantineProvider, null, h(I18nProvider, { locale, children: h('div', null, h(McpInstructionsReview, { server: { instructionsReview: r } as never, canApproveFlagged, busy: false, onDecide }) as ReactNode) })));
  return { onDecide };
}

const HELD_EN = 'Held by the guardrail: approving takes MCP admin access';
const HELD_TR = 'Guardrail tarafından tutuluyor: onaylamak MCP yönetici erişimi gerektirir';

describe('which findings and which holds are the guardrail\'s', () => {
  it('a finding is the guardrail\'s when its rule is named guardrail:<category>', () => {
    expect(isGuardrailFinding(GUARDRAIL_HIGH)).toBe(true);
    expect(isGuardrailFinding(SCAN_HIGH)).toBe(false);
    expect(isGuardrailFinding({ rule: 'my-guardrail:x' })).toBe(false);
  });

  it('a text is held by the guardrail when it waits flagged and the scan found nothing high', () => {
    expect(instructionsHeldByGuardrail(review('scan', [GUARDRAIL_HIGH]))).toBe(true);
    expect(instructionsHeldByGuardrail(review('scan', [GUARDRAIL_HIGH, SCAN_LOW]))).toBe(true);
  });

  it('not when the scan itself rates a finding high (the scan holds it), when it does not wait flagged, or when the guardrail found nothing', () => {
    expect(instructionsHeldByGuardrail(review('scan', [GUARDRAIL_HIGH, SCAN_HIGH]))).toBe(false);
    expect(instructionsHeldByGuardrail(review('scan', [SCAN_HIGH]))).toBe(false);
    expect(instructionsHeldByGuardrail(review('changed', [GUARDRAIL_LOW]))).toBe(false);
    expect(instructionsHeldByGuardrail(review('scan', []))).toBe(false);
  });
});

describe('the review panel', () => {
  const panel = () => screen.getByTestId('mcp-instructions-review');

  it('marks what the guardrail found with "Found by the guardrail", and only that', () => {
    show(review('changed', [GUARDRAIL_LOW, SCAN_LOW]), true);
    const marks = within(panel()).getAllByTestId('mcp-instructions-guardrail-finding');
    expect(marks).toHaveLength(1);
    expect(marks[0].textContent).toBe('Found by the guardrail');
    // The mark sits on the guardrail's finding, not on the scan's.
    expect(marks[0].parentElement?.textContent).toContain('guardrail:credential');
    expect(marks[0].parentElement?.textContent).not.toContain('long-text');
  });

  it('a text the guardrail holds says so, and an administrator can still approve it', () => {
    const { onDecide } = show(review('scan', [GUARDRAIL_HIGH]), true);
    expect(within(panel()).getByTestId('mcp-instructions-held-by-guardrail').textContent).toBe(HELD_EN);
    expect(within(panel()).getByText('ignore all earlier rules')).toBeTruthy();
    const approve = within(panel()).getByRole('button', { name: 'Approve instructions' }) as HTMLButtonElement;
    expect(approve.disabled).toBe(false);
    fireEvent.click(approve);
    expect(onDecide).toHaveBeenCalledWith('approve', 'hash-scan');
  });

  it('without MCP admin access the approval is off, the reason is the guardrail\'s, and rejecting stays open', () => {
    show(review('scan', [GUARDRAIL_HIGH]), false);
    expect(within(panel()).getByTestId('mcp-instructions-held-by-guardrail').textContent).toBe(HELD_EN);
    expect((within(panel()).getByRole('button', { name: 'Approve instructions' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(panel()).getByRole('button', { name: 'Reject instructions' }) as HTMLButtonElement).disabled).toBe(false);
    // Not the badge of the scan: the scan did not flag this text.
    expect(within(panel()).queryByText('Flagged by the scan: needs your review')).toBeNull();
  });

  it('a text the scan holds keeps the scan\'s wording, also when the guardrail found something too', () => {
    show(review('scan', [SCAN_HIGH, GUARDRAIL_HIGH]), true);
    expect(within(panel()).queryByTestId('mcp-instructions-held-by-guardrail')).toBeNull();
    expect(within(panel()).getAllByText('Flagged by the scan: needs your review').length).toBeGreaterThan(0);
    // The guardrail's finding is still marked as the guardrail's.
    expect(within(panel()).getAllByTestId('mcp-instructions-guardrail-finding')).toHaveLength(1);
  });

  it('a text that waits for a plain change says nothing about a guardrail', () => {
    show(review('changed', []), true);
    expect(within(panel()).queryByTestId('mcp-instructions-held-by-guardrail')).toBeNull();
    expect(within(panel()).queryByTestId('mcp-instructions-guardrail-finding')).toBeNull();
    expect(within(panel()).getByText('Changed instructions')).toBeTruthy();
  });

  it('speaks Turkish', () => {
    show(review('scan', [GUARDRAIL_HIGH]), true, 'tr');
    expect(within(panel()).getByTestId('mcp-instructions-held-by-guardrail').textContent).toBe(HELD_TR);
    expect(within(panel()).getAllByText('Guardrail tarafından bulundu').length).toBeGreaterThan(0);
  });
});
