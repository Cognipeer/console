// @vitest-environment jsdom
/**
 * What the MCP screens say about the guardrail that checks a server's calls (OWASP MCP06): a server
 * with no guardrail reads "No guardrail", one bound to a guardrail that no longer exists reads "Guardrail missing"
 * (its calls are not checked either), a binding saved before guardrails could be chosen reads "Monitor only". The
 * monitor lists the status per server; the detail view works it out from the binding and the guardrails it listed,
 * with the same rules. (createElement, not JSX.)
 */
import { createElement } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  installApiMock,
  installDomStubs,
  q,
  qa,
  settle,
  text,
  type Mounted,
} from '../helpers/iamCenterUi';
import { renderWithQuery } from '../helpers/renderWithQuery';
import { guardrailBindingLooksMissing, guardrailIndicatorOf } from '@/components/mcp/guardrailIndicator';
import McpGuardrailBadge from '@/components/mcp/McpGuardrailBadge';
import { DEFAULT_TOOL_GUARDRAIL_KEY } from '@/components/mcp/mcpGuardrailOptions';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/dashboard/mcp/monitor',
  useSearchParams: () => new URLSearchParams(),
}));

import McpMonitorPage from '@/app/dashboard/mcp/monitor/page';

let mounted: Mounted;

beforeAll(() => installDomStubs());
afterEach(async () => {
  await mounted?.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

describe('guardrailIndicatorOf', () => {
  it('reads each state of the monitor status', () => {
    expect(guardrailIndicatorOf({ bound: false, mode: 'off', resolved: false })).toBe('none');
    expect(guardrailIndicatorOf({ bound: true, mode: 'enforce', key: 'gone', resolved: false })).toBe('missing');
    expect(guardrailIndicatorOf({ bound: true, mode: 'monitor', key: 'legacy', resolved: true })).toBe('monitor');
    expect(guardrailIndicatorOf({ bound: true, mode: 'enforce', key: 'pii', resolved: true })).toBe('checked');
  });

  it('claims nothing for an answer that has no status (an older API)', () => {
    expect(guardrailIndicatorOf(undefined)).toBeUndefined();
    expect(guardrailIndicatorOf({} as never)).toBeUndefined();
  });
});

describe('guardrailBindingLooksMissing', () => {
  it('a key that is not in a list that loaded is missing', () => {
    expect(guardrailBindingLooksMissing({ key: 'gone', known: ['pii', 'jailbreak'] })).toBe(true);
    expect(guardrailBindingLooksMissing({ key: 'pii', known: ['pii', 'jailbreak'] })).toBe(false);
  });

  it('no key, the tenant default tool guardrail and an empty list (which may be a failed read) are not', () => {
    expect(guardrailBindingLooksMissing({ key: null, known: ['pii'] })).toBe(false);
    expect(guardrailBindingLooksMissing({ key: DEFAULT_TOOL_GUARDRAIL_KEY, known: ['pii'] })).toBe(false);
    expect(guardrailBindingLooksMissing({ key: 'gone', known: [] })).toBe(false);
  });
});

describe('guardrailBindingLooksMissing with the server\'s own answer', () => {
  const DEFAULT_RESULT_CHECK = 'mcp-result-check-default';

  it('a key the server resolved is never missing, listed or not (a tenant-wide guardrail is not in the project list)', () => {
    expect(guardrailBindingLooksMissing({ key: DEFAULT_RESULT_CHECK, known: ['pii'], resolved: true })).toBe(false);
    expect(guardrailBindingLooksMissing({ key: 'workspace-wide', known: ['pii'], resolved: true })).toBe(false);
  });

  it('a key the server could not resolve is missing, even for a default result check and with an empty list', () => {
    expect(guardrailBindingLooksMissing({ key: DEFAULT_RESULT_CHECK, known: ['pii'], resolved: false })).toBe(true);
    expect(guardrailBindingLooksMissing({ key: 'gone', known: [], resolved: false })).toBe(true);
  });

  it('without an answer the default result check cannot be judged from the project list, an ordinary key still can', () => {
    expect(guardrailBindingLooksMissing({ key: DEFAULT_RESULT_CHECK, known: ['pii'] })).toBe(false);
    expect(guardrailBindingLooksMissing({ key: DEFAULT_RESULT_CHECK, known: ['pii'], resolved: null })).toBe(false);
    expect(guardrailBindingLooksMissing({ key: 'gone', known: ['pii'], resolved: null })).toBe(true);
  });

  it('the default tool guardrail is created on first use: never missing, whatever the server answered', () => {
    expect(guardrailBindingLooksMissing({ key: DEFAULT_TOOL_GUARDRAIL_KEY, known: ['pii'], resolved: false })).toBe(false);
  });
});

describe('the guardrail badge', () => {
  const badge = async (status: Parameters<typeof McpGuardrailBadge>[0]['status'], locale = 'en') => {
    mounted = await renderWithQuery(createElement(McpGuardrailBadge, { status }), { locale });
    return q('[data-testid="guardrail-indicator"]');
  };

  it('"No guardrail" for a server that is not bound', async () => {
    const el = await badge({ bound: false, mode: 'off', resolved: false });
    expect(el?.getAttribute('data-indicator')).toBe('none');
    expect(el?.textContent).toBe('No guardrail');
  });

  it('"Guardrail missing" for a dangling binding', async () => {
    const el = await badge({ bound: true, mode: 'enforce', key: 'gone', resolved: false });
    expect(el?.getAttribute('data-indicator')).toBe('missing');
    expect(el?.textContent).toBe('Guardrail missing');
  });

  it('"Monitor only" names the guardrail', async () => {
    const el = await badge({ bound: true, mode: 'monitor', key: 'legacy', resolved: true });
    expect(el?.getAttribute('data-indicator')).toBe('monitor');
    expect(el?.textContent).toBe('legacy · Monitor only');
  });

  it('a checked server shows the guardrail key', async () => {
    const el = await badge({ bound: true, mode: 'enforce', key: 'pii', resolved: true });
    expect(el?.getAttribute('data-indicator')).toBe('checked');
    expect(el?.textContent).toBe('pii');
  });

  it('claims nothing without a status', async () => {
    mounted = await renderWithQuery(createElement(McpGuardrailBadge, { status: undefined }));
    expect(q('[data-testid="guardrail-indicator"]')).toBeNull();
  });

  it('speaks Turkish', async () => {
    const el = await badge({ bound: false, mode: 'off', resolved: false }, 'tr');
    expect(el?.textContent).toBe('Koruma yok');
  });
});

describe('the monitor page', () => {
  const entry = (id: string, guardrail: unknown) => ({
    server: { id, key: `key-${id}`, name: `Server ${id}`, exposure: { accessMode: 'token' } },
    aggregate: { totalRequests: 3, successCount: 3, errorCount: 0, avgLatencyMs: 10 },
    toolStats: [],
    ...(guardrail === undefined ? {} : { guardrail }),
    runtime: { kind: 'openapi', state: 'ready' },
  });

  async function openMonitor(servers: unknown[]) {
    installApiMock([['GET', '/api/mcp/monitor', () => ({ servers, recentLogs: [], recentAudit: [] })]]);
    mounted = await renderWithQuery(createElement(McpMonitorPage));
    await settle(150);
  }

  it('lists the guardrail status of every server in its own column', async () => {
    await openMonitor([
      entry('a', { bound: false, mode: 'off', resolved: false }),
      entry('b', { bound: true, mode: 'enforce', key: 'gone', resolved: false }),
      entry('c', { bound: true, mode: 'enforce', key: 'pii', resolved: true }),
    ]);
    expect(text()).toContain('Guardrail');
    const states = qa('[data-testid="guardrail-indicator"]').map((el) => el.getAttribute('data-indicator'));
    expect(states).toEqual(['none', 'missing', 'checked']);
  });

  it('a server answered by an older API has no badge instead of a wrong one', async () => {
    await openMonitor([entry('a', undefined)]);
    expect(qa('[data-testid="guardrail-indicator"]')).toHaveLength(0);
  });
});
