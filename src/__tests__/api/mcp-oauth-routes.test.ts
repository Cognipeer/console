/**
 * OAuth 2.0 on a remote MCP server signing in with a workspace OAuth app (Settings → OAuth apps), end to end through
 * the live routes (mcp.ts + mcp-oauth.ts + oauth-apps.ts), real SQLite, and a local mock authorization server and
 * Streamable-HTTP MCP server (helpers/mockOAuthMcp.ts):
 *
 *   an app → a server that names it → connect in MCP Hub (PKCE S256, sealed state, browser binding) → the one OAuth
 *   callback (tools refreshed, back to the server page) → tool call → the token ends → renewed before the call → the
 *   upstream refuses a token early (401) → renewed and sent once more → the grant is revoked → `needs_reauth` + 409
 *   `auth_required` → disconnect (revoked).
 *
 * Also: what a server may sign in with (checked when saved), an automatic app registered for a server (RFC 7591),
 * each person's own connection, and a sign-in started at a portal (bound to the browser, no Console session).
 * Every token is made up by the mock.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'cognipeer-mcp-oauth-'));
process.env.DB_PROVIDER = 'sqlite';
process.env.SQLITE_DATA_DIR = tmpRoot;
process.env.MAIN_DB_NAME = 'mcp_oauth_main';
process.env.OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK = 'false';
process.env.APP_URL = 'https://console.example.test';

/** The caller's project: a real one (an app open to one project checks that it exists), created before the tests. */
const project = vi.hoisted(() => ({ id: 'project-oauth' }));

vi.mock('@/lib/services/projects/projectContext', () => ({
  ProjectContextError: class extends Error {
    status = 400;
  },
  resolveProjectContext: vi.fn(async (ctx: { tenantId: string; userId: string }) => ({
    projectId: project.id,
    project: { _id: project.id, tenantId: ctx.tenantId, name: 'OAuth', key: 'oauth', status: 'active' },
    user: { _id: ctx.userId, tenantId: ctx.tenantId, email: 'owner@example.com', role: 'owner', status: 'active' },
    userProject: null,
  })),
  requireProjectContext: vi.fn(),
}));

import { reloadConfig, getConfig } from '@/lib/core/config';
import { disconnectDatabase, getDatabase, runWithTenantScope, type DatabaseProvider, type IOAuthConnection } from '@/lib/database';
import { mcpApiPlugin } from '@/server/api/plugins/mcp';
import { mcpOAuthApiPlugin } from '@/server/api/plugins/mcp-oauth';
import { oauthAppsApiPlugin } from '@/server/api/plugins/oauth-apps';
import { startMcpOAuthConnect, type McpOAuthPortalReturn } from '@/lib/services/mcp';
import { accountKeyOf, newOAuthBinding, oauthBindingCookie, removeOAuthConnectionsOfUser } from '@/lib/services/oauth';
import { openCredential } from '@/lib/services/oauth/seal';
import { createFastifyApiTestApp, getSetCookieHeaders } from '../helpers/fastify-api';
import { MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, startMockOAuthMcp, type MockOAuthMcp } from '../helpers/mockOAuthMcp';

const TENANT_DB_NAME = 'mcp_oauth_tenant';
const TENANT_ID = 'tenant-mcp-oauth';
const HEADERS: Record<string, string> = {
  'x-tenant-db-name': TENANT_DB_NAME,
  'x-tenant-id': TENANT_ID,
  'x-tenant-slug': 'oauth',
  'x-user-id': 'pending',
  'x-user-email': 'owner@example.com',
  'x-user-role': 'owner',
  'x-license-type': 'FREE',
};
const CALLBACK_URL = 'https://console.example.test/api/oauth/callback';

const plugins: FastifyPluginAsync = async (app) => {
  await app.register(mcpApiPlugin);
  await app.register(mcpOAuthApiPlugin);
  await app.register(oauthAppsApiPlugin);
};

let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
let db: DatabaseProvider;
let mock: MockOAuthMcp;
/** Another administrator of the tenant: may manage the server, but not finish someone else's sign-in. */
let otherAdminId = '';
/** A member: may read the connection's status, not connect or disconnect it. */
let memberId = '';

beforeAll(async () => {
  reloadConfig();
  mock = await startMockOAuthMcp();
  db = await getDatabase();
  await db.createTenant({ companyName: 'OAuth', slug: 'oauth', dbName: TENANT_DB_NAME, licenseType: 'FREE', ownerId: 'pending' });
  await db.switchToTenant(TENANT_DB_NAME);
  const owner = await db.createUser({
    tenantId: TENANT_ID, email: 'owner@example.com', name: 'Owner', password: '$2b$10$x', role: 'owner', licenseId: 'FREE', features: [],
  });
  HEADERS['x-user-id'] = String(owner._id);
  const admin = await db.createUser({
    tenantId: TENANT_ID, email: 'admin@example.com', name: 'Admin', password: '$2b$10$x', role: 'admin', licenseId: 'FREE', features: [],
  });
  otherAdminId = String(admin._id);
  const member = await db.createUser({
    tenantId: TENANT_ID, email: 'member@example.com', name: 'Member', password: '$2b$10$x', role: 'user', licenseId: 'FREE', features: [],
  });
  memberId = String(member._id);
  project.id = String((await db.createProject({ tenantId: TENANT_ID, key: 'oauth', name: 'OAuth', createdBy: String(owner._id) }))._id);
  // The production JSON parser (the body reaches the handler as the raw string), so a route that reads
  // `request.body` directly instead of through readJsonBody fails here as it does in the app.
  app = await createFastifyApiTestApp(plugins, { rawJsonBody: true });
}, 60_000);

afterAll(async () => {
  await app?.close();
  await mock?.close();
  await disconnectDatabase();
  rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  mock.reset();
});

const inTenant = <T>(work: (scoped: DatabaseProvider) => Promise<T>) => runWithTenantScope(TENANT_DB_NAME, work);
const asMember = () => ({ ...HEADERS, 'x-user-id': memberId, 'x-user-email': 'member@example.com', 'x-user-role': 'user' });
const asOtherAdmin = () => ({ ...HEADERS, 'x-user-id': otherAdminId, 'x-user-email': 'admin@example.com', 'x-user-role': 'admin' });
const ownerId = () => HEADERS['x-user-id'];
const mockHost = () => new URL(mock.baseUrl).hostname;

/** A workspace app for the mock authorization server, open to MCP Hub. */
async function createApp(over: Record<string, unknown> = {}): Promise<{ id: string; name: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/oauth-apps',
    headers: HEADERS,
    payload: {
      key: `mock-${Math.random().toString(36).slice(2, 8)}`,
      name: 'Mock server',
      provider: 'generic',
      endpoints: { issuer: mock.baseUrl, authorization: mock.authorizeUrl, token: mock.tokenUrl, revocation: mock.revokeUrl },
      grants: ['authorization_code', 'client_credentials'],
      clientId: MOCK_CLIENT_ID,
      clientSecret: MOCK_CLIENT_SECRET,
      clientAuth: 'client_secret_post',
      allowedScopes: ['mcp_api', 'refresh_token'],
      allowedHosts: [mockHost()],
      usage: { consumers: ['mcp'], projects: 'all' },
      ...over,
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().app as { id: string; name: string };
}

const oauthBlock = (appId: string, over: Record<string, unknown> = {}) => ({
  grant: 'authorization_code',
  appId,
  scopes: ['mcp_api', 'refresh_token'],
  ...over,
});

const createServerRequest = (name: string, oauth: Record<string, unknown>) => app.inject({
  method: 'POST',
  url: '/api/mcp',
  headers: HEADERS,
  payload: { name, sourceType: 'remote', remoteConfig: { url: mock.mcpUrl, transport: 'streamable-http' }, upstreamAuth: { type: 'oauth2', oauth } },
});

async function createServer(name: string, oauth: Record<string, unknown>): Promise<string> {
  const res = await createServerRequest(name, oauth);
  expect(res.statusCode, res.body).toBe(201);
  return String((res.json().server as { id: string }).id);
}

/** Where a start route sent the browser: the code `/authorize` would give, and the binding cookie the start set. */
async function startedSignIn(start: { statusCode: number; body: string; json: () => Record<string, unknown>; headers: Record<string, unknown> }) {
  expect(start.statusCode, start.body).toBe(200);
  const authorizationUrl = new URL(start.json().authorizationUrl as string);
  const params = authorizationUrl.searchParams;
  const cookieName = oauthBindingCookie().name;
  const setCookie = getSetCookieHeaders(start.headers['set-cookie'] as string | string[] | undefined).find((c) => c.startsWith(`${cookieName}=`));
  expect(setCookie).toMatch(/HttpOnly/i);
  expect(setCookie).toMatch(/SameSite=Lax/i);
  const binding = setCookie!.split(';')[0].slice(cookieName.length + 1);
  const code = mock.issueCode(params.get('code_challenge')!, params.get('redirect_uri')!);
  return { authorizationUrl, params, code, state: params.get('state')!, binding };
}

/** A sign-in started in MCP Hub. */
const signIn = async (serverId: string, headers = HEADERS) =>
  startedSignIn(await app.inject({ method: 'POST', url: `/api/mcp/${serverId}/oauth/connect`, headers }));

/** A person's own sign-in from their connected accounts. */
const signInMine = async (serverId: string, headers: Record<string, string>) =>
  startedSignIn(await app.inject({ method: 'POST', url: `/api/users/me/mcp-connections/${serverId}/connect`, headers }));

/** The browser coming back to the one OAuth callback, with the binding cookie (null: without it). */
const callback = (signed: { code?: string; state: string; error?: string; iss?: string }, binding: string | null, headers: Record<string, string> | null = HEADERS) => {
  const query: Record<string, string> = { state: signed.state };
  if (signed.code) query.code = signed.code;
  if (signed.error) query.error = signed.error;
  if (signed.iss) query.iss = signed.iss;
  return app.inject({
    method: 'GET',
    url: `/api/oauth/callback?${new URLSearchParams(query).toString()}`,
    headers: { ...(headers ?? {}), ...(binding ? { cookie: `${oauthBindingCookie().name}=${binding}` } : {}) },
  });
};

const finish = async (signed: Awaited<ReturnType<typeof signIn>>, headers: Record<string, string> | null = HEADERS) =>
  String((await callback(signed, signed.binding, headers)).headers.location);

const execute = (serverId: string, headers = HEADERS) =>
  app.inject({ method: 'POST', url: `/api/mcp/${serverId}/execute`, headers, payload: { tool: 'soql_query', arguments: { q: 'SELECT Id FROM Account' } } });

/** The workspace's (shared) connection of an app, for the account of `resource`. */
const sharedConnection = (appId: string, resource?: string) =>
  inTenant((scoped) => scoped.findOAuthConnection(appId, 'tenant', TENANT_ID, accountKeyOf(resource)));
/** The project's (shared) connection of an app open to some projects only. */
const projectConnection = (appId: string, resource?: string) =>
  inTenant((scoped) => scoped.findOAuthConnection(appId, 'project', project.id, accountKeyOf(resource)));
const userConnection = (appId: string, userId: string) =>
  inTenant((scoped) => scoped.findOAuthConnection(appId, 'user', userId, accountKeyOf(undefined)));
const tokenOf = (connection: IOAuthConnection | null) => openCredential(connection!)!.accessToken;

describe('MCP OAuth with a workspace OAuth app', () => {
  it('connects through the one OAuth callback, calls, renews before the end and on a 401, and asks for a new sign-in once the grant is revoked', async () => {
    const oauthApp = await createApp({ name: 'Salesforce app' });
    const serverId = await createServer('Salesforce mock', oauthBlock(oauthApp.id));
    const created = await app.inject({ method: 'GET', url: `/api/mcp/${serverId}`, headers: HEADERS });
    // No discovery before anyone signed in; the server names the app, and holds no client of its own.
    expect(created.json().server.tools).toEqual([]);
    expect(created.json().server.upstreamAuth.oauth).toEqual({ grant: 'authorization_code', appId: oauthApp.id, scopes: ['mcp_api', 'refresh_token'] });
    expect(JSON.stringify(created.json())).not.toContain(MOCK_CLIENT_SECRET);
    expect(mock.mcpAuthorizations).toHaveLength(0);

    const before = await app.inject({ method: 'GET', url: `/api/mcp/${serverId}/oauth/connection`, headers: HEADERS });
    expect(before.json()).toMatchObject({
      oauth: true,
      grant: 'authorization_code',
      connection: { connected: false, ownerType: 'tenant', app: { id: oauthApp.id, name: 'Salesforce app', automatic: false }, redirectUri: CALLBACK_URL },
    });

    const signed = await signIn(serverId);
    expect(`${signed.authorizationUrl.origin}${signed.authorizationUrl.pathname}`).toBe(mock.authorizeUrl);
    expect(signed.params.get('response_type')).toBe('code');
    expect(signed.params.get('client_id')).toBe(MOCK_CLIENT_ID);
    expect(signed.params.get('code_challenge_method')).toBe('S256');
    expect(signed.params.get('scope')).toBe('mcp_api refresh_token');
    expect(signed.params.get('redirect_uri')).toBe(`${getConfig().app.url.replace(/\/+$/, '')}/api/oauth/callback`);
    expect(signed.authorizationUrl.toString()).not.toContain('verifier');

    const done = await callback(signed, signed.binding);
    expect(done.statusCode).toBe(303);
    expect(done.headers.location).toBe(`https://console.example.test/dashboard/mcp/${serverId}?oauth=connected`);
    expect(done.headers['referrer-policy']).toBe('no-referrer');
    const exchange = mock.tokenRequests[0];
    expect(exchange).toMatchObject({ grant_type: 'authorization_code', code: signed.code, client_id: MOCK_CLIENT_ID, redirect_uri: CALLBACK_URL });
    expect(createHash('sha256').update(exchange.code_verifier).digest('base64url')).toBe(signed.params.get('code_challenge'));

    // The tools came from the upstream with the new token; the connection is the app's (the workspace's).
    const afterConnect = await app.inject({ method: 'GET', url: `/api/mcp/${serverId}`, headers: HEADERS });
    expect(afterConnect.json().server.tools.map((t: { name: string }) => t.name)).toEqual(['soql_query']);
    const view = (await app.inject({ method: 'GET', url: `/api/mcp/${serverId}/oauth/connection`, headers: HEADERS })).json().connection;
    expect(view).toMatchObject({ connected: true, status: 'active', grant: 'authorization_code', hasRefreshToken: true, expirySource: 'expires_in' });
    expect(JSON.stringify(view)).not.toMatch(/mock-access-token|mock-refresh-token/);
    expect(await sharedConnection(oauthApp.id)).not.toBeNull();

    // A tool call carries the token.
    const first = await execute(serverId);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().result).toBe('ran soql_query');
    const firstToken = tokenOf(await sharedConnection(oauthApp.id));
    expect(mock.mcpAuthorizations.at(-1)).toBe(`Bearer ${firstToken}`);

    // The (hour-long) token is about to end: renewed before the call.
    const stored = (await sharedConnection(oauthApp.id))!;
    await inTenant((scoped) => scoped.updateOAuthConnection(String(stored._id), {
      expiresAt: new Date(Date.now() + 30_000),
      connectedAt: new Date(Date.now() - 60 * 60_000),
    }));
    const second = await execute(serverId);
    expect(second.statusCode, second.body).toBe(200);
    expect(mock.tokenRequests.at(-1)).toMatchObject({ grant_type: 'refresh_token' });
    const secondToken = tokenOf(await sharedConnection(oauthApp.id));
    expect(secondToken).not.toBe(firstToken);
    expect(mock.mcpAuthorizations.at(-1)).toBe(`Bearer ${secondToken}`);

    // The upstream refuses a token early: one renewal, the call sent once more.
    mock.invalidateAccessToken(secondToken);
    const calls = mock.mcpAuthorizations.length;
    const third = await execute(serverId);
    expect(third.statusCode, third.body).toBe(200);
    expect(mock.mcpAuthorizations.length - calls).toBe(2);
    const thirdToken = tokenOf(await sharedConnection(oauthApp.id));
    expect(mock.mcpAuthorizations.at(-2)).toBe(`Bearer ${secondToken}`);
    expect(mock.mcpAuthorizations.at(-1)).toBe(`Bearer ${thirdToken}`);

    // The grant is revoked (a password change, an admin revoking the app): needs a new sign-in.
    mock.revokeAllRefreshTokens();
    mock.invalidateAccessToken(thirdToken);
    const refused = await execute(serverId);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'auth_required', detail: { serverId, ownerType: 'tenant', reason: 'needs_reauth' } });
    expect(refused.json().error).toMatch(/^OAuth sign-in required for MCP server "Salesforce mock"/);
    const status = (await app.inject({ method: 'GET', url: `/api/mcp/${serverId}/oauth/connection`, headers: HEADERS })).json().connection;
    expect(status).toMatchObject({ connected: true, status: 'needs_reauth' });
    // Not a server fault: no last error on the server record.
    expect((await db.findMcpServerById(serverId))?.lastError ?? null).toBeNull();

    // A new sign-in works again.
    expect(await finish(await signIn(serverId))).toContain('oauth=connected');
    expect((await execute(serverId)).statusCode).toBe(200);
    expect((await sharedConnection(oauthApp.id))?.status).toBe('active');

    // Disconnect: revoked at the server, gone here, audited on the server.
    const refreshToken = openCredential((await sharedConnection(oauthApp.id))!)!.refreshToken;
    const disconnect = await app.inject({ method: 'DELETE', url: `/api/mcp/${serverId}/oauth/connection`, headers: HEADERS });
    expect(disconnect.json()).toEqual({ disconnected: true, revoked: true });
    expect(mock.revocations.at(-1)).toMatchObject({ token: refreshToken, token_type_hint: 'refresh_token', client_id: MOCK_CLIENT_ID });
    expect(await sharedConnection(oauthApp.id)).toBeNull();
    const afterDisconnect = await execute(serverId);
    expect(afterDisconnect.json()).toMatchObject({ code: 'auth_required', detail: { reason: 'not_connected' } });

    const audit = await db.listMcpAuditLogs({ serverKey: 'salesforce-mock', limit: 100 });
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['oauth_connect', 'oauth_revoke', 'oauth_disconnect']));
    expect(audit.find((a) => a.action === 'oauth_connect')?.metadata).toMatchObject({ ownerType: 'tenant', appId: oauthApp.id });
    expect(JSON.stringify(audit)).not.toMatch(/mock-access-token|mock-refresh-token|mock-code-|mock-client-secret/);
  });

  it('refuses an unbound, someone else\'s, tampered or denied callback, back to the server page', async () => {
    const oauthApp = await createApp();
    const serverId = await createServer('Other person', oauthBlock(oauthApp.id));
    const signed = await signIn(serverId);
    const page = `https://console.example.test/dashboard/mcp/${serverId}`;

    // Another browser (no binding, or another one).
    expect(String((await callback(signed, null)).headers.location)).toBe(`${page}?oauth=error&code=binding_mismatch`);
    expect(String((await callback(signed, 'another-browser')).headers.location)).toContain('code=binding_mismatch');
    // Another administrator's session in this browser.
    expect(String((await callback(signed, signed.binding, asOtherAdmin())).headers.location)).toBe(`${page}?oauth=error&code=state_invalid`);
    // A state that is not ours: nothing says which server, so the OAuth apps page.
    expect(String((await callback({ ...signed, state: `${signed.state.slice(0, -4)}AAAA` }, signed.binding)).headers.location)).toContain('code=state_invalid');
    // The consent was denied.
    const denied = await signIn(serverId);
    expect(String((await callback({ error: 'access_denied', state: denied.state }, denied.binding)).headers.location)).toBe(`${page}?oauth=error&code=denied`);
    // An issuer that is not the one the sign-in went to (RFC 9207).
    const mixUp = await signIn(serverId);
    expect(String((await callback({ ...mixUp, iss: 'https://evil.example.test' }, mixUp.binding)).headers.location)).toContain('code=issuer_mismatch');
    expect(mock.tokenRequests).toHaveLength(0);
    expect(await sharedConnection(oauthApp.id)).toBeNull();
  });

  it('discovers the authorization server from the MCP server (RFC 9728 → RFC 8414)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/mcp/oauth/discover', headers: HEADERS, payload: { url: mock.mcpUrl } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().discovery).toMatchObject({
      issuer: mock.baseUrl,
      authorizationEndpoint: mock.authorizeUrl,
      tokenEndpoint: mock.tokenUrl,
      revocationEndpoint: mock.revokeUrl,
      registrationEndpoint: `${mock.baseUrl}/register`,
      scopes: ['mcp_api', 'refresh_token'],
      resource: mock.mcpUrl,
      clientAuth: 'client_secret_post',
      dynamicRegistration: true,
      pkceS256: true,
      source: 'protected_resource',
    });
    const bad = await app.inject({ method: 'POST', url: '/api/mcp/oauth/discover', headers: HEADERS, payload: {} });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/Enter the MCP server URL first/);
    const notJson = await app.inject({
      method: 'POST',
      url: '/api/mcp/oauth/discover',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: 'url=https://example.test',
    });
    expect(notJson.statusCode).toBe(400);
    expect(notJson.json().code).toBe('VALIDATION_ERROR');
  });

  it('connects a client-credentials server at once, and tests the connection', async () => {
    const oauthApp = await createApp();
    const serverId = await createServer('Machine', oauthBlock(oauthApp.id, { grant: 'client_credentials' }));
    const res = await app.inject({ method: 'POST', url: `/api/mcp/${serverId}/oauth/connect`, headers: HEADERS });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ connected: true, toolsRefreshed: true, connection: { connected: true, grant: 'client_credentials', hasRefreshToken: false } });
    expect(mock.tokenRequests[0]).toMatchObject({ grant_type: 'client_credentials', client_id: MOCK_CLIENT_ID, client_secret: MOCK_CLIENT_SECRET });

    const test = await app.inject({ method: 'POST', url: `/api/mcp/${serverId}/oauth/test`, headers: HEADERS });
    expect(test.statusCode).toBe(200);
    expect(test.json()).toMatchObject({ ok: true, toolCount: 1 });
  });

  it('reports a test without a connection as auth_required', async () => {
    const oauthApp = await createApp();
    const serverId = await createServer('Not yet', oauthBlock(oauthApp.id));
    const test = await app.inject({ method: 'POST', url: `/api/mcp/${serverId}/oauth/test`, headers: HEADERS });
    expect(test.json()).toMatchObject({ ok: false, code: 'auth_required' });
  });

  it('checks the chosen app when the server is saved: open to MCP Hub and the project, its hosts, scopes and grants; never a client of its own', async () => {
    const refused = async (oauth: Record<string, unknown>, message: RegExp) => {
      const res = await createServerRequest(`Refused ${Math.random().toString(36).slice(2, 6)}`, oauth);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error).toMatch(message);
    };
    const usable = await createApp();
    // A client typed into the server is not a setting any more: it is an app.
    await refused({ ...oauthBlock(usable.id), clientId: MOCK_CLIENT_ID, clientSecret: MOCK_CLIENT_SECRET }, /Settings → OAuth apps/);
    await refused({ grant: 'authorization_code' }, /Choose the OAuth app/);
    await refused({ ...oauthBlock(usable.id), register: true }, /not both/);
    await refused(oauthBlock('000000000000000000000000'), /OAuth app was not found/);
    // Not open to MCP Hub, or not to this project.
    await refused(oauthBlock((await createApp({ usage: { consumers: ['connector'], projects: 'all' } })).id), /may not be used here/);
    await refused(oauthBlock((await createApp({ usage: { consumers: ['mcp'], projects: [] } })).id), /may not be used in this project/);
    // Its tokens do not go to this server's address.
    await refused(oauthBlock((await createApp({ allowedHosts: ['api.example.com'] })).id), /not sent to this address/);
    // More than the app allows, or a grant it does not offer.
    await refused(oauthBlock(usable.id, { scopes: ['mcp_api', 'admin'] }), /does not allow admin/);
    await refused(oauthBlock((await createApp({ grants: ['authorization_code'] })).id, { grant: 'client_credentials' }), /does not offer the client credentials grant/);
    // A turned-off app.
    await refused(oauthBlock((await createApp({ status: 'disabled' })).id), /turned off/);

    // Changing the server's address re-checks the app: one whose hosts leave the new address out is refused.
    const serverId = await createServer('Moves', oauthBlock(usable.id));
    const moved = await app.inject({
      method: 'PATCH',
      url: `/api/mcp/${serverId}`,
      headers: HEADERS,
      payload: { remoteConfig: { url: 'https://elsewhere.example.com/mcp', transport: 'streamable-http' } },
    });
    expect(moved.statusCode, moved.body).toBe(400);
    expect(moved.json().error).toMatch(/not sent to this address/);
  });

  it('registers an automatic app for a server that asks for it, and removes it with the server that used it', async () => {
    const serverId = await createServer('Registered', { grant: 'authorization_code', register: true });
    expect(mock.registrations).toHaveLength(1);
    const stored = (await db.findMcpServerById(serverId))!.upstreamAuth!.oauth!;
    // The discovered resource and scopes fill the settings.
    expect(stored).toMatchObject({ grant: 'authorization_code', resource: mock.mcpUrl, scopes: ['mcp_api', 'refresh_token'] });
    expect(stored).not.toHaveProperty('register');
    const appId = stored.appId!;
    const automatic = (await app.inject({ method: 'GET', url: `/api/oauth-apps/${appId}`, headers: HEADERS })).json().app;
    expect(automatic).toMatchObject({
      name: 'Registered (automatic)',
      registration: 'dynamic',
      clientId: mock.registrations[0],
      allowedHosts: [mockHost()],
      // Made for this server: MCP Hub, in the server's project only.
      usage: { consumers: ['mcp'], projects: [project.id] },
      redirectUri: CALLBACK_URL,
    });

    // The sign-in asks for the server as its resource (RFC 8707), and the grant is the project's, for that resource.
    const signed = await signIn(serverId);
    expect(signed.params.get('client_id')).toBe(mock.registrations[0]);
    expect(signed.params.get('resource')).toBe(mock.mcpUrl);
    expect(await finish(signed)).toBe(`https://console.example.test/dashboard/mcp/${serverId}?oauth=connected`);
    expect(mock.tokenRequests[0]).toMatchObject({ grant_type: 'authorization_code', resource: mock.mcpUrl });
    expect(await projectConnection(appId, mock.mcpUrl)).not.toBeNull();
    expect(await sharedConnection(appId, mock.mcpUrl)).toBeNull();
    expect((await execute(serverId)).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/api/mcp/${serverId}/oauth/connection`, headers: HEADERS })).json().connection.app)
      .toEqual({ id: appId, name: 'Registered (automatic)', automatic: true });

    // Deleted with the server, its grant revoked.
    const del = await app.inject({ method: 'DELETE', url: `/api/mcp/${serverId}`, headers: HEADERS });
    expect(del.statusCode, del.body).toBe(200);
    expect(await inTenant((scoped) => scoped.findOAuthAppById(appId))).toBeNull();
    expect(await inTenant((scoped) => scoped.listOAuthConnections({ appId }))).toEqual([]);
    expect(mock.revocations).toHaveLength(1);

    // A server switched to a workspace app lets its automatic one go; the workspace app stays with the next server.
    const switching = await createServer('Switching', { grant: 'authorization_code', register: true });
    const firstApp = (await db.findMcpServerById(switching))!.upstreamAuth!.oauth!.appId!;
    const workspaceApp = await createApp();
    const switched = await app.inject({
      method: 'PATCH',
      url: `/api/mcp/${switching}`,
      headers: HEADERS,
      payload: { upstreamAuth: { type: 'oauth2', oauth: oauthBlock(workspaceApp.id) } },
    });
    expect(switched.statusCode, switched.body).toBe(200);
    expect(await inTenant((scoped) => scoped.findOAuthAppById(firstApp))).toBeNull();
    await app.inject({ method: 'DELETE', url: `/api/mcp/${switching}`, headers: HEADERS });
    expect(await inTenant((scoped) => scoped.findOAuthAppById(workspaceApp.id))).not.toBeNull();
  });

  it('lists the apps a server of the project may sign in with, without anything secret', async () => {
    const open = await createApp({ name: 'Listed app' });
    const connectorOnly = await createApp({ name: 'Connector app', usage: { consumers: ['connector'], projects: 'all' } });
    const off = await createApp({ name: 'Off app', status: 'disabled' });
    const res = await app.inject({ method: 'GET', url: '/api/mcp/oauth/apps', headers: HEADERS });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const apps = res.json().apps as Array<{ id: string; name: string }>;
    expect(apps.find((a) => a.id === open.id)).toEqual({
      id: open.id,
      name: 'Listed app',
      providerName: expect.any(String),
      registration: 'manual',
      grants: ['authorization_code', 'client_credentials'],
      allowedHosts: [mockHost()],
      allowedScopes: ['mcp_api', 'refresh_token'],
    });
    expect(apps.map((a) => a.id)).not.toContain(connectorOnly.id);
    expect(apps.map((a) => a.id)).not.toContain(off.id);
    expect(res.body).not.toContain(MOCK_CLIENT_SECRET);
    expect(res.body).not.toContain(MOCK_CLIENT_ID);
  });

  it('lets only MCP admins connect and disconnect; a member sees the status', async () => {
    const oauthApp = await createApp();
    const serverId = await createServer('Admins only', oauthBlock(oauthApp.id));
    const connect = await app.inject({ method: 'POST', url: `/api/mcp/${serverId}/oauth/connect`, headers: asMember() });
    expect(connect.statusCode).toBe(403);
    const disconnect = await app.inject({ method: 'DELETE', url: `/api/mcp/${serverId}/oauth/connection`, headers: asMember() });
    expect(disconnect.statusCode).toBe(403);
    const status = await app.inject({ method: 'GET', url: `/api/mcp/${serverId}/oauth/connection`, headers: asMember() });
    expect(status.statusCode, status.body).toBe(200);
    expect(status.json().connection.connected).toBe(false);
  });

  it('refuses OAuth settings that cannot work', async () => {
    const oauthApp = await createApp();
    const openApi = await app.inject({
      method: 'POST',
      url: '/api/mcp',
      headers: HEADERS,
      payload: { name: 'OpenAPI', sourceType: 'openapi', openApiSpec: '{}', upstreamAuth: { type: 'oauth2', oauth: oauthBlock(oauthApp.id) } },
    });
    expect(openApi.statusCode).toBe(400);
    expect(openApi.json().error).toMatch(/remote MCP servers only/);

    const machine = await createServerRequest('Machine per person', oauthBlock(oauthApp.id, { grant: 'client_credentials', connectionMode: 'user' }));
    expect(machine.statusCode).toBe(400);
    expect(machine.json().error).toMatch(/needs the authorization code grant/);
    // The fallback to the shared connection is off unless the deployment turns it on.
    const fallback = await createServerRequest('Fallback', oauthBlock(oauthApp.id, { connectionMode: 'user_then_tenant' }));
    expect(fallback.statusCode).toBe(400);
    expect(fallback.json().error).toMatch(/MCP_OAUTH_TENANT_FALLBACK/);
    const bogus = await createServerRequest('Bogus', oauthBlock(oauthApp.id, { connectionMode: 'everyone' }));
    expect(bogus.statusCode).toBe(400);
    expect(bogus.json().error).toMatch(/connectionMode/);
  });
});

describe('MCP OAuth: each person\'s own connection', () => {
  it('lets a member connect their own account, an admin theirs in MCP Hub; each call uses the caller\'s own', async () => {
    const oauthApp = await createApp();
    const serverId = await createServer('Per person', oauthBlock(oauthApp.id, { connectionMode: 'user' }));

    const hubView = await app.inject({ method: 'GET', url: `/api/mcp/${serverId}/oauth/connection`, headers: HEADERS });
    expect(hubView.json()).toMatchObject({ oauth: true, connectionMode: 'user', tenantFallbackAllowed: false, connection: { connected: false, ownerType: 'user' } });
    expect(hubView.json()).not.toHaveProperty('shared');

    // The owner signs in in MCP Hub: their own connection (no shared one), the tools refreshed, back to the server page.
    expect(await finish(await signIn(serverId))).toBe(`https://console.example.test/dashboard/mcp/${serverId}?oauth=connected`);
    expect(await userConnection(oauthApp.id, ownerId())).not.toBeNull();
    expect(await sharedConnection(oauthApp.id)).toBeNull();
    expect((await db.findMcpServerById(serverId))?.tools.map((t) => t.name)).toEqual(['soql_query']);
    const first = await execute(serverId);
    expect(first.statusCode, first.body).toBe(200);
    expect(mock.mcpAuthorizations.at(-1)).toBe(`Bearer ${tokenOf(await userConnection(oauthApp.id, ownerId()))}`);

    // Disconnected: the call says whose sign-in is missing.
    expect((await app.inject({ method: 'DELETE', url: `/api/mcp/${serverId}/oauth/connection`, headers: HEADERS })).json()).toEqual({ disconnected: true, revoked: true });
    const before = await execute(serverId);
    expect(before.statusCode, before.body).toBe(409);
    expect(before.json()).toMatchObject({ code: 'auth_required', detail: { ownerType: 'user', reason: 'not_connected' } });

    // The member: their connected accounts list the server, then their own sign-in, back to that page.
    const mine = await app.inject({ method: 'GET', url: '/api/users/me/mcp-connections', headers: asMember() });
    expect(mine.statusCode, mine.body).toBe(200);
    expect(mine.json().connections).toEqual(expect.arrayContaining([
      expect.objectContaining({ serverId, serverName: 'Per person', connectionMode: 'user', personal: true, connection: expect.objectContaining({ connected: false }) }),
    ]));
    const memberSignIn = await signInMine(serverId, asMember());
    const upstreamCalls = mock.mcpAuthorizations.length;
    expect(await finish(memberSignIn, asMember())).toBe(`https://console.example.test/dashboard/account/connections?server=${serverId}&oauth=connected`);
    expect(await userConnection(oauthApp.id, memberId)).not.toBeNull();
    expect(await sharedConnection(oauthApp.id)).toBeNull();
    // A person connecting their own account changes nothing about the server: no tool refresh with their token.
    expect(mock.mcpAuthorizations.length).toBe(upstreamCalls);
    const memberToken = tokenOf(await userConnection(oauthApp.id, memberId));

    // The owner still has none: the member's connection is not theirs.
    expect((await execute(serverId)).json()).toMatchObject({ code: 'auth_required', detail: { ownerType: 'user', reason: 'not_connected' } });

    // The owner connects again; each call uses the caller's own token.
    await finish(await signIn(serverId));
    const ownerToken = tokenOf(await userConnection(oauthApp.id, ownerId()));
    expect(ownerToken).not.toBe(memberToken);
    const call = await execute(serverId);
    expect(call.statusCode, call.body).toBe(200);
    expect(mock.mcpAuthorizations.at(-1)).toBe(`Bearer ${ownerToken}`);

    // MCP Hub lists the people's connections: who and the account, never a token.
    const listed = await app.inject({ method: 'GET', url: `/api/mcp/${serverId}/oauth/user-connections`, headers: HEADERS });
    expect(listed.statusCode, listed.body).toBe(200);
    const rows = listed.json().connections as Array<{ userId: string; userEmail?: string; connected: boolean }>;
    expect(rows.map((r) => r.userId).sort()).toEqual([memberId, ownerId()].sort());
    expect(rows.find((r) => r.userId === memberId)).toMatchObject({ userEmail: 'member@example.com', connected: true, ownerType: 'user' });
    expect(JSON.stringify(listed.json())).not.toMatch(/mock-access-token|mock-refresh-token/);

    // The member disconnects their own; the admin removes the owner's.
    const memberOff = await app.inject({ method: 'DELETE', url: `/api/users/me/mcp-connections/${serverId}`, headers: asMember() });
    expect(memberOff.json()).toEqual({ disconnected: true, revoked: true });
    expect(await userConnection(oauthApp.id, memberId)).toBeNull();
    const removed = await app.inject({ method: 'DELETE', url: `/api/mcp/${serverId}/oauth/user-connections/${ownerId()}`, headers: HEADERS });
    expect(removed.json()).toEqual({ removed: 1 });
    expect(await inTenant((scoped) => scoped.listOAuthConnections({ appId: oauthApp.id }))).toEqual([]);

    const audit = await db.listMcpAuditLogs({ serverKey: 'per-person', limit: 100 });
    expect(audit.filter((a) => a.action === 'oauth_connect').map((a) => a.metadata)).toEqual(expect.arrayContaining([
      expect.objectContaining({ ownerType: 'user', ownerId: memberId }),
      expect.objectContaining({ ownerType: 'user', ownerId: ownerId() }),
    ]));
    expect(JSON.stringify(audit)).not.toMatch(/mock-access-token|mock-refresh-token|mock-code-/);
  });

  it('keeps people to their own connection, and MCP Hub to MCP admins', async () => {
    const oauthApp = await createApp();
    const perPerson = await createServer('Mine only', oauthBlock(oauthApp.id, { connectionMode: 'user' }));
    const shared = await createServer('Shared only', oauthBlock(oauthApp.id));

    // A member cannot see or remove anyone's connections in MCP Hub.
    expect((await app.inject({ method: 'GET', url: `/api/mcp/${perPerson}/oauth/user-connections`, headers: asMember() })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `/api/mcp/${perPerson}/oauth/user-connections`, headers: asMember() })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `/api/mcp/${perPerson}/oauth/user-connections/${ownerId()}`, headers: asMember() })).statusCode).toBe(403);

    // A shared server has no own connections: refused, and not listed on the person's connected accounts.
    const sharedConnect = await app.inject({ method: 'POST', url: `/api/users/me/mcp-connections/${shared}/connect`, headers: asMember() });
    expect(sharedConnect.statusCode).toBe(409);
    expect(sharedConnect.json().code).toBe('oauth_owner_mismatch');
    const mine = (await app.inject({ method: 'GET', url: '/api/users/me/mcp-connections', headers: asMember() })).json().connections as Array<{ serverId: string }>;
    expect(mine.map((c) => c.serverId)).toContain(perPerson);
    expect(mine.map((c) => c.serverId)).not.toContain(shared);
    expect((await app.inject({ method: 'POST', url: '/api/users/me/mcp-connections/000000000000000000000000/connect', headers: asMember() })).statusCode).toBe(404);

    // Someone else's own sign-in cannot be finished, not even by an MCP admin in the same browser.
    const memberSignIn = await signInMine(perPerson, asMember());
    expect(await finish(memberSignIn, HEADERS)).toBe(`https://console.example.test/dashboard/account/connections?server=${perPerson}&oauth=error&code=state_invalid`);
    expect(await userConnection(oauthApp.id, ownerId())).toBeNull();
    expect(mock.tokenRequests).toHaveLength(0);

    // A sign-in started in MCP Hub needs the MCP admin permission when it comes back, too: an administrator who lost
    // the role in between cannot finish it.
    const hubSignIn = await signIn(perPerson, asOtherAdmin());
    await db.updateUser(otherAdminId, { role: 'user' });
    try {
      expect(await finish(hubSignIn, asOtherAdmin())).toBe(`https://console.example.test/dashboard/mcp/${perPerson}?oauth=error&code=forbidden`);
    } finally {
      await db.updateUser(otherAdminId, { role: 'admin' });
    }
    expect(await userConnection(oauthApp.id, otherAdminId)).toBeNull();
    expect(mock.tokenRequests).toHaveLength(0);
  });

  it('deleting a person removes and revokes the grants they hold, also one from a sign-in after the read', async () => {
    const oauthApp = await createApp();
    const serverId = await createServer('Person deleted', oauthBlock(oauthApp.id, { connectionMode: 'user' }));
    await finish(await signInMine(serverId, asMember()), asMember());
    const listed = openCredential((await userConnection(oauthApp.id, memberId))!)!;

    // The person signs in again right after the clean-up read their connections (same row, new revision and tokens).
    const list = db.listOAuthConnections.bind(db);
    let interleaved = false;
    const spy = vi.spyOn(db, 'listOAuthConnections').mockImplementation(async (...args: Parameters<DatabaseProvider['listOAuthConnections']>) => {
      const read = await list(...args);
      if (!interleaved && args[0].ownerType === 'user' && args[0].ownerId === memberId) {
        interleaved = true;
        await finish(await signInMine(serverId, asMember()), asMember());
      }
      return read;
    });
    let removed = 0;
    try {
      removed = await inTenant((scoped) => removeOAuthConnectionsOfUser(scoped, memberId));
    } finally {
      spy.mockRestore();
    }
    expect(interleaved).toBe(true);
    expect(removed).toBe(1);
    expect(await userConnection(oauthApp.id, memberId)).toBeNull();
    // The grant revoked is the one stored when it was removed, not the one read before the new sign-in.
    const revoked = mock.revocations.map((revocation) => revocation.token);
    expect(revoked).toHaveLength(1);
    expect(revoked).not.toContain(listed.refreshToken);
  });
});

describe('MCP OAuth: a sign-in started at a portal (bound to the browser, no Console session)', () => {
  /** The tenant's real id (the routes above use a made-up one in the headers; a portal sign-in reads the tenant record). */
  let tenantId = '';
  let portalUserId = '';

  beforeAll(async () => {
    const tenant = await db.findTenantBySlug('oauth');
    tenantId = String(tenant!._id);
    const person = await db.createUser({
      tenantId, email: 'portal.person@example.com', name: 'Portal person', password: '$2b$10$x', role: 'user', licenseId: 'FREE', features: [],
    });
    portalUserId = String(person._id);
  });

  /** What the portal's start page does: a binding for this browser, and the sign-in bound to its hash. */
  async function startAtPortal(serverId: string, returnTo?: McpOAuthPortalReturn) {
    const binding = newOAuthBinding();
    const { authorizationUrl } = await startMcpOAuthConnect(
      { tenantId, tenantDbName: TENANT_DB_NAME, userId: portalUserId },
      serverId,
      { origin: 'portal', owner: { ownerType: 'user', ownerId: portalUserId }, binding: binding.hash, ...(returnTo ? { returnTo } : {}) },
    );
    const params = new URL(authorizationUrl).searchParams;
    return { value: binding.value, code: mock.issueCode(params.get('code_challenge')!, params.get('redirect_uri')!), state: params.get('state')! };
  }

  /** The callback as the browser comes back: no Console session headers, only the cookie (if any). */
  const portalCallback = (signed: { code?: string; state: string; error?: string }, cookie?: string) => callback(signed, cookie ?? null, null);

  it('finishes only in the browser it was started in, then lands on the fixed done page', async () => {
    const oauthApp = await createApp();
    const serverId = await createServer('Portal per person', oauthBlock(oauthApp.id, { connectionMode: 'user' }));
    const started = await startAtPortal(serverId);
    const done = `https://console.example.test/api/mcp/oauth/done?server=${serverId}`;

    // Without the binding cookie (a start link opened in another browser), or with another browser's: refused.
    const bare = await portalCallback(started);
    expect(bare.statusCode).toBe(303);
    expect(bare.headers.location).toBe(`${done}&oauth=error&code=binding_mismatch`);
    expect(String((await portalCallback(started, 'some-other-browser')).headers.location)).toContain('code=binding_mismatch');
    expect(await userConnection(oauthApp.id, portalUserId)).toBeNull();
    expect(mock.tokenRequests).toHaveLength(0);

    // The browser it was started in: connected as the person, the cookie spent, the done page (no Console page).
    const fresh = await startAtPortal(serverId);
    const ok = await portalCallback(fresh, fresh.value);
    expect(ok.statusCode, ok.body).toBe(303);
    expect(ok.headers.location).toBe(`${done}&oauth=connected`);
    expect(String(ok.headers['set-cookie'] ?? '')).toContain(`${oauthBindingCookie().name}=;`);
    expect(ok.headers['referrer-policy']).toBe('no-referrer');
    expect((await userConnection(oauthApp.id, portalUserId))?.status).toBe('active');
    expect(await userConnection(oauthApp.id, memberId)).toBeNull();
    expect(await sharedConnection(oauthApp.id)).toBeNull();
    const audit = await db.listMcpAuditLogs({ serverKey: 'portal-per-person', limit: 20 });
    expect(audit.find((a) => a.action === 'oauth_connect')?.metadata).toMatchObject({ ownerType: 'user', ownerId: portalUserId });

    // The same callback again (a replay): the state is spent.
    expect(String((await portalCallback(fresh, fresh.value)).headers.location)).toContain('oauth=error');
  });

  it('goes back to the portal page it was started on, at the portal\'s own address (popup, full page, refusal)', async () => {
    const oauthApp = await createApp();
    const serverId = await createServer('Portal back home', oauthBlock(oauthApp.id, { connectionMode: 'user' }));

    // Started in a popup from a custom portal address: back there, marked as the popup's landing.
    const popup = await startAtPortal(serverId, { url: 'https://help.acme.example/help?c=conv-1&mcp=old&mcp_result=error', mode: 'popup' });
    const inPopup = await portalCallback(popup, popup.value);
    expect(inPopup.statusCode, inPopup.body).toBe(303);
    expect(inPopup.headers.location).toBe(`https://help.acme.example/help?c=conv-1&mcp_server=${serverId}&mcp_result=connected&mcp_popup=1`);
    expect(String(inPopup.headers.location)).not.toMatch(/state=|code=|token/i);
    expect((await userConnection(oauthApp.id, portalUserId))?.status).toBe('active');

    // Started in the portal's own tab (a blocked popup, a phone): back to that page, no popup mark.
    const page = await startAtPortal(serverId, { url: 'https://acme.portal.example.test/help', mode: 'page' });
    expect((await portalCallback(page, page.value)).headers.location).toBe(`https://acme.portal.example.test/help?mcp_server=${serverId}&mcp_result=connected`);

    // Refused (another browser): back to the portal page with the reason's code.
    const refused = await startAtPortal(serverId, { url: 'http://localhost:3000/p/help', mode: 'popup' });
    expect((await portalCallback(refused, 'another-browser')).headers.location)
      .toBe(`http://localhost:3000/p/help?mcp_server=${serverId}&mcp_result=error&mcp_code=binding_mismatch&mcp_popup=1`);

    // The page is sealed into the state: only a portal sign-in carries one, and only an http(s) address without credentials.
    const actor = { tenantId, tenantDbName: TENANT_DB_NAME, userId: portalUserId };
    const binding = newOAuthBinding().hash;
    await expect(startMcpOAuthConnect(actor, serverId, { origin: 'self', binding, returnTo: { url: 'https://help.acme.example/help', mode: 'popup' } }))
      .rejects.toMatchObject({ code: 'invalid_return_url' });
    for (const url of ['javascript:alert(1)', 'https://user:pw@help.acme.example/help', 'help', `https://help.acme.example/${'a'.repeat(2100)}`]) {
      await expect(startMcpOAuthConnect(actor, serverId, { origin: 'portal', owner: { ownerType: 'user', ownerId: portalUserId }, binding, returnTo: { url, mode: 'popup' } }))
        .rejects.toMatchObject({ code: 'invalid_return_url', status: 400 });
    }
    await expect(startMcpOAuthConnect(actor, serverId, { origin: 'portal', owner: { ownerType: 'user', ownerId: portalUserId }, binding, returnTo: { url: 'https://help.acme.example/help', mode: 'tab' as never } }))
      .rejects.toMatchObject({ code: 'invalid_return_url' });
  });

  it('keeps a portal sign-in and a Console sign-in apart', async () => {
    const oauthApp = await createApp();
    const serverId = await createServer('Portal kept apart', oauthBlock(oauthApp.id, { connectionMode: 'user' }));
    // A portal state coming back with the person's own Console session but no cookie: still needs the binding.
    const started = await startAtPortal(serverId);
    const withSession = await callback(started, null, { ...HEADERS, 'x-user-id': portalUserId, 'x-user-role': 'user' });
    expect(withSession.headers.location).toContain('code=binding_mismatch');

    // A portal sign-in needs a binding and connects a person's own account.
    const actor = { tenantId, tenantDbName: TENANT_DB_NAME, userId: portalUserId };
    await expect(startMcpOAuthConnect(actor, serverId, { origin: 'portal', owner: { ownerType: 'user', ownerId: portalUserId }, binding: '' }))
      .rejects.toMatchObject({ code: 'binding_missing' });
    await expect(startMcpOAuthConnect(actor, serverId, { origin: 'portal', owner: { ownerType: 'tenant', ownerId: tenantId }, binding: newOAuthBinding().hash }))
      .rejects.toMatchObject({ code: 'oauth_owner_mismatch' });

    // A Console sign-in (the person's own page) does not finish without the session it was started in.
    const signedIn = await signInMine(serverId, asMember());
    const noSession = await callback(signedIn, signedIn.binding, null);
    expect(noSession.headers.location).toBe(`https://console.example.test/dashboard/account/connections?server=${serverId}&oauth=error&code=session_missing`);
    expect(await userConnection(oauthApp.id, memberId)).toBeNull();
  });

  it('serves a fixed done page: nothing from the query but a checked id and code, a strict CSP, no referrer', async () => {
    const ok = await app.inject({ method: 'GET', url: '/api/mcp/oauth/done?server=srv_123&oauth=connected', headers: { 'accept-language': 'tr-TR' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toContain('text/html');
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.headers['referrer-policy']).toBe('no-referrer');
    const csp = String(ok.headers['content-security-policy']);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    expect(ok.body).toContain(`<script nonce="${nonce}">`);
    expect(ok.body).toContain('Hesabınız bağlandı');
    expect(ok.body).toContain('"serverId":"srv_123","ok":true');
    // Nothing is posted to another window (only this origin's BroadcastChannel hears it).
    expect(ok.body).toContain('new BroadcastChannel("cognipeer-mcp-oauth")');
    expect(ok.body).not.toContain('opener');

    const hostile = await app.inject({
      method: 'GET',
      url: `/api/mcp/oauth/done?${new URLSearchParams({ server: '"><script>alert(1)</script>', oauth: 'error', code: '<img src=x>' }).toString()}`,
    });
    expect(hostile.statusCode).toBe(200);
    expect(hostile.body).not.toContain('<script>alert(1)</script>');
    expect(hostile.body).not.toContain('<img');
    // An id that is not one: no script at all.
    expect(hostile.body).not.toContain('<script');
    expect(hostile.body).toContain('The account was not connected');
  });
});
