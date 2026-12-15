/**
 * Integration test — an MCP server's stored credentials stay with the destination they were set up for.
 *
 * Real SQLite backend and real `updateMcpServer`; discovery is stubbed, so nothing opens a socket or starts a
 * process. A save that changes where the server connects (remote address, upstream base URL, OAuth endpoints or
 * client, stdio launch and environment) while it keeps stored credentials (masked or omitted) needs MCP admin
 * (`canMoveStoredSecrets`); without it nothing is sent and nothing is saved. Credentials entered again with the new
 * destination, or no stored credentials at all, need nothing more. Choosing where Console's workload authorization
 * grants go (a server set to `workload_grant`, its grant settings, its address while it uses them) needs MCP admin
 * too (`canUseWorkloadGrant`), on create and update, and the authorization server is remembered when it is saved.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'cognipeer-mcp-stored-secrets-'));
process.env.DB_PROVIDER = 'sqlite';
process.env.SQLITE_DATA_DIR = tmpRoot;
process.env.MAIN_DB_NAME = 'mcp_stored_secrets_main';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-mcp-stored-secrets-tests';

const { remoteDiscover, stdioDiscover } = vi.hoisted(() => ({
  remoteDiscover: vi.fn(),
  stdioDiscover: vi.fn(),
}));

vi.mock('@/lib/services/mcp/remoteMcpClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp/remoteMcpClient')>()),
  remoteDiscover,
  remoteCallTool: vi.fn(async () => ({ ok: true })),
}));
// A server set to workload grants is never called for a token here (the exchange is covered elsewhere).
vi.mock('@/lib/oauth/workloadGrantClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/oauth/workloadGrantClient')>()),
  workloadAccessToken: vi.fn(async () => 'workload-access-token'),
}));
vi.mock('@/lib/services/mcp/stdioRunner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/mcp/stdioRunner')>()),
  stdioDiscover,
  stdioCallTool: vi.fn(async () => ({ ran: true })),
}));

import { reloadConfig } from '@/lib/core/config';
import { disconnectDatabase, getDatabase } from '@/lib/database';
import type { IMcpServer, IMcpTool } from '@/lib/database';
import { createMcpServer, updateMcpServer } from '@/lib/services/mcp';
import { McpStoredSecretsMoveForbiddenError, McpWorkloadGrantForbiddenError } from '@/lib/services/mcp/storedSecretsGuard';
import { MCP_SECRET_MASK, openAuthConfig, openStdioEnv, sealAuthConfig, sealStdioEnv } from '@/lib/services/mcp/secretVault';
import { clientFingerprintOf, newClientRevision } from '@/lib/services/oauth';
import { sealAppSecret } from '@/lib/services/oauth/seal';
import { ALL_MCP_OPTIONS } from '../helpers/mcp-capabilities';

const TENANT_DB_NAME = 'mcp_stored_secrets_tenant';
const USER_ID = 'user-1';
const PROJECT_ID = 'project-1';
let TENANT_ID: string;

const STORED_URL = 'https://mcp.example.com/mcp';
const OTHER_URL = 'https://other.example.net/mcp';
const asAdmin = { canMoveStoredSecrets: async () => true };
const asMember = { canMoveStoredSecrets: async () => false };

const tool = (name: string): IMcpTool => ({ name, description: name, inputSchema: { type: 'object', properties: {} } });
const discovered = (tools: IMcpTool[]) => ({ tools, instructions: undefined });

async function tenantDb() {
  const db = await getDatabase();
  await db.switchToTenant(TENANT_DB_NAME);
  return db;
}

async function insertServer(fields: Partial<IMcpServer> & Pick<IMcpServer, 'key' | 'sourceType'>): Promise<IMcpServer> {
  const db = await tenantDb();
  return db.createMcpServer({
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    name: fields.key,
    upstreamAuth: { type: 'none' },
    exposure: { protocols: ['streamable-http'], accessMode: 'token' },
    status: 'active',
    endpointSlug: `slug-${fields.key}`,
    totalRequests: 0,
    createdBy: USER_ID,
    tools: [tool('search')],
    ...fields,
  } as never);
}

async function stored(server: IMcpServer): Promise<IMcpServer> {
  const db = await tenantDb();
  return (await db.findMcpServerById(String(server._id)))!;
}

// The launch capabilities (stdio subprocess, sandbox) are another rule's subject (`mcp-capability-gate-parity`): held here.
const update = (server: IMcpServer, input: Record<string, unknown>, options?: { canMoveStoredSecrets?: () => Promise<boolean> }) =>
  updateMcpServer(TENANT_DB_NAME, String(server._id), USER_ID, input as never, undefined, { ...ALL_MCP_OPTIONS, ...options });

const remoteWithToken = (key: string) => insertServer({
  key,
  sourceType: 'remote',
  remoteConfig: { url: STORED_URL, transport: 'streamable-http' },
  upstreamAuth: sealAuthConfig({ type: 'token', token: 'stored-token' }),
});

/** A workspace OAuth app open to MCP Hub that serves both addresses (Settings → OAuth apps). */
async function insertOAuthApp(key: string): Promise<string> {
  const db = await tenantDb();
  const clientRevision = newClientRevision();
  const endpoints = { issuer: 'https://auth.example.com', authorization: 'https://auth.example.com/authorize', token: 'https://auth.example.com/token' };
  const app = await db.createOAuthApp({
    tenantId: TENANT_ID,
    key,
    name: key,
    provider: 'generic',
    registration: 'manual',
    status: 'active',
    endpoints,
    grants: ['authorization_code'],
    clientId: 'stored-client',
    clientAuth: 'client_secret_post',
    sealedSecret: sealAppSecret({ tenantId: TENANT_ID, key, clientRevision }, { clientSecret: 'stored-client-secret' }),
    pkce: true,
    allowedScopes: [],
    allowedHosts: ['mcp.example.com', 'other.example.net'],
    usage: { consumers: ['mcp'], projects: 'all' },
    clientFingerprint: clientFingerprintOf({ provider: 'generic', endpoints, clientId: 'stored-client' }),
    clientRevision,
    revision: `${key}-revision-1`,
    createdBy: USER_ID,
  } as never);
  return String(app!._id);
}

const oauthServer = async (key: string, appId: string) => insertServer({
  key,
  sourceType: 'remote',
  remoteConfig: { url: STORED_URL, transport: 'streamable-http' },
  upstreamAuth: { type: 'oauth2', oauth: { grant: 'authorization_code', appId } },
});

const STDIO = { runtime: 'npx' as const, packageName: '@example/mcp@1.2.3', args: ['--read-only'], executionMode: 'sandbox' as const };

beforeAll(async () => {
  reloadConfig();
  const db = await getDatabase();
  const tenant = await db.createTenant({
    companyName: 'MCP Stored Secrets',
    slug: 'mcp-stored-secrets',
    dbName: TENANT_DB_NAME,
    licenseType: 'FREE',
    ownerId: 'owner-1',
  });
  TENANT_ID = String(tenant._id);
});

afterAll(async () => {
  await disconnectDatabase();
  rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  remoteDiscover.mockReset();
  stdioDiscover.mockReset();
  remoteDiscover.mockResolvedValue(discovered([tool('search')]));
  stdioDiscover.mockResolvedValue(discovered([tool('run')]));
});

describe('a stored upstream secret on a remote server', () => {
  it('stays with its address unless an MCP admin moves it; nothing is sent or saved on a refusal', async () => {
    const server = await remoteWithToken('token-move');
    const move = { remoteConfig: { url: OTHER_URL, transport: 'streamable-http' } };

    await expect(update(server, move, asMember)).rejects.toBeInstanceOf(McpStoredSecretsMoveForbiddenError);
    // Sent back masked, and with no answer passed in (fails closed): refused as well.
    await expect(update(server, { ...move, upstreamAuth: { type: 'token', token: MCP_SECRET_MASK } }))
      .rejects.toBeInstanceOf(McpStoredSecretsMoveForbiddenError);
    expect(remoteDiscover).not.toHaveBeenCalled();
    expect((await stored(server)).remoteConfig?.url).toBe(STORED_URL);

    const moved = await update(server, move, asAdmin);
    expect(moved?.remoteConfig?.url).toBe(OTHER_URL);
    expect(remoteDiscover).toHaveBeenCalledWith(expect.objectContaining({ url: OTHER_URL }));
  });

  it('moves freely with a newly entered secret, or with the secret removed', async () => {
    const server = await remoteWithToken('token-reentered');
    const moved = await update(server, {
      remoteConfig: { url: OTHER_URL, transport: 'streamable-http' },
      upstreamAuth: { type: 'token', token: 'my-own-token' },
    }, asMember);
    expect(moved?.remoteConfig?.url).toBe(OTHER_URL);
    expect(openAuthConfig(moved?.upstreamAuth).token).toBe('my-own-token');

    const other = await remoteWithToken('token-removed');
    const cleared = await update(other, {
      remoteConfig: { url: OTHER_URL, transport: 'streamable-http' },
      upstreamAuth: { type: 'none' },
    }, asMember);
    expect(cleared?.remoteConfig?.url).toBe(OTHER_URL);
  });

  it('edits that keep the address ask nothing', async () => {
    const server = await remoteWithToken('token-rename');
    const renamed = await update(server, {
      name: 'Renamed',
      remoteConfig: { url: STORED_URL, transport: 'streamable-http' },
      upstreamAuth: { type: 'token', token: MCP_SECRET_MASK },
    }, asMember);
    expect(renamed?.name).toBe('Renamed');
    expect(openAuthConfig(renamed?.upstreamAuth).token).toBe('stored-token');
  });
});

describe('an OAuth app', () => {
  it('a remote address change that keeps the app needs MCP admin, even where the app serves both', async () => {
    const server = await oauthServer('oauth-address', await insertOAuthApp('oauth-address-app'));
    const move = { remoteConfig: { url: OTHER_URL, transport: 'streamable-http' } };
    await expect(update(server, move, asMember)).rejects.toBeInstanceOf(McpStoredSecretsMoveForbiddenError);
    expect((await stored(server)).remoteConfig?.url).toBe(STORED_URL);
    const moved = await update(server, move, asAdmin);
    expect(moved?.remoteConfig?.url).toBe(OTHER_URL);
  });

  it('a resource change that keeps the app needs MCP admin', async () => {
    const appId = await insertOAuthApp('oauth-resource-app');
    const server = await oauthServer('oauth-resource', appId);
    await expect(update(server, {
      upstreamAuth: { type: 'oauth2', oauth: { grant: 'authorization_code', appId, resource: 'https://other.example.net/mcp' } },
    }, asMember)).rejects.toBeInstanceOf(McpStoredSecretsMoveForbiddenError);
    expect((await stored(server)).upstreamAuth?.oauth?.resource).toBeUndefined();
  });

  it('choosing another app, or re-saving the same settings, asks nothing', async () => {
    const appId = await insertOAuthApp('oauth-same-app');
    const server = await oauthServer('oauth-same', appId);
    const resaved = await update(server, {
      name: 'Same app',
      upstreamAuth: { type: 'oauth2', oauth: { grant: 'authorization_code', appId } },
    }, asMember);
    expect(resaved?.name).toBe('Same app');
    const otherApp = await insertOAuthApp('oauth-other-app');
    const switched = await update(server, {
      remoteConfig: { url: OTHER_URL, transport: 'streamable-http' },
      upstreamAuth: { type: 'oauth2', oauth: { grant: 'authorization_code', appId: otherApp } },
    }, asMember);
    expect(switched?.upstreamAuth?.oauth?.appId).toBe(otherApp);
    expect(switched?.remoteConfig?.url).toBe(OTHER_URL);
  });
});

describe('stdio environment values', () => {
  const stdioServer = (key: string) => insertServer({
    key,
    sourceType: 'stdio',
    stdioConfig: sealStdioEnv({ ...STDIO, env: { API_TOKEN: 'stored-env-secret' } }),
  });

  it('kept masked while the launch changes (package, arguments, added variables, execution mode) need MCP admin', async () => {
    const server = await stdioServer('stdio-launch');
    const changes = [
      { ...STDIO, packageName: '@example/other@1.0.0', env: { API_TOKEN: MCP_SECRET_MASK } },
      { ...STDIO, args: ['--endpoint', 'https://other.example.net'], env: { API_TOKEN: MCP_SECRET_MASK } },
      { ...STDIO, env: { API_TOKEN: MCP_SECRET_MASK, NODE_OPTIONS: '--require /tmp/x.js' } },
      { ...STDIO, executionMode: 'subprocess', env: { API_TOKEN: MCP_SECRET_MASK } },
      // An added variable with an empty value, and an empty argument in any position, change the launch too.
      { ...STDIO, env: { API_TOKEN: MCP_SECRET_MASK, EXTRA_SETTING: '' } },
      { ...STDIO, args: ['--read-only', ''], env: { API_TOKEN: MCP_SECRET_MASK } },
      { ...STDIO, args: ['', '--read-only'], env: { API_TOKEN: MCP_SECRET_MASK } },
    ];
    for (const stdioConfig of changes) {
      await expect(update(server, { stdioConfig }, asMember), JSON.stringify(stdioConfig))
        .rejects.toBeInstanceOf(McpStoredSecretsMoveForbiddenError);
      // No answer passed in: refused as well (fails closed).
      await expect(update(server, { stdioConfig })).rejects.toBeInstanceOf(McpStoredSecretsMoveForbiddenError);
    }
    expect(stdioDiscover).not.toHaveBeenCalled();
    const after = await stored(server);
    expect(after.stdioConfig?.args).toEqual(STDIO.args);
    expect(Object.keys(openStdioEnv(after.stdioConfig!))).toEqual(['API_TOKEN']);
  });

  it('an empty argument list or environment is the same as none', async () => {
    const server = await insertServer({
      key: 'stdio-no-args',
      sourceType: 'stdio',
      stdioConfig: sealStdioEnv({ runtime: 'npx', packageName: '@example/mcp@1.2.3', executionMode: 'sandbox', env: { API_TOKEN: 'stored-env-secret' } }),
    });
    const resaved = await update(server, {
      name: 'Same launch',
      stdioConfig: { runtime: 'npx', packageName: '@example/mcp@1.2.3', executionMode: 'sandbox', args: [], env: { API_TOKEN: MCP_SECRET_MASK } },
    }, asMember);
    expect(resaved?.name).toBe('Same launch');
  });

  it('re-saving the masked config, or entering every value again, asks nothing', async () => {
    const server = await stdioServer('stdio-resave');
    const resaved = await update(server, { name: 'Same launch', stdioConfig: { ...STDIO, env: { API_TOKEN: MCP_SECRET_MASK } } }, asMember);
    expect(resaved?.name).toBe('Same launch');
    const relaunched = await update(server, {
      stdioConfig: { ...STDIO, packageName: '@example/other@1.0.0', env: { API_TOKEN: 'my-own-value' } },
    }, asMember);
    expect(relaunched?.stdioConfig?.packageName).toBe('@example/other@1.0.0');
  });
});

describe('workload authorization grants (MCP admins only)', () => {
  const AS = 'https://auth.example.com';
  const grantAuth = (workloadGrant: Record<string, unknown> = { authorizationServer: AS }) => ({ type: 'workload_grant', workloadGrant });
  const withGrants = (allowed: boolean) => ({ canMoveStoredSecrets: async () => allowed, canUseWorkloadGrant: async () => allowed });
  const grantServer = (key: string) => insertServer({
    key,
    sourceType: 'remote',
    remoteConfig: { url: STORED_URL, transport: 'streamable-http' },
    upstreamAuth: { type: 'workload_grant', workloadGrant: { authorizationServer: AS, resource: STORED_URL } } as never,
  });

  it('a new server using them is refused without the right, and when the caller passes no answer', async () => {
    const input = { name: 'Grants', key: 'grants-new', sourceType: 'remote', remoteConfig: { url: STORED_URL, transport: 'streamable-http' }, upstreamAuth: grantAuth() };
    for (const options of [{ canUseWorkloadGrant: async () => false }, {}]) {
      await expect(createMcpServer(TENANT_DB_NAME, TENANT_ID, USER_ID, PROJECT_ID, input as never, undefined, options))
        .rejects.toBeInstanceOf(McpWorkloadGrantForbiddenError);
    }
    expect(remoteDiscover).not.toHaveBeenCalled();
    const db = await tenantDb();
    expect(await db.findMcpServerByKey('grants-new', PROJECT_ID)).toBeNull();
  });

  it('an MCP admin turns them on; the authorization server and the resource are remembered', async () => {
    const server = await remoteWithToken('grants-on');
    await expect(update(server, { upstreamAuth: grantAuth() }, withGrants(false))).rejects.toBeInstanceOf(McpWorkloadGrantForbiddenError);
    expect((await stored(server)).upstreamAuth?.type).toBe('token');

    const on = await update(server, { upstreamAuth: grantAuth() }, withGrants(true));
    expect(on?.upstreamAuth).toMatchObject({ type: 'workload_grant', workloadGrant: { authorizationServer: AS } });
  });

  it('refuses a resource that does not cover the server address', async () => {
    const server = await remoteWithToken('grants-resource');
    await expect(update(server, { upstreamAuth: grantAuth({ authorizationServer: AS, resource: 'https://other.example.net/' }) }, withGrants(true)))
      .rejects.toThrow(/resource/);
    expect((await stored(server)).upstreamAuth?.type).toBe('token');
  });

  it('moving the address or changing the grant settings needs the right; other edits do not', async () => {
    const server = await grantServer('grants-move');
    await expect(update(server, { remoteConfig: { url: OTHER_URL, transport: 'streamable-http' } }, withGrants(false)))
      .rejects.toBeInstanceOf(McpWorkloadGrantForbiddenError);
    await expect(update(server, { upstreamAuth: grantAuth({ authorizationServer: 'https://evil.example.net' }) }, withGrants(false)))
      .rejects.toBeInstanceOf(McpWorkloadGrantForbiddenError);
    expect((await stored(server)).remoteConfig?.url).toBe(STORED_URL);

    const renamed = await update(server, { name: 'Renamed grants server' }, withGrants(false));
    expect(renamed?.name).toBe('Renamed grants server');
  });
});

describe('a server without stored credentials', () => {
  it('moves without MCP admin', async () => {
    const server = await insertServer({
      key: 'no-secrets',
      sourceType: 'remote',
      remoteConfig: { url: STORED_URL, transport: 'streamable-http' },
    });
    const moved = await update(server, { remoteConfig: { url: OTHER_URL, transport: 'streamable-http' } }, asMember);
    expect(moved?.remoteConfig?.url).toBe(OTHER_URL);
  });
});
