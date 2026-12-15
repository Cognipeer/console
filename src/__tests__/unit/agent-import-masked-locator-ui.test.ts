// @vitest-environment jsdom
/**
 * New → Import: a definition whose address or launch arguments were masked when the manifest was exported cannot be
 * created from it (the import refuses). The preview row therefore defaults to the safe choice, use the one this
 * project already has or skip, and does not offer Create; a definition with nothing masked keeps its old default.
 * (createElement, not JSX: the suite only collects `.test.ts`.)
 */

import React, { createElement as h } from 'react';
import { act } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { MantineProvider } from '@mantine/core';

const previewImport = vi.fn();
const importDocument = vi.fn();
vi.mock('@/lib/api/queries/agents', () => ({
  usePreviewAgentImport: () => ({ mutateAsync: previewImport }),
  useImportAgentDocument: () => ({ mutateAsync: importDocument }),
  httpErrorOr: (error: unknown) => String(error),
}));

import ImportAgentShell from '@/components/agents/ImportAgentShell';

(globalThis as { React?: typeof React }).React = React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  window.matchMedia = window.matchMedia || ((query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => undefined, removeListener: () => undefined,
    addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => false,
  }) as unknown as MediaQueryList);
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
});

let root: Root | undefined;
let container: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  previewImport.mockReset();
  importDocument.mockReset();
});

const PREVIEW = {
  format: { id: 'cognipeer', label: 'Cognipeer agent manifest', detected: true, candidates: [] },
  envelope: 'json',
  agent: { name: 'Support', key: 'support', exists: false },
  model: { suggestedKey: 'gpt', options: [{ key: 'gpt', name: 'GPT', modelId: 'gpt-5' }] },
  mcpServers: [],
  skills: [],
  skillOptions: [],
  capabilities: { sandbox: { requested: [], available: false }, webSearch: { requested: false, available: false }, webFetch: { requested: false } },
  warnings: [],
  resources: [
    // masked, nothing like it in this project
    { type: 'mcpServers', key: 'docs', name: 'Docs', detail: 'https://mcp.example.com/mcp?token=••••••', maskedLocator: true },
    // masked, the project already has a server with this key
    { type: 'mcpServers', key: 'files', name: 'Files', detail: 'npx @acme/files', existing: { key: 'files', name: 'Files' }, maskedLocator: true },
    // a tool whose address was masked
    { type: 'tools', key: 'crm', name: 'CRM', detail: 'https://crm.example.com/api?key=••••••', maskedLocator: true },
    // nothing masked, new here
    { type: 'mcpServers', key: 'plain', name: 'Plain', detail: 'https://plain.example.com/mcp?region=eu' },
    // nothing masked, the project already has it
    { type: 'tools', key: 'kb', name: 'KB', detail: 'https://kb.example.com', existing: { key: 'kb', name: 'KB' } },
  ],
};

async function openPreview() {
  previewImport.mockResolvedValue(PREVIEW);
  importDocument.mockResolvedValue({ agent: { _id: 'agent-1' } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(h(MantineProvider, null, h(ImportAgentShell, { opened: true, onClose: () => undefined, onImported: () => undefined })));
  });
  const zone = document.querySelector('[data-testid="agent-import-dropzone"]');
  if (!zone) throw new Error('drop zone not rendered');
  const text = '{"kind":"Agent"}';
  const file = new File([text], 'agent.json', { type: 'application/json' });
  Object.defineProperty(file, 'text', { value: async () => text }); // jsdom's File has no text()
  const drop = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(drop, 'dataTransfer', { value: { types: ['Files'], files: [file] } });
  await act(async () => { zone.dispatchEvent(drop); });
}

async function importNow() {
  const button = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Import agent');
  if (!button) throw new Error('Import button not rendered');
  expect(button.disabled).toBe(false);
  await act(async () => { button.click(); });
  return importDocument.mock.calls[0][0] as { resources: Record<string, { action: string }> };
}

describe('import preview rows with a masked address or launch arguments', () => {
  it('default to the safe choice: use the existing one, else skip; never create', async () => {
    await openPreview();
    const { resources } = await importNow();
    expect(resources['mcpServers:docs']).toEqual({ action: 'skip' });
    expect(resources['mcpServers:files']).toEqual({ action: 'reuse' });
    expect(resources['tools:crm']).toEqual({ action: 'skip' });
  });

  it('keep the old default for a definition with nothing masked: create when new, reuse when present', async () => {
    await openPreview();
    const { resources } = await importNow();
    expect(resources['mcpServers:plain']).toMatchObject({ action: 'create' });
    expect(resources['tools:kb']).toEqual({ action: 'reuse' });
  });

  it('do not offer Create, and say why', async () => {
    await openPreview();
    const create = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="radio"][value="create"]'));
    // five rows; the three masked ones have a disabled Create
    expect(create).toHaveLength(5);
    expect(create.filter((input) => input.disabled)).toHaveLength(3);
    const notes = Array.from(document.querySelectorAll('[data-testid="masked-locator-note"]')).map((node) => node.textContent ?? '');
    expect(notes).toHaveLength(3);
    for (const note of notes) expect(note).toContain('masked when this file was exported');
    expect(notes.filter((note) => note.includes('Use the one this project already has'))).toHaveLength(1);
    expect(notes.some((note) => note.includes('under Tools'))).toBe(true);
  });
});
