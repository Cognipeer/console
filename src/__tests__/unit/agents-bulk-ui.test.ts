// @vitest-environment jsdom
/**
 * The bulk actions of the agents list: select, a dry run, a confirmation that names what is skipped (and, for a
 * delete, what is in use elsewhere), then the real run for the agents the dry run let through.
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
  type ApiMock,
  type Mounted,
  type RouteHandler,
} from '../helpers/iamCenterUi';
import { renderWithQuery } from '../helpers/renderWithQuery';

const push = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push, replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/dashboard/agents',
}));

import AgentsPage from '@/components/agents/AgentsPage';
import { AGENT_BULK_CODES } from '@/components/agents/useAgentBulkActions';
import { en } from '@/lib/i18n/messages/en';
import { tr } from '@/lib/i18n/messages/tr';

vi.setConfig({ testTimeout: 40_000, hookTimeout: 40_000 });

let mounted: Mounted;
let api: ApiMock;

beforeAll(() => installDomStubs());
afterEach(async () => {
  await mounted?.unmount();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const agent = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  _id: id, key: id, name, status: 'active', createdAt: '2026-01-01', config: { modelKey: 'old' }, ...extra,
});
const AGENTS = [
  agent('a1', 'Support', { publishedVersion: 3 }),
  agent('a2', 'Sales'),
  agent('a3', 'Paused one', { status: 'inactive' }),
  agent('a4', 'Remote', { config: { kind: 'external', connection: { protocol: 'a2a' } } }),
];
const usage = (usedBy: unknown[] = [], error = 0) => ({
  resource: { type: 'agent', id: 'x', key: 'x', name: 'x' }, usedBy, hiddenUsedByCount: 0, hiddenByType: {}, summary: { error, warning: 0 }, usedByTruncated: false,
});

type Body = { action: string; ids: string[]; dryRun?: boolean; modelKey?: string; publish?: boolean };
/** Every agent passes but the connected one, which has no model. */
const answer = ({ action, ids }: Body) => ({
  results: ids.map((id) => (action === 'set-model' && id === 'a4' ? { id, outcome: 'skipped', code: 'no_model' } : { id, outcome: 'ok' })),
});

async function renderPage(extra: Array<[string, string | RegExp, RouteHandler]> = [], agents: unknown[] = AGENTS) {
  api = installApiMock([
    ['GET', '/api/agents', () => ({ agents })],
    ['GET', '/api/models', () => ({ models: [{ _id: 'm1', key: 'new', name: 'New Model', modelId: 'new-1', category: 'llm' }] })],
    ['GET', '/api/providers', () => ({ providers: [] })],
    ['GET', /^\/api\/resource-usage\/agent\//, () => usage()],
    ['POST', '/api/agents/bulk', (c) => answer(c.body as Body)],
    ...extra,
  ]);
  mounted = await renderWithQuery(createElement(AgentsPage));
  await settle(150);
}

const rowOf = (name: string) => qa<HTMLTableRowElement>('tbody tr').find((r) => r.textContent?.includes(name))!;
const select = async (...names: string[]) => {
  for (const name of names) await click(q('input[type="checkbox"]', rowOf(name)));
};
const bar = () => q('.ds-tbl-bulk')?.textContent ?? '';
const bulkButton = (label: string) => qa<HTMLButtonElement>('.ds-tbl-bulk button').find((b) => b.textContent?.trim() === label);
const dialog = () => qa('[role="dialog"]').at(-1)!;
const bodies = () => api.to('POST', '/api/agents/bulk').map((c) => c.body as Body);
const pickNewModel = async () => {
  await click(q('input[placeholder="Select a model"]'));
  await settle(100);
  await click(qa('[role="option"]').find((o) => o.textContent?.includes('New Model')));
};
const publishBox = () => q<HTMLInputElement>('input[type="checkbox"]', dialog());

describe('the bulk bar of the agents list', () => {
  it('appears with a selection, offers what fits it, and selecting does not open the agent', async () => {
    await renderPage();
    expect(bulkButton('Delete')).toBeUndefined();
    await select('Support');
    expect(bar()).toContain('1 selected');
    expect(['Change model', 'Deactivate', 'Activate', 'Delete'].filter((l) => bulkButton(l))).toEqual(['Change model', 'Deactivate', 'Delete']);
    await select('Support', 'Paused one');
    expect(['Change model', 'Deactivate', 'Activate', 'Delete'].filter((l) => bulkButton(l))).toEqual(['Change model', 'Activate', 'Delete']);
    expect(push).not.toHaveBeenCalled();
  });

  it('applies only to the selected agents the filters still show', async () => {
    await renderPage();
    await select('Support', 'Sales');
    await setInput(q<HTMLInputElement>('.ds-toolbar-search input')!, 'sales');
    expect(bar()).toContain('1 selected');
    await click(bulkButton('Deactivate'));
    await settle(150);
    expect(bodies()).toEqual([{ action: 'deactivate', ids: ['a2'], dryRun: true }]);
  });
});

describe('running a bulk action', () => {
  it('deactivates after a dry run and a confirmation, then clears the selection', async () => {
    await renderPage();
    await select('Support', 'Sales');
    await click(bulkButton('Deactivate'));
    await settle(150);
    expect(bodies()).toHaveLength(1);
    expect(dialog().textContent).toContain('Agents to deactivate: 2.');
    await click(buttonByText('Deactivate', dialog()));
    await settle(200);
    expect(bodies()[1]).toEqual({ action: 'deactivate', ids: ['a1', 'a2'] });
    expect(bar()).not.toContain('selected');
    expect(api.to('GET', '/api/agents').length).toBeGreaterThan(1);
  });

  it('changes the model: pick it, see who is skipped and who stays on a published version, run for the rest', async () => {
    await renderPage();
    await select('Support', 'Remote');
    await click(bulkButton('Change model'));
    await settle(150);
    expect(buttonByText('Continue')!.disabled).toBe(true);
    expect(publishBox()!.checked).toBe(false);
    await pickNewModel();
    await click(buttonByText('Continue'));
    await settle(400);
    const text = dialog().textContent!;
    expect(text).toContain('Agents that move to New Model: 1.');
    expect(text).toContain('Published agents among them: 1.');
    expect(text).toContain('Skipped: 1');
    expect(text).toContain('has no model of its own');
    await click(buttonByText('Change model', dialog()));
    await settle(200);
    expect(bodies()).toEqual([
      { action: 'set-model', modelKey: 'new', ids: ['a1', 'a4'], dryRun: true },
      { action: 'set-model', modelKey: 'new', ids: ['a1'] },
    ]);
  });

  it('changes the model and publishes: says what goes live, and which other changes go with it', async () => {
    await renderPage([['POST', '/api/agents/bulk', (c) => ({
      results: (c.body as Body).ids.map((id) => ({ id, outcome: 'ok', published: true, ...(id === 'a1' ? { otherChanges: true } : {}) })),
    })]]);
    await select('Support', 'Sales');
    await click(bulkButton('Change model'));
    await settle(150);
    await click(publishBox());
    await pickNewModel();
    await click(buttonByText('Continue'));
    await settle(400);
    const text = dialog().textContent!;
    expect(text).toContain('Agents that move to New Model: 2.');
    expect(text).toContain('Agents published right away: 2.');
    expect(text).toContain('Published for the first time: 1.');
    expect(text).toContain('Other unpublished changes of these agents go live too: 1Support');
    expect(text).not.toContain('until you publish them again');
    await click(buttonByText('Change and publish', dialog()));
    await settle(200);
    expect(bodies()).toEqual([
      { action: 'set-model', modelKey: 'new', publish: true, ids: ['a1', 'a2'], dryRun: true },
      { action: 'set-model', modelKey: 'new', publish: true, ids: ['a1', 'a2'] },
    ]);
  });

  it('offers publishing for agents that were never published too, and forgets the choice on cancel', async () => {
    await renderPage();
    await select('Sales');
    await click(bulkButton('Change model'));
    await settle(150);
    await click(publishBox());
    expect(publishBox()!.checked).toBe(true);
    await click(buttonByText('Cancel', dialog()));
    await settle(400);
    await click(bulkButton('Change model'));
    await settle(150);
    expect(publishBox()!.checked).toBe(false);
  });

  it('a delete says what is in use elsewhere and asks to type the number when something would break', async () => {
    await renderPage([
      ['GET', '/api/resource-usage/agent/a1', () => usage([{ impact: 'error', other: { type: 'portal', id: 'p1' } }], 1)],
      // Used only by an agent that is deleted with it: not worth a warning.
      ['GET', '/api/resource-usage/agent/a2', () => usage([{ impact: 'error', other: { type: 'agent', id: 'a1' } }], 1)],
    ]);
    await select('Support', 'Sales');
    await click(bulkButton('Delete'));
    await settle(200);
    const text = dialog().textContent!;
    expect(text).toContain('Agents to delete: 2.');
    expect(text).toContain('In use elsewhere: 1');
    const run = () => buttonByText('Delete', dialog()) as HTMLButtonElement;
    expect(run().disabled).toBe(true);
    await setInput(q<HTMLInputElement>('input[placeholder="2"]', dialog())!, '2');
    await click(run());
    await settle(200);
    expect(bodies()[1]).toEqual({ action: 'delete', ids: ['a1', 'a2'] });
  });

  it('a failed usage lookup is said and does not block the delete', async () => {
    await renderPage([['GET', '/api/resource-usage/agent/a2', () => jsonResponse({ error: 'x' }, 500)]]);
    await select('Sales');
    await click(bulkButton('Delete'));
    await settle(200);
    expect(dialog().textContent).toContain('Agents whose use could not be checked: 1');
    expect((buttonByText('Delete', dialog()) as HTMLButtonElement).disabled).toBe(false);
  });

  it('runs nothing when nothing would change, or when the check fails', async () => {
    await renderPage([['POST', '/api/agents/bulk', (c) => ({ results: (c.body as Body).ids.map((id) => ({ id, outcome: 'skipped', code: 'already_in_state' })) })]]);
    await select('Support');
    await click(bulkButton('Deactivate'));
    await settle(150);
    expect(dialog().textContent).toContain('None of the selected agents would change.');
    await click(buttonByText('Close', dialog()));
    await settle(150);
    expect(bodies()).toHaveLength(1);

    api.on('POST', '/api/agents/bulk', () => jsonResponse({ error: 'Database unavailable' }, 500));
    await click(bulkButton('Deactivate'));
    await settle(150);
    expect(dialog().textContent).toContain('Database unavailable');
    await click(buttonByText('Close', dialog()));
    await settle(150);
    expect(bodies().every((b) => b.dryRun)).toBe(true);
    expect(bar()).toContain('1 selected');
  });

  it('keeps the agents that failed selected', async () => {
    await renderPage([['POST', '/api/agents/bulk', (c) => {
      const body = c.body as Body;
      return { results: body.ids.map((id) => (!body.dryRun && id === 'a2' ? { id, outcome: 'failed', code: 'failed' } : { id, outcome: 'ok' })) };
    }]]);
    await select('Support', 'Sales');
    await click(bulkButton('Deactivate'));
    await settle(150);
    await click(buttonByText('Deactivate', dialog()));
    await settle(200);
    expect(bar()).toContain('1 selected');
    expect(q<HTMLInputElement>('input[type="checkbox"]', rowOf('Sales'))!.checked).toBe(true);
  });

  it('sends a large selection in parts of 100', async () => {
    const many = Array.from({ length: 130 }, (_, i) => agent(`b${i}`, `Bot ${i}`));
    await renderPage([], many);
    await click(q('thead input[type="checkbox"]'));
    await click(bulkButton('Deactivate'));
    await settle(200);
    expect(bodies().map((b) => b.ids.length)).toEqual([100, 30]);
    expect(dialog().textContent).toContain('Agents to deactivate: 130.');
    expect((buttonByText('Deactivate', dialog()) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('texts', () => {
  it('every result code has a text in both languages', () => {
    for (const messages of [en, tr]) {
      for (const code of AGENT_BULK_CODES) expect(messages.agents.bulk.codes[code], code).toBeTruthy();
    }
  });
});
