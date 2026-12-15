// @vitest-environment jsdom
/**
 * The Tools tab of an MCP server and what asks for less caution. Marking a tool read-only,
 * non-destructive or closed-world makes agents ask less, so the server asks for MCP admin permission. Without it the
 * annotation editor does not offer those choices (it keeps the ones the tool already has saved) and the "Mark
 * read-only" shortcut is off, both with the reason on the screen; a 403 `mcp_admin_required` for `toolAnnotations` is
 * worded by the screen. (createElement, not JSX: the suite only collects `.test.ts`.)
 */
import { createElement } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  buttonByText,
  click,
  installApiMock,
  installDomStubs,
  jsonResponse,
  q,
  qa,
  settle,
  text,
  type ApiMock,
  type Mounted,
} from '../helpers/iamCenterUi';
import { renderWithQuery } from '../helpers/renderWithQuery';
import { Notifications, notifications } from '@mantine/notifications';

import McpToolsPanel from '@/components/mcp/McpToolsPanel';

let mounted: Mounted;
let api: ApiMock;

beforeAll(() => installDomStubs());
afterEach(async () => {
  await mounted?.unmount();
  notifications.clean();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const TOOLS = [
  { name: 'search', description: 'Searches records', annotations: { readOnlyHint: true } },
  { name: 'delete_record', description: 'Deletes a record' },
];

async function open(props: Record<string, unknown> = {}, answerPatch?: () => Response) {
  api = installApiMock([
    ['PATCH', '/api/mcp/srv-1', () => (answerPatch ? answerPatch() : jsonResponse({ server: { id: 'srv-1', tools: TOOLS } }))],
  ]);
  mounted = await renderWithQuery(
    createElement('div', null, createElement(Notifications), createElement(McpToolsPanel, {
      serverId: 'srv-1',
      tools: TOOLS,
      disabledTools: [],
      sourceType: 'remote',
      hintsTrusted: false,
      onServerUpdated: vi.fn(),
      ...props,
    })),
  );
  await settle(80);
}

async function openEditor(tool: string) {
  await click(q(`button[aria-label="Edit settings for ${tool}"]`));
  await settle(80);
}

/** The radio of one flag's segmented control (`auto`, `yes`, `no`). */
const radio = (flag: string, value: 'auto' | 'yes' | 'no') =>
  q<HTMLInputElement>(`[data-testid="annotation-${flag}"] input[value="${value}"]`)!;

describe('the annotation editor without MCP admin permission', () => {
  it('does not offer the choices that lower caution, and says why', async () => {
    await open({ canLowerCaution: false });
    await openEditor('delete_record');
    expect(radio('readOnlyHint', 'yes').disabled).toBe(true);
    expect(radio('destructiveHint', 'no').disabled).toBe(true);
    expect(radio('openWorldHint', 'no').disabled).toBe(true);
    expect(q('[data-testid="lower-caution-hint"]')?.textContent).toMatch(/needs MCP admin permission/);
  });

  it('keeps open the choices that raise caution, the neutral one and the hints that carry no rule', async () => {
    await open({ canLowerCaution: false });
    await openEditor('delete_record');
    expect(radio('readOnlyHint', 'no').disabled).toBe(false);
    expect(radio('readOnlyHint', 'auto').disabled).toBe(false);
    expect(radio('destructiveHint', 'yes').disabled).toBe(false);
    expect(radio('openWorldHint', 'yes').disabled).toBe(false);
    expect(radio('idempotentHint', 'yes').disabled).toBe(false);
    expect(radio('idempotentHint', 'no').disabled).toBe(false);
  });

  it('leaves a choice the tool already has saved, so saving it again is not refused', async () => {
    await open({ canLowerCaution: false, toolAnnotations: { delete_record: { readOnlyHint: true } } });
    await openEditor('delete_record');
    expect(radio('readOnlyHint', 'yes').disabled).toBe(false);
    // ...and the others still are not offered.
    expect(radio('destructiveHint', 'no').disabled).toBe(true);
  });

  it('with it every choice is open and no hint is shown', async () => {
    await open({ canLowerCaution: true });
    await openEditor('delete_record');
    expect(radio('readOnlyHint', 'yes').disabled).toBe(false);
    expect(radio('destructiveHint', 'no').disabled).toBe(false);
    expect(radio('openWorldHint', 'no').disabled).toBe(false);
    expect(q('[data-testid="lower-caution-hint"]')).toBeNull();
  });

  it('is open by default (the server decides)', async () => {
    await open();
    await openEditor('delete_record');
    expect(radio('readOnlyHint', 'yes').disabled).toBe(false);
  });
});

describe('"Mark read-only" for a tool the server says only reads', () => {
  it('is off without MCP admin permission and nothing is sent', async () => {
    await open({ canLowerCaution: false });
    const button = q<HTMLButtonElement>('[data-testid="mark-read-only"]')!;
    expect(button.disabled).toBe(true);
    // It also looks switched off (the app shell paints a disabled button like an enabled one).
    expect(button.style.opacity).toBe('0.45');
    expect(button.style.cursor).toBe('not-allowed');
    await click(button);
    expect(api.to('PATCH', '/api/mcp/srv-1')).toHaveLength(0);
  });

  it('looks open when the viewer may', async () => {
    await open({ canLowerCaution: true });
    const button = q<HTMLButtonElement>('[data-testid="mark-read-only"]')!;
    expect(button.disabled).toBe(false);
    expect(button.style.opacity).toBe('');
  });

  it('keeps the "Server says read-only" badge whole: its row may wrap, the badge never shrinks into an ellipsis', async () => {
    await open({ canLowerCaution: true });
    const badge = qa('.mantine-Badge-root').find((el) => el.textContent === 'Server says read-only (not trusted)') as HTMLElement;
    expect(badge).toBeTruthy();
    expect(badge.style.flexShrink).toBe('0');
    expect(badge.parentElement?.getAttribute('style')).toContain('--group-wrap: wrap');
  });

  it('gives a tool name room, so a short name is not broken in the middle', async () => {
    await open({ canLowerCaution: true });
    const name = qa('.mantine-Text-root').find((el) => el.textContent === 'search') as HTMLElement;
    expect(name).toBeTruthy();
    expect(name.style.minWidth).toBe('170px');
  });

  it('sends the operator override when the viewer may', async () => {
    await open({ canLowerCaution: true });
    await click(q('[data-testid="mark-read-only"]'));
    await settle(80);
    const sent = api.to('PATCH', '/api/mcp/srv-1');
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toEqual({ toolAnnotations: { search: { readOnlyHint: true } } });
  });

  it('a 403 for toolAnnotations is worded by the screen, not by the server', async () => {
    await open({ canLowerCaution: true }, () => jsonResponse(
      { error: 'server sentence', type: 'mcp_admin_required', code: 'mcp_admin_required', field: 'toolAnnotations' },
      403,
    ));
    await click(q('[data-testid="mark-read-only"]'));
    await settle(80);
    expect(text()).toMatch(/Marking a tool read-only, non-destructive or closed-world needs MCP admin permission/);
    expect(text()).not.toMatch(/server sentence/);
  });

  it('another failure keeps the server sentence', async () => {
    await open({ canLowerCaution: true }, () => jsonResponse({ error: 'Plain server sentence' }, 500));
    await click(q('[data-testid="mark-read-only"]'));
    await settle(80);
    expect(text()).toMatch(/Plain server sentence/);
  });

  it('shows the button only for a tool whose server claim is not trusted and not yet decided', async () => {
    await open({ canLowerCaution: true, hintsTrusted: true });
    expect(q('[data-testid="mark-read-only"]')).toBeNull();
    await mounted.unmount();
    await open({ canLowerCaution: true, toolAnnotations: { search: { readOnlyHint: true } } });
    expect(q('[data-testid="mark-read-only"]')).toBeNull();
    expect(buttonByText('Mark read-only')).toBeUndefined();
  });
});
