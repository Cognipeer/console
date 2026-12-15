// @vitest-environment jsdom
/**
 * The connector secret's status for a person with MCP read access: the API no longer sends them the
 * last characters of a generated secret (`hint`), so the status line must not read "ends in " with nothing after it.
 * With a hint (a writer) the line is unchanged; a typed secret shows its length. English and Turkish.
 * (createElement, not JSX.)
 */
import React, { createElement as h, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { ConfirmProvider } from '@/components/common/confirm';
import { I18nProvider } from '@/lib/i18n';
import McpSecurityPanel from '@/components/mcp/McpSecurityPanel';
import { readHeaderSecretStatus, type McpHeaderSecretStatus } from '@/components/mcp/McpHeaderSecretModal';
import { messages } from '@/lib/i18n/messages';
import type { McpServerView } from '@/lib/services/mcp';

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
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const server = {
  id: 'srv-1',
  tenantId: 'tenant-1',
  key: 'crm-tools',
  name: 'CRM tools',
  sourceType: 'internal',
  tools: [],
  disabledTools: [],
  metadata: {},
  rateLimitCounting: 'cluster',
  exposure: { protocols: ['sse'], accessMode: 'token', headerAuth: { enabled: true, headerName: 'X-API-Key' } },
} as unknown as McpServerView;

function panel(headerSecret: McpHeaderSecretStatus, locale: 'en' | 'tr' = 'en') {
  render(h(MantineProvider, null, h(I18nProvider, {
    locale,
    children: h(ConfirmProvider, null, h(McpSecurityPanel, { server, guardrails: [], guardrailSection: null, headerSecret, onServerUpdated: vi.fn(), onHeaderSecretChange: vi.fn() }) as ReactNode),
  })));
  return screen.getByTestId('secret-status-badge').textContent;
}

describe('the status line of a connector secret', () => {
  it('a generated secret with its hint (a writer) reads as before', () => {
    expect(panel({ set: true, source: 'generated', hint: 'a1b2', generation: 1 })).toBe('Generated, ends in a1b2');
  });

  it('a generated secret with no hint (a reader) says only that it was generated, never "ends in" with nothing', () => {
    const text = panel({ set: true, source: 'generated', generation: 1 });
    expect(text).toBe('Generated');
    expect(text).not.toMatch(/ends in/);
  });

  it('a status read from an API answer that carries no hint shows the same', () => {
    expect(panel(readHeaderSecretStatus({ set: true, source: 'generated', generation: 3, setAt: '2026-12-07T10:00:00.000Z' }))).toBe('Generated');
  });

  it('a typed secret shows its length, hint or not', () => {
    expect(panel({ set: true, source: 'custom', length: 40 })).toBe('Your own secret, 40 characters');
  });

  it('speaks Turkish, with and without the hint', () => {
    expect(panel({ set: true, source: 'generated', hint: 'a1b2' }, 'tr')).toBe('Üretildi, son 4 karakter: a1b2');
    cleanup();
    expect(panel({ set: true, source: 'generated' }, 'tr')).toBe('Üretildi');
  });

  it('the two texts exist in both languages', () => {
    expect(messages.en.mcpHeaderAuth.secret.status.generatedNoHint).toBe('Generated');
    expect(messages.tr.mcpHeaderAuth.secret.status.generatedNoHint).toBe('Üretildi');
  });
});
