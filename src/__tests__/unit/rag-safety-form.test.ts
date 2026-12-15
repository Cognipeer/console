/**
 * Unit tests — the "Security" section of the knowledge base forms (`components/rag/ragSafetyForm.ts`): what the
 * stored setting looks like in the form, what a save sends, when it rebuilds the vectors, and which guardrails the
 * picker offers.
 */

import React, { createElement as h, type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MantineProvider } from '@mantine/core';
import { QueryClientProvider } from '@tanstack/react-query';
import { I18nProvider } from '@/lib/i18n';
import RagSafetyFields from '@/components/rag/RagSafetyFields';
import { newTestQueryClient } from '../helpers/renderWithQuery';
import { ragSafetyEn } from '@/lib/i18n/messages/ragSafety.en';
import { ragSafetyTr } from '@/lib/i18n/messages/ragSafety.tr';
import {
  buildRagSafety,
  describeRagSafety,
  guardrailRunsOnInput,
  ingestSafetyFormChanged,
  ragSafetyFormValues,
} from '@/components/rag/ragSafetyForm';
import { reindexReasonFor } from '@/components/rag/ragModuleForm';

(globalThis as { React?: typeof React }).React = React;

const queryClient = newTestQueryClient();
const render = (node: ReactNode, locale: 'en' | 'tr' = 'en') =>
  renderToStaticMarkup(
    h(QueryClientProvider, { client: queryClient }, h(MantineProvider, null, h(I18nProvider, { locale, children: node }))),
  );

function keysOf(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object') return [prefix];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => keysOf(child, prefix ? `${prefix}.${key}` : key));
}

const labels = { ingest: 'Indexing', query: 'Questions', retrieval: 'Returned passages' };

describe('rag safety form', () => {
  it('round-trips a stored setting, leaving defaults out', () => {
    const stored = {
      ingest: { piiPolicyKey: 'kvkk', piiAction: 'mask' as const },
      retrieval: { guardrailKey: 'shield', onViolation: 'fail' as const },
    };
    expect(buildRagSafety(ragSafetyFormValues(stored))).toEqual(stored);
    expect(buildRagSafety(ragSafetyFormValues({ query: { piiPolicyKey: 'p', piiAction: 'redact' } })))
      .toEqual({ query: { piiPolicyKey: 'p' } });
  });

  it('sends null when every stage is off, and drops an action without a policy', () => {
    const values = ragSafetyFormValues(null);
    expect(buildRagSafety(values)).toBeNull();
    values.query = { ...values.query, piiAction: 'block', guardrailKey: 'g' };
    expect(buildRagSafety(values)).toEqual({ query: { guardrailKey: 'g' } });
  });

  it('flags a rebuild only when what is indexed changes', () => {
    const values = ragSafetyFormValues({ query: { piiPolicyKey: 'p' } });
    expect(ingestSafetyFormChanged(values, { query: { piiPolicyKey: 'p' } })).toBe(false);
    values.retrieval = { ...values.retrieval, guardrailKey: 'g' };
    expect(ingestSafetyFormChanged(values, { query: { piiPolicyKey: 'p' } })).toBe(false);
    values.ingest = { ...values.ingest, piiPolicyKey: 'p' };
    expect(ingestSafetyFormChanged(values, { query: { piiPolicyKey: 'p' } })).toBe(true);
    expect(reindexReasonFor(false, false, true)).toBe('ingest-safety');
    expect(reindexReasonFor(true, false, true)).toBe('chunk-config');
  });

  it('summarises the stages that screen', () => {
    expect(describeRagSafety(ragSafetyFormValues(null), labels, 'off')).toBe('off');
    expect(describeRagSafety(ragSafetyFormValues({ ingest: { piiPolicyKey: 'p' }, retrieval: { guardrailKey: 'g' } }), labels, 'off'))
      .toBe('Indexing, Returned passages');
  });

  it('offers only guardrails that run on the input hook', () => {
    expect(guardrailRunsOnInput({ key: 'a', hooks: { bindings: { 'input.pre': { enabled: true } } } })).toBe(true);
    expect(guardrailRunsOnInput({ key: 'b', hooks: { bindings: { 'input.pre': { enabled: false } } } })).toBe(false);
    expect(guardrailRunsOnInput({ key: 'c', hooks: { bindings: { 'output.pre': { enabled: true } } } })).toBe(false);
    expect(guardrailRunsOnInput({ key: 'd' })).toBe(false);
  });
});

describe('the Security fields', () => {
  it('render one block per stage, in English and Turkish, with the retrieval-only setting on retrieval alone', () => {
    const values = ragSafetyFormValues({ retrieval: { guardrailKey: 'shield' } });
    const html = render(h(RagSafetyFields, { values, onChange: () => undefined, enabled: false, showAdminNote: true }));
    for (const name of ['ingest', 'query', 'retrieval'] as const) {
      expect(html).toContain(`data-testid="rag-safety-stage-${name}"`);
      expect(html).toContain(ragSafetyEn.stages[name].label);
    }
    expect(html).toContain(ragSafetyEn.adminNote);
    expect(html.split(ragSafetyEn.onViolation.label)).toHaveLength(2);

    const tr = render(h(RagSafetyFields, { values, onChange: () => undefined, enabled: false }), 'tr');
    expect(tr).toContain(ragSafetyTr.stages.retrieval.label);
    expect(tr).not.toContain(ragSafetyTr.adminNote);
  });

  it('has the same keys in both languages', () => {
    expect(keysOf(ragSafetyTr).sort()).toEqual(keysOf(ragSafetyEn).sort());
  });
});
