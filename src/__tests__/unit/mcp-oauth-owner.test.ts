/**
 * Whose OAuth connection an MCP call uses (lib/services/mcp/oauth/owner.ts): the connection mode of a server, the
 * decision for each kind of caller under each deployment policy, the owner a person managing the server acts as, the
 * refusal error, and the e-mail that tells a person where to connect (when, to whom, once a day, in their tenant).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IMcpServer } from '@/lib/database';
import type { ConsoleIdentityCaller } from '@/lib/iam/consoleIdentity';

const store = vi.hoisted(() => ({
  users: new Map<string, { _id: string; tenantId: string; email?: string; name?: string; status?: string }>(),
  tenants: new Map<string, { _id: string; dbName: string }>(),
  scopes: [] as string[],
  claims: new Map<string, number>(),
  mails: [] as Array<{ to: string; template: string; data: Record<string, unknown> }>,
}));

vi.mock('@/lib/database', () => {
  let scope = '';
  const db = {
    async findTenantById(id: string) {
      return store.tenants.get(id) ?? null;
    },
    async findUserById(id: string) {
      const user = store.users.get(id);
      // Users live in their tenant's database: another tenant's scope does not see them.
      return user && store.tenants.get(user.tenantId)?.dbName === scope ? { ...user } : null;
    },
    // The claim is decided by the database (its own parity test is scheduler-claim-parity; the e-mail's, mcp-oauth-notice-claim).
    async claimSchedulerLease(key: string, now: Date, expiresAt: Date) {
      const held = store.claims.get(`${scope}:${key}`);
      if (held && held > now.getTime()) return false;
      store.claims.set(`${scope}:${key}`, expiresAt.getTime());
      return true;
    },
  };
  return {
    getDatabase: async () => db,
    runWithTenantScope: async (tenantDbName: string, fn: (d: typeof db) => unknown) => {
      scope = tenantDbName;
      store.scopes.push(tenantDbName);
      return fn(db);
    },
  };
});

vi.mock('@/lib/email/mailer', () => ({
  sendEmail: vi.fn(async (to: string, template: string, data: Record<string, unknown>) => {
    store.mails.push({ to, template, data });
    return true;
  }),
}));

import {
  decideMcpOAuthOwner,
  mcpOAuthCanAsk,
  mcpOAuthConnectionModeOf,
  mcpOAuthConnectUrl,
  mcpOAuthHubOwnerOf,
  noteMcpOAuthRequired,
  refusalError,
  resetMcpOAuthNotifications,
} from '@/lib/services/mcp/oauth/owner';
import { McpOAuthRequiredError, mcpOAuthRequiredOfMessage } from '@/lib/services/mcp/errors';
import { __resetMcpConnectLinkResolverForTests, registerMcpConnectLinkResolver } from '@/enterprise/mcp-connect-links';
import type { AppConfig } from '@/lib/core/config';
import type { McpOAuthConnectionMode } from '@/lib/database';

type Policy = AppConfig['mcp']['oauth'];

const TENANT = 'tenant-1';
const POLICY: Policy = {
  defaultConnectionMode: 'tenant',
  tenantFallback: false,
  unattendedRuns: 'deny',
  personChannels: 'own',
  notifyRefused: true,
  authorizeTimeoutSeconds: 900,
};
const policy = (over: Partial<Policy> = {}): Policy => ({ ...POLICY, ...over });

function server(connectionMode?: McpOAuthConnectionMode, grant: 'authorization_code' | 'client_credentials' = 'authorization_code'): IMcpServer {
  return {
    _id: 'server-1',
    tenantId: TENANT,
    projectId: 'proj-1',
    key: 'crm',
    name: 'CRM',
    sourceType: 'remote',
    remoteConfig: { url: 'https://mcp.example.com/mcp', transport: 'streamable-http' },
    tools: [],
    upstreamAuth: {
      type: 'oauth2',
      oauth: {
        grant,
        registration: 'manual',
        clientId: 'client',
        clientAuth: 'none',
        authorizationEndpoint: 'https://auth.example.com/authorize',
        tokenEndpoint: 'https://auth.example.com/token',
        scopes: [],
        ...(connectionMode ? { connectionMode } : {}),
      },
    },
    status: 'active',
    endpointSlug: 'crm',
    createdBy: 'admin-1',
  } as IMcpServer;
}

/** `userId: null` = a call without a person. */
const caller = (source: ConsoleIdentityCaller['source'], userId: string | null = 'user-1'): ConsoleIdentityCaller =>
  ({ source, ...(userId ? { userId } : {}), agentKey: 'helper' }) as ConsoleIdentityCaller;

const tenantOwner = { ownerType: 'tenant' as const, ownerId: TENANT };
const own = (userId = 'user-1') => ({ kind: 'connection', owner: { ownerType: 'user', ownerId: userId } });

beforeEach(() => {
  store.users.clear();
  store.tenants.clear();
  store.scopes.length = 0;
  store.claims.clear();
  store.mails.length = 0;
  resetMcpOAuthNotifications();
});

describe('MCP OAuth connection mode', () => {
  it('follows the server, else the deployment default', () => {
    expect(mcpOAuthConnectionModeOf(server(), policy())).toBe('tenant');
    expect(mcpOAuthConnectionModeOf(server(), policy({ defaultConnectionMode: 'user' }))).toBe('user');
    expect(mcpOAuthConnectionModeOf(server('user'), policy())).toBe('user');
    expect(mcpOAuthConnectionModeOf(server('tenant'), policy({ defaultConnectionMode: 'user' }))).toBe('tenant');
  });

  it('is always tenant for a client-credentials client: there is no person to sign in', () => {
    expect(mcpOAuthConnectionModeOf(server('user', 'client_credentials'), policy())).toBe('tenant');
  });

  it('reads user_then_tenant as user while the deployment keeps the fallback off', () => {
    expect(mcpOAuthConnectionModeOf(server('user_then_tenant'), policy())).toBe('user');
    expect(mcpOAuthConnectionModeOf(server('user_then_tenant'), policy({ tenantFallback: true }))).toBe('user_then_tenant');
  });
});

describe('MCP OAuth owner decision', () => {
  it('uses the shared connection for every caller of a tenant server, a trigger included', () => {
    for (const source of ['portal', 'api', 'mcp', 'trigger'] as const) {
      expect(decideMcpOAuthOwner(server('tenant'), caller(source), policy())).toEqual({ kind: 'connection', owner: tenantOwner });
    }
    expect(decideMcpOAuthOwner(server('tenant'), undefined, policy())).toEqual({ kind: 'connection', owner: tenantOwner });
  });

  it('uses the person\'s own connection in front of them (portal, playground, console)', () => {
    for (const source of ['portal', 'playground', 'console'] as const) {
      expect(decideMcpOAuthOwner(server('user'), caller(source), policy())).toEqual(own());
    }
  });

  it('uses the person\'s own connection on a channel, the API or an MCP client by default, and refuses with "deny"', () => {
    for (const source of ['messaging', 'api', 'mcp', 'a2a', 'realtime'] as const) {
      expect(decideMcpOAuthOwner(server('user'), caller(source), policy())).toEqual(own());
      expect(decideMcpOAuthOwner(server('user'), caller(source), policy({ personChannels: 'deny' })))
        .toEqual({ kind: 'refused', reason: 'channel_denied', userId: 'user-1' });
    }
  });

  it('refuses a run nobody is present for (trigger, flow, no source), borrowing nobody\'s account', () => {
    expect(decideMcpOAuthOwner(server('user'), caller('trigger'), policy())).toEqual({ kind: 'refused', reason: 'unattended', userId: 'user-1' });
    expect(decideMcpOAuthOwner(server('user'), caller(undefined), policy())).toEqual({ kind: 'refused', reason: 'unattended', userId: 'user-1' });
    expect(decideMcpOAuthOwner(server('user'), undefined, policy())).toEqual({ kind: 'refused', reason: 'unattended' });
  });

  it('lets a trigger use its accountable person\'s connection only when the deployment says so', () => {
    expect(decideMcpOAuthOwner(server('user'), caller('trigger'), policy({ unattendedRuns: 'accountable_user' }))).toEqual(own());
    // A flow or background run still has nobody accountable.
    expect(decideMcpOAuthOwner(server('user'), caller(undefined), policy({ unattendedRuns: 'accountable_user' })))
      .toEqual({ kind: 'refused', reason: 'unattended', userId: 'user-1' });
  });

  it('refuses a call without a person who can sign in (no user, a system or agent id)', () => {
    for (const userId of [null, 'system:scheduler', 'agent:helper', 'a2a-public']) {
      expect(decideMcpOAuthOwner(server('user'), caller('portal', userId), policy())).toEqual({ kind: 'refused', reason: 'no_person' });
      expect(decideMcpOAuthOwner(server('user'), caller('mcp', userId), policy())).toEqual({ kind: 'refused', reason: 'no_person' });
    }
  });

  it('with the fallback on: the person\'s own connection with the shared one behind it, and the shared one instead of a refusal', () => {
    const fallbackPolicy = policy({ tenantFallback: true });
    expect(decideMcpOAuthOwner(server('user_then_tenant'), caller('portal'), fallbackPolicy))
      .toEqual({ ...own(), fallback: tenantOwner });
    expect(decideMcpOAuthOwner(server('user_then_tenant'), caller('trigger'), fallbackPolicy)).toEqual({ kind: 'connection', owner: tenantOwner });
    expect(decideMcpOAuthOwner(server('user_then_tenant'), caller('portal', null), fallbackPolicy)).toEqual({ kind: 'connection', owner: tenantOwner });
    // The fallback switch off: the same server refuses.
    expect(decideMcpOAuthOwner(server('user_then_tenant'), caller('trigger'), policy()).kind).toBe('refused');
  });

  it('can ask only a person in front of a screen', () => {
    expect(mcpOAuthCanAsk(caller('portal'))).toBe(true);
    expect(mcpOAuthCanAsk(caller('console'))).toBe(true);
    expect(mcpOAuthCanAsk(caller('mcp'))).toBe(false);
    expect(mcpOAuthCanAsk(caller('trigger'))).toBe(false);
    expect(mcpOAuthCanAsk(caller('portal', 'system:x'))).toBe(false);
    expect(mcpOAuthCanAsk(undefined)).toBe(false);
  });
});

describe('MCP OAuth owner in MCP Hub', () => {
  it('is the shared connection on a tenant server, else the administrator\'s own', () => {
    expect(mcpOAuthHubOwnerOf(server('tenant'), 'admin-1', policy())).toEqual({ owner: tenantOwner });
    expect(mcpOAuthHubOwnerOf(server('user'), 'admin-1', policy())).toEqual({ owner: { ownerType: 'user', ownerId: 'admin-1' } });
    expect(mcpOAuthHubOwnerOf(server('user_then_tenant'), 'admin-1', policy({ tenantFallback: true })))
      .toEqual({ owner: { ownerType: 'user', ownerId: 'admin-1' }, fallback: tenantOwner });
    // No person (a system actor): the shared one.
    expect(mcpOAuthHubOwnerOf(server('user'), 'system:sync', policy())).toEqual({ owner: tenantOwner });
  });
});

describe('MCP OAuth refusal', () => {
  it('is an auth_required error for the person, whose message a routed call can read back', () => {
    const error = refusalError(server('user'), { kind: 'refused', reason: 'no_person' });
    expect(error).toBeInstanceOf(McpOAuthRequiredError);
    expect(error.code).toBe('auth_required');
    expect(error.detail).toMatchObject({ serverId: 'server-1', serverKey: 'crm', ownerType: 'user', reason: 'no_person' });
    expect(mcpOAuthRequiredOfMessage(error.message)).toEqual({ ownerType: 'user', reason: 'no_person' });
    expect(mcpOAuthRequiredOfMessage('Upstream failed')).toBeNull();
  });

  it('links to the person\'s connections page for this server, with no state in it', () => {
    const url = mcpOAuthConnectUrl('server/1');
    expect(url).toMatch(/\/dashboard\/account\/connections\?server=server%2F1$/);
    expect(url).not.toMatch(/state=|code=/);
  });
});

describe('MCP OAuth e-mail to the person', () => {
  const required = (ownerType: 'user' | 'tenant', reason: 'not_connected' | 'unattended' = 'unattended') =>
    new McpOAuthRequiredError({ serverId: 'server-1', serverKey: 'crm', serverName: 'CRM', ownerType, reason });
  const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

  beforeEach(() => {
    store.tenants.set(TENANT, { _id: TENANT, dbName: 'tenant_one' });
    store.tenants.set('tenant-2', { _id: 'tenant-2', dbName: 'tenant_two' });
    store.users.set('user-1', { _id: 'user-1', tenantId: TENANT, email: 'person@example.com', name: 'Person' });
  });

  it('tells the person where to connect once a day per server, read in the server\'s tenant', async () => {
    noteMcpOAuthRequired(server('user'), caller('trigger'), required('user'), policy());
    noteMcpOAuthRequired(server('user'), caller('trigger'), required('user'), policy());
    await flush();
    expect(store.mails).toHaveLength(1);
    expect(store.mails[0]).toMatchObject({
      to: 'person@example.com',
      template: 'mcp-oauth-connect',
      data: { name: 'Person', serverName: 'CRM', agentKey: 'helper', unattended: true },
    });
    expect(String(store.mails[0].data.connectUrl)).toMatch(/\/dashboard\/account\/connections\?server=server-1$/);
    // The person is read and the day's claim taken, both in the server's tenant.
    expect(store.scopes).toEqual(['tenant_one', 'tenant_one']);
  });

  it('links to a portal of the person\'s that uses the server when there is one, asked in the server\'s tenant', async () => {
    const asked: unknown[] = [];
    registerMcpConnectLinkResolver(async (input) => {
      asked.push(input);
      return 'https://acme.portal.example.test/help?mcp=server-1';
    });
    try {
      noteMcpOAuthRequired(server('user'), caller('trigger'), required('user'), policy());
      await flush();
      expect(store.mails).toHaveLength(1);
      expect(store.mails[0].data.connectUrl).toBe('https://acme.portal.example.test/help?mcp=server-1');
      expect(asked).toEqual([{ tenantId: TENANT, tenantDbName: 'tenant_one', userId: 'user-1', serverId: 'server-1' }]);
    } finally {
      __resetMcpConnectLinkResolverForTests();
    }
  });

  it('sends nothing in front of the person, to an MCP client, for a shared connection, or when turned off', async () => {
    noteMcpOAuthRequired(server('user'), caller('portal'), required('user', 'not_connected'), policy());
    noteMcpOAuthRequired(server('user'), caller('mcp'), required('user', 'not_connected'), policy());
    noteMcpOAuthRequired(server('user'), caller('trigger'), required('tenant'), policy());
    noteMcpOAuthRequired(server('user'), caller('trigger'), required('user'), policy({ notifyRefused: false }));
    noteMcpOAuthRequired(server('user'), caller('trigger', 'system:x'), required('user'), policy());
    await flush();
    expect(store.mails).toHaveLength(0);
  });

  it('sends nothing to a person of another tenant, or a disabled one', async () => {
    store.users.set('user-2', { _id: 'user-2', tenantId: 'tenant-2', email: 'other@example.com' });
    store.users.set('user-3', { _id: 'user-3', tenantId: TENANT, email: 'gone@example.com', status: 'disabled' });
    noteMcpOAuthRequired(server('user'), caller('trigger', 'user-2'), required('user'), policy());
    noteMcpOAuthRequired(server('user'), caller('trigger', 'user-3'), required('user'), policy());
    await flush();
    expect(store.mails).toHaveLength(0);
  });
});
