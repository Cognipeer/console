// @vitest-environment jsdom
/**
 * Two small notices of the OWASP MCP hardening:
 *  - B-8: the policy editor's action picker labels an action no runtime check asks about yet ("Not checked at run
 *    time yet"), from the `enforced` flag of the IAM catalog; a deny rule on such an action would never block anything;
 *  - B-4: the token form says that, on an MCP server where each person connects their own account, a call made with the
 *    token uses the account of the token's owner, and what to do about it (limit it to servers, or act for users).
 * (createElement, not JSX.)
 */
import { createElement } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  installApiMock,
  installDomStubs,
  mount,
  q,
  qa,
  settle,
  text,
  type Mounted,
} from '../helpers/iamCenterUi';
import { renderWithQuery } from '../helpers/renderWithQuery';
import { normalizeCatalog, type IamCatalog } from '@/components/iam/api';
import { indexCatalog } from '@/components/iam/catalogModel';
import type { IamLabels } from '@/components/iam/useIamLabels';
import ActionMatrix from '@/components/iam/policies/ActionMatrix';
import CreateTokenModal from '@/components/settings/CreateTokenModal';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/dashboard/iam',
  useSearchParams: () => new URLSearchParams(),
}));

let mounted: Mounted;
beforeAll(() => installDomStubs());
afterEach(async () => {
  await mounted?.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const action = (over: Record<string, unknown>) => ({ labelKey: 'x', labelParams: {}, level: 'read', ...over });

describe('the `enforced` flag of the catalog', () => {
  const catalog = normalizeCatalog({
    services: [{ id: 'mcp', labelKey: 'x', adminService: false }],
    actions: [
      action({ id: 'Read', kind: 'group', enforced: true }),
      action({ id: 'mcp.read', kind: 'service', service: 'mcp', enforced: true }),
      action({ id: 'mcp-server.call', kind: 'resource', service: 'mcp', resourceType: 'mcp-server', verb: 'call', enforced: false }),
      action({ id: 'mcp-server.admin', kind: 'resource', service: 'mcp', resourceType: 'mcp-server', verb: 'admin', enforced: true }),
      // an answer that has no flag counts as enforced: nothing is labelled on a guess
      action({ id: 'tool.execute', kind: 'resource', service: 'tools', resourceType: 'tool', verb: 'execute' }),
    ],
    resourceTypes: [],
  });

  it('is read as sent, and a missing flag counts as enforced', () => {
    const byId = Object.fromEntries(catalog.actions.map((a) => [a.id, a.enforced]));
    expect(byId).toEqual({ Read: true, 'mcp.read': true, 'mcp-server.call': false, 'mcp-server.admin': true, 'tool.execute': true });
  });
});

describe('the action picker', () => {
  const catalog: IamCatalog = normalizeCatalog({
    services: [{ id: 'mcp', labelKey: 'x', adminService: false, label: 'MCP', category: 'build' }],
    actions: [
      action({ id: 'Read', kind: 'group', enforced: true }),
      action({ id: 'mcp.read', kind: 'service', service: 'mcp', enforced: true }),
      action({ id: 'mcp-server.call', kind: 'resource', service: 'mcp', resourceType: 'mcp-server', verb: 'call', enforced: false }),
      action({ id: 'mcp-server.admin', kind: 'resource', service: 'mcp', resourceType: 'mcp-server', verb: 'admin', enforced: true }),
    ],
    resourceTypes: [],
  });
  const index = indexCatalog(catalog);
  const labels = {
    level: (level: string) => level,
    service: (id: string) => id,
    action: (id: string) => id,
    resourceType: (type: string) => type,
  } as unknown as IamLabels;

  const render = async (locale = 'en') => {
    mounted = await mount(createElement(ActionMatrix, { catalog, index, labels, onChange: () => undefined, value: [] }), locale);
    await settle(30);
  };

  it('labels an action no runtime check asks about, and only that one', async () => {
    await render();
    const badges = qa('[data-testid="action-not-enforced"]');
    expect(badges.map((badge) => badge.textContent)).toEqual(['Not checked at run time yet']);
    expect(badges[0].closest('label')?.textContent).toContain('mcp-server.call');
    expect(qa('label').find((label) => label.textContent?.includes('mcp-server.admin'))?.querySelector('[data-testid="action-not-enforced"]')).toBeNull();
  });

  it('shows the label in a readable size and an outlined, dark-text style (not the faint light grey it had)', async () => {
    await render();
    const badge = q('[data-testid="action-not-enforced"]');
    expect(badge?.getAttribute('data-size')).toBe('sm');
    expect(badge?.getAttribute('data-variant')).toBe('outline');
  });

  it('speaks Turkish', async () => {
    await render('tr');
    expect(q('[data-testid="action-not-enforced"]')?.textContent).toBe('Henüz çalışma anında denetlenmiyor');
  });
});

describe('the token form', () => {
  const POLICY = { maxLifetimeDays: null, requireExpiry: false, expiryRequired: false, maxIpRanges: 10, clientIp: null, trustsForwardedHeaders: false };

  const open = async (locale = 'en') => {
    installApiMock([
      ['GET', '/api/tokens/policy', () => POLICY],
      ['GET', '/api/mcp', () => ({ servers: [{ id: 'srv-1', name: 'CRM tools' }] })],
    ]);
    mounted = await renderWithQuery(createElement(CreateTokenModal, { opened: true, onClose: vi.fn(), onSuccess: vi.fn() }), { locale });
    await settle(80);
  };

  it('says that a call on a per-user MCP server uses the owner\'s account, and what to do about it', async () => {
    await open();
    const notice = q('[data-testid="token-owner-account-notice"]');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain("a call made with this token uses the account of the token's owner");
    expect(notice?.textContent).toContain('Limit the token to the servers it needs');
    // It sits in the MCP section, with the server picker.
    expect(text()).toContain('MCP servers');
  });

  it('speaks Turkish', async () => {
    await open('tr');
    expect(q('[data-testid="token-owner-account-notice"]')?.textContent).toContain('token sahibinin hesabını kullanır');
  });
});
