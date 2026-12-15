/**
 * The OAuth calls made for a person's own MCP server (one a person added for themselves) carry the private-network block
 * (`forceBlock`), like its MCP calls: discovery (the 401 probe and both metadata lookups) and dynamic registration.
 * The endpoints come from the server's own metadata, so the deployment's egress settings must not decide alone.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  probe: [] as unknown[],
  resource: [] as unknown[],
  issuer: [] as unknown[],
  register: [] as unknown[],
}));

vi.mock('@/lib/security/outboundFetch', () => ({
  safeFetch: vi.fn(async (_url: string, _init: unknown, options: unknown) => {
    calls.probe.push(options);
    return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"' } });
  }),
}));

vi.mock('@/lib/oauth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/oauth')>()),
  fetchProtectedResourceMetadata: vi.fn(async (_url: string, _metadataUrl: string | undefined, options: unknown) => {
    calls.resource.push(options);
    return { resource: 'https://mcp.example.com/mcp', authorizationServers: ['https://auth.example.com'] };
  }),
  fetchAuthorizationServerMetadata: vi.fn(async (_issuer: string, options: unknown) => {
    calls.issuer.push(options);
    return {
      issuer: 'https://auth.example.com',
      authorizationEndpoint: 'https://auth.example.com/authorize',
      tokenEndpoint: 'https://auth.example.com/token',
      registrationEndpoint: 'https://auth.example.com/register',
      codeChallengeMethodsSupported: ['S256'],
    };
  }),
  registerOAuthClient: vi.fn(async (_endpoint: string, _request: unknown, options: unknown) => {
    calls.register.push(options);
    return { clientId: 'client-1', tokenEndpointAuthMethod: 'none' };
  }),
}));

import type { DatabaseProvider } from '@/lib/database';
import { mcpOAuthGuardOf } from '@/lib/services/mcp/oauth/config';
import { discoverMcpOAuth } from '@/lib/services/mcp/oauth/discovery';
import { registerDynamicOAuthApp, type DynamicAppRequest } from '@/lib/services/oauth/dynamic';

beforeEach(() => {
  calls.probe.length = 0;
  calls.resource.length = 0;
  calls.issuer.length = 0;
  calls.register.length = 0;
});

describe("OAuth calls for a person's own MCP server", () => {
  it('blocks private networks for a person\'s server only', () => {
    expect(mcpOAuthGuardOf({ owner: { kind: 'person', userId: 'u1' } })).toEqual({ forceBlock: true });
    expect(mcpOAuthGuardOf({ owner: { kind: 'agent', agentId: 'a1' } })).toBeUndefined();
    expect(mcpOAuthGuardOf({})).toBeUndefined();
    expect(mcpOAuthGuardOf(null)).toBeUndefined();
  });

  it('passes the block to every discovery call', async () => {
    const discovered = await discoverMcpOAuth('https://mcp.example.com/mcp', { guard: { forceBlock: true } });
    expect(discovered.registrationEndpoint).toBe('https://auth.example.com/register');
    expect(calls.probe).toEqual([expect.objectContaining({ forceBlock: true, followRedirects: false })]);
    expect(calls.resource).toEqual([{ guard: { forceBlock: true } }]);
    expect(calls.issuer).toEqual([{ guard: { forceBlock: true } }]);
  });

  it('keeps the deployment\'s policy for a shared server', async () => {
    await discoverMcpOAuth('https://mcp.example.com/mcp');
    expect(calls.probe).toEqual([expect.not.objectContaining({ forceBlock: true })]);
    expect(calls.resource).toEqual([{}]);
    expect(calls.issuer).toEqual([{}]);
  });

  it('passes the block to the dynamic registration of a person\'s app only', async () => {
    const db = {
      createOAuthApp: vi.fn(async (input: Record<string, unknown>) => ({ _id: 'app-1', ...input })),
      createAuditLog: vi.fn(async () => null),
    } as unknown as DatabaseProvider;
    const actor = { tenantId: 'tenant-1', tenantDbName: 'tenant_1', userId: 'u1' };
    const request: DynamicAppRequest = {
      name: 'Example',
      issuer: 'https://auth.example.com',
      authorizationEndpoint: 'https://auth.example.com/authorize',
      tokenEndpoint: 'https://auth.example.com/token',
      registrationEndpoint: 'https://auth.example.com/register',
      grant: 'authorization_code',
      resourceUrl: 'https://mcp.example.com/mcp',
      usage: { consumers: ['personal'], projects: 'all' },
    };
    const personal = await registerDynamicOAuthApp(db, actor, { ...request, owner: { kind: 'person', userId: 'u1' } });
    await registerDynamicOAuthApp(db, actor, { ...request, usage: { consumers: ['mcp'], projects: 'all' } });
    expect(calls.register).toEqual([{ guard: { forceBlock: true } }, {}]);
    expect(personal.owner).toEqual({ kind: 'person', userId: 'u1' });
  });
});
