// @vitest-environment jsdom
/**
 * What the MCP audit screens show of the request a row was written in (the UI side of the audit
 * rows): the request id, the permission level the route asked (`gate`) and the connection's own address
 * (`peerAddress`, with the sentence that says the forwarded address above it can be chosen by the caller). A row that
 * has none of them (written outside a request, or before they existed) shows a dash and no connection line, and the
 * "Changes" column of a row without a field diff no longer lists these keys as its changes. Both screens that list
 * audit rows (the server's Audit tab and the monitor's audit trail), in English and Turkish. (createElement, not JSX.)
 */
import { createElement } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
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
import { auditMetadataWithoutTrace, McpAuditRequestCell, readAuditTrace } from '@/components/mcp/McpAuditTrace';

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

let mounted: Mounted;

beforeAll(() => installDomStubs());
afterEach(async () => {
  await mounted?.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const EN_HINT = 'The address the connection came from. The forwarded address above can be set by the caller.';
const TR_HINT = 'Bağlantının geldiği adres. Yukarıdaki iletilen adres istemci tarafından belirlenebilir.';

const WITH_TRACE = {
  _id: 'a1',
  serverKey: 'crm-tools',
  action: 'update',
  performedBy: 'user-1',
  ipAddress: '203.0.113.7',
  changes: { name: { from: 'Old', to: 'New' } },
  metadata: { requestId: 'req-7f3a9c', gate: 'mcp.write', peerAddress: '10.1.2.3', actorType: 'user' },
  createdAt: '2026-12-10T08:00:00.000Z',
};
const SECRET_ROW = {
  _id: 'a2',
  serverKey: 'crm-tools',
  action: 'header_secret_set',
  performedBy: 'user-2',
  ipAddress: '198.51.100.4',
  metadata: { requestId: 'req-secret-1', gate: 'mcp.admin', peerAddress: '198.51.100.4', actorType: 'user' },
  createdAt: '2026-12-10T08:05:00.000Z',
};
const OLD_ROW = {
  _id: 'a3',
  serverKey: 'crm-tools',
  action: 'create',
  performedBy: 'user-3',
  ipAddress: '192.0.2.9',
  changes: { name: { to: 'CRM tools' } },
  createdAt: '2026-12-01T08:00:00.000Z',
};
const BACKGROUND_ROW = {
  _id: 'a4',
  serverKey: 'crm-tools',
  action: 'refresh',
  performedBy: 'system',
  metadata: { apiTokenId: 'tok-1' },
  createdAt: '2026-12-09T08:00:00.000Z',
};

describe('readAuditTrace and auditMetadataWithoutTrace', () => {
  it('reads the three facts field by field and ignores an odd value', () => {
    expect(readAuditTrace({ requestId: 'r1', gate: 'mcp.admin', peerAddress: '10.0.0.1' }))
      .toEqual({ requestId: 'r1', gate: 'mcp.admin', peerAddress: '10.0.0.1' });
    expect(readAuditTrace({ requestId: 7, gate: '', peerAddress: '   ' })).toEqual({});
    expect(readAuditTrace(undefined)).toEqual({});
    expect(readAuditTrace([])).toEqual({});
    expect(readAuditTrace('requestId')).toEqual({});
  });

  it('takes the trace keys out and keeps every other fact', () => {
    expect(auditMetadataWithoutTrace({ requestId: 'r1', gate: 'mcp.write', peerAddress: 'p', apiTokenId: 't', actorType: 'user' }))
      .toEqual({ apiTokenId: 't', actorType: 'user' });
    expect(auditMetadataWithoutTrace(undefined)).toEqual({});
  });
});

describe('the Audit tab of a server', () => {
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

  async function openAudit(logs: unknown[], locale = 'en') {
    installApiMock([
      ['GET', '/api/mcp/srv-1', () => ({ server: SERVER, canTrustServerHints: true })],
      ['GET', '/api/guardrails', () => ({ guardrails: [] })],
      ['GET', '/api/mcp/audit', () => ({ logs })],
      ['GET', '/api/auth/session', () => ({ userId: 'u1', role: 'member', servicePermissions: {}, effectivePermissions: { mcp: 'admin' } })],
    ]);
    mounted = await renderWithQuery(createElement(McpDetailView, { serverId: 'srv-1' }), { locale });
    await settle(150);
    const tabButton = qa('[role="tab"]').find((el) => /^Audit/.test(el.textContent?.trim() ?? ''));
    await click(tabButton);
    await settle(150);
  }

  const rowOf = (id: string) => {
    const cell = qa('[data-testid="mcp-audit-request-id"]').find((el) => el.textContent === id);
    return cell?.closest('tr') ?? null;
  };

  it('shows the request id, the permission level asked and the connection address of a row that has them', async () => {
    await openAudit([WITH_TRACE]);
    expect(q('[data-testid="mcp-audit-request-id"]')?.textContent).toBe('req-7f3a9c');
    expect(q('[data-testid="mcp-audit-gate"]')?.textContent).toBe('mcp.write');
    expect(q('[data-testid="mcp-audit-peer-address"]')?.textContent).toBe('10.1.2.3');
    // The forwarded address stays where it was.
    expect(text()).toContain('203.0.113.7');
    expect(text()).toContain('Request ID');
    expect(text()).toContain('Permission level asked');
    expect(text()).toContain('Connection address');
  });

  it('the request column has a header of its own, in the person\'s language', async () => {
    await openAudit([WITH_TRACE]);
    expect(qa('th').map((th) => th.textContent?.trim())).toContain('Request');
  });

  it('says on the connection address that the forwarded one can be chosen by the caller (a focusable button, not hover only)', async () => {
    await openAudit([WITH_TRACE]);
    const info = q('[data-testid="mcp-audit-peer"] button');
    expect(info?.getAttribute('aria-label')).toBe(EN_HINT);
  });

  it('the connector secret rows show the admin level', async () => {
    await openAudit([SECRET_ROW]);
    expect(q('[data-testid="mcp-audit-gate"]')?.textContent).toBe('mcp.admin');
    expect(q('[data-testid="mcp-audit-request-id"]')?.textContent).toBe('req-secret-1');
  });

  it('a row without them shows a dash for the request and no connection line', async () => {
    await openAudit([OLD_ROW]);
    expect(q('[data-testid="mcp-audit-request-id"]')).toBeNull();
    expect(q('[data-testid="mcp-audit-gate"]')).toBeNull();
    expect(q('[data-testid="mcp-audit-peer"]')).toBeNull();
    expect(text()).not.toContain('Connection address');
    expect(text()).toContain('192.0.2.9');
  });

  it('each row shows its own request, not its neighbour\'s', async () => {
    await openAudit([WITH_TRACE, OLD_ROW, SECRET_ROW]);
    expect(qa('[data-testid="mcp-audit-request-id"]').map((el) => el.textContent)).toEqual(['req-7f3a9c', 'req-secret-1']);
    expect(rowOf('req-7f3a9c')?.textContent).toContain('203.0.113.7');
    expect(rowOf('req-7f3a9c')?.textContent).not.toContain('198.51.100.4');
    expect(rowOf('req-secret-1')?.textContent).toContain('198.51.100.4');
    expect(rowOf('req-secret-1')?.textContent).not.toContain('203.0.113.7');
  });

  it('a row that has only some of the three shows what it has and nothing for the rest', async () => {
    await openAudit([
      { ...SECRET_ROW, _id: 'only-id', metadata: { requestId: 'req-only-id' } },
      { ...SECRET_ROW, _id: 'only-peer', metadata: { peerAddress: '10.8.8.8' } },
    ]);
    expect(qa('[data-testid="mcp-audit-request-id"]').map((el) => el.textContent)).toEqual(['req-only-id']);
    expect(qa('[data-testid="mcp-audit-gate"]')).toHaveLength(0);
    expect(qa('[data-testid="mcp-audit-peer-address"]').map((el) => el.textContent)).toEqual(['10.8.8.8']);
  });

  it('the Changes column of a row without a field diff does not list the trace keys as its changes', async () => {
    await openAudit([SECRET_ROW]);
    const row = rowOf('req-secret-1');
    expect(row?.textContent).toContain('actorType');
    expect(row?.textContent).not.toMatch(/requestId|peerAddress/);
  });

  it('a row whose only metadata is the trace shows a dash in the Changes column', async () => {
    await openAudit([{ ...SECRET_ROW, metadata: { requestId: 'req-only', gate: 'mcp.write', peerAddress: '10.9.9.9' } }]);
    const row = rowOf('req-only');
    const cells = [...(row?.querySelectorAll('td') ?? [])].map((td) => td.textContent?.trim());
    expect(cells[cells.length - 1]).toBe('—');
  });

  it('a row of a background job keeps what it recorded and claims no request', async () => {
    await openAudit([BACKGROUND_ROW]);
    expect(q('[data-testid="mcp-audit-request-id"]')).toBeNull();
    expect(text()).toContain('apiTokenId');
  });

  it('speaks Turkish', async () => {
    await openAudit([WITH_TRACE], 'tr');
    expect(qa('th').map((th) => th.textContent?.trim())).toContain('İstek');
    expect(text()).toContain('İstek kimliği');
    expect(text()).toContain('İstenen yetki düzeyi');
    expect(text()).toContain('Bağlantı adresi');
    expect(q('[data-testid="mcp-audit-peer"] button')?.getAttribute('aria-label')).toBe(TR_HINT);
  });
});

describe('the audit trail of the monitor', () => {
  async function openMonitor(recentAudit: unknown[], locale = 'en') {
    installApiMock([['GET', '/api/mcp/monitor', () => ({ servers: [], recentLogs: [], recentAudit })]]);
    mounted = await renderWithQuery(createElement(McpMonitorPage), { locale });
    await settle(150);
    const toggle = qa<HTMLInputElement>('input[type="radio"]').find((el) => el.value === 'audit');
    await click(toggle);
    await settle(100);
  }

  it('shows the request id, the permission level and the connection address', async () => {
    await openMonitor([WITH_TRACE, SECRET_ROW]);
    expect(qa('[data-testid="mcp-audit-request-id"]').map((el) => el.textContent)).toEqual(['req-7f3a9c', 'req-secret-1']);
    expect(qa('[data-testid="mcp-audit-gate"]').map((el) => el.textContent)).toEqual(['mcp.write', 'mcp.admin']);
    expect(qa('[data-testid="mcp-audit-peer-address"]').map((el) => el.textContent)).toEqual(['10.1.2.3', '198.51.100.4']);
    expect(q('[data-testid="mcp-audit-peer"] button')?.getAttribute('aria-label')).toBe(EN_HINT);
    expect(qa('th').map((th) => th.textContent?.trim())).toContain('Request');
  });

  it('a row that has none shows no connection line', async () => {
    await openMonitor([OLD_ROW]);
    expect(q('[data-testid="mcp-audit-peer"]')).toBeNull();
    expect(q('[data-testid="mcp-audit-request-id"]')).toBeNull();
    expect(text()).toContain('192.0.2.9');
  });

  it('speaks Turkish', async () => {
    await openMonitor([WITH_TRACE], 'tr');
    expect(text()).toContain('İstek');
    expect(q('[data-testid="mcp-audit-peer"] button')?.getAttribute('aria-label')).toBe(TR_HINT);
  });
});

describe('the request cell layout', () => {
  const cell = async (metadata: unknown) => {
    mounted = await renderWithQuery(createElement(McpAuditRequestCell, { metadata }));
    return q('[data-testid="mcp-audit-request"]') as HTMLElement;
  };

  it('keeps room for a whole request id and the permission badge: a minimum width and some padding, the id never broken', async () => {
    const el = await cell(WITH_TRACE.metadata);
    expect(el.style.minWidth).toBe('250px');
    expect(el.style.padding).toBe('6px 0px');
    const id = q('[data-testid="mcp-audit-request-id"]') as HTMLElement;
    expect(id.style.whiteSpace).toBe('nowrap');
    // The badge is a block of its own that never shrinks into an ellipsis.
    expect((q('[data-testid="mcp-audit-gate"]') as HTMLElement).style.flexShrink).toBe('0');
  });

  it('puts the label above the id, so the id has the whole width', async () => {
    const el = await cell({ requestId: '70771505-8ecc-4b28-8b75-ab3421591769' });
    const id = q('[data-testid="mcp-audit-request-id"]') as HTMLElement;
    expect(el.contains(id)).toBe(true);
    expect(id.parentElement?.firstElementChild?.textContent).toBe('Request ID');
    expect(id.parentElement?.lastElementChild).toBe(id);
  });
});
