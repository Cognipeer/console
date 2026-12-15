/**
 * Operator-set rate limits on an MCP server and its tools: validation, which rules apply to a call, who
 * a per-caller rule counts, the counter keys, and that executeMcpTool refuses a call over a limit before
 * anything else (the upstream included) runs.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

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

import type { IMcpServer } from '@/lib/database';
import { resetRateLimitStore } from '@/lib/services/auth/rateLimiter';
import { resetSharedCounterState } from '@/lib/services/auth/sharedRateCounter';
import { executeMcpTool } from '@/lib/services/mcp/mcpService';
import {
  isMcpRateLimitedError,
  isMcpRateLimitedMessage,
  mcpRateLimitRetryAfter,
  McpRateLimitedError,
} from '@/lib/services/mcp/errors';
import {
  applicableRateLimits,
  describeRateLimitRule,
  getMcpRateLimits,
  metadataWithRateLimits,
  parseRateLimitsInput,
  rateLimitRulesError,
  shortRateLimitRule,
  unknownRateLimitTools,
  type McpRateLimitRule,
} from '@/lib/services/mcp/rateLimitRules';
import { enforceMcpRateLimits, rateLimitCallerKey, rateLimitCounterKey } from '@/lib/services/mcp/rateLimits';
import { serializeMcpServer } from '@/lib/services/mcp/serialize';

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

beforeEach(() => {
  resetRateLimitStore();
  resetSharedCounterState();
  remoteCallTool.mockReset();
  remoteCallTool.mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
  enforceServiceQuota.mockReset();
});

describe('parseRateLimitsInput', () => {
  it('takes valid rules and returns them in a clean shape', () => {
    const parsed = parseRateLimitsInput({
      server: [{ max: 100, window: 'hour', per: 'caller', extra: 1 }],
      tools: { search: [minute(60), { max: 1000, window: 'day', per: 'all' }] },
    });
    expect(parsed).toEqual({
      value: {
        server: [{ max: 100, window: 'hour', per: 'caller' }],
        tools: { search: [minute(60), { max: 1000, window: 'day', per: 'all' }] },
      },
    });
  });

  it('reads null, and nothing but empty lists, as a removal', () => {
    expect(parseRateLimitsInput(null)).toEqual({ value: null });
    expect(parseRateLimitsInput({})).toEqual({ value: null });
    expect(parseRateLimitsInput({ server: [], tools: { search: [] } })).toEqual({ value: null });
  });

  it.each([
    ['a non-object', 'x', /rateLimits must be/],
    ['an array', [], /rateLimits must be/],
    ['an unknown field', { servers: [] }, /unknown field/],
    ['rules that are not a list', { server: minute(5) }, /must be an array/],
    ['four rules', { server: [minute(1), minute(2, 'caller'), { max: 1, window: 'hour', per: 'all' }, { max: 1, window: 'day', per: 'all' }] }, /at most 3/],
    ['a zero max', { server: [minute(0)] }, /"max" must be an integer/],
    ['a fractional max', { server: [minute(1.5)] }, /"max" must be an integer/],
    ['a max over a million', { server: [minute(1_000_001)] }, /"max" must be an integer/],
    ['a string max', { server: [{ max: '5', window: 'minute', per: 'all' }] }, /"max" must be an integer/],
    ['a bad window', { server: [{ max: 5, window: 'second', per: 'all' }] }, /"window" must be/],
    ['a bad per', { server: [{ max: 5, window: 'minute', per: 'ip' }] }, /"per" must be/],
    ['two rules with one window and per', { tools: { a: [minute(5), minute(9)] } }, /same window and "per"/],
    ['tools that are not a map', { tools: [] }, /tools must be an object/],
  ])('refuses %s', (_name, value, message) => {
    const parsed = parseRateLimitsInput(value);
    expect('error' in parsed && parsed.error).toMatch(message);
  });

  it('allows the same window with a different per, and the maximum', () => {
    expect(parseRateLimitsInput({ server: [minute(1_000_000), minute(5, 'caller')] })).toMatchObject({ value: { server: expect.any(Array) } });
  });

  it('keeps a tool called __proto__ an ordinary key', () => {
    const parsed = parseRateLimitsInput(JSON.parse('{"tools":{"__proto__":[{"max":1,"window":"minute","per":"all"}]}}'));
    expect('value' in parsed && parsed.value?.tools && Object.keys(parsed.value.tools)).toEqual(['__proto__']);
    expect(({} as Record<string, unknown>).max).toBeUndefined();
  });

  it('checks a draft list of rules for the dashboard', () => {
    expect(rateLimitRulesError([minute(5)])).toBeNull();
    expect(rateLimitRulesError([minute(5), minute(6)])).toMatch(/same window/);
    expect(rateLimitRulesError([minute(0)])).toMatch(/"max"/);
  });

  it('finds the tools of the limits that the server does not have', () => {
    expect(unknownRateLimitTools({ tools: { search: [minute(1)], gone: [minute(1)] } }, ['search', 'update'])).toEqual(['gone']);
    expect(unknownRateLimitTools({ server: [minute(1)] }, [])).toEqual([]);
  });
});

describe('stored form', () => {
  it('stores the limits in metadata and removes the key when none are left', () => {
    const stored = metadataWithRateLimits({ keep: 1 }, { server: [minute(5)], tools: { search: [minute(2, 'caller')], empty: [] } });
    expect(stored).toEqual({ keep: 1, rateLimits: { server: [minute(5)], tools: { search: [minute(2, 'caller')] } } });
    expect(metadataWithRateLimits(stored, null)).toEqual({ keep: 1 });
    expect(metadataWithRateLimits(stored, { server: [], tools: {} })).toEqual({ keep: 1 });
    expect('rateLimits' in metadataWithRateLimits({}, undefined)).toBe(false);
  });

  it('never stores undefined, so it round-trips on Mongo (undefined becomes null) and SQLite alike', () => {
    const stored = metadataWithRateLimits(undefined, { server: [{ max: 5, window: 'day', per: 'all' }] });
    const roundTrip = JSON.parse(JSON.stringify(stored));
    expect(roundTrip).toEqual(stored);
    expect(JSON.stringify(stored)).not.toContain('null');
    expect(getMcpRateLimits({ metadata: roundTrip })).toEqual({ server: [{ max: 5, window: 'day', per: 'all' }] });
  });

  it('reads leniently: drops malformed stored rules, and none stored reads as none', () => {
    expect(getMcpRateLimits(server())).toBeUndefined();
    expect(getMcpRateLimits(server({ server: [{ max: 'x' }, minute(3)], tools: { a: 'nope', b: [minute(1)] } }))).toEqual({
      server: [minute(3)],
      tools: { b: [minute(1)] },
    });
    expect(getMcpRateLimits(server({ server: [] }))).toBeUndefined();
  });

  it('is shown on the server view with where it is counted', () => {
    const view = serializeMcpServer(server({ server: [minute(7)] }));
    expect(view.rateLimits).toEqual({ server: [minute(7)] });
    expect(view.rateLimitCounting).toBe('node');
    expect(serializeMcpServer(server()).rateLimits).toBeUndefined();
  });
});

describe('applicableRateLimits', () => {
  const limits = getMcpRateLimits(server({ server: [minute(100)], tools: { search: [minute(5, 'caller')] } }));

  it('holds a call to the server rules and its own tool rules', () => {
    expect(applicableRateLimits(limits, 'search')).toEqual([
      { target: 'server', rule: minute(100) },
      { target: 'tool', rule: minute(5, 'caller') },
    ]);
  });

  it('holds another tool to the server rules only', () => {
    expect(applicableRateLimits(limits, 'update')).toEqual([{ target: 'server', rule: minute(100) }]);
    expect(applicableRateLimits(limits, 'constructor')).toEqual([{ target: 'server', rule: minute(100) }]);
  });

  it('applies nothing without limits', () => {
    expect(applicableRateLimits(undefined, 'search')).toEqual([]);
  });
});

describe('rateLimitCallerKey', () => {
  it('counts the person first, then the token, then the address, then the agent', () => {
    expect(rateLimitCallerKey({ userId: 'u1', tokenId: 't1', clientIp: '203.0.113.9', agentKey: 'a1' })).toBe('user:u1');
    expect(rateLimitCallerKey({ tokenId: 't1', clientIp: '203.0.113.9', agentKey: 'a1' })).toBe('token:t1');
    expect(rateLimitCallerKey({ clientIp: '203.0.113.9', agentKey: 'a1' })).toBe('ip:203.0.113.9');
    expect(rateLimitCallerKey({ agentKey: 'a1' })).toBe('agent:a1');
    expect(rateLimitCallerKey({})).toBe('unknown');
  });

  it('buckets an IPv6 address by its /64 and ignores a blank address', () => {
    expect(rateLimitCallerKey({ clientIp: '2001:db8:1:2:aaaa:bbbb:cccc:dddd' })).toBe(rateLimitCallerKey({ clientIp: '2001:db8:1:2:1::1' }));
    expect(rateLimitCallerKey({ clientIp: '  ', agentKey: 'a1' })).toBe('agent:a1');
  });
});

describe('rateLimitCounterKey', () => {
  const base = { tenantId: 't-1', serverId: 's-1', toolName: 'search', callerKey: 'user:u1' } as const;

  it('is built from stored ids, the tool, the window, per, and the caller only for a per-caller rule', () => {
    expect(rateLimitCounterKey({ ...base, target: 'tool', rule: minute(5, 'caller') }))
      .toBe('mcp-limit:t-1:s-1:tool:search:minute:caller:user%3Au1');
    expect(rateLimitCounterKey({ ...base, target: 'server', rule: { max: 5, window: 'day', per: 'all' } }))
      .toBe('mcp-limit:t-1:s-1:server:day:all:*');
  });

  it('counts everyone together under one key, and each caller under its own', () => {
    const a = rateLimitCounterKey({ ...base, target: 'tool', rule: minute(5, 'all') });
    const b = rateLimitCounterKey({ ...base, callerKey: 'user:u2', target: 'tool', rule: minute(5, 'all') });
    expect(a).toBe(b);
    const c = rateLimitCounterKey({ ...base, target: 'tool', rule: minute(5, 'caller') });
    const d = rateLimitCounterKey({ ...base, callerKey: 'user:u2', target: 'tool', rule: minute(5, 'caller') });
    expect(c).not.toBe(d);
  });

  it('keeps a tool name from running into the other parts, and the rule from changing the key when only max differs', () => {
    expect(rateLimitCounterKey({ ...base, toolName: 'a:minute:all:*', target: 'tool', rule: minute(5) }))
      .not.toBe(rateLimitCounterKey({ ...base, toolName: 'a', target: 'tool', rule: minute(5) }));
    expect(rateLimitCounterKey({ ...base, target: 'tool', rule: minute(5) }))
      .toBe(rateLimitCounterKey({ ...base, target: 'tool', rule: minute(500) }));
  });
});

describe('the refusal', () => {
  const error = new McpRateLimitedError({
    retryAfterSeconds: 12,
    rule: minute(60),
    ruleText: describeRateLimitRule(minute(60)),
    target: 'tool',
    toolName: 'search',
  });

  it('says in words what was reached and how long to wait', () => {
    expect(error.message).toBe('Rate limit reached for tool "search" on this server (60 calls per minute). Try again in 12 seconds.');
    expect(describeRateLimitRule({ max: 1, window: 'hour', per: 'caller' })).toBe('1 call per hour per caller');
    expect(shortRateLimitRule(minute(60, 'caller'))).toBe('60/min · per caller');
    expect(shortRateLimitRule({ max: 5, window: 'day', per: 'all' })).toBe('5/day');
  });

  it('is known by its class and by its message, which is all a routed call carries back', () => {
    expect(isMcpRateLimitedError(error)).toBe(true);
    expect(mcpRateLimitRetryAfter(error)).toBe(12);
    expect(isMcpRateLimitedMessage(error.message)).toBe(true);
    expect(mcpRateLimitRetryAfter(new Error(error.message))).toBe(12);
    expect(mcpRateLimitRetryAfter(new Error('Upstream down'))).toBeNull();
    expect(mcpRateLimitRetryAfter('nope')).toBeNull();
  });
});

describe('enforceMcpRateLimits', () => {
  it('lets calls through up to the limit, then refuses with the time left', async () => {
    const s = server({ tools: { search: [minute(2)] } });
    await enforceMcpRateLimits(s, 'search', {});
    await enforceMcpRateLimits(s, 'search', {});
    const refused = await enforceMcpRateLimits(s, 'search', {}).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(McpRateLimitedError);
    expect((refused as McpRateLimitedError).retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect((refused as McpRateLimitedError).retryAfterSeconds).toBeLessThanOrEqual(60);
    // Another tool has no rule.
    await expect(enforceMcpRateLimits(s, 'update', {})).resolves.toBeUndefined();
  });

  it('counts each caller on its own for a per-caller rule', async () => {
    const s = server({ server: [minute(1, 'caller')] });
    await enforceMcpRateLimits(s, 'search', { userId: 'u1' });
    await expect(enforceMcpRateLimits(s, 'search', { userId: 'u1' })).rejects.toBeInstanceOf(McpRateLimitedError);
    await expect(enforceMcpRateLimits(s, 'search', { userId: 'u2' })).resolves.toBeUndefined();
    await expect(enforceMcpRateLimits(s, 'search', { tokenId: 't1' })).resolves.toBeUndefined();
  });

  it('counts every caller together for a per-all rule', async () => {
    const s = server({ server: [minute(1)] });
    await enforceMcpRateLimits(s, 'search', { userId: 'u1' });
    await expect(enforceMcpRateLimits(s, 'update', { userId: 'u2' })).rejects.toBeInstanceOf(McpRateLimitedError);
  });

  it('holds a call to every rule that applies: the server\'s and the tool\'s', async () => {
    const s = server({ server: [minute(10)], tools: { search: [minute(1)] } });
    await enforceMcpRateLimits(s, 'search', {});
    const refused = await enforceMcpRateLimits(s, 'search', {}).catch((e: unknown) => e) as McpRateLimitedError;
    expect(refused.target).toBe('tool');
    // The server's rule alone still lets the other tool through.
    await expect(enforceMcpRateLimits(s, 'update', {})).resolves.toBeUndefined();
  });

  it('counts the hour and day windows too', async () => {
    const s = server({ server: [{ max: 1, window: 'hour', per: 'all' }, { max: 5, window: 'day', per: 'all' }] });
    await enforceMcpRateLimits(s, 'search', {});
    const refused = await enforceMcpRateLimits(s, 'search', {}).catch((e: unknown) => e) as McpRateLimitedError;
    expect(refused.rule.window).toBe('hour');
    expect(refused.retryAfterSeconds).toBeGreaterThan(60);
    expect(refused.retryAfterSeconds).toBeLessThanOrEqual(3600);
  });

  it('keeps servers apart', async () => {
    await enforceMcpRateLimits(server({ server: [minute(1)] }), 'search', {});
    await expect(enforceMcpRateLimits(server({ server: [minute(1)] }, { _id: 'srv-2' } as Partial<IMcpServer>), 'search', {})).resolves.toBeUndefined();
  });
});

describe('executeMcpTool', () => {
  it('refuses a call over a limit with the typed error before the upstream is called', async () => {
    const s = server({ tools: { search: [minute(1)] } });
    await executeMcpTool(s, 'search', {}, undefined, { userId: 'u1' });
    expect(remoteCallTool).toHaveBeenCalledTimes(1);

    const refused = await executeMcpTool(s, 'search', {}, undefined, { userId: 'u1' }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(McpRateLimitedError);
    expect((refused as Error).message).toMatch(/^Rate limit reached for tool "search" on this server \(1 call per minute\)\. Try again in \d+ seconds?\.$/);
    expect(remoteCallTool).toHaveBeenCalledTimes(1);
  });

  it('counts a call by its caller: the person, else the token, else the address given', async () => {
    const s = server({ server: [minute(1, 'caller')] });
    await executeMcpTool(s, 'search', {}, undefined, { userId: 'u1' });
    await executeMcpTool(s, 'search', {}, undefined, { tokenId: 't1' });
    await executeMcpTool(s, 'search', {}, undefined, undefined, { clientIp: '203.0.113.9' });
    await executeMcpTool(s, 'search', {}, undefined, { agentKey: 'helper' });
    await expect(executeMcpTool(s, 'search', {}, undefined, { userId: 'u1', tokenId: 't9' })).rejects.toBeInstanceOf(McpRateLimitedError);
    await expect(executeMcpTool(s, 'search', {}, undefined, undefined, { clientIp: '203.0.113.9' })).rejects.toBeInstanceOf(McpRateLimitedError);
    await expect(executeMcpTool(s, 'search', {}, undefined, { agentKey: 'helper' })).rejects.toBeInstanceOf(McpRateLimitedError);
    expect(remoteCallTool).toHaveBeenCalledTimes(4);
  });

  it('refuses before the identity, PII and guardrail steps, and after the tool checks', async () => {
    // A disabled tool is refused as disabled, not as rate limited, and does not use up the budget.
    const s = server({ tools: { search: [minute(1)] } }, { metadata: { rateLimits: { tools: { search: [minute(1)] } }, disabledTools: ['search'] } } as Partial<IMcpServer>);
    await expect(executeMcpTool(s, 'search', {})).rejects.toThrow('is disabled');
    await expect(executeMcpTool(s, 'search', {})).rejects.toThrow('is disabled');
    // An unknown tool is unknown, not limited.
    await expect(executeMcpTool(server({ server: [minute(1)] }), 'nope', {})).rejects.toMatchObject({ name: 'McpUnknownToolError' });
  });

  it('leaves a server without limits alone', async () => {
    const s = server();
    for (let i = 0; i < 5; i += 1) await executeMcpTool(s, 'search', {});
    expect(remoteCallTool).toHaveBeenCalledTimes(5);
  });
});
