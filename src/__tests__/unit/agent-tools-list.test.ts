// @vitest-environment jsdom
/**
 * Configure → Tools of an agent: one list, one row per source. "This agent" holds the agent's own MCP servers, bound
 * or not; "Shared" holds the bound sources of the project. A row's tool count opens the source's tools drawer ("All
 * tools" or the tools ticked), and saving it changes that binding only. "Add from hub / library" opens the source
 * catalog: the project's sources without the agent's own servers, ticked several at a time, each added with all its
 * tools (`*`) unless narrowed to its read-only tools or a pick.
 * (createElement, not JSX: the suite only collects `.test.ts`.)
 */
import { createElement as h, type ComponentProps, type ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  buttonByText,
  click,
  installApiMock,
  installDomStubs,
  mount,
  q,
  qa,
  setInput,
  settle,
  type Mounted,
} from '../helpers/iamCenterUi';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/dashboard/agents',
  useParams: () => ({}),
}));

import AgentToolsList from '@/components/agents/studio/AgentToolsList';
import { LauncherProvider, type LauncherContextValue } from '@/components/layout/launcher/LauncherContext';
import type { IAgentToolBinding } from '@/lib/database/provider/types.domain';

beforeAll(() => installDomStubs());
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let mounted: Mounted | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  vi.unstubAllGlobals();
});

function shell(child: ReactNode) {
  const value: LauncherContextValue = {
    pinned: new Set(),
    recents: [],
    togglePin: () => {},
    recordVisit: () => {},
    services: [],
    pinnedServices: [],
    recentServices: [],
    isTenantAdmin: false,
    openLauncher: () => {},
    hydrated: true,
    canUseService: () => true,
    canWriteService: () => true,
  };
  return h(LauncherProvider, { value } as ComponentProps<typeof LauncherProvider>, child);
}

const owner = { kind: 'agent', agentId: 'agent-1' };
const reads = { readOnlyHint: true };
const writes = { readOnlyHint: false };
const destroys = { readOnlyHint: false, destructiveHint: true };
const tool = (name: string, annotations?: Record<string, boolean>) => ({ name, description: '', ...(annotations ? { annotations } : {}) });
// A server's own read-only hints count only when an admin trusted them (`hintsTrusted`, served by /api/mcp): the two servers whose tools carry them are trusted.
const SERVERS = [
  { id: 'm1', key: 'jira-own', name: 'Jira helper', status: 'active', owner, tools: [tool('search'), tool('create'), tool('close')], disabledTools: ['close'] },
  { id: 'm2', key: 'weather-own', name: 'Weather API', status: 'disabled', owner, tools: [tool('now')] },
  { id: 'm3', key: 'github', name: 'GitHub', status: 'active', hintsTrusted: true, tools: [tool('list_issues', reads), tool('get_issue', reads), tool('create_issue', writes)] },
  { id: 'm4', key: 'slack', name: 'Slack hub', status: 'active', tools: [tool('post', writes)] },
  { id: 'm5', key: 'linear', name: 'Linear', status: 'active', hintsTrusted: true, tools: [tool('search_issues', reads), tool('delete_project', destroys)] },
];
const TOOLS = [
  { key: 'crm', name: 'CRM lookup', type: 'openapi', status: 'active', actions: [{ key: 'find', name: 'Find', description: '', executionType: 'openapi_http', httpMethod: 'GET' }] },
];
const BINDINGS: IAgentToolBinding[] = [
  { source: 'mcp', sourceKey: 'jira-own', toolNames: ['search'] },
  { source: 'mcp', sourceKey: 'github', toolNames: ['list_issues'] },
  { source: 'system', sourceKey: 'web_search', toolNames: ['web_search'], config: { providerKey: 'tavily' } },
  { source: 'tool', sourceKey: 'crm', toolNames: ['find'] },
];

async function renderList(props: Partial<ComponentProps<typeof AgentToolsList>> = {}) {
  const api = installApiMock([
    ['GET', '/api/tools', () => ({ tools: TOOLS })],
    ['GET', '/api/mcp', () => ({ servers: SERVERS })],
  ]);
  const onBindingsChange = vi.fn();
  mounted = await mount(
    shell(h(AgentToolsList, { agentId: 'agent-1', bindings: BINDINGS, onBindingsChange, ...props })),
  );
  await settle(50);
  return { api, onBindingsChange };
}

const row = (id: string) => q(`[data-testid="agent-tool-row-${id}"]`);
const drawer = () => q('[data-testid="source-tools-drawer"]');
const catalog = () => q('[data-testid="tool-source-catalog"]');
const card = (id: string) => q(`[data-testid="catalog-card-${id}"]`);
const toolBox = (name: string) => q<HTMLInputElement>(`input[type="checkbox"][aria-label="${name}"]`, drawer()!);
const lastBindings = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.at(-1)![0] as IAgentToolBinding[];
const bindingOf = (bindings: IAgentToolBinding[], key: string) => bindings.find((b) => b.sourceKey === key);

async function openCatalog() {
  await click(q('[data-testid="agent-tools-add"]'));
  await click(q('[data-testid="agent-tools-from-library"]'));
  await settle(50);
}

async function tick(id: string) {
  await click(q('[role="checkbox"]', card(id)!));
}

describe('the agent Tools list', () => {
  it("lists the agent's own servers (bound or not) under This agent, the bound shared sources under Shared", async () => {
    const { api } = await renderList();
    expect(api.calls.some((c) => c.path === '/api/mcp' && c.query.agentId === 'agent-1')).toBe(true);

    const own = q('[data-testid="agent-tools-own"]')!;
    const shared = q('[data-testid="agent-tools-shared"]')!;
    expect(own.textContent).toContain('Jira helper');
    expect(own.textContent).toContain('Weather API');
    expect(own.textContent).not.toContain('GitHub');
    expect(shared.textContent).toContain('GitHub');
    // Web search is a built-in capability with a Build section of its own: not a row here, only a pointer to it.
    expect(shared.textContent).not.toContain('Web Search');
    expect(row('system::web_search')).toBeNull();
    expect(q('[data-testid="agent-tools-capabilities-moved"]')!.textContent).toContain('now in the Capabilities group');
    expect(shared.textContent).toContain('CRM lookup');
    expect(shared.textContent).not.toContain('Jira helper');
    // A hub server the agent does not use is not listed.
    expect(document.body.textContent).not.toContain('Slack hub');

    // Counts are over the server's enabled tools; a switched-off server says so.
    expect(row('mcp::jira-own')!.textContent).toContain('1/2 tools');
    expect(row('mcp::weather-own')!.textContent).toContain('0/1 tools');
    expect(row('mcp::weather-own')!.textContent).toContain('Disabled');
    expect(row('mcp::github')!.textContent).toContain('1/3 tools');
  });

  it('a source bound with all its tools says so, counted by the tools it has now', async () => {
    await renderList({ bindings: [{ source: 'mcp', sourceKey: 'github', toolNames: ['*'] }, { source: 'mcp', sourceKey: 'jira-own', toolNames: ['*'] }] });
    expect(row('mcp::github')!.textContent).toContain('All tools · 3');
    // The server's switched-off tool is not one of them.
    expect(row('mcp::jira-own')!.textContent).toContain('All tools · 2');
  });

  it('removing a shared row takes only that source off the agent; own rows are managed, not removed', async () => {
    const { onBindingsChange } = await renderList();
    expect(q('[aria-label="Remove from agent: Jira helper"]')).toBeNull();
    expect(buttonByText('Manage', row('mcp::jira-own')!)).toBeTruthy();

    await click(q('[aria-label="Remove from agent: GitHub"]'));
    expect(onBindingsChange).toHaveBeenCalledWith(BINDINGS.filter((b) => b.sourceKey !== 'github'));
  });

  it("a row's tool count opens that source's tools; saving changes only its binding", async () => {
    const { onBindingsChange } = await renderList();
    await click(q('[data-testid="agent-tool-count-mcp::github"]'));
    await settle(50);

    const panel = drawer()!;
    // The source's name heads the drawer.
    expect(panel.closest('[role="dialog"]')!.textContent).toContain('GitHub');
    expect(panel.textContent).not.toContain('Jira helper');
    expect(qa('input[type="checkbox"]', panel)).toHaveLength(3);
    expect(toolBox('list_issues')!.checked).toBe(true);
    expect(toolBox('get_issue')!.checked).toBe(false);

    await click(toolBox('get_issue'));
    await click(q('[data-testid="source-tools-save"]'));

    expect(onBindingsChange).toHaveBeenCalledTimes(1);
    const next = lastBindings(onBindingsChange);
    expect(bindingOf(next, 'github')!.toolNames).toEqual(['list_issues', 'get_issue']);
    expect(bindingOf(next, 'jira-own')!.toolNames).toEqual(['search']);
    expect(bindingOf(next, 'crm')!.toolNames).toEqual(['find']);
    expect(bindingOf(next, 'web_search')!.config).toEqual({ providerKey: 'tavily' });
    // In place: the order of the bindings is kept.
    expect(next.map((b) => b.sourceKey)).toEqual(BINDINGS.map((b) => b.sourceKey));
  });

  it('"All tools" in the drawer binds the source whole, so the tools it gains later come too', async () => {
    const { onBindingsChange } = await renderList();
    await click(q('[data-testid="agent-tool-count-mcp::github"]'));
    await settle(50);
    await click(q('input[type="radio"][value="all"]', drawer()!));
    await click(q('[data-testid="source-tools-save"]'));
    expect(bindingOf(lastBindings(onBindingsChange), 'github')!.toolNames).toEqual(['*']);
  });

  it('unticking one tool of "All tools" switches to the tools still ticked, and says so', async () => {
    const { onBindingsChange } = await renderList({ bindings: [{ source: 'mcp', sourceKey: 'github', toolNames: ['*'] }] });
    await click(q('[data-testid="agent-tool-count-mcp::github"]'));
    await settle(50);
    expect(qa<HTMLInputElement>('input[type="checkbox"]', drawer()!).every((box) => box.checked)).toBe(true);
    expect(q('[data-testid="source-tools-switched"]')).toBeNull();

    await click(toolBox('create_issue'));
    expect(q('[data-testid="source-tools-switched"]')).not.toBeNull();
    await click(q('[data-testid="source-tools-save"]'));
    expect(bindingOf(lastBindings(onBindingsChange), 'github')!.toolNames).toEqual(['list_issues', 'get_issue']);
  });

  it('a pick of no tool cannot be saved', async () => {
    const { onBindingsChange } = await renderList();
    await click(q('[data-testid="agent-tool-count-mcp::github"]'));
    await settle(50);
    await click(toolBox('list_issues'));
    expect(drawer()!.textContent).toContain('Select at least one tool');
    expect(q<HTMLButtonElement>('[data-testid="source-tools-save"]')!.disabled).toBe(true);
    expect(onBindingsChange).not.toHaveBeenCalled();
  });

  it('the capability pointer jumps to the section of the capability the agent uses', async () => {
    const onGoToSection = vi.fn();
    await renderList({ onGoToSection });
    await click(buttonByText('Go there', q('[data-testid="agent-tools-capabilities-moved"]')!));
    expect(onGoToSection).toHaveBeenCalledWith('websearch');
  });

  it('no capability bound: no pointer', async () => {
    await renderList({ bindings: BINDINGS.filter((b) => b.source !== 'system') });
    expect(q('[data-testid="agent-tools-capabilities-moved"]')).toBeNull();
  });

  it('read-only: no Add, no remove, no delete', async () => {
    await renderList({ readOnly: true });
    expect(q('[data-testid="agent-tools-add"]')).toBeNull();
    expect(q('[aria-label^="Remove from agent"]')).toBeNull();
    expect(q('[aria-label^="Delete server"]')).toBeNull();
    expect(row('mcp::github')!.textContent).toContain('1/3 tools');
  });
});

describe('the source catalog', () => {
  it("lists the project's sources without the agent's own servers, and marks the ones the agent has", async () => {
    await renderList();
    await openCatalog();

    const view = catalog()!;
    expect(view.textContent).toContain('Slack hub');
    expect(view.textContent).toContain('Linear');
    expect(view.textContent).not.toContain('Jira helper');
    expect(view.textContent).not.toContain('Weather API');
    expect(card('mcp::github')!.textContent).toContain('Added · 1/3');
    expect(card('tool::crm')!.textContent).toContain('Added · 1/1');
    // The kinds of a source's tools are on its card.
    expect(card('mcp::linear')!.textContent).toContain('1 read');
    expect(card('mcp::linear')!.textContent).toContain('1 destructive');
  });

  it('ticked sources are added together, each with all its tools', async () => {
    const { onBindingsChange } = await renderList();
    await openCatalog();
    expect(buttonByText('Add (0)')).toBeTruthy();

    await tick('mcp::slack');
    await tick('mcp::linear');
    const tray = q('[data-testid="catalog-tray"]')!;
    expect(tray.textContent).toContain('Slack hub');
    expect(tray.textContent).toContain('Linear');
    expect(q('[data-testid="catalog-tray-hint-mcp::linear"]')!.textContent).toBe('All 2 tools, and the ones added later');

    await click(buttonByText('Add (2)'));
    await settle(20);
    const next = lastBindings(onBindingsChange);
    expect(next.slice(0, BINDINGS.length)).toEqual(BINDINGS);
    expect(bindingOf(next, 'slack')).toEqual({ source: 'mcp', sourceKey: 'slack', toolNames: ['*'] });
    expect(bindingOf(next, 'linear')).toEqual({ source: 'mcp', sourceKey: 'linear', toolNames: ['*'] });
    expect(catalog()).toBeNull();
  });

  it('unticking a source, or leaving it out in the tray, keeps it off', async () => {
    await renderList();
    await openCatalog();
    await tick('mcp::slack');
    await tick('mcp::slack');
    expect(q('[data-testid="catalog-tray-mcp::slack"]')).toBeNull();
    await tick('mcp::linear');
    await click(q('[aria-label="Leave out Linear"]'));
    expect(q('[data-testid="catalog-tray-mcp::linear"]')).toBeNull();
    expect(buttonByText('Add (0)')).toBeTruthy();
  });

  it("a card gives the source's name its whole width: not cut to one line, the type badge below it, the full name on hover", async () => {
    await renderList();
    await openCatalog();
    const name = [...card('mcp::linear')!.querySelectorAll('p')].find((p) => p.textContent === 'Linear')!;
    expect(name).toBeTruthy();
    expect(name.getAttribute('title')).toBe('Linear');
    expect(name.hasAttribute('data-truncate')).toBe(false);
    // The type badge is not on the name's line (the name's parent holds the name, the description and the badge rows).
    expect(name.parentElement!.querySelector(':scope > .mantine-Badge-root')).toBeNull();
    expect(card('mcp::linear')!.textContent).toContain('MCP');
    // The columns follow the catalog's own width (narrowed by the summary column), not the window's.
    const grid = q('[data-testid="catalog-grid"]')!;
    expect(grid.style.gridTemplateColumns).toContain('auto-fill');
  });

  it("search finds a source by one of its tools' names, and says which", async () => {
    await renderList();
    await openCatalog();
    await setInput(q<HTMLInputElement>('input[aria-label="Search sources and tools"]')!, 'post');
    expect(card('mcp::slack')).not.toBeNull();
    expect(q('[data-testid="catalog-card-match"]', card('mcp::slack')!)!.textContent).toContain('post');
    expect(card('mcp::github')).toBeNull();
    expect(card('mcp::linear')).toBeNull();
  });

  it('"Read-only" adds only the reading tools; a destructive tool on the way in is pointed out', async () => {
    const { onBindingsChange } = await renderList();
    await openCatalog();
    await tick('mcp::linear');
    expect(q('[data-testid="catalog-notice-destructive"]')).not.toBeNull();

    const trayRow = q('[data-testid="catalog-tray-mcp::linear"]')!;
    await click(q('input[type="radio"][value="reads"]', trayRow));
    expect(q('[data-testid="catalog-tray-hint-mcp::linear"]')!.textContent).toBe('1 read-only tools');
    expect(q('[data-testid="catalog-notice-destructive"]')).toBeNull();

    await click(buttonByText('Add (1)'));
    await settle(20);
    expect(bindingOf(lastBindings(onBindingsChange), 'linear')!.toolNames).toEqual(['search_issues']);
  });

  it('"Pick…" opens the source\'s tools; the pick is what is added', async () => {
    const { onBindingsChange } = await renderList();
    await openCatalog();
    await tick('mcp::linear');
    await click(q('input[type="radio"][value="pick"]', q('[data-testid="catalog-tray-mcp::linear"]')!));
    await settle(50);

    expect(drawer()).not.toBeNull();
    await click(toolBox('delete_project'));
    await click(q('[data-testid="source-tools-save"]'));
    await settle(20);
    expect(q('[data-testid="catalog-tray-hint-mcp::linear"]')!.textContent).toBe('1 of 2 tools');

    await click(buttonByText('Add (1)'));
    await settle(20);
    expect(bindingOf(lastBindings(onBindingsChange), 'linear')!.toolNames).toEqual(['search_issues']);
  });

  it('viewing the tools of a source ticked with "All tools" and applying them unchanged keeps all its tools', async () => {
    const { onBindingsChange } = await renderList();
    await openCatalog();
    await tick('mcp::linear');
    await click(buttonByText('View tools', card('mcp::linear')!));
    await settle(50);

    expect(q<HTMLInputElement>('input[type="radio"][value="all"]', drawer()!)!.checked).toBe(true);
    await click(q('[data-testid="source-tools-save"]'));
    await settle(20);
    expect(q('[data-testid="catalog-tray-hint-mcp::linear"]')!.textContent).toBe('All 2 tools, and the ones added later');

    await click(buttonByText('Add (1)'));
    await settle(20);
    expect(bindingOf(lastBindings(onBindingsChange), 'linear')!.toolNames).toEqual(['*']);
  });

  it('viewing the tools of a "Read-only" source and applying them unchanged keeps it "Read-only"', async () => {
    await renderList();
    await openCatalog();
    await tick('mcp::linear');
    await click(q('input[type="radio"][value="reads"]', q('[data-testid="catalog-tray-mcp::linear"]')!));
    await click(buttonByText('View tools', card('mcp::linear')!));
    await settle(50);

    expect(toolBox('search_issues')!.checked).toBe(true);
    expect(toolBox('delete_project')!.checked).toBe(false);
    await click(q('[data-testid="source-tools-save"]'));
    await settle(20);
    expect(q('[data-testid="catalog-tray-hint-mcp::linear"]')!.textContent).toBe('1 read-only tools');
  });

  it('"Pick…" on a source of "All tools" opens on its tools ticked one by one; applying them all adds them by name', async () => {
    const { onBindingsChange } = await renderList();
    await openCatalog();
    await tick('mcp::linear');
    await click(q('input[type="radio"][value="pick"]', q('[data-testid="catalog-tray-mcp::linear"]')!));
    await settle(50);

    expect(q<HTMLInputElement>('input[type="radio"][value="pick"]', drawer()!)!.checked).toBe(true);
    await click(q('[data-testid="source-tools-save"]'));
    await settle(20);
    expect(q('[data-testid="catalog-tray-hint-mcp::linear"]')!.textContent).toBe('2 of 2 tools');

    await click(buttonByText('Add (1)'));
    await settle(20);
    expect(bindingOf(lastBindings(onBindingsChange), 'linear')!.toolNames).toEqual(['search_issues', 'delete_project']);
  });

  it("an added source's tools are changed from its card at once", async () => {
    const { onBindingsChange } = await renderList();
    await openCatalog();
    await click(buttonByText('Edit tools', card('mcp::github')!));
    await settle(50);
    await click(q('input[type="radio"][value="all"]', drawer()!));
    await click(q('[data-testid="source-tools-save"]'));
    await settle(20);
    expect(bindingOf(lastBindings(onBindingsChange), 'github')!.toolNames).toEqual(['*']);
    // The catalog stays open for more.
    expect(catalog()).not.toBeNull();
  });
});
