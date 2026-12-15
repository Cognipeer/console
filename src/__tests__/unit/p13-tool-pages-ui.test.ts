// @vitest-environment jsdom
/**
 * The Tools pages after the OWASP MCP hardening: the list says how many actions of a tool wait for
 * review; the tool page shows the count on its Actions tab and on the Overview, shows the review panel on the Actions
 * tab, replaces the bare "accept caller headers" switch by one that lists the header names, and the playground reads
 * the 409 of a held action as "waiting for review", not as a failure. (createElement, not JSX.)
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
  type Mounted,
} from '../helpers/iamCenterUi';
import { renderWithQuery } from '../helpers/renderWithQuery';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/dashboard/agents/tools/t1',
  useParams: () => ({ id: 't1' }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => createElement('a', { href, ...rest }, children),
}));

import ToolDetailPage from '@/app/dashboard/agents/tools/[id]/page';
import ToolsPage from '@/app/dashboard/agents/tools/page';

let mounted: Mounted;

beforeAll(() => installDomStubs());
afterEach(async () => {
  await mounted?.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const NOW = '2026-12-10T08:00:00.000Z';
const action = (key: string) => ({ key, name: key, description: `${key} text`, inputSchema: { type: 'object' }, executionType: 'mcp_call' });
const tool = (over: Record<string, unknown> = {}) => ({
  id: 't1',
  tenantId: 'tenant-1',
  key: 'crm',
  name: 'CRM',
  type: 'mcp',
  status: 'active',
  actions: [action('search'), action('list')],
  metadata: {},
  createdBy: 'u1',
  ...over,
});
const REVIEW = {
  pending: [
    { actionKey: 'search', name: 'search', reason: 'new', hash: 'h-search', detectedAt: NOW, findings: [] },
    { actionKey: 'list', name: 'list', reason: 'changed', hash: 'h-list', detectedAt: NOW, findings: [] },
  ],
  rejected: [],
};

/** The block under the "Result" label of the playground. */
const resultText = () => {
  const label = qa('p, div, span').find((el) => el.children.length === 0 && el.textContent === 'Result');
  return label?.parentElement?.querySelector('code, .mantine-Code-root')?.textContent ?? '';
};

async function openDetail(toolBody: Record<string, unknown>, execute?: () => Response, toolsLevel = 'write') {
  installApiMock([
    ['GET', '/api/tools/t1', () => ({ tool: toolBody })],
    ['GET', '/api/tools/t1/logs', () => ({ logs: [], total: 0, totalPages: 1 })],
    ['POST', '/api/tools/t1/actions/search/execute', () => (execute ? execute() : { result: 'ok' })],
    ['GET', '/api/auth/session', () => ({ userId: 'u1', role: 'member', servicePermissions: {}, effectivePermissions: { tools: toolsLevel } })],
  ]);
  mounted = await renderWithQuery(createElement(ToolDetailPage));
  await settle(150);
}

const FLAGGED_REVIEW = {
  pending: [
    {
      actionKey: 'search',
      name: 'search',
      reason: 'scan',
      hash: 'h-search',
      detectedAt: NOW,
      findings: [{ rule: 'tool-poisoning', severity: 'high', field: 'description' }],
    },
  ],
  rejected: [],
};

describe('the tool page', () => {
  it('a Tools writer cannot approve a flagged action on the Actions tab; a Tools admin can', async () => {
    await openDetail(tool({ definitionReview: FLAGGED_REVIEW }), undefined, 'write');
    await click(buttonByText('Actions waiting for review', q('[data-testid="tool-review-overview-alert"]')!));
    await settle(60);
    expect(q<HTMLButtonElement>('[data-testid="tool-review-approve"]')?.disabled).toBe(true);
    await mounted.unmount();

    await openDetail(tool({ definitionReview: FLAGGED_REVIEW }), undefined, 'admin');
    await click(buttonByText('Actions waiting for review', q('[data-testid="tool-review-overview-alert"]')!));
    await settle(60);
    expect(q<HTMLButtonElement>('[data-testid="tool-review-approve"]')?.disabled).toBe(false);
  });

  it('shows the number of actions that wait on the Actions tab and on the Overview', async () => {
    await openDetail(tool({ definitionReview: REVIEW }));
    expect(q('[data-testid="tool-review-tab-badge"]')?.textContent).toBe('2');
    expect(q('[data-testid="tool-review-overview-alert"]')?.textContent).toContain('2 waiting for review');
  });

  it('shows neither for a tool that is not reviewed', async () => {
    await openDetail(tool());
    expect(q('[data-testid="tool-review-tab-badge"]')).toBeNull();
    expect(q('[data-testid="tool-review-overview-alert"]')).toBeNull();
  });

  it('the Overview alert leads to the Actions tab, which holds the review panel', async () => {
    await openDetail(tool({ definitionReview: REVIEW }));
    await click(buttonByText('Actions waiting for review', q('[data-testid="tool-review-overview-alert"]')!));
    await settle(60);
    expect(qa('[data-testid="tool-review-item"]').length).toBe(2);
  });

  it('has the header names field in place of the bare switch', async () => {
    await openDetail(tool({ metadata: { runtimeHeaders: { allow: true, allowedNames: ['X-Tenant'] } } }));
    expect(q<HTMLInputElement>('[data-testid="tool-runtime-headers-switch"]')?.checked).toBe(true);
    expect(text()).toContain('X-Tenant');
    expect(text()).toContain('Header names to pass on');
  });

  it('reads the 409 of an action that waits as "waiting for review", not as an error', async () => {
    await openDetail(
      tool({ definitionReview: REVIEW }),
      () => jsonResponse({ error: 'held', code: 'tool_action_awaiting_review' }, 409),
    );
    // Playground tab, pick the action, run it.
    await click(qa('[role="tab"]').find((el) => el.textContent?.includes('Playground')));
    await settle(60);
    const select = qa<HTMLInputElement>('input').find((el) => el.getAttribute('placeholder') === 'Select an action to test')!;
    await click(select);
    await settle(30);
    await click(qa('[role="option"]').find((el) => el.textContent?.includes('search')));
    await settle(30);
    await click(buttonByText('Execute'));
    await settle(80);
    const result = resultText();
    expect(result).toBe('This action is waiting for review and was not run.');
    expect(result).not.toMatch(/^Error/);
  });

  it('another failure of a test run still reads as an error', async () => {
    await openDetail(tool(), () => jsonResponse({ error: 'upstream down' }, 502));
    await click(qa('[role="tab"]').find((el) => el.textContent?.includes('Playground')));
    await settle(60);
    const select = qa<HTMLInputElement>('input').find((el) => el.getAttribute('placeholder') === 'Select an action to test')!;
    await click(select);
    await settle(30);
    await click(qa('[role="option"]').find((el) => el.textContent?.includes('search')));
    await settle(30);
    await click(buttonByText('Execute'));
    await settle(80);
    expect(resultText()).toMatch(/^Error: /);
  });
});

describe('the tools list', () => {
  it('says how many actions of a tool wait for review', async () => {
    installApiMock([['GET', '/api/tools', () => ({ tools: [tool({ definitionReview: REVIEW }), tool({ id: 't2', key: 'docs', name: 'Docs' })] })]]);
    mounted = await renderWithQuery(createElement(ToolsPage));
    await settle(150);
    const badges = qa('[data-testid="tool-review-badge"]');
    expect(badges.map((badge) => badge.textContent)).toEqual(['2 waiting for review']);
    // It sits in the row of the tool that has them.
    expect(badges[0].closest('tr')?.textContent).toContain('CRM');
  });
});
