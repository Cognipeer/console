/**
 * The token of an `oauth2` MCP upstream at call time (lib/services/mcp/oauth/resolver.ts): a connection of the
 * server's workspace OAuth app, resolved by the registry (lib/services/oauth/resolver.ts), and the remote client's
 * 401 retry. Real SQLite, a local mock authorization server and MCP server (helpers/mockOAuthMcp.ts): renewal before
 * the token ends, one renewal and one retry on a 401, a refused grant ending in `auth_required`, the shared fallback,
 * the stored token while the authorization server is down, a token without a refresh token, the resource a grant was
 * made for, what only an administrator can fix, and no token in error texts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'cognipeer-mcp-oauth-resolver-'));
process.env.DB_PROVIDER = 'sqlite';
process.env.SQLITE_DATA_DIR = tmpRoot;
process.env.MAIN_DB_NAME = 'mcp_oauth_resolver_main';
process.env.OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK = 'false';

import { reloadConfig } from '@/lib/core/config';
import {
  disconnectDatabase,
  getDatabase,
  runWithTenantScope,
  type DatabaseProvider,
  type IMcpServer,
  type IOAuthApp,
  type IOAuthConnection,
} from '@/lib/database';
import { accountKeyOf, clientFingerprintOf, newClientRevision } from '@/lib/services/oauth';
import { openCredential, sealAppSecret, sealCredential } from '@/lib/services/oauth/seal';
import { mcpOAuthAuthProvider, resolveMcpOAuthToken } from '@/lib/services/mcp/oauth/resolver';
import { isMcpOAuthRequiredError, isMcpServerConfigError, McpOAuthRequiredError, McpUpstreamError } from '@/lib/services/mcp/errors';
import { remoteCallTool, remoteListTools } from '@/lib/services/mcp/remoteMcpClient';
import { startMockOAuthMcp, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, type MockOAuthMcp } from '../helpers/mockOAuthMcp';

const TENANT_DB_NAME = 'mcp_oauth_resolver_tenant';
const TENANT = 'tenant-1';
const SHARED = { ownerType: 'tenant' as const, ownerId: TENANT };
const PERSON = { ownerType: 'user' as const, ownerId: 'user-9' };

let mock: MockOAuthMcp;
let db: DatabaseProvider;

beforeAll(async () => {
  reloadConfig();
  mock = await startMockOAuthMcp();
  db = await getDatabase();
  await db.createTenant({ companyName: 'Resolver', slug: 'resolver', dbName: TENANT_DB_NAME, licenseType: 'FREE', ownerId: 'admin-1' });
  await db.switchToTenant(TENANT_DB_NAME);
}, 60_000);

afterAll(async () => {
  await mock?.close();
  await disconnectDatabase();
  rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  mock.reset();
});

const inTenant = <T>(work: (scoped: DatabaseProvider) => Promise<T>) => runWithTenantScope(TENANT_DB_NAME, work);
const mockHost = () => new URL(mock.baseUrl).hostname;

/** A workspace app for the mock authorization server, open to MCP Hub (and to people's own servers). */
async function seedApp(over: Partial<IOAuthApp> = {}): Promise<IOAuthApp> {
  const key = `mock-${Math.random().toString(36).slice(2, 10)}`;
  const clientRevision = newClientRevision();
  const endpoints = { issuer: mock.baseUrl, authorization: mock.authorizeUrl, token: mock.tokenUrl, revocation: mock.revokeUrl };
  const created = await inTenant((scoped) => scoped.createOAuthApp({
    tenantId: TENANT,
    key,
    name: 'Salesforce app',
    provider: 'generic',
    registration: 'manual',
    status: 'active',
    endpoints,
    grants: ['authorization_code', 'client_credentials'],
    clientId: MOCK_CLIENT_ID,
    clientAuth: 'client_secret_post',
    sealedSecret: sealAppSecret({ tenantId: TENANT, key, clientRevision }, { clientSecret: MOCK_CLIENT_SECRET }),
    pkce: true,
    allowedScopes: ['mcp_api', 'refresh_token'],
    allowedHosts: [mockHost()],
    usage: { consumers: ['mcp', 'personal'], projects: 'all' },
    clientFingerprint: clientFingerprintOf({ provider: 'generic', endpoints, clientId: MOCK_CLIENT_ID }),
    clientRevision,
    revision: randomUUID(),
    createdBy: 'admin-1',
    ...over,
  }));
  return created!;
}

/** An MCP server that signs in with `app` (as stored; the resolver reads its settings only). */
function serverOf(app: IOAuthApp, over: Partial<IMcpServer> = {}, oauth: Record<string, unknown> = {}): IMcpServer {
  return {
    _id: `server-${String(app._id)}`,
    tenantId: TENANT,
    key: 'salesforce',
    name: 'Salesforce',
    sourceType: 'remote',
    remoteConfig: { url: mock.mcpUrl, transport: 'streamable-http' },
    tools: [],
    upstreamAuth: { type: 'oauth2', oauth: { grant: 'authorization_code', appId: String(app._id), scopes: ['mcp_api', 'refresh_token'], ...oauth } },
    status: 'active',
    endpointSlug: 'salesforce',
    createdBy: 'admin-1',
    ...over,
  } as IMcpServer;
}

interface SeedOptions {
  owner?: { ownerType: 'tenant' | 'user'; ownerId: string };
  expiresAt?: Date;
  refresh?: boolean;
  grant?: 'authorization_code' | 'client_credentials';
  status?: 'active' | 'needs_reauth';
  resource?: string;
}

/** Stores a connection as a sign-in would: an access token the MCP server takes, ending at `expiresAt`. */
async function seedConnection(app: IOAuthApp, over: SeedOptions = {}) {
  const accessToken = `seed-access-token-${Math.random().toString(36).slice(2)}-zzzz`;
  const refreshToken = over.refresh === false ? undefined : `seed-refresh-token-${Math.random().toString(36).slice(2)}`;
  mock.accessTokens.add(accessToken);
  if (refreshToken) mock.refreshTokens.add(refreshToken);
  const owner = over.owner ?? SHARED;
  const key = {
    tenantId: TENANT, appId: String(app._id), ownerType: owner.ownerType, ownerId: owner.ownerId,
    accountKey: accountKeyOf(over.resource), clientRevision: app.clientRevision,
  };
  const read = await inTenant((scoped) => scoped.findOAuthConnection(key.appId, key.ownerType, key.ownerId, key.accountKey));
  const stored = await inTenant((scoped) => scoped.putOAuthConnectionIfUnchanged({
    ...key,
    ...(over.resource ? { resource: over.resource } : {}),
    status: over.status ?? 'active',
    grant: over.grant ?? 'authorization_code',
    credential: sealCredential(key, { accessToken, ...(refreshToken ? { refreshToken } : {}), tokenType: 'Bearer' }),
    scopes: ['mcp_api', 'refresh_token'],
    ...(over.expiresAt ? { expiresAt: over.expiresAt, expirySource: 'expires_in' as const } : {}),
    connectedAt: new Date(Date.now() - 60 * 60_000),
    connectedBy: 'admin-1',
    revision: randomUUID(),
  }, read ? { _id: String(read._id), revision: read.revision } : null));
  return { accessToken, refreshToken, id: String(stored!._id) };
}

const stored = async (id: string) => (await inTenant((scoped) => scoped.findOAuthConnectionById(id))) as IOAuthConnection;
const storedCredential = async (id: string) => openCredential(await stored(id))!;
/** The MCP resolver runs inside the tenant the call is bound to (tool calls and routes bind it). */
const resolve = (server: IMcpServer, owner: typeof SHARED | typeof PERSON, options: Parameters<typeof resolveMcpOAuthToken>[2] = {}) =>
  inTenant(() => resolveMcpOAuthToken(server, owner, options));
const target = (server: IMcpServer, owner: typeof SHARED | typeof PERSON = SHARED, fallback?: typeof SHARED) => ({
  url: mock.mcpUrl,
  transport: 'streamable-http' as const,
  authProvider: mcpOAuthAuthProvider(server, owner, fallback ? { fallback } : {}),
});
const failureOf = (work: Promise<unknown>) => work.then(() => new Error('no error'), (error: unknown) => error as Error);

describe('MCP OAuth token resolver (on the OAuth app registry)', () => {
  it('uses the stored token while it is good, without asking the authorization server', async () => {
    const app = await seedApp();
    const { accessToken } = await seedConnection(app, { expiresAt: new Date(Date.now() + 60 * 60_000) });
    expect(await resolve(serverOf(app), SHARED)).toBe(accessToken);
    expect(mock.tokenRequests).toHaveLength(0);
  });

  it('renews a token that ends within a minute before the call, and stores the new one', async () => {
    const app = await seedApp();
    const { accessToken, refreshToken, id } = await seedConnection(app, { expiresAt: new Date(Date.now() + 30_000) });
    const renewed = await resolve(serverOf(app), SHARED);
    expect(renewed).not.toBe(accessToken);
    expect(mock.tokenRequests).toHaveLength(1);
    expect(mock.tokenRequests[0]).toMatchObject({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: MOCK_CLIENT_ID });
    expect((await storedCredential(id)).accessToken).toBe(renewed);
    // No rotation: the refresh token it was asked with is kept.
    expect((await storedCredential(id)).refreshToken).toBe(refreshToken);
    const row = await stored(id);
    expect(row.expirySource).toBe('expires_in');
    expect(new Date(row.expiresAt!).getTime()).toBeGreaterThan(Date.now() + 50 * 60_000);
    expect(row.lastRefreshedAt).toBeTruthy();
    expect(row.refreshLease ?? null).toBeNull();
  });

  it('renews once on a 401 and sends the call once more', async () => {
    const app = await seedApp();
    const { accessToken, id } = await seedConnection(app, { expiresAt: new Date(Date.now() + 60 * 60_000) });
    mock.invalidateAccessToken(accessToken);
    const result = await inTenant(() => remoteCallTool(target(serverOf(app)), 'soql_query', { q: 'SELECT Id FROM Account' }));
    expect(result).toBe('ran soql_query');
    expect(mock.mcpAuthorizations).toHaveLength(2);
    expect(mock.mcpAuthorizations[0]).toBe(`Bearer ${accessToken}`);
    expect(mock.mcpAuthorizations[1]).toBe(`Bearer ${(await storedCredential(id)).accessToken}`);
    expect(mock.tokenRequests).toHaveLength(1);
  });

  it('gives up after the one retry when the upstream refuses the renewed token too', async () => {
    mock.reset({ mcpRejectAll: true });
    const app = await seedApp();
    await seedConnection(app, { expiresAt: new Date(Date.now() + 60 * 60_000) });
    const error = await failureOf(inTenant(() => remoteCallTool(target(serverOf(app)), 'soql_query', {})));
    expect(error).toBeInstanceOf(McpUpstreamError);
    expect((error as McpUpstreamError).status).toBe(401);
    expect(mock.mcpAuthorizations).toHaveLength(2);
    expect(mock.tokenRequests).toHaveLength(1);
  });

  it('turns a refused refresh token into needs_reauth and auth_required, without calling again', async () => {
    const app = await seedApp();
    const { id } = await seedConnection(app, { expiresAt: new Date(Date.now() - 1_000) });
    mock.revokeAllRefreshTokens();
    const error = await failureOf(resolve(serverOf(app), SHARED));
    expect(isMcpOAuthRequiredError(error)).toBe(true);
    expect((error as McpOAuthRequiredError).detail).toMatchObject({ serverKey: 'salesforce', ownerType: 'tenant', reason: 'needs_reauth' });
    expect((error as McpOAuthRequiredError).code).toBe('auth_required');
    const row = await stored(id);
    expect(row.status).toBe('needs_reauth');
    expect(row.lastError).toMatchObject({ code: 'invalid_grant' });
    expect(JSON.stringify(row.lastError)).not.toContain('seed-refresh-token');

    const again = await failureOf(inTenant(() => remoteListTools(target(serverOf(app)))));
    expect(isMcpOAuthRequiredError(again)).toBe(true);
    expect(mock.tokenRequests).toHaveLength(1);
    expect(mock.mcpAuthorizations).toHaveLength(0);
  });

  it('says not_connected for an owner without a connection', async () => {
    const app = await seedApp();
    await seedConnection(app);
    const error = await failureOf(resolve(serverOf(app), PERSON));
    expect(error).toBeInstanceOf(McpOAuthRequiredError);
    expect((error as McpOAuthRequiredError).detail).toMatchObject({ ownerType: 'user', reason: 'not_connected', scopes: ['mcp_api', 'refresh_token'] });
    expect(error.message).toBe('OAuth sign-in required for MCP server "Salesforce": it is not connected; connect your account to continue');
  });

  it('uses the shared connection as the fallback only when the person has no connection at all', async () => {
    const app = await seedApp();
    const { accessToken: shared } = await seedConnection(app, { expiresAt: new Date(Date.now() + 60 * 60_000) });
    const result = await inTenant(() => remoteCallTool(target(serverOf(app), PERSON, SHARED), 'soql_query', {}));
    expect(result).toBeTruthy();
    expect(mock.mcpAuthorizations.at(-1)).toBe(`Bearer ${shared}`);

    // A person whose own connection needs a new sign-in is asked to sign in: the shared one does not stand in.
    await seedConnection(app, { owner: PERSON, status: 'needs_reauth', expiresAt: new Date(Date.now() + 60 * 60_000) });
    const calls = mock.mcpAuthorizations.length;
    const error = await failureOf(inTenant(() => remoteCallTool(target(serverOf(app), PERSON, SHARED), 'soql_query', {})));
    expect(isMcpOAuthRequiredError(error)).toBe(true);
    expect((error as McpOAuthRequiredError).detail).toMatchObject({ ownerType: 'user', reason: 'needs_reauth' });
    expect(mock.mcpAuthorizations.length).toBe(calls);
  });

  it('keeps using a token that has not ended yet while the authorization server is down, then renews once it is back', async () => {
    mock.reset({ tokenEndpointDown: true });
    const app = await seedApp();
    const { accessToken, id } = await seedConnection(app, { expiresAt: new Date(Date.now() + 30_000) });
    expect(await resolve(serverOf(app), SHARED)).toBe(accessToken);
    expect(await resolve(serverOf(app), SHARED)).toBe(accessToken);
    const down = await stored(id);
    expect(down.status).toBe('active');
    expect(down.lastError?.message).toBeTruthy();

    mock.options.tokenEndpointDown = false;
    const renewed = await resolve(serverOf(app), SHARED);
    expect(renewed).not.toBe(accessToken);
    expect((await stored(id)).lastError ?? null).toBeNull();
  });

  it('fails a call whose token has ended while the authorization server is down, without asking for a sign-in', async () => {
    mock.reset({ tokenEndpointDown: true });
    const app = await seedApp();
    const { id } = await seedConnection(app, { expiresAt: new Date(Date.now() - 1_000) });
    const error = await failureOf(resolve(serverOf(app), SHARED));
    expect(isMcpOAuthRequiredError(error)).toBe(false);
    expect(error.message).toMatch(/503|could not/);
    expect((await stored(id)).status).toBe('active');
  });

  it('uses the current token while another node holds the renewal lease', async () => {
    const app = await seedApp();
    const { accessToken, id } = await seedConnection(app, { expiresAt: new Date(Date.now() + 30_000) });
    expect(await inTenant((scoped) => scoped.claimOAuthConnectionRefresh(id, 'another-node', new Date(), new Date(Date.now() + 60_000)))).toBe(true);
    expect(await resolve(serverOf(app), SHARED, { renewal: { waitMs: 1 } })).toBe(accessToken);
    expect(mock.tokenRequests).toHaveLength(0);
  });

  it('uses a token without a refresh token to its end, then asks for a new sign-in', async () => {
    const app = await seedApp();
    const { accessToken, id } = await seedConnection(app, { refresh: false, expiresAt: new Date(Date.now() + 30_000) });
    expect(await resolve(serverOf(app), SHARED)).toBe(accessToken);
    const refused = await failureOf(resolve(serverOf(app), SHARED, { rejected: accessToken }));
    expect(isMcpOAuthRequiredError(refused)).toBe(true);
    expect((await stored(id)).status).toBe('needs_reauth');
    expect(mock.tokenRequests).toHaveLength(0);
  });

  it('asks for a new client-credentials token when it ends, and gives one without an end a default lifetime', async () => {
    mock.reset({ expiresIn: null });
    const app = await seedApp();
    const { id } = await seedConnection(app, { grant: 'client_credentials', refresh: false, expiresAt: new Date(Date.now() - 1_000) });
    await resolve(serverOf(app, {}, { grant: 'client_credentials' }), SHARED);
    expect(mock.tokenRequests[0]).toMatchObject({ grant_type: 'client_credentials', client_id: MOCK_CLIENT_ID, scope: 'mcp_api refresh_token' });
    const row = await stored(id);
    expect(row.expirySource).toBe('default');
    expect(new Date(row.expiresAt!).getTime()).toBeGreaterThan(Date.now() + 25 * 60_000);
  });

  it('keeps a grant to the resource it was made for, and sends the resource with the renewal (RFC 8707)', async () => {
    const app = await seedApp();
    const other = 'https://other.example.test/mcp';
    await seedConnection(app, { resource: other, expiresAt: new Date(Date.now() + 60 * 60_000) });
    // A server for another resource never gets that grant.
    const missing = await failureOf(resolve(serverOf(app, {}, { resource: mock.mcpUrl }), SHARED));
    expect((missing as McpOAuthRequiredError).detail).toMatchObject({ reason: 'not_connected' });

    const { id } = await seedConnection(app, { resource: mock.mcpUrl, expiresAt: new Date(Date.now() + 30_000) });
    await resolve(serverOf(app, {}, { resource: mock.mcpUrl }), SHARED);
    expect(mock.tokenRequests.at(-1)).toMatchObject({ grant_type: 'refresh_token', resource: mock.mcpUrl });
    expect((await stored(id)).resource).toBe(mock.mcpUrl);
  });

  it("renews the token of a person's own app with the private-network block, whatever the egress settings say", async () => {
    const app = await seedApp({ owner: { kind: 'person', userId: 'user-9' }, usage: { consumers: ['personal'], projects: 'all' } });
    await seedConnection(app, { owner: PERSON, expiresAt: new Date(Date.now() - 1_000) });
    const own = serverOf(app, { owner: { kind: 'person', userId: 'user-9' } });
    // The mock's token endpoint is on this machine: a workspace app renews there (above), a person's own never asks it.
    const error = await failureOf(resolve(own, PERSON));
    expect(isMcpOAuthRequiredError(error)).toBe(false);
    expect(mock.tokenRequests).toHaveLength(0);
  });

  it('tells what only an administrator can fix from what a sign-in fixes', async () => {
    const app = await seedApp();
    await seedConnection(app, { expiresAt: new Date(Date.now() + 60 * 60_000) });
    // No app chosen.
    const noApp = await failureOf(resolve(serverOf(app, {}, { appId: undefined }), SHARED));
    expect(isMcpServerConfigError(noApp)).toBe(true);
    // The app turned off, or not sending its tokens to this address.
    const off = await seedApp({ status: 'disabled' });
    expect(isMcpServerConfigError(await failureOf(resolve(serverOf(off), SHARED)))).toBe(true);
    const elsewhere = await seedApp({ allowedHosts: ['api.example.com'] });
    const refused = await failureOf(resolve(serverOf(elsewhere), SHARED));
    expect(isMcpServerConfigError(refused)).toBe(true);
    expect(refused.message).toMatch(/not sent to this address/);
    // A person's own server may not use a workspace app that is not open to people's own servers.
    const hubOnly = await seedApp({ usage: { consumers: ['mcp'], projects: 'all' } });
    const personal = await failureOf(resolve(serverOf(hubOnly, { owner: { kind: 'person', userId: 'user-9' } }), PERSON));
    expect(isMcpServerConfigError(personal)).toBe(true);
  });

  it('cuts the access token out of an upstream error that quotes it, and masks every token it handed out', async () => {
    mock.reset({ mcpEchoTokenInError: true });
    const app = await seedApp();
    const { accessToken } = await seedConnection(app, { expiresAt: new Date(Date.now() + 60 * 60_000) });
    const error = await failureOf(inTenant(() => remoteCallTool(target(serverOf(app)), 'soql_query', {})));
    expect(error).toBeInstanceOf(McpUpstreamError);
    expect(error.message).toContain('500');
    expect(error.message).not.toContain(accessToken);

    mock.reset();
    const masked = await seedApp();
    const seeded = await seedConnection(masked, { expiresAt: new Date(Date.now() + 60 * 60_000) });
    mock.invalidateAccessToken(seeded.accessToken);
    const provider = mcpOAuthAuthProvider(serverOf(masked), SHARED);
    await inTenant(() => remoteListTools({ url: mock.mcpUrl, transport: 'streamable-http', authProvider: provider }));
    expect(provider.issuedTokens()).toEqual([seeded.accessToken, (await storedCredential(seeded.id)).accessToken]);
  });
});
