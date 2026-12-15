// @vitest-environment jsdom
/**
 * The History tab of a Knowledge Engine module's page, against a mocked `fetch`: the page of queries it asks for, the
 * search and the filter the server applies, the pages, and the detail drawer a query opens — with the way back to the
 * Playground.
 */

import { act, createElement as h } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import RagModulePage from '@/app/dashboard/rag/[key]/page';
import { buttonByText, click, installDomStubs, q, qa, setInput, settle, text, type ApiMock, type Mounted, type RecordedCall } from '../helpers/iamCenterUi';
import { renderWithQuery } from '../helpers/renderWithQuery';
import { until } from '../helpers/filesUploadDetailHarness';
import { installKbApi } from '../helpers/ragLibraryFixtures';

vi.mock('@/components/rag/access/RagAccessChip', () => ({ RagAccessChip: () => null }));
vi.mock('@/components/rag/access/RagAccessTab', () => ({ RagAccessTab: () => null }));
vi.mock('@/components/rag/access/RagPermissionEditor', () => ({ RagPermissionEditor: () => null }));
vi.mock('@mantine/notifications', () => ({ notifications: { show: vi.fn() } }));
// Stable objects: the page lists the router among its effects' dependencies, so a fresh one per render would loop.
const nav = vi.hoisted(() => ({
  params: { key: 'kb' },
  router: { push: vi.fn(), prefetch: () => undefined, replace: () => undefined },
  search: new URLSearchParams(),
}));
vi.mock('next/navigation', () => ({
  useParams: () => nav.params,
  useRouter: () => nav.router,
  usePathname: () => '/dashboard/rag/kb',
  useSearchParams: () => nav.search,
}));
vi.mock('@/components/common/navigation/useNavigationFeedback', () => ({
  useNavigationFeedback: () => ({ push: () => undefined }),
  usePendingNavigationKey: () => null,
  useIntentPrefetch: () => ({ getIntentProps: () => ({}) }),
}));

let mounted: Mounted | null = null;
let api: ApiMock;

beforeAll(() => {
  installDomStubs();
});
afterEach(async () => {
  await mounted?.unmount();
  mounted = null;
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const QUERIES = '/api/rag/modules/kb/queries';

const LEAVE_QUESTION = 'How many days of parental leave do I get after the birth of a second child?';

/** 30 queries, newest first: the first is a long question, the third found nothing. */
const LOGS = Array.from({ length: 30 }, (_, index) => ({
  _id: `log-${index + 1}`,
  query: index === 0 ? LEAVE_QUESTION : `question ${index + 1}`,
  topK: 5,
  matchCount: index === 2 ? 0 : 3,
  preFilterMatchCount: index === 2 ? 0 : 4,
  topScore: 0.81,
  avgScore: 0.7,
  minScoreApplied: 0.4,
  hybrid: true,
  latencyMs: 300 + index,
  metadata: { embeddingMs: 90, vectorLatencyMs: 180 },
  userId: index % 2 === 0 ? 'u-ayse' : 'u-mehmet',
  userName: index % 2 === 0 ? 'Ayşe Yılmaz' : 'Mehmet Kaya',
  actorType: 'user',
  createdAt: new Date(Date.UTC(2026, 11, 1, 12, 0, 30 - index)).toISOString(),
}));

/** The feed as the server answers it: the search, the misses and the page applied, `total` before the page. */
function feed(scope: 'all' | 'own') {
  return (call: RecordedCall) => {
    const search = (call.query.search ?? '').toLowerCase();
    const rows = LOGS
      .filter((log) => !search || log.query.toLowerCase().includes(search))
      .filter((log) => call.query.zeroOnly !== 'true' || log.matchCount === 0)
      .map((log) => (scope === 'all' ? log : { ...log, userName: undefined }));
    const skip = Number(call.query.skip ?? 0);
    const limit = Number(call.query.limit ?? 50);
    return { logs: rows.slice(skip, skip + limit), total: rows.length, scope };
  };
}

async function openHistory(options: { level?: 'read' | 'admin'; scope?: 'all' | 'own' } = {}) {
  nav.search = new URLSearchParams('tab=history');
  api = installKbApi({ level: options.level ?? 'admin' });
  api.on('GET', QUERIES, feed(options.scope ?? 'all'));
  mounted = await renderWithQuery(h(RagModulePage));
  await until(() => text().includes('Query History'), 'the History tab');
  await until(() => text().includes('question 2'), 'the first page');
}

/** The History tab's requests: the zero-result panel of the overview reads the same feed, with no `skip`. */
const historyRequests = () => api.to('GET', QUERIES).filter((call) => call.query.skip !== undefined);
const lastHistoryRequest = () => historyRequests().at(-1)!;
const rows = () => qa('tbody tr');
const rowOf = (needle: string) => rows().find((tr) => tr.textContent?.includes(needle));

async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('the query history', () => {
  it('reads the first page of 25 from the server and counts every query', async () => {
    await openHistory();
    expect(lastHistoryRequest().query).toMatchObject({ limit: '25', skip: '0' });
    expect(lastHistoryRequest().query.search).toBeUndefined();
    expect(rows()).toHaveLength(25);
    expect(text()).toContain('30 queries');
    expect(text()).toContain('1 / 2');
    // The whole log says who asked, and what each query came back with.
    expect(qa('thead th').map((th) => th.textContent)).toContain('Asked by');
    expect(rowOf('question 2')!.textContent).toContain('Mehmet Kaya');
    expect(rowOf('question 3')!.textContent).toContain('nothing retrieved');
  });

  it('pages through the server, and changes the page size from the first page', async () => {
    await openHistory();
    await click(buttonByText('Next'));
    await until(() => lastHistoryRequest().query.skip === '25', 'the second page');
    await until(() => text().includes('question 30'), 'the second page rows');
    expect(rows()).toHaveLength(5);
    expect(text()).toContain('2 / 2');

    await choose(q<HTMLSelectElement>('select[aria-label="Rows per page"]')!, '10');
    await until(() => lastHistoryRequest().query.limit === '10' && lastHistoryRequest().query.skip === '0', 'the smaller page');
    await until(() => rows().length === 10, 'ten rows');
  });

  it('searches the query text on the server, from the first page', async () => {
    await openHistory();
    await click(buttonByText('Next'));
    await until(() => lastHistoryRequest().query.skip === '25', 'the second page');

    await setInput(q<HTMLInputElement>('input[placeholder="Search queries…"]')!, 'parental');
    await settle(450);
    await until(() => lastHistoryRequest().query.search === 'parental', 'the search');
    expect(lastHistoryRequest().query.skip).toBe('0');
    await until(() => rows().length === 1, 'the match');
    expect(text()).toContain('1 query matches "parental"');

    await setInput(q<HTMLInputElement>('input[placeholder="Search queries…"]')!, 'no such words');
    await settle(450);
    await until(() => text().includes('No queries match these filters.'), 'the empty search');
  });

  it('narrows the history to the queries without results', async () => {
    await openHistory();
    await choose(q<HTMLSelectElement>('select[aria-label="Filter by result"]')!, 'zero');
    await until(() => lastHistoryRequest().query.zeroOnly === 'true' && lastHistoryRequest().query.limit === '25', 'the filter');
    await until(() => rows().length === 1, 'the miss');
    expect(rows()[0].textContent).toContain('question 3');
  });

  it('opens a query in a drawer with its whole text and how it ran, and takes it to the Playground', async () => {
    await openHistory();
    await click(rowOf('parental leave'));
    await until(() => text().includes('Query details'), 'the drawer');
    const drawer = q('[role="dialog"]')!;
    expect(drawer.textContent).toContain(LEAVE_QUESTION);
    expect(drawer.textContent).toContain('3 matches');
    expect(drawer.textContent).toContain('Hybrid (vector + keyword)');
    expect(drawer.textContent).toContain('90 ms');
    expect(drawer.textContent).toContain('Ayşe Yılmaz');
    expect(drawer.textContent).toContain('log-1');

    await click(buttonByText('Open in Playground'));
    await until(() => window.location.search.includes('tab=playground'), 'the Playground');
    const queryField = () => q<HTMLTextAreaElement>('textarea[placeholder="Ask a question about your documents..."]');
    await until(() => Boolean(queryField()?.value), 'the query in the form');
    expect(queryField()!.value).toBe(LEAVE_QUESTION);
    expect(text()).not.toContain('Query details');
  });

  it('shows a reader their own queries without an asker column, and says the queries are theirs', async () => {
    await openHistory({ level: 'read', scope: 'own' });
    expect(text()).toContain('Your queries against this module');
    expect(qa('thead th').map((th) => th.textContent)).not.toContain('Asked by');
    await click(rowOf('question 2'));
    await until(() => text().includes('Query details'), 'the drawer');
    expect(q('[role="dialog"]')!.textContent).toContain('You');
  });
});
