// @vitest-environment jsdom
/**
 * The default result check on the MCP screens (the UI side of the new-server default): a server
 * created without a guardrail is bound to a tenant-wide check that only observes (`mcp-result-check-default`, binding
 * mode `monitor`). The server page says so instead of showing a "monitor only" binding with a mode of its own (and
 * its "Use the guardrail's mode" reset), the monitor lists it as "Default result check (only observes)", and the
 * create form tells the person what a server starts with when no guardrail is picked. A binding that merely looks
 * like it (another key, a deleted guardrail, enforce mode) keeps its old reading. English and Turkish.
 * (createElement, not JSX.)
 */
import { createElement } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  buttonByText,
  click,
  installApiMock,
  installDomStubs,
  q,
  qa,
  settle,
  text,
  type Mounted,
} from '../helpers/iamCenterUi';
import { renderWithQuery } from '../helpers/renderWithQuery';
import { guardrailIndicatorOf } from '@/components/mcp/guardrailIndicator';
import McpGuardrailBadge from '@/components/mcp/McpGuardrailBadge';
import {
  DEFAULT_RESULT_CHECK_GUARDRAIL_KEY,
  DEFAULT_RESULT_CHECK_SOURCES,
  isDefaultResultCheckBinding,
} from '@/components/mcp/mcpGuardrailOptions';
import { messages } from '@/lib/i18n/messages';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/dashboard/mcp/srv-1',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => createElement('a', { href, ...rest }, children),
}));

import McpDetailView from '@/components/mcp/McpDetailView';
import McpMonitorPage from '@/app/dashboard/mcp/monitor/page';
import CreateMcpModal from '@/components/mcp/CreateMcpModal';

let mounted: Mounted;

beforeAll(() => installDomStubs());
afterEach(async () => {
  await mounted?.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const EN = 'Default result check (only observes)';
const TR = 'Varsayılan sonuç denetimi (yalnızca izler)';
const EN_HINT = 'New servers start with a check that records hidden instructions and credentials in results. It never blocks. Choose another guardrail, or turn it off, here.';
const EN_NOTE = 'New servers are checked for hidden instructions in results (monitor only).';
const TR_NOTE = 'Yeni sunucuların sonuçları gizli yönergeler için izlenir (yalnızca izleme).';
const DEFAULT_BINDING = { mode: 'monitor', guardrailKey: DEFAULT_RESULT_CHECK_GUARDRAIL_KEY };

describe('the binding a new server starts with', () => {
  it('is the default result check in monitor mode, and nothing else', () => {
    expect(isDefaultResultCheckBinding(DEFAULT_BINDING)).toBe(true);
    expect(isDefaultResultCheckBinding({ mode: 'enforce', guardrailKey: DEFAULT_RESULT_CHECK_GUARDRAIL_KEY })).toBe(false);
    expect(isDefaultResultCheckBinding({ mode: 'monitor', guardrailKey: 'pii' })).toBe(false);
    expect(isDefaultResultCheckBinding({ mode: 'monitor' })).toBe(false);
    expect(isDefaultResultCheckBinding({ mode: 'off' })).toBe(false);
    expect(isDefaultResultCheckBinding(undefined)).toBe(false);
    expect(isDefaultResultCheckBinding(null)).toBe(false);
  });

  it('the monitor reads it as its own state, only while its guardrail exists and only in monitor mode', () => {
    expect(guardrailIndicatorOf({ bound: true, mode: 'monitor', key: DEFAULT_RESULT_CHECK_GUARDRAIL_KEY, resolved: true })).toBe('default');
    expect(guardrailIndicatorOf({ bound: true, mode: 'monitor', key: DEFAULT_RESULT_CHECK_GUARDRAIL_KEY, resolved: false })).toBe('missing');
    expect(guardrailIndicatorOf({ bound: true, mode: 'enforce', key: DEFAULT_RESULT_CHECK_GUARDRAIL_KEY, resolved: true })).toBe('checked');
    expect(guardrailIndicatorOf({ bound: true, mode: 'monitor', key: 'legacy', resolved: true })).toBe('monitor');
  });

  it('only a server from outside Console starts with it: not a composite one, not an internal service', () => {
    expect(DEFAULT_RESULT_CHECK_SOURCES).not.toContain('composite');
    expect(DEFAULT_RESULT_CHECK_SOURCES).not.toContain('internal');
    expect(DEFAULT_RESULT_CHECK_SOURCES).toEqual(['remote', 'stdio', 'openapi']);
  });

  it('has its texts in both languages, as the notes of the audit work word them', () => {
    expect(messages.en.mcpSecurity.guardrail.defaultCheck).toBe(EN);
    expect(messages.tr.mcpSecurity.guardrail.defaultCheck).toBe(TR);
    expect(messages.en.mcpSecurity.guardrail.defaultCheckHint).toBe(EN_HINT);
    expect(messages.tr.mcpSecurity.guardrail.defaultCheckHint).toBe('Yeni sunucular, sonuçlardaki gizli yönergeleri ve kimlik bilgilerini kaydeden bir denetimle başlar. Hiçbir şeyi engellemez. Başka bir guardrail seçin veya buradan kapatın.');
    expect(messages.en.mcpSecurity.guardrail.defaultCheckNote).toBe(EN_NOTE);
    expect(messages.tr.mcpSecurity.guardrail.defaultCheckNote).toBe(TR_NOTE);
  });
});

describe('the guardrail badge and the monitor', () => {
  const status = { bound: true, mode: 'monitor' as const, key: DEFAULT_RESULT_CHECK_GUARDRAIL_KEY, resolved: true };

  it('the badge says "Default result check (only observes)", not the key and "Monitor only"', async () => {
    mounted = await renderWithQuery(createElement(McpGuardrailBadge, { status }));
    const el = q('[data-testid="guardrail-indicator"]');
    expect(el?.getAttribute('data-indicator')).toBe('default');
    expect(el?.textContent).toBe(EN);
  });

  it('speaks Turkish', async () => {
    mounted = await renderWithQuery(createElement(McpGuardrailBadge, { status }), { locale: 'tr' });
    expect(q('[data-testid="guardrail-indicator"]')?.textContent).toBe(TR);
  });

  it('the monitor lists a server with the default check in its Guardrail column', async () => {
    const entry = (id: string, guardrail: unknown) => ({
      server: { id, key: `key-${id}`, name: `Server ${id}`, exposure: { accessMode: 'token' } },
      aggregate: { totalRequests: 1, successCount: 1, errorCount: 0, avgLatencyMs: 5 },
      toolStats: [],
      guardrail,
      runtime: { kind: 'remote', state: 'ready' },
    });
    installApiMock([['GET', '/api/mcp/monitor', () => ({
      servers: [entry('a', status), entry('b', { bound: true, mode: 'monitor', key: 'legacy', resolved: true })],
      recentLogs: [],
      recentAudit: [],
    })]]);
    mounted = await renderWithQuery(createElement(McpMonitorPage));
    await settle(150);
    expect(qa('[data-testid="guardrail-indicator"]').map((el) => el.getAttribute('data-indicator'))).toEqual(['default', 'monitor']);
  });
});

describe('the server page', () => {
  const SERVER = {
    id: 'srv-1',
    tenantId: 'tenant-1',
    key: 'crm-tools',
    name: 'CRM tools',
    status: 'active',
    sourceType: 'remote',
    tools: [],
    disabledTools: [],
    hintsTrusted: false,
    metadata: {},
    rateLimitCounting: 'cluster',
    upstreamAuth: { type: 'none' },
    endpointSlug: 'crm-tools-slug',
    exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'token' },
  };
  const DEFAULT_GUARDRAIL = { key: DEFAULT_RESULT_CHECK_GUARDRAIL_KEY, name: 'MCP result check', mode: 'monitor', hooks: { bindings: { 'tool.post': { enabled: true } } } };
  const PII = { key: 'pii', name: 'PII', mode: 'enforce', hooks: { bindings: { 'tool.pre': { enabled: true } } } };

  async function open(guardrail: unknown, guardrails: unknown[], tab?: string, locale = 'en', guardrailStatus?: unknown) {
    installApiMock([
      ['GET', '/api/mcp/srv-1', () => ({ server: { ...SERVER, guardrail }, canTrustServerHints: true, guardrailStatus })],
      ['GET', '/api/guardrails', () => ({ guardrails })],
      ['GET', '/api/mcp/audit', () => ({ logs: [] })],
      ['GET', '/api/auth/session', () => ({ userId: 'u1', role: 'member', servicePermissions: {}, effectivePermissions: { mcp: 'admin' } })],
    ]);
    mounted = await renderWithQuery(createElement(McpDetailView, { serverId: 'srv-1' }), { locale });
    await settle(150);
    if (tab) {
      await click(qa('[role="tab"]').find((el) => new RegExp(`^${tab}`).test(el.textContent?.trim() ?? '')));
      await settle(100);
    }
  }

  it('the Overview shows the default result check as such, with its hint', async () => {
    await open(DEFAULT_BINDING, [DEFAULT_GUARDRAIL, PII]);
    expect(q('[data-testid="mcp-guardrail-default"]')?.textContent).toBe(EN);
    expect(text()).not.toContain('monitor only');
    expect(q('[data-testid="mcp-guardrail-none"]')).toBeNull();
  });

  it('the Security tab explains it, with no "monitor only" reset for it', async () => {
    await open(DEFAULT_BINDING, [DEFAULT_GUARDRAIL, PII], 'Security');
    const note = q('[data-testid="mcp-default-result-check-note"]');
    expect(note?.textContent).toContain(EN);
    expect(note?.textContent).toContain(EN_HINT);
    expect(buttonByText('Use the guardrail’s mode')).toBeUndefined();
    expect(text()).not.toContain('Monitor only: this server was saved with a mode of its own');
  });

  it('speaks Turkish', async () => {
    await open(DEFAULT_BINDING, [DEFAULT_GUARDRAIL, PII], 'Security', 'tr');
    expect(q('[data-testid="mcp-default-result-check-note"]')?.textContent).toContain(TR);
  });

  it('a binding in monitor mode of another guardrail keeps the old reading and its reset', async () => {
    await open({ mode: 'monitor', guardrailKey: 'pii' }, [DEFAULT_GUARDRAIL, PII], 'Security');
    expect(q('[data-testid="mcp-default-result-check-note"]')).toBeNull();
    expect(text()).toContain('Monitor only: this server was saved with a mode of its own');
    expect(buttonByText('Use the guardrail’s mode')).toBeTruthy();
  });

  it('the default check bound in enforce mode (someone chose it) is an ordinary binding', async () => {
    await open({ mode: 'enforce', guardrailKey: DEFAULT_RESULT_CHECK_GUARDRAIL_KEY }, [DEFAULT_GUARDRAIL, PII], 'Security');
    expect(q('[data-testid="mcp-default-result-check-note"]')).toBeNull();
    expect(q('[data-testid="mcp-guardrail-default"]')).toBeNull();
  });

  it('a guardrail the project list cannot hold shows its plain label on the Overview tile, never the raw key', async () => {
    // Chosen in enforce mode (an ordinary binding), tenant-wide, so not in the project's list.
    await open({ mode: 'enforce', guardrailKey: DEFAULT_RESULT_CHECK_GUARDRAIL_KEY }, [PII], undefined, 'en', { bound: true, mode: 'enforce', key: DEFAULT_RESULT_CHECK_GUARDRAIL_KEY, resolved: true });
    expect(text()).toContain('guardrail: Default result check');
    expect(text()).not.toContain(`guardrail: ${DEFAULT_RESULT_CHECK_GUARDRAIL_KEY}`);
    expect(text()).not.toContain('Guardrail missing');
    await mounted.unmount();
    // A binding with no key runs the tenant's default tool guardrail, created on first use.
    await open({ mode: 'enforce' }, [PII]);
    expect(text()).toContain('guardrail: Default tool guardrail');
    expect(text()).not.toContain('guardrail: tool-safety-default');
  });

  it('when its guardrail was deleted (the server says it does not resolve) the page says "Guardrail missing" and does not call it a default check', async () => {
    await open(DEFAULT_BINDING, [PII], undefined, 'en', { bound: true, mode: 'monitor', key: DEFAULT_RESULT_CHECK_GUARDRAIL_KEY, resolved: false });
    expect(text()).toContain('Guardrail missing');
    expect(q('[data-testid="mcp-guardrail-default"]')).toBeNull();
  });

  // The picker reads the project's own guardrails; the default result check is tenant-wide, so it is not in that list
  // even though it exists. The server's answer (`guardrailStatus`) says it resolves.
  const RESOLVED = { bound: true, mode: 'monitor', key: DEFAULT_RESULT_CHECK_GUARDRAIL_KEY, resolved: true };

  it('a default check that exists tenant-wide (not in the project list) is shown as the default check, not as missing', async () => {
    await open(DEFAULT_BINDING, [PII], undefined, 'en', RESOLVED);
    expect(q('[data-testid="mcp-guardrail-default"]')?.textContent).toBe(EN);
    expect(text()).not.toContain('Guardrail missing');
    expect(text()).not.toContain(`guardrail: ${DEFAULT_RESULT_CHECK_GUARDRAIL_KEY}`);
  });

  it('the Security tab picker reads "Default result check" for it, with its note, and never "not found"', async () => {
    await open(DEFAULT_BINDING, [PII], 'Security', 'en', RESOLVED);
    expect(q<HTMLInputElement>('input[aria-label="Guardrail"]')?.value).toBe('Default result check');
    expect(text()).not.toContain('not found');
    expect(q('[data-testid="mcp-default-result-check-note"]')?.textContent).toContain(EN);
  });

  it('an answer without a guardrail status (an older API) does not call the tenant-wide default check missing either', async () => {
    await open(DEFAULT_BINDING, [PII], 'Security');
    expect(q<HTMLInputElement>('input[aria-label="Guardrail"]')?.value).toBe('Default result check');
    expect(text()).not.toContain('Guardrail missing');
    expect(q('[data-testid="mcp-default-result-check-note"]')).not.toBeNull();
  });

  it('an answer given for another key (the binding was changed on the page since) does not decide for the new key', async () => {
    await open({ mode: 'enforce', guardrailKey: 'pii' }, [PII], 'Security', 'en', { ...RESOLVED, resolved: false });
    expect(text()).not.toContain('Guardrail missing');
    expect(q<HTMLInputElement>('input[aria-label="Guardrail"]')?.value).toBe('PII · enforce');
  });

  it('a default check the server could not resolve is the one that reads "not found" and "Guardrail missing"', async () => {
    await open(DEFAULT_BINDING, [PII], 'Security', 'en', { ...RESOLVED, resolved: false });
    expect(q<HTMLInputElement>('input[aria-label="Guardrail"]')?.value).toBe(`${DEFAULT_RESULT_CHECK_GUARDRAIL_KEY} · not found`);
    expect(q('[data-testid="mcp-default-result-check-note"]')).toBeNull();
  });

  it('a server with no binding still reads "No guardrail"', async () => {
    await open({ mode: 'off' }, [DEFAULT_GUARDRAIL, PII]);
    expect(q('[data-testid="mcp-guardrail-none"]')?.textContent).toBe('No guardrail');
    expect(q('[data-testid="mcp-guardrail-default"]')).toBeNull();
  });
});

describe('the create form', () => {
  const session = () => ({ userId: 'u1', role: 'member', servicePermissions: {}, effectivePermissions: { mcp: 'admin' } });

  async function openCreate(locale = 'en') {
    installApiMock([
      ['GET', '/api/auth/session', session],
      ['GET', '/api/mcp/capabilities', () => ({
        stdioSubprocess: { enabled: true, npx: true, uvx: true },
        stdioSandbox: { available: false, enterpriseBuild: true, seamAvailable: true, licenseEnterprise: false },
        internalProviders: [{ id: 'knowledge-base', label: 'Knowledge base', description: 'RAG modules', configFields: [] }],
      })],
      ['GET', '/api/guardrails', () => ({ guardrails: [{ key: 'pii', name: 'PII', mode: 'enforce', hooks: { bindings: { 'tool.pre': { enabled: true } } } }] })],
    ]);
    mounted = await renderWithQuery(createElement(CreateMcpModal, { opened: true, onClose: vi.fn(), onCreated: vi.fn() }), { locale });
    await settle(150);
  }

  const pick = async (label: string) => {
    await click(qa('button').find((el) => el.textContent?.trim() === label));
    await settle(50);
  };
  const note = () => q('[data-testid="create-default-result-check-note"]');

  it('says what a server starts with when no guardrail is picked (an OpenAPI server first)', async () => {
    await openCreate();
    expect(note()?.textContent).toBe(EN_NOTE);
  });

  it('the summary names it as the guardrail of the server, until a guardrail is picked', async () => {
    await openCreate();
    expect(text()).toContain(EN);
    const select = q<HTMLInputElement>('input[placeholder="No guardrail"]');
    await click(select);
    await settle(50);
    await click(qa('[role="option"]').find((el) => el.textContent?.includes('PII')));
    await settle(50);
    expect(text()).not.toContain(EN);
  });

  it('says it for a remote and a package server, and for every source the service gives it to', async () => {
    await openCreate();
    for (const [source, label] of [['remote', 'Remote MCP URL'], ['stdio', 'npx / uvx package'], ['openapi', 'OpenAPI spec']] as const) {
      expect(DEFAULT_RESULT_CHECK_SOURCES).toContain(source);
      await pick(label);
      expect(note()?.textContent, source).toBe(EN_NOTE);
    }
  });

  it('says nothing for a composite server or an internal service, which the service does not give it to', async () => {
    await openCreate();
    await pick('Composite (other servers)');
    expect(note()).toBeNull();
    await pick('Internal service');
    expect(note()).toBeNull();
  });

  it('says nothing once a guardrail is picked', async () => {
    await openCreate();
    const select = q<HTMLInputElement>('input[placeholder="No guardrail"]');
    await click(select);
    await settle(50);
    await click(qa('[role="option"]').find((el) => el.textContent?.includes('PII')));
    await settle(50);
    expect(note()).toBeNull();
  });

  it('speaks Turkish', async () => {
    await openCreate('tr');
    expect(note()?.textContent).toBe(TR_NOTE);
  });
});
