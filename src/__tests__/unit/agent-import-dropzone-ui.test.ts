// @vitest-environment jsdom
/**
 * New → Import: a file dropped on the document area is read like a picked one; text dragged inside the area is left
 * to the browser. (createElement, not JSX: the suite only collects `.test.ts`.)
 */

import React, { createElement as h } from 'react';
import { act } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { MantineProvider } from '@mantine/core';

const previewImport = vi.fn();
vi.mock('@/lib/api/queries/agents', () => ({
  usePreviewAgentImport: () => ({ mutateAsync: previewImport }),
  useImportAgentDocument: () => ({ mutateAsync: vi.fn() }),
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
});

function render() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(h(MantineProvider, null, h(ImportAgentShell, { opened: true, onClose: () => undefined, onImported: () => undefined })));
  });
  const zone = document.querySelector('[data-testid="agent-import-dropzone"]');
  if (!zone) throw new Error('drop zone not rendered');
  return zone;
}

/** A drag event carrying `files` and the drag `types` the browser reports for them. */
function dragEvent(type: string, types: string[], files: File[] = []) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: { types, files } });
  return event;
}

describe('import document drop zone', () => {
  it('reads a dropped file like a picked one', async () => {
    previewImport.mockResolvedValue({ format: { id: null, detected: false, candidates: [] }, envelope: 'yaml', mcpServers: [], skills: [], skillOptions: [], resources: [], capabilities: { sandbox: { requested: [], available: false }, webSearch: { requested: false, available: false }, webFetch: { requested: false } }, warnings: [] });
    const zone = render();
    const text = 'kind: BotDefinition\ncomponents: []\n';
    const file = new File([text], 'botContent.yml', { type: 'text/yaml' });
    Object.defineProperty(file, 'text', { value: async () => text }); // jsdom's File has no text()

    const over = dragEvent('dragover', ['Files']);
    act(() => { zone.dispatchEvent(over); });
    expect(over.defaultPrevented).toBe(true);

    const drop = dragEvent('drop', ['Files'], [file]);
    await act(async () => { zone.dispatchEvent(drop); });
    expect(drop.defaultPrevented).toBe(true);
    expect(previewImport).toHaveBeenCalledWith({ content: 'kind: BotDefinition\ncomponents: []\n', format: 'auto' });
    expect(document.body.textContent).toContain('botContent.yml');
  });

  it('leaves text dragged inside the area alone', async () => {
    const zone = render();
    const over = dragEvent('dragover', ['text/plain']);
    const drop = dragEvent('drop', ['text/plain']);
    await act(async () => { zone.dispatchEvent(over); zone.dispatchEvent(drop); });
    expect(over.defaultPrevented).toBe(false);
    expect(drop.defaultPrevented).toBe(false);
    expect(previewImport).not.toHaveBeenCalled();
  });
});
