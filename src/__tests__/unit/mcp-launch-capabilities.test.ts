/**
 * The launch-capability callbacks every MCP entry point hands the service (`mcpLaunchCapabilities`, `mcp-shared.ts`):
 * which question each one asks of which door, so the dashboard, token, hub and import surfaces cannot drift apart.
 * The permission helpers are spies here; the real gates are exercised by the route and import tests.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyRequest } from 'fastify';

const hoisted = vi.hoisted(() => ({
  authorizeServiceForRequest: vi.fn(),
  serviceActionAllowedForRequest: vi.fn(),
  resolveSessionRbacContext: vi.fn(),
  requestHasSandboxWrite: vi.fn(),
}));

vi.mock('@/server/api/fastify-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/api/fastify-utils')>()),
  authorizeServiceForRequest: hoisted.authorizeServiceForRequest,
  serviceActionAllowedForRequest: hoisted.serviceActionAllowedForRequest,
  resolveSessionRbacContext: hoisted.resolveSessionRbacContext,
}));

vi.mock('@/server/api/plugins/sandbox-permission', () => ({
  requestHasSandboxWrite: hoisted.requestHasSandboxWrite,
}));

import type { ApiSessionContext } from '@/server/api/fastify-utils';
import { mcpLaunchCapabilities, requestHasMcpAdmin } from '@/server/api/plugins/mcp-shared';

const request = { id: 'req-1' } as unknown as FastifyRequest;
const session = { tenantDbName: 'tenant_x', tenantId: 't1', userId: 'u1' } as unknown as ApiSessionContext;
const rbac = { user: { _id: 'u1' }, groupGrants: [], groups: [] };

beforeEach(() => {
  for (const spy of Object.values(hoisted)) spy.mockReset();
  hoisted.authorizeServiceForRequest.mockResolvedValue({ allowed: true });
  hoisted.serviceActionAllowedForRequest.mockResolvedValue(true);
  hoisted.resolveSessionRbacContext.mockResolvedValue(rbac);
  hoisted.requestHasSandboxWrite.mockResolvedValue(true);
});

describe('MCP admin through the enforced door', () => {
  it('a dashboard session is read first and handed to the engine as the user the dashboard routes always used', async () => {
    expect(await requestHasMcpAdmin(request, session)).toBe(true);
    expect(hoisted.resolveSessionRbacContext).toHaveBeenCalledWith(session);
    expect(hoisted.authorizeServiceForRequest).toHaveBeenCalledWith(request, 'mcp', { level: 'admin', rbac });
  });

  it('a token request passes no session: the engine decides for the token\'s owner and scope', async () => {
    expect(await requestHasMcpAdmin(request)).toBe(true);
    expect(hoisted.resolveSessionRbacContext).not.toHaveBeenCalled();
    expect(hoisted.authorizeServiceForRequest).toHaveBeenCalledWith(request, 'mcp', { level: 'admin' });
  });

  it('a refusal is a plain "no", and an engine that cannot decide propagates', async () => {
    hoisted.authorizeServiceForRequest.mockResolvedValueOnce({ allowed: false, decisionId: 'd-1' });
    expect(await requestHasMcpAdmin(request, session)).toBe(false);
    hoisted.authorizeServiceForRequest.mockRejectedValueOnce(new Error('engine down'));
    await expect(requestHasMcpAdmin(request, session)).rejects.toThrow('engine down');
  });
});

describe('mcpLaunchCapabilities', () => {
  it('by default the subprocess question goes through the enforced door (decision id and log row), never the quiet one', async () => {
    const { stdioSubprocess } = mcpLaunchCapabilities(request, 'pj1', { session });
    expect(await stdioSubprocess!()).toBe(true);
    expect(hoisted.authorizeServiceForRequest).toHaveBeenCalledTimes(1);
    expect(hoisted.authorizeServiceForRequest).toHaveBeenCalledWith(request, 'mcp', { level: 'admin', rbac });
    expect(hoisted.serviceActionAllowedForRequest).not.toHaveBeenCalled();
  });

  it('a token surface builds the same callbacks without a session', async () => {
    const { stdioSubprocess } = mcpLaunchCapabilities(request, 'pj1');
    expect(await stdioSubprocess!()).toBe(true);
    expect(hoisted.resolveSessionRbacContext).not.toHaveBeenCalled();
    expect(hoisted.authorizeServiceForRequest).toHaveBeenCalledWith(request, 'mcp', { level: 'admin' });
  });

  it('the quiet option (an agent import) asks the quiet door for the project, never the enforced one', async () => {
    const { stdioSubprocess } = mcpLaunchCapabilities(request, 'pj1', { quiet: true });
    expect(await stdioSubprocess!()).toBe(true);
    expect(hoisted.serviceActionAllowedForRequest).toHaveBeenCalledTimes(1);
    expect(hoisted.serviceActionAllowedForRequest).toHaveBeenCalledWith(request, 'mcp', 'admin', { projectId: 'pj1' });
    expect(hoisted.authorizeServiceForRequest).not.toHaveBeenCalled();
    expect(hoisted.resolveSessionRbacContext).not.toHaveBeenCalled();

    hoisted.serviceActionAllowedForRequest.mockResolvedValueOnce(false);
    expect(await stdioSubprocess!()).toBe(false);
  });

  it('the Sandbox question is the same quiet one for the given project on every surface', async () => {
    for (const options of [{ session }, {}, { quiet: true }]) {
      hoisted.requestHasSandboxWrite.mockClear();
      const { sandboxServing } = mcpLaunchCapabilities(request, 'pj9', options);
      expect(await sandboxServing!()).toBe(true);
      expect(hoisted.requestHasSandboxWrite).toHaveBeenCalledWith(request, 'pj9');
    }
    hoisted.requestHasSandboxWrite.mockResolvedValueOnce(false);
    expect(await mcpLaunchCapabilities(request, 'pj9').sandboxServing!()).toBe(false);
  });

  it('asks nothing until the service calls a callback (an edit that needs no capability costs no engine decision)', () => {
    mcpLaunchCapabilities(request, 'pj1', { session });
    mcpLaunchCapabilities(request, 'pj1', { quiet: true });
    for (const spy of Object.values(hoisted)) expect(spy).not.toHaveBeenCalled();
  });
});
