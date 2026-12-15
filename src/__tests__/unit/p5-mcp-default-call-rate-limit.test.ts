/**
 * The platform default call limit of an MCP server (`MCP_DEFAULT_CALL_RATE_LIMIT_PER_MINUTE`): a server that has no rate
 * limits of its own is held to N calls per caller per minute, so a runaway agent loop or a stolen token cannot drive an
 * unbounded number of calls through an unmetered server. Through the REAL counter (`checkSharedRateLimit`), the REAL
 * configuration parser and the real `executeMcpTool` gate; only the upstream call and the quota check are stubbed.
 *
 *   default      1200 per minute per caller when unset; 0 switches it off; the setting is read at call time
 *   applies to   a server with no rules; per caller (person, token, address, agent); servers and tenants kept apart
 *   not applied  a server with rules of its own (on the server or on any tool): those only; a composite server (its member
 *                hop counts the call, with the same identity)
 *   gate         executeMcpTool refuses before the upstream is called, with the same wording as an operator rule
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { remoteCallTool, enforceServiceQuota } = vi.hoisted(() => ({
  remoteCallTool: vi.fn(),
  enforceServiceQuota: vi.fn(),
}));

vi.mock('@/lib/quota/serviceQuota', () => ({ enforceServiceQuota }));
vi.mock('@/lib/services/mcp/remoteMcpClient', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/services/mcp/remoteMcpClient')>()),
  remoteCallTool,
}));
vi.mock('@/lib/database', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/database')>()),
  getDatabase: vi.fn().mockResolvedValue({ getCurrentTenantDbName: () => 'tenant_acme' }),
}));
vi.mock('@/lib/services/availability/serviceAvailability', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/services/availability/serviceAvailability')>()),
  assertServiceEnabled: vi.fn().mockResolvedValue(undefined),
}));

import { getConfig, getConfigSource, setConfigSource, type ConfigSource } from '@/lib/core/config';
import type { IMcpServer } from '@/lib/database';
import { resetRateLimitStore } from '@/lib/services/auth/rateLimiter';
import { resetSharedCounterState } from '@/lib/services/auth/sharedRateCounter';
import { McpRateLimitedError } from '@/lib/services/mcp/errors';
import { executeMcpTool } from '@/lib/services/mcp/mcpService';
import type { McpRateLimitRule } from '@/lib/services/mcp/rateLimitRules';
import { defaultMcpCallRateLimit, enforceMcpRateLimits } from '@/lib/services/mcp/rateLimits';

const originalSource = getConfigSource();

/** The test environment as it is, with only the default call limit replaced (undefined: unset). */
function setDefault(value: string | undefined): void {
  const source: ConfigSource = {
    name: 'test',
    get: (key) => (key === 'MCP_DEFAULT_CALL_RATE_LIMIT_PER_MINUTE' ? value : originalSource.get(key)),
  };
  setConfigSource(source);
}

const minute = (max: number, per: 'all' | 'caller' = 'all'): McpRateLimitRule => ({ max, window: 'minute', per });

function server(rateLimits?: unknown, patch: Partial<IMcpServer> = {}): IMcpServer {
  return {
    _id: 'srv-1',
    tenantId: 'tenant-1',
    projectId: 'proj-1',
    key: 'crm',
    name: 'CRM',
    status: 'active',
    sourceType: 'remote',
    remoteConfig: { url: 'https://crm.example.com/mcp', transport: 'streamable-http' },
    upstreamAuth: { type: 'none' },
    endpointSlug: 'crm',
    createdBy: 'user-1',
    tools: [
      { name: 'search', description: 'Search', inputSchema: { type: 'object' } },
      { name: 'update', description: 'Update', inputSchema: { type: 'object' } },
    ],
    ...(rateLimits ? { metadata: { rateLimits } } : {}),
    ...patch,
  } as unknown as IMcpServer;
}

async function callsUntilRefused(s: IMcpServer, caller: Parameters<typeof enforceMcpRateLimits>[2], tool = 'search', cap = 50): Promise<number> {
  for (let n = 0; n < cap; n += 1) {
    try {
      await enforceMcpRateLimits(s, tool, caller);
    } catch (error) {
      if (error instanceof McpRateLimitedError) return n;
      throw error;
    }
  }
  return cap;
}

beforeEach(() => {
  resetRateLimitStore();
  resetSharedCounterState();
  remoteCallTool.mockReset();
  remoteCallTool.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
  enforceServiceQuota.mockReset();
  setDefault('3');
});
afterEach(() => {
  setConfigSource(originalSource);
});

describe('the setting', () => {
  it('is 1200 calls per minute per caller when unset', () => {
    setDefault(undefined);
    expect(getConfig().mcp.defaultCallRateLimitPerMinute).toBe(1200);
    expect(defaultMcpCallRateLimit()).toEqual({ max: 1200, window: 'minute', per: 'caller' });
  });

  it('takes the value given, and 0 switches the default off', () => {
    setDefault('7');
    expect(defaultMcpCallRateLimit()).toEqual({ max: 7, window: 'minute', per: 'caller' });
    setDefault('0');
    expect(defaultMcpCallRateLimit()).toBeNull();
  });

  it('is read at call time: a server unlimited at 0 is held once the default is set', async () => {
    const s = server();
    setDefault('0');
    expect(await callsUntilRefused(s, { userId: 'u1' })).toBe(50);
    resetSharedCounterState();
    setDefault('2');
    expect(await callsUntilRefused(s, { userId: 'u1' })).toBe(2);
  });
});

describe('a server without rules of its own', () => {
  it('is held to the default per caller, then refused with the time left and the usual wording', async () => {
    const s = server();
    await enforceMcpRateLimits(s, 'search', { userId: 'u1' });
    await enforceMcpRateLimits(s, 'search', { userId: 'u1' });
    await enforceMcpRateLimits(s, 'search', { userId: 'u1' });
    const refused = await enforceMcpRateLimits(s, 'search', { userId: 'u1' }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(McpRateLimitedError);
    const error = refused as McpRateLimitedError;
    expect(error.target).toBe('server');
    expect(error.rule).toEqual({ max: 3, window: 'minute', per: 'caller' });
    expect(error.message).toMatch(/^Rate limit reached for this server \(3 calls per minute per caller\)\. Try again in \d+ seconds?\.$/);
    expect(error.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(error.retryAfterSeconds).toBeLessThanOrEqual(60);
  });

  it('counts every tool of the server together for one caller', async () => {
    const s = server();
    await enforceMcpRateLimits(s, 'search', { userId: 'u1' });
    await enforceMcpRateLimits(s, 'update', { userId: 'u1' });
    await enforceMcpRateLimits(s, 'search', { userId: 'u1' });
    await expect(enforceMcpRateLimits(s, 'update', { userId: 'u1' })).rejects.toBeInstanceOf(McpRateLimitedError);
  });

  it('counts each caller on its own: person, API token, address and agent', async () => {
    const s = server();
    for (const caller of [{ userId: 'u1' }, { userId: 'u2' }, { tokenId: 't1' }, { clientIp: '203.0.113.9' }, { agentKey: 'helper' }]) {
      expect(await callsUntilRefused(s, caller)).toBe(3);
    }
  });

  it('puts callers with no identity at all into one shared bucket', async () => {
    const s = server();
    expect(await callsUntilRefused(s, {})).toBe(3);
    expect(await callsUntilRefused(s, {})).toBe(0);
  });

  it('keeps servers and tenants apart', async () => {
    const s = server();
    expect(await callsUntilRefused(s, { userId: 'u1' })).toBe(3);
    expect(await callsUntilRefused(server(undefined, { _id: 'srv-2' } as Partial<IMcpServer>), { userId: 'u1' })).toBe(3);
    expect(await callsUntilRefused(server(undefined, { tenantId: 'tenant-2' } as Partial<IMcpServer>), { userId: 'u1' })).toBe(3);
    // The first server is still spent.
    expect(await callsUntilRefused(s, { userId: 'u1' })).toBe(0);
  });

  it('does nothing for a server without a stored id (nothing to count against)', async () => {
    const unsaved = server(undefined, { _id: undefined } as unknown as Partial<IMcpServer>);
    expect(await callsUntilRefused(unsaved, { userId: 'u1' })).toBe(50);
  });

  it('treats malformed stored rules like none: the default holds', async () => {
    const s = server({ server: [{ max: 'x' }], tools: { search: 'nope' } });
    expect(await callsUntilRefused(s, { userId: 'u1' })).toBe(3);
  });

  it('is not held at all when the default is off', async () => {
    setDefault('0');
    expect(await callsUntilRefused(server(), { userId: 'u1' })).toBe(50);
  });
});

describe('a server with rules of its own', () => {
  it('is held to those only: a larger own limit replaces the smaller default', async () => {
    const s = server({ server: [minute(10, 'caller')] });
    expect(await callsUntilRefused(s, { userId: 'u1' })).toBe(10);
  });

  it('is held to those only: a smaller own limit also replaces the default', async () => {
    const s = server({ server: [minute(1, 'caller')] });
    expect(await callsUntilRefused(s, { userId: 'u1' })).toBe(1);
  });

  it('with rules on one tool only, leaves the other tools to no limit (the operator\'s rule is the whole policy)', async () => {
    const s = server({ tools: { search: [minute(2, 'caller')] } });
    expect(await callsUntilRefused(s, { userId: 'u1' }, 'search')).toBe(2);
    expect(await callsUntilRefused(s, { userId: 'u1' }, 'update')).toBe(50);
  });

  it('is unaffected by switching the default off', async () => {
    setDefault('0');
    const s = server({ server: [minute(2, 'caller')] });
    expect(await callsUntilRefused(s, { userId: 'u1' })).toBe(2);
  });
});

describe('a composite server', () => {
  it('has no default of its own (its member counts the call), whatever the setting', async () => {
    const composite = server(undefined, { sourceType: 'composite' } as Partial<IMcpServer>);
    expect(await callsUntilRefused(composite, { userId: 'u1' })).toBe(50);
  });

  it('still keeps the rules an operator put on it', async () => {
    const composite = server({ server: [minute(2, 'caller')] }, { sourceType: 'composite' } as Partial<IMcpServer>);
    expect(await callsUntilRefused(composite, { userId: 'u1' })).toBe(2);
  });

  it('holds a member server itself to the default (it is not a composite)', async () => {
    const member = server(undefined, { _id: 'srv-member' } as Partial<IMcpServer>);
    expect(await callsUntilRefused(member, { userId: 'u1' })).toBe(3);
  });
});

describe('executeMcpTool', () => {
  it('refuses the call over the default before the upstream is called', async () => {
    const s = server();
    for (let n = 0; n < 3; n += 1) await executeMcpTool(s, 'search', {}, undefined, { userId: 'u1' });
    expect(remoteCallTool).toHaveBeenCalledTimes(3);

    const refused = await executeMcpTool(s, 'search', {}, undefined, { userId: 'u1' }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(McpRateLimitedError);
    expect((refused as Error).message).toMatch(/^Rate limit reached for this server \(3 calls per minute per caller\)\./);
    expect(remoteCallTool).toHaveBeenCalledTimes(3);

    // Another person is not held by the first one's calls.
    await executeMcpTool(s, 'search', {}, undefined, { userId: 'u2' });
    expect(remoteCallTool).toHaveBeenCalledTimes(4);
  });

  it('lets every call through when the default is off', async () => {
    setDefault('0');
    const s = server();
    for (let n = 0; n < 10; n += 1) await executeMcpTool(s, 'search', {}, undefined, { userId: 'u1' });
    expect(remoteCallTool).toHaveBeenCalledTimes(10);
  });

  it('does not count a call that is refused for another reason (a disabled or unknown tool)', async () => {
    const s = server(undefined, { metadata: { disabledTools: ['update'] } } as Partial<IMcpServer>);
    for (let n = 0; n < 6; n += 1) await expect(executeMcpTool(s, 'update', {}, undefined, { userId: 'u1' })).rejects.toThrow('is disabled');
    for (let n = 0; n < 6; n += 1) await expect(executeMcpTool(s, 'nope', {}, undefined, { userId: 'u1' })).rejects.toMatchObject({ name: 'McpUnknownToolError' });
    for (let n = 0; n < 3; n += 1) await executeMcpTool(s, 'search', {}, undefined, { userId: 'u1' });
    expect(remoteCallTool).toHaveBeenCalledTimes(3);
  });
});
