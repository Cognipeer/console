// @vitest-environment jsdom
/**
 * The create-token form can limit a token to the MCP service: a switch under the MCP server picker (shown once a
 * server is picked, off by default) that adds `servicePermissions: { mcp: 'write' }` to the request. A token used in an
 * MCP server's custom header needs exactly that (one server, MCP service only). The created token's summary names the
 * scope the server stored. (createElement, not JSX: the suite only collects `.test.ts`.)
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
  setInput,
  settle,
  text,
  type ApiMock,
  type Mounted,
} from '../helpers/iamCenterUi';
import { renderWithQuery } from '../helpers/renderWithQuery';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/dashboard/tokens',
  useSearchParams: () => new URLSearchParams(),
}));

import CreateTokenModal from '@/components/settings/CreateTokenModal';

let mounted: Mounted;
let api: ApiMock;

beforeAll(() => installDomStubs());
afterEach(async () => {
  await mounted?.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const POLICY = { maxLifetimeDays: null, requireExpiry: false, expiryRequired: false, maxIpRanges: 10, clientIp: null, trustsForwardedHeaders: false };
const SERVERS = [
  { id: 'srv-1', name: 'CRM tools' },
  { id: 'srv-2', name: 'Docs search' },
];

/** What the server answers on create: the scope it stored, which may differ from the one asked for. */
let stored: { allowedMcpServerIds?: string[]; servicePermissions?: Record<string, string> | null } = {};

async function open() {
  stored = {};
  api = installApiMock([
    ['GET', '/api/tokens/policy', () => POLICY],
    ['GET', '/api/mcp', () => ({ servers: SERVERS })],
    [
      'POST',
      '/api/tokens',
      (call) => {
        const asked = call.body as Record<string, unknown>;
        return jsonResponse(
          {
            id: 't9',
            token: 'cpeer_secret',
            label: 'claude-connector',
            allowedMcpServerIds: stored.allowedMcpServerIds ?? asked.allowedMcpServerIds ?? null,
            servicePermissions: stored.servicePermissions !== undefined ? stored.servicePermissions : (asked.servicePermissions ?? null),
          },
          201,
        );
      },
    ],
  ]);
  mounted = await renderWithQuery(createElement(CreateTokenModal, { opened: true, onClose: vi.fn(), onSuccess: vi.fn() }));
  await settle(80);
  await setInput(q<HTMLInputElement>('input[placeholder^="Production API"]')!, 'claude-connector');
}

const picker = () => q<HTMLInputElement>('input[aria-label="MCP servers"]')!;
const scopeSwitch = () => q<HTMLInputElement>('[data-testid="token-limit-mcp-scope"]');

async function pick(name: string) {
  await click(picker());
  await settle(30);
  const option = qa('[role="option"]').find((o) => o.textContent?.trim() === name);
  if (!option) throw new Error(`no option ${name}`);
  await click(option);
  await settle(30);
}

async function clearPicker() {
  const clear = qa('button').find((b) => b.closest('.mantine-MultiSelect-root, [class*="MultiSelect"]') && b.className.includes('CloseButton'));
  if (!clear) throw new Error('no clear button');
  await click(clear);
  await settle(30);
}

const create = async () => {
  await click(buttonByText('Create Token'));
  await settle(100);
};
const requestBody = () => api.to('POST', '/api/tokens')[0]?.body as Record<string, unknown>;

describe('the MCP service switch of the create-token form', () => {
  it('is not offered while no MCP server is picked', async () => {
    await open();
    expect(scopeSwitch()).toBeNull();
    expect(text()).not.toContain('Limit this token to the MCP service');
  });

  it('is offered once a server is picked, off by default, with the one-sentence reason', async () => {
    await open();
    await pick('CRM tools');
    const input = scopeSwitch();
    expect(input).not.toBeNull();
    expect(input!.checked).toBe(false);
    expect(text()).toContain('Limit this token to the MCP service');
    expect(text()).toContain("A token used in an MCP server's custom header must be limited to one server and to the MCP service.");
  });

  it('leaves the request as it was while the switch is off: servers only, no service scope', async () => {
    await open();
    await pick('CRM tools');
    await create();
    const body = requestBody();
    expect(body.allowedMcpServerIds).toEqual(['srv-1']);
    expect('servicePermissions' in body).toBe(false);
  });

  it('sends the MCP service at write, next to the server, when the switch is on', async () => {
    await open();
    await pick('CRM tools');
    await click(scopeSwitch());
    expect(scopeSwitch()!.checked).toBe(true);
    await create();
    const body = requestBody();
    expect(body.allowedMcpServerIds).toEqual(['srv-1']);
    expect(body.servicePermissions).toEqual({ mcp: 'write' });
    expect(Object.keys(body.servicePermissions as object)).toEqual(['mcp']);
  });

  it('sends no service scope when the servers were cleared after the switch was turned on', async () => {
    await open();
    await pick('CRM tools');
    await click(scopeSwitch());
    await clearPicker();
    expect(scopeSwitch()).toBeNull();
    await create();
    const body = requestBody();
    expect('allowedMcpServerIds' in body).toBe(false);
    expect('servicePermissions' in body).toBe(false);
  });

  it('starts off again when the servers are picked anew', async () => {
    await open();
    await pick('CRM tools');
    await click(scopeSwitch());
    await clearPicker();
    await pick('Docs search');
    expect(scopeSwitch()!.checked).toBe(false);
    await create();
    expect('servicePermissions' in requestBody()).toBe(false);
  });

  it('names the stored scope in the summary of the new token', async () => {
    await open();
    await pick('CRM tools');
    await click(scopeSwitch());
    // before the request, the side summary already says what will be asked for
    expect(text()).toContain('Service scope');
    expect(text()).toContain('MCP service only (Write)');
    await create();
    expect(text()).toContain('cpeer_secret');
    expect(text()).toContain('Service scope');
    expect(text()).toContain('MCP service only (Write)');
  });

  it('shows the level the server stored, not the one asked for', async () => {
    await open();
    stored = { servicePermissions: { mcp: 'read' } };
    await pick('CRM tools');
    await click(scopeSwitch());
    await create();
    expect(text()).toContain('MCP service only (Read)');
    expect(text()).not.toContain('MCP service only (Write)');
  });

  it('shows no service scope row for a token that has none', async () => {
    await open();
    await pick('CRM tools');
    expect(text()).not.toContain('Service scope');
    await create();
    expect(text()).toContain('cpeer_secret');
    expect(text()).not.toContain('Service scope');
  });

  it('starts clean when the form is closed and opened again', async () => {
    await open();
    await pick('CRM tools');
    await click(scopeSwitch());
    await create();
    await click(buttonByText('Close'));
    await settle(30);
    expect(scopeSwitch()).toBeNull();
    // the form is back to its blank state: a server picked again starts with the switch off
    await pick('CRM tools');
    expect(scopeSwitch()!.checked).toBe(false);
  });
});
