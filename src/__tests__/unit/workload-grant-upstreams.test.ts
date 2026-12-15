/**
 * Upstreams set up for workload grants: connected agents (`connection.authType: workload_grant`) and MCP servers
 * (`upstreamAuth.type: workload_grant`). What is stored (no credential beside it, only the exchange settings) and what
 * each request carries (the access token of the agent making the call, over any other Authorization value; a token
 * the upstream refuses is forgotten). The exchange itself is covered by workload-grant-client.test.ts; here it is
 * stubbed so the request can be read exactly.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  safeFetch: vi.fn(),
  workloadAccessToken: vi.fn(),
  forget: vi.fn(),
}));

vi.mock('@/lib/security/outboundFetch', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/security/outboundFetch')>()),
  safeFetch: hoisted.safeFetch,
}));
vi.mock('@/lib/services/providers/providerService', () => ({ loadProviderRuntimeData: vi.fn() }));
vi.mock('@/lib/oauth/workloadGrantClient', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/oauth/workloadGrantClient')>()),
  workloadAccessToken: hoisted.workloadAccessToken,
  forgetWorkloadAccessToken: hoisted.forget,
}));

import type { IExternalAgentConnection, IMcpServer } from '@/lib/database';
import { invokeExternalAgent, prepareConnectionForStorage, resetExternalStreamSupportCache } from '@/lib/services/agents/externalAgent';
import {
  consoleIdentityAuthFor,
  serverConsoleIdentityAuth,
  withConsoleIdentityScrubbed,
} from '@/lib/services/mcp/identityAuth';
import { normalizeWorkloadGrantAuth } from '@/lib/services/mcp/serverValidation';
import { maskAuthConfig } from '@/lib/services/mcp/secretVault';
import { WorkloadGrantExchangeError } from '@/lib/oauth/workloadGrantClient';

const ACCESS = 'access-token-from-the-authorization-server';
const CTX = { tenantDbName: 'tenant_db', tenantId: 'tenant-1', projectId: 'proj-1', identity: { agentKey: 'helper', userId: 'u-1' } };

function connection(overrides: Partial<IExternalAgentConnection> = {}): IExternalAgentConnection {
  return { protocol: 'openai-chat', url: 'https://agents.example.com/v1', model: 'm', authType: 'workload_grant', ...overrides };
}

function chatResponse(text: string, status = 200): Response {
  return new Response(JSON.stringify(status === 200 ? { choices: [{ message: { content: text } }] } : { error: text }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const sentHeaders = () => (hoisted.safeFetch.mock.calls[0]?.[1] as RequestInit).headers as Record<string, string>;

beforeEach(() => {
  resetExternalStreamSupportCache();
  hoisted.safeFetch.mockReset();
  hoisted.forget.mockReset();
  hoisted.workloadAccessToken.mockReset();
  hoisted.workloadAccessToken.mockResolvedValue(ACCESS);
});

describe('connected agents', () => {
  it('stores no credential, only the exchange settings', () => {
    const stored = prepareConnectionForStorage({
      protocol: 'a2a',
      url: 'https://agents.example.com/a2a',
      authType: 'workload_grant',
      workloadGrant: { authorizationServer: 'https://auth.example.org', scope: 'agents:call' },
      apiKey: 'sk-should-not-be-kept',
      credentialProviderKey: 'provider',
    });
    expect(stored).toEqual({
      protocol: 'a2a',
      url: 'https://agents.example.com/a2a',
      authType: 'workload_grant',
      workloadGrant: { authorizationServer: 'https://auth.example.org', scope: 'agents:call' },
    });
  });

  it('refuses exchange settings it cannot use', () => {
    expect(() => prepareConnectionForStorage({ protocol: 'a2a', url: 'https://a.example.com', authType: 'workload_grant', workloadGrant: { clientSecret: 'x' } }))
      .toThrow(/Unknown workloadGrant setting/);
  });

  it('sends the access token of the agent making the call, over any other Authorization value', async () => {
    hoisted.safeFetch.mockResolvedValue(chatResponse('hi'));
    await invokeExternalAgent(
      connection({ headers: { Authorization: 'Bearer static', 'X-Other': '1' }, workloadGrant: { scope: 's' } }),
      [{ role: 'user', content: 'hello' }],
      CTX,
      { authorization: 'Bearer caller' },
    );
    expect(hoisted.workloadAccessToken).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      tenantDbName: 'tenant_db',
      upstreamUrl: 'https://agents.example.com/v1',
      agentKey: 'helper',
      projectId: 'proj-1',
      config: { scope: 's' },
    });
    const headers = sentHeaders();
    const authorization = Object.entries(headers).filter(([name]) => name.toLowerCase() === 'authorization');
    expect(authorization).toEqual([['Authorization', `Bearer ${ACCESS}`]]);
    expect(headers['X-Other']).toBe('1');
  });

  it('never calls the agent without a token', async () => {
    hoisted.workloadAccessToken.mockRejectedValue(new WorkloadGrantExchangeError('exchange_refused', 'refused'));
    await expect(invokeExternalAgent(connection(), [{ role: 'user', content: 'hello' }], CTX)).rejects.toThrow(/refused/);
    expect(hoisted.safeFetch).not.toHaveBeenCalled();
  });

  it('forgets a token the agent refuses, and masks it in what the agent echoes', async () => {
    hoisted.safeFetch.mockResolvedValue(chatResponse(`bad token ${ACCESS}`, 401));
    const error = await invokeExternalAgent(connection(), [{ role: 'user', content: 'hello' }], CTX).catch((e: unknown) => e);
    expect(String((error as Error).message)).not.toContain(ACCESS);
    expect(hoisted.forget).toHaveBeenCalledWith(ACCESS);
  });
});

describe('MCP servers', () => {
  const server = (overrides: Partial<IMcpServer> = {}): IMcpServer => ({
    tenantId: 'tenant-1',
    projectId: 'proj-1',
    key: 'crm',
    name: 'CRM',
    sourceType: 'remote',
    remoteConfig: { url: 'https://mcp.example.org/mcp', transport: 'streamable-http' },
    upstreamAuth: { type: 'workload_grant', workloadGrant: { resource: 'https://mcp.example.org/' } },
    ...overrides,
  } as IMcpServer);

  it('sends the access token of the calling agent to the server URL', async () => {
    const auth = await serverConsoleIdentityAuth(server(), 'remote', { agentKey: 'helper', source: 'agent' } as never);
    expect(auth).toEqual({ headers: { Authorization: `Bearer ${ACCESS}` }, token: ACCESS, kind: 'workload_grant' });
    expect(hoisted.workloadAccessToken).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      upstreamUrl: 'https://mcp.example.org/mcp',
      agentKey: 'helper',
      projectId: 'proj-1',
      config: { resource: 'https://mcp.example.org/' },
    });
  });

  it('goes through the strict outbound guard for a server a person added', async () => {
    await serverConsoleIdentityAuth(server({ owner: { kind: 'person', userId: 'u-1' } } as Partial<IMcpServer>), 'remote', undefined);
    expect(hoisted.workloadAccessToken).toHaveBeenCalledWith(expect.objectContaining({ guard: { forceBlock: true } }));
  });

  it('uses an OpenAPI server\'s base URL', async () => {
    await serverConsoleIdentityAuth(server({ sourceType: 'openapi', upstreamBaseUrl: 'https://api.example.org/v2' }), 'openapi', undefined);
    expect(hoisted.workloadAccessToken).toHaveBeenCalledWith(expect.objectContaining({ upstreamUrl: 'https://api.example.org/v2' }));
  });

  it('does nothing for other auth types', async () => {
    expect(await consoleIdentityAuthFor({ authType: 'token', tenantId: 't', audience: 'https://x.example', identity: undefined })).toBeUndefined();
    expect(hoisted.workloadAccessToken).not.toHaveBeenCalled();
  });

  it('forgets a token the server refuses', async () => {
    const auth = await serverConsoleIdentityAuth(server(), 'remote', undefined);
    await expect(withConsoleIdentityScrubbed(auth, async () => {
      throw Object.assign(new Error(`HTTP 401 Unauthorized ${ACCESS}`), { code: 401 });
    })).rejects.toThrow(/401/);
    expect(hoisted.forget).toHaveBeenCalledWith(ACCESS);
    hoisted.forget.mockReset();
    await expect(withConsoleIdentityScrubbed(auth, async () => { throw new Error('HTTP 500'); })).rejects.toThrow();
    expect(hoisted.forget).not.toHaveBeenCalled();
  });

  it('keeps the exchange settings of a workload_grant upstream only, and shows them (nothing secret)', () => {
    const auth: { type: string; workloadGrant?: unknown } = { type: 'workload_grant', workloadGrant: { scope: ' a ', audTenant: '' } };
    normalizeWorkloadGrantAuth(auth);
    expect(auth).toEqual({ type: 'workload_grant', workloadGrant: { scope: 'a' } });
    const other: { type: string; workloadGrant?: unknown } = { type: 'token', workloadGrant: { scope: 'a' } };
    normalizeWorkloadGrantAuth(other);
    expect(other).toEqual({ type: 'token' });
    expect(() => normalizeWorkloadGrantAuth({ type: 'workload_grant', workloadGrant: { authorizationServer: 'nope' } })).toThrow();
    expect(maskAuthConfig({ type: 'workload_grant', workloadGrant: { scope: 'a' } })).toEqual({ type: 'workload_grant', workloadGrant: { scope: 'a' } });
  });
});
