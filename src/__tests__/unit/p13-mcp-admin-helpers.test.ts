// @vitest-environment jsdom
/**
 * What the MCP and Tools screens use to know whether the viewer holds admin level and to read the server's refusal:
 * the session's answer (the engine's `effectivePermissions` first, else the role and the person's own
 * overrides), the hook that asks for it (the role stands in until the answer comes; a failed answer keeps that guess),
 * and the 403 `mcp_admin_required` body with the field that was refused. (createElement, not JSX.)
 */
import { createElement } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/client';
import {
  adminRequiredHintKey,
  mcpAdminFromSession,
  readMcpAdminRefusal,
  readMcpAdminRefusalFromError,
  serviceAdminFromSession,
  useViewerIsMcpAdmin,
  useViewerIsServiceAdmin,
} from '@/components/mcp/useMcpAdmin';
import { DashboardUserProvider, type DashboardUser } from '@/components/layout/DashboardUserContext';
import { installApiMock, installDomStubs, jsonResponse, mount, q, settle, type Mounted } from '../helpers/iamCenterUi';

let mounted: Mounted;
beforeAll(() => installDomStubs());
afterEach(async () => {
  await mounted?.unmount();
  vi.unstubAllGlobals();
});

describe('the level a session says', () => {
  it('the engine\'s answer decides when there is one (groups, policies and project limits included)', () => {
    expect(mcpAdminFromSession({ role: 'member', servicePermissions: {}, effectivePermissions: { mcp: 'admin' } })).toBe(true);
    expect(mcpAdminFromSession({ role: 'owner', servicePermissions: {}, effectivePermissions: { mcp: 'write' } })).toBe(false);
    expect(serviceAdminFromSession({ role: 'member', servicePermissions: {}, effectivePermissions: { tools: 'admin', mcp: 'read' } }, 'tools')).toBe(true);
    expect(serviceAdminFromSession({ role: 'member', servicePermissions: {}, effectivePermissions: { tools: 'admin', mcp: 'read' } }, 'mcp')).toBe(false);
  });

  it('without an engine answer the role and the person\'s own overrides decide', () => {
    expect(mcpAdminFromSession({ role: 'owner', servicePermissions: {}, effectivePermissions: null })).toBe(true);
    expect(mcpAdminFromSession({ role: 'member', servicePermissions: { mcp: 'admin' }, effectivePermissions: null })).toBe(true);
    expect(mcpAdminFromSession({ role: 'member', servicePermissions: { mcp: 'write' }, effectivePermissions: null })).toBe(false);
  });
});

describe('the hook', () => {
  function ServiceProbe({ service }: { service: string }) {
    const admin = useViewerIsServiceAdmin(service);
    return createElement('span', { 'data-testid': 'admin' }, String(admin));
  }

  function McpProbe() {
    const admin = useViewerIsMcpAdmin();
    return createElement('span', { 'data-testid': 'admin' }, String(admin));
  }

  async function probe(options: { role?: DashboardUser['role']; session: () => Response; service?: string }) {
    installApiMock([['GET', '/api/auth/session', options.session]]);
    const user: DashboardUser | null = options.role ? { name: 'U', email: 'u@example.test', licenseType: 'ENTERPRISE', role: options.role } : null;
    const node = options.service ? createElement(ServiceProbe, { service: options.service }) : createElement(McpProbe);
    mounted = await mount(createElement(DashboardUserProvider as never, { value: user } as never, node));
    await settle(60);
    return q('[data-testid="admin"]')?.textContent;
  }

  it('is true for a member the session says holds admin level (a policy or a group gives it)', async () => {
    expect(await probe({ role: 'user', session: () => jsonResponse({ role: 'member', servicePermissions: {}, effectivePermissions: { mcp: 'admin' } }) })).toBe('true');
  });

  it('is false for an owner whose project limits lower the level (the engine\'s answer wins over the role)', async () => {
    expect(await probe({ role: 'owner', session: () => jsonResponse({ role: 'owner', servicePermissions: {}, effectivePermissions: { mcp: 'write' } }) })).toBe('false');
  });

  it('keeps the role-based guess when the session cannot be read', async () => {
    expect(await probe({ role: 'owner', session: () => jsonResponse({ error: 'down' }, 500) })).toBe('true');
    await mounted.unmount();
    expect(await probe({ role: 'user', session: () => jsonResponse({ error: 'down' }, 500) })).toBe('false');
  });

  it('asks about another service when told to', async () => {
    expect(await probe({ role: 'user', service: 'tools', session: () => jsonResponse({ role: 'member', servicePermissions: {}, effectivePermissions: { tools: 'admin', mcp: 'read' } }) })).toBe('true');
  });
});

describe('the refusal of a change that needs MCP admin permission', () => {
  const body = (extra: Record<string, unknown> = {}) => ({ error: 'x', type: 'mcp_admin_required', code: 'mcp_admin_required', ...extra });

  it('is read from a 403 with the code, and carries the refused field', () => {
    expect(readMcpAdminRefusal(403, body({ field: 'toolChangePolicy' }))).toEqual({ field: 'toolChangePolicy' });
    expect(readMcpAdminRefusal(403, body())).toEqual({});
    expect(readMcpAdminRefusal(403, { type: 'mcp_admin_required' })).toEqual({});
  });

  it('is nothing else: another status, another code, no body', () => {
    expect(readMcpAdminRefusal(400, body())).toBeNull();
    expect(readMcpAdminRefusal(403, { error: 'x', code: 'other' })).toBeNull();
    expect(readMcpAdminRefusal(403, null)).toBeNull();
    expect(readMcpAdminRefusal(403, 'text')).toBeNull();
  });

  it('is read from what a client call throws', () => {
    expect(readMcpAdminRefusalFromError(new ApiError('x', 403, body({ field: 'toolAnnotations' })))).toEqual({ field: 'toolAnnotations' });
    expect(readMcpAdminRefusalFromError(new ApiError('x', 500, body()))).toBeNull();
    expect(readMcpAdminRefusalFromError(new Error('x'))).toBeNull();
  });

  it('maps each field the server names to the sentence of the screen, and the unknown ones to none', () => {
    expect(adminRequiredHintKey('toolChangePolicy')).toBe('toolChangePolicy');
    expect(adminRequiredHintKey('toolReview')).toBe('toolReview');
    expect(adminRequiredHintKey('toolAnnotations')).toBe('lowerCaution');
    expect(adminRequiredHintKey('internalConfig')).toBe('browser');
    expect(adminRequiredHintKey('exposure')).toBe('publicExposure');
    expect(adminRequiredHintKey('endpointSlug')).toBe('publicExposure');
    expect(adminRequiredHintKey('upstreamBaseUrl')).toBeNull();
    expect(adminRequiredHintKey(undefined)).toBeNull();
  });
});
