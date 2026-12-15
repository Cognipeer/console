// @vitest-environment jsdom
/**
 * The incidents list (counts, filters, bulk actions, ?highlight deep link), the overview card
 * and the history page, rendered against the real alerts API shapes.
 */
import { act, createElement } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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

/** `mount`, inside a query client (the screens read through React Query). */
const mount = (element: Parameters<typeof renderWithQuery>[0], locale = 'en') => renderWithQuery(element, { locale });

const nav = vi.hoisted(() => ({ search: '' }));
const push = vi.hoisted(() => vi.fn());
const replace = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace, prefetch: vi.fn() }),
  usePathname: () => '/dashboard/alerts/incidents',
  useSearchParams: () => new URLSearchParams(nav.search),
}));

import IncidentsPage from '@/app/dashboard/alerts/incidents/page';
import AlertHistoryPage from '@/app/dashboard/alerts/history/page';
import ActiveIncidentsCard from '@/components/alerts/ActiveIncidentsCard';
import AssignDialog from '@/components/alerts/inbox/AssignDialog';
import type { AlertEventDto, IncidentDto, IncidentStatus } from '@/components/alerts/alertTypes';

let mounted: Mounted;
let api: ApiMock;

beforeAll(() => installDomStubs());
beforeEach(() => {
  nav.search = '';
  push.mockClear();
  replace.mockClear();
});

/** The query of the last URL the page navigated to (the inbox keeps its filters in the URL). */
function lastReplacedQuery(): URLSearchParams {
  const url = String(replace.mock.calls.at(-1)?.[0] ?? '');
  return new URLSearchParams(url.split('?')[1] ?? '');
}
afterEach(async () => {
  await mounted?.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

function incident(id: string, status: IncidentStatus, overrides: Partial<IncidentDto> = {}): IncidentDto {
  return {
    _id: id,
    ruleName: `Rule ${id}`,
    ruleId: 'r1',
    alertEventId: `e-${id}`,
    metric: 'agent_error_rate',
    threshold: 5,
    actualValue: 9.5,
    severity: 'warning',
    status,
    notes: [],
    firedAt: '2026-10-15T10:00:00.000Z',
    entityType: 'agent',
    entityKey: `agent-${id}`,
    module: 'agents',
    metadata: { operator: 'gt' },
    ...overrides,
  };
}

const COUNTS = { open: 2, acknowledged: 1, investigating: 0, resolved: 1, closed: 0 };
const ROWS = [incident('i1', 'open'), incident('i2', 'open', { severity: 'critical' }), incident('i3', 'acknowledged'), incident('i4', 'resolved', { autoResolved: true, resolvedAt: '2026-10-15T11:00:00.000Z' })];

function incidentsApi(rows: IncidentDto[] = ROWS) {
  api = installApiMock([
    ['GET', '/api/alerts/incidents', () => ({ incidents: rows, total: rows.length, hasMore: false, openCount: COUNTS.open, counts: COUNTS })],
    ['POST', '/api/alerts/incidents/bulk', (call) => ({ updated: (call.body as { ids: string[] }).ids.length, failed: [] })],
    ['GET', /^\/api\/alerts\/incidents\/[^/]+$/, (call) => {
      const id = call.path.split('/').pop();
      return id === 'i9' ? { incident: incident('i9', 'closed', { ruleName: 'Old rule' }) } : jsonResponse({ error: 'Incident not found' }, 404);
    }],
    ['PATCH', /^\/api\/alerts\/incidents\/[^/]+$/, () => ({ incident: {} })],
  ]);
}

const rowCheckboxes = () => qa<HTMLInputElement>('tbody input[type="checkbox"]');

describe('IncidentsPage', () => {
  it('lists the open incidents with tab counts, entity chips and the value against its limit', async () => {
    incidentsApi();
    mounted = await mount(createElement(IncidentsPage));
    await settle(100);
    const first = api.to('GET', '/api/alerts/incidents')[0]!;
    expect(first.query).toMatchObject({ status: 'open', limit: '25', skip: '0' });
    expect(text()).toContain('Rule i1');
    expect(text()).toContain('agent-i1');
    expect(text()).toContain('9.5%');
    expect(text()).toContain('limit > 5%');
    expect(text()).toContain('Agent Error Rate');
    // counts per status come from the server, and the header shows the open ones
    const tabs = qa('button, [role="tab"]').map((node) => node.textContent ?? '');
    expect(tabs.some((label) => /^Open\s*2$/.test(label.trim()))).toBe(true);
    expect(tabs.some((label) => /^Acknowledged\s*1$/.test(label.trim()))).toBe(true);
    expect(text()).toContain('2 open');
  });

  it('shows an error with a retry instead of an empty table when the load fails', async () => {
    api = installApiMock([['GET', '/api/alerts/incidents', () => jsonResponse({ message: 'database unavailable' }, 500)]]);
    mounted = await mount(createElement(IncidentsPage));
    await settle(100);
    expect(text()).toContain('database unavailable');
    await click(buttonByText('Retry'));
    await settle(50);
    expect(api.to('GET', '/api/alerts/incidents').length).toBeGreaterThanOrEqual(2);
  });

  it('sends only the incidents a bulk action applies to and asks before resolving', async () => {
    incidentsApi();
    mounted = await mount(createElement(IncidentsPage));
    await settle(100);
    // select an open, an acknowledged and a resolved incident
    const boxes = rowCheckboxes();
    expect(boxes).toHaveLength(4);
    for (const index of [0, 2, 3]) await click(boxes[index]);
    // acknowledge: only the open one is eligible; no confirmation for it
    await click(buttonByText('Acknowledge', q('.ds-toolbar') ?? document.body) ?? qa('button').find((button) => button.textContent === 'Acknowledge'));
    await settle(50);
    const bulk = api.to('POST', '/api/alerts/incidents/bulk');
    expect(bulk).toHaveLength(1);
    expect(bulk[0]!.body).toEqual({ ids: ['i1'], action: 'acknowledge' });
  });

  it('confirms a bulk resolve, then sends the eligible ids', async () => {
    incidentsApi();
    mounted = await mount(createElement(IncidentsPage));
    await settle(100);
    for (const index of [0, 2, 3]) await click(rowCheckboxes()[index]);
    await click(qa('button').find((button) => button.textContent === 'Resolve'));
    await settle(50);
    expect(text()).toContain('Mark 2 incidents as resolved?');
    expect(api.to('POST', '/api/alerts/incidents/bulk')).toHaveLength(0);
    await click(qa<HTMLButtonElement>('button[type="submit"]').find((button) => button.textContent === 'Resolve'));
    await settle(100);
    const bulk = api.to('POST', '/api/alerts/incidents/bulk');
    expect(bulk).toHaveLength(1);
    expect(bulk[0]!.body).toEqual({ ids: ['i1', 'i3'], action: 'resolve' });
    // the list is reloaded and the selection is gone
    expect(api.to('GET', '/api/alerts/incidents').length).toBeGreaterThanOrEqual(2);
    expect(rowCheckboxes().every((box) => !box.checked)).toBe(true);
  });

  it('does not call the API when nothing selected can make the move', async () => {
    incidentsApi();
    mounted = await mount(createElement(IncidentsPage));
    await settle(100);
    await click(rowCheckboxes()[3]);
    await click(qa('button').find((button) => button.textContent === 'Acknowledge'));
    await settle(50);
    expect(api.to('POST', '/api/alerts/incidents/bulk')).toHaveLength(0);
  });

  it('highlights the row of ?highlight=<id> that is on the page', async () => {
    nav.search = 'highlight=i3';
    incidentsApi();
    mounted = await mount(createElement(IncidentsPage));
    await settle(100);
    // a deep link opens on "all" so the incident is there whatever its status
    expect(api.to('GET', '/api/alerts/incidents')[0]!.query).not.toHaveProperty('status');
    const row = q('[data-incident-row="i3"]')?.closest('tr');
    expect(row?.getAttribute('data-highlighted')).toBe('true');
    expect(api.to('GET', '/api/alerts/incidents/i3')).toHaveLength(0);
  });

  it('fetches and pins a highlighted incident that is outside the loaded page', async () => {
    nav.search = 'highlight=i9';
    incidentsApi();
    mounted = await mount(createElement(IncidentsPage));
    await settle(100);
    expect(api.to('GET', '/api/alerts/incidents/i9')).toHaveLength(1);
    const records = qa('[data-incident-row]').map((node) => (node as HTMLElement).dataset.incidentRow);
    expect(records[0]).toBe('i9');
    expect(q('[data-incident-row="i9"]')?.closest('tr')?.getAttribute('data-highlighted')).toBe('true');
  });

  it('ignores a highlight that does not exist', async () => {
    nav.search = 'highlight=gone';
    incidentsApi();
    mounted = await mount(createElement(IncidentsPage));
    await settle(100);
    expect(qa('[data-highlighted]')).toHaveLength(0);
    expect(text()).toContain('Rule i1');
  });

  it('applies a rule and entity deep-link filter to the request and lets the user remove it', async () => {
    nav.search = 'ruleId=r1&entityKey=agent-i1&severity=critical';
    incidentsApi();
    mounted = await mount(createElement(IncidentsPage));
    await settle(100);
    expect(api.to('GET', '/api/alerts/incidents')[0]!.query).toMatchObject({ ruleId: 'r1', entityKey: 'agent-i1', severity: 'critical' });
    expect(text()).toContain('Entity: agent-i1');
    await click(q('button[aria-label="Remove the rule filter"]'));
    await settle(50);
    const next = lastReplacedQuery();
    expect(next.has('ruleId')).toBe(false);
    expect(next.get('entityKey')).toBe('agent-i1');
    expect(next.get('severity')).toBe('critical');
  });

  it('sends the search box to the server (through the URL) after a pause', async () => {
    incidentsApi();
    mounted = await mount(createElement(IncidentsPage));
    await settle(100);
    const input = q<HTMLInputElement>('input[data-inbox-search]')!;
    await setInput(input, 'agent-i2');
    await settle(600);
    expect(lastReplacedQuery().get('q')).toBe('agent-i2');

    // the page reads the filter back from the URL and asks the server for it
    nav.search = 'q=agent-i2';
    await mounted.unmount();
    mounted = await mount(createElement(IncidentsPage));
    await settle(100);
    expect(api.to('GET', '/api/alerts/incidents').at(-1)!.query).toMatchObject({ q: 'agent-i2' });
  });

  describe('the "/" key', () => {
    const slash = () => new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true });

    it('goes to the search box before the command palette (a window listener registered earlier) can take it', async () => {
      incidentsApi();
      // the shell's palette listens on window in the bubble phase and is mounted before the page
      const seenByPalette: boolean[] = [];
      const palette = (event: KeyboardEvent) => {
        if (event.key === '/') seenByPalette.push(event.defaultPrevented);
      };
      window.addEventListener('keydown', palette);
      try {
        mounted = await mount(createElement(IncidentsPage));
        await settle(100);
        await act(async () => {
          document.body.dispatchEvent(slash());
        });
        expect(document.activeElement).toBe(q('input[data-inbox-search]'));
        expect(seenByPalette).toEqual([true]);
      } finally {
        window.removeEventListener('keydown', palette);
      }
    });

    it('is left to the command palette when the page has no search box to focus', async () => {
      incidentsApi();
      mounted = await mount(createElement(IncidentsPage));
      await settle(100);
      q('input[data-inbox-search]')!.removeAttribute('data-inbox-search');
      const event = slash();
      document.body.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    });
  });

  it('keeps the unit with its number in the KPI labels and marks the tiles for level figures', async () => {
    incidentsApi();
    mounted = await mount(createElement(IncidentsPage));
    await settle(100);
    expect(text()).toContain('Fired · Last 24\u00a0h');
    expect(text()).toContain('Resolved · Last 24\u00a0h');
    expect(q('.inbox-kpis')?.querySelectorAll('.ds-stat')).toHaveLength(6);
  });

  describe('the preview pane', () => {
    /** Every ResizeObserver reports this width, which is what the page measures itself with. */
    function pageWidth(width: number) {
      vi.stubGlobal(
        'ResizeObserver',
        class {
          constructor(private callback: (entries: unknown[]) => void) {}
          observe() {
            this.callback([{ contentRect: { x: 0, y: 0, width, height: 400, top: 0, left: 0, bottom: 400, right: width }, borderBoxSize: [{ inlineSize: width, blockSize: 400 }] }]);
          }
          unobserve() {}
          disconnect() {}
        },
      );
    }
    const headers = () => qa('thead th').map((cell) => cell.textContent?.trim());
    const openPreview = async () => {
      // a click on a plain cell (the name is a link to the detail page) opens the preview
      const row = qa('tbody tr')[0]!;
      await click([...row.querySelectorAll('td')].find((cell) => cell.textContent?.includes('Warning')));
      await settle(60);
    };

    it('sits beside the list on a wide page and leaves out the columns it repeats', async () => {
      pageWidth(1400);
      incidentsApi();
      mounted = await mount(createElement(IncidentsPage));
      await settle(150);
      expect(headers()).toEqual(expect.arrayContaining(['Assignee', 'Duration']));
      await openPreview();
      const pane = q('aside[aria-label="Incident preview"]')!;
      expect(pane).not.toBeNull();
      expect(pane.parentElement!.style.gridTemplateColumns).toContain('360px');
      expect(headers()).not.toContain('Assignee');
      expect(headers()).not.toContain('Duration');
      expect(headers()).toEqual(expect.arrayContaining(['Incident', 'Severity', 'Value']));
    });

    it('goes below the list when the page is narrow, with every column kept', async () => {
      pageWidth(900);
      incidentsApi();
      mounted = await mount(createElement(IncidentsPage));
      await settle(150);
      await openPreview();
      const pane = q('aside[aria-label="Incident preview"]')!;
      expect(pane).not.toBeNull();
      expect(pane.parentElement!.style.gridTemplateColumns).toBe('');
      expect(headers()).toEqual(expect.arrayContaining(['Assignee', 'Duration']));
    });
  });

  it('says nothing matches (and offers to clear the filters) when a search leaves the list empty', async () => {
    nav.search = 'status=open&q=zzz&severity=critical&sort=-severity';
    incidentsApi([]);
    mounted = await mount(createElement(IncidentsPage));
    await settle(100);
    expect(text()).toContain('No incidents match these filters');
    expect(text()).not.toContain('When alert rules are triggered');
    await click(buttonByText('Clear filters'));
    await settle(50);
    const next = lastReplacedQuery();
    expect(next.has('q')).toBe(false);
    expect(next.has('severity')).toBe(false);
    // the tab and the sort survive
    expect(next.get('status')).toBe('open');
    expect(next.get('sort')).toBe('-severity');
  });

  it('says so in the grouped view too, and keeps the first-run message when nothing is filtered', async () => {
    nav.search = 'group=rule&assignee=me';
    incidentsApi([]);
    mounted = await mount(createElement(IncidentsPage));
    await settle(100);
    expect(text()).toContain('No incidents match these filters');
    expect(buttonByText('Clear filters')).toBeDefined();
    await mounted.unmount();

    nav.search = '';
    incidentsApi([]);
    mounted = await mount(createElement(IncidentsPage));
    await settle(100);
    expect(text()).toContain('When alert rules are triggered');
    expect(buttonByText('Clear filters')).toBeUndefined();
  });

  it('words one incident and one entity in the singular in the grouped view', async () => {
    nav.search = 'group=rule';
    incidentsApi([ROWS[0]!]);
    mounted = await mount(createElement(IncidentsPage));
    await settle(100);
    expect(text()).toContain('1 incident');
    expect(text()).toContain('1 entity');
    expect(text()).not.toContain('1 incidents');
    expect(text()).not.toContain('1 entities');
  });

  it('asks about a single incident in the singular before resolving it', async () => {
    incidentsApi();
    mounted = await mount(createElement(IncidentsPage));
    await settle(100);
    await click(rowCheckboxes()[0]);
    await click(qa('button').find((button) => button.textContent === 'Resolve'));
    await settle(50);
    expect(text()).toContain('Mark this incident as resolved?');
    expect(text()).not.toContain('Mark 1 incidents');
  });

  it('renders the empty filtered state in Turkish', async () => {
    nav.search = 'q=zzz';
    incidentsApi([]);
    mounted = await mount(createElement(IncidentsPage), 'tr');
    await settle(100);
    expect(text()).toContain('Bu filtrelerle eşleşen olay yok');
    expect(buttonByText('Filtreleri temizle')).toBeDefined();
    expect(text()).not.toMatch(/(alerts|incidents)\.[a-zA-Z]/);
  });

  it('renders in Turkish without a missing message', async () => {
    incidentsApi();
    mounted = await mount(createElement(IncidentsPage), 'tr');
    await settle(100);
    expect(text()).toContain('Olaylar');
    expect(text()).toContain('Ajan Hata Oranı');
    expect(text()).not.toMatch(/(alerts|incidents)\.[a-zA-Z]/);
  });
});

describe('AssignDialog', () => {
  const directory = { meId: 'u1', meName: 'Ada', names: { u1: 'Ada', u2: 'Bob' } };
  const open = (count: number) => createElement(AssignDialog, { opened: true, count, directory, onClose: vi.fn(), onConfirm: vi.fn() });

  it('titles the dialog for one incident or for several', async () => {
    mounted = await mount(open(1));
    await settle(50);
    expect(text()).toContain('Assign incident');
    expect(text()).not.toContain('Assign 1 incident');
    await mounted.unmount();
    mounted = await mount(open(3));
    await settle(50);
    expect(text()).toContain('Assign 3 incidents');
    expect(text()).not.toContain('incident(s)');
  });
});

describe('ActiveIncidentsCard', () => {
  it('lists the open incidents of the project, newest first, with a link to all of them', async () => {
    api = installApiMock([['GET', '/api/alerts/incidents', () => ({ incidents: ROWS.slice(0, 2), total: 2, hasMore: false, openCount: 7, counts: COUNTS })]]);
    mounted = await mount(createElement(ActiveIncidentsCard, { limit: 2 }));
    await settle(100);
    expect(api.to('GET', '/api/alerts/incidents')[0]!.query).toEqual({ status: 'open', limit: '2' });
    expect(text()).toContain('Active incidents');
    expect(text()).toContain('Rule i1');
    expect(text()).toContain('agent-i1');
    expect(text()).toContain('Agent Error Rate');
    expect(text()).toContain('7');
    expect(q<HTMLAnchorElement>('a[href="/dashboard/alerts/incidents"]')).not.toBeNull();
    expect(q<HTMLAnchorElement>('a[href="/dashboard/alerts/incidents/i1"]')).not.toBeNull();
  });

  it('says so when nothing is open and drops the metric line when compact', async () => {
    api = installApiMock([['GET', '/api/alerts/incidents', () => ({ incidents: [], total: 0, hasMore: false, openCount: 0, counts: COUNTS })]]);
    mounted = await mount(createElement(ActiveIncidentsCard));
    await settle(100);
    expect(text()).toContain('No open incidents.');
    await mounted.unmount();

    api = installApiMock([['GET', '/api/alerts/incidents', () => ({ incidents: ROWS.slice(0, 1), total: 1, hasMore: false, openCount: 1, counts: COUNTS })]]);
    mounted = await mount(createElement(ActiveIncidentsCard, { compact: true }));
    await settle(100);
    expect(text()).toContain('Rule i1');
    expect(text()).not.toContain('Agent Error Rate');
  });

  it('renders nothing for a viewer without access to the alerts service', async () => {
    api = installApiMock([['GET', '/api/alerts/incidents', () => jsonResponse({ error: 'forbidden' }, 403)]]);
    mounted = await mount(createElement(ActiveIncidentsCard));
    await settle(100);
    expect(q('[data-testid="active-incidents-card"]')).toBeNull();
    expect(text()).not.toContain('Active incidents');
  });

  it('shows the error and retries', async () => {
    api = installApiMock([['GET', '/api/alerts/incidents', () => jsonResponse({ message: 'boom' }, 500)]]);
    mounted = await mount(createElement(ActiveIncidentsCard));
    await settle(100);
    expect(text()).toContain('boom');
    // the client asks once more after a server error, so a retry is a further request, whatever the count so far
    const before = api.to('GET', '/api/alerts/incidents').length;
    await click(buttonByText('Retry'));
    await settle(50);
    expect(api.to('GET', '/api/alerts/incidents').length).toBeGreaterThan(before);
  });
});

describe('AlertHistoryPage', () => {
  const EVENTS: AlertEventDto[] = [
    {
      _id: 'ev1',
      ruleId: 'r1',
      ruleName: 'Support errors',
      metric: 'agent_error_rate',
      threshold: 5,
      actualValue: 9.5,
      status: 'fired',
      firedAt: '2026-10-15T10:00:00.000Z',
      entityType: 'agent',
      entityKey: 'support',
      baselineValue: 2,
      channels: [
        { type: 'email', target: 'ops@example.com', success: true },
        { type: 'slack', target: 'https://hooks.slack.com/…', success: false, error: 'rejected' },
      ],
    },
    { _id: 'ev2', ruleName: 'Old', metric: 'guardrail_fail_rate', threshold: 5, actualValue: 6, status: 'resolved', firedAt: '2026-10-14T10:00:00.000Z', resolvedAt: '2026-10-14T11:00:00.000Z', channels: [] },
  ];

  it('lists events with their entity, value against the baseline and delivery results', async () => {
    api = installApiMock([
      ['GET', '/api/alerts/history', () => ({ events: EVENTS, activeCount: 1 })],
      ['PATCH', /^\/api\/alerts\/history\/[^/]+\/acknowledge$/, () => ({ event: {} })],
    ]);
    mounted = await mount(createElement(AlertHistoryPage));
    await settle(100);
    expect(api.to('GET', '/api/alerts/history')[0]!.query).toMatchObject({ limit: '26', skip: '0' });
    expect(text()).toContain('Support errors');
    expect(text()).toContain('Agent Error Rate');
    expect(text()).toContain('support');
    expect(text()).toContain('9.5%');
    expect(text()).toContain('normal 2%');
    expect(text()).toContain('1/2 sent');
    expect(text()).toContain('1 active');
    // the legacy event is labelled from the same catalog
    expect(text()).toContain('Error Rate');
  });

  it('acknowledges a fired event and reloads', async () => {
    api = installApiMock([
      ['GET', '/api/alerts/history', () => ({ events: EVENTS, activeCount: 1 })],
      ['PATCH', /^\/api\/alerts\/history\/[^/]+\/acknowledge$/, () => ({ event: {} })],
    ]);
    mounted = await mount(createElement(AlertHistoryPage));
    await settle(100);
    // the row action lives in a menu
    await click(q('button[aria-label]:not([aria-label=""])', q('tbody tr') ?? document.body));
    await settle(50);
    const acknowledge = qa('button, [role="menuitem"]').find((node) => node.textContent?.trim() === 'Acknowledge');
    expect(acknowledge).toBeDefined();
    await click(acknowledge);
    await settle(100);
    expect(api.to('PATCH', '/api/alerts/history/ev1/acknowledge')).toHaveLength(1);
    expect(api.to('GET', '/api/alerts/history').length).toBeGreaterThanOrEqual(2);
  });

  it('shows the empty state', async () => {
    api = installApiMock([['GET', '/api/alerts/history', () => ({ events: [], activeCount: 0 })]]);
    mounted = await mount(createElement(AlertHistoryPage));
    await settle(100);
    expect(text()).toContain('No alerts triggered');
  });
});
