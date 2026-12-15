/**
 * Settings › OAuth apps end to end through the live routes (oauth-apps.ts), real SQLite and a local mock
 * authorization server (helpers/mockOAuthMcp.ts):
 *
 *   add a generic app (secret write-only) → connect the workspace (PKCE, sealed state, browser binding) → callback →
 *   the token for a use (host, consumer and scope checks) → renewed before it ends → a revoked grant asks for a new
 *   sign-in → a new client needs its secret again and confirms the connections it drops → wider hosts are confirmed →
 *   secret rotation → delete (typed key when in use).
 *
 * Also: a member is refused, someone else's / a replayed / an unbound callback, no session, client credentials, and
 * the audit rows. Every token is made up by the mock.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'cognipeer-oauth-apps-'));
process.env.DB_PROVIDER = 'sqlite';
process.env.SQLITE_DATA_DIR = tmpRoot;
process.env.MAIN_DB_NAME = 'oauth_apps_main';
process.env.OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK = 'false';
process.env.APP_URL = 'https://console.example.test';

import { reloadConfig } from '@/lib/core/config';
import { disconnectDatabase, getDatabase, runWithTenantScope, type DatabaseProvider } from '@/lib/database';
import { oauthAppsApiPlugin } from '@/server/api/plugins/oauth-apps';
import { isOAuthUseError, oauthBindingCookie, resolveOAuthAccessToken } from '@/lib/services/oauth';
import { createFastifyApiTestApp, getSetCookieHeaders } from '../helpers/fastify-api';
import { MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, startMockOAuthMcp, type MockOAuthMcp } from '../helpers/mockOAuthMcp';

const TENANT_DB_NAME = 'oauth_apps_tenant';
const TENANT_ID = 'tenant-oauth-apps';
const HEADERS: Record<string, string> = {
  'x-tenant-db-name': TENANT_DB_NAME,
  'x-tenant-id': TENANT_ID,
  'x-tenant-slug': 'oauth',
  'x-user-id': 'pending',
  'x-user-email': 'owner@example.com',
  'x-user-role': 'owner',
  'x-license-type': 'FREE',
};
const REDIRECT_URI = 'https://console.example.test/api/oauth/callback';

const plugins: FastifyPluginAsync = async (app) => {
  await app.register(oauthAppsApiPlugin);
};

let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
let db: DatabaseProvider;
let mock: MockOAuthMcp;
let otherAdminId = '';
let memberHeaders: Record<string, string> = {};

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
  memberHeaders = { ...HEADERS, 'x-user-id': String(member._id), 'x-user-email': 'member@example.com', 'x-user-role': 'user' };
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

const mockHost = () => new URL(mock.baseUrl).hostname;

const genericApp = (over: Record<string, unknown> = {}) => ({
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
  ...over,
});

async function createApp(over: Record<string, unknown> = {}) {
  const res = await app.inject({ method: 'POST', url: '/api/oauth-apps', headers: HEADERS, payload: genericApp(over) });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().app as { id: string; key: string; revision: string; secretHint?: string; hasSecret: boolean; redirectUri: string };
}

/** What `/authorize` would do: the code for the challenge; the binding cookie the start set comes back with it. */
async function signIn(appId: string, headers = HEADERS, body: Record<string, unknown> = {}) {
  const start = await app.inject({ method: 'POST', url: `/api/oauth-apps/${appId}/connections`, headers, payload: body });
  expect(start.statusCode, start.body).toBe(200);
  const authorizationUrl = new URL(start.json().authorizationUrl as string);
  const params = authorizationUrl.searchParams;
  const cookieName = oauthBindingCookie().name;
  const setCookie = getSetCookieHeaders(start.headers['set-cookie']).find((c) => c.startsWith(`${cookieName}=`));
  expect(setCookie).toMatch(/HttpOnly/i);
  expect(setCookie).toMatch(/SameSite=Lax/i);
  const binding = setCookie!.split(';')[0].slice(cookieName.length + 1);
  const code = mock.issueCode(params.get('code_challenge')!, params.get('redirect_uri')!);
  return { authorizationUrl, params, code, state: params.get('state')!, binding };
}

const callback = (query: Record<string, string>, binding: string | null, headers: Record<string, string> | null = HEADERS) =>
  app.inject({
    method: 'GET',
    url: `/api/oauth/callback?${new URLSearchParams(query).toString()}`,
    headers: { ...(headers ?? {}), ...(binding ? { cookie: `${oauthBindingCookie().name}=${binding}` } : {}) },
  });

const tokenFor = (appId: string, over: Record<string, unknown> = {}) => resolveOAuthAccessToken({ tenantDbName: TENANT_DB_NAME }, {
  appId,
  consumer: 'mcp',
  owner: { ownerType: 'tenant', ownerId: TENANT_ID },
  scopes: ['mcp_api'],
  target: mock.mcpUrl,
  ...over,
});

const refusalOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return null;
  } catch (error) {
    return isOAuthUseError(error) ? error.reason : String(error);
  }
};

describe('OAuth apps routes', () => {
  it('lists the providers and the redirect URI; a member is refused', async () => {
    const providers = await app.inject({ method: 'GET', url: '/api/oauth-apps/providers', headers: HEADERS });
    expect(providers.statusCode).toBe(200);
    expect(providers.json().redirectUri).toBe(REDIRECT_URI);
    expect(providers.json().providers.map((p: { id: string }) => p.id)).toContain('microsoft');

    expect((await app.inject({ method: 'GET', url: '/api/oauth-apps', headers: memberHeaders })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/oauth-apps', headers: memberHeaders, payload: genericApp() })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/oauth-apps', headers: {} })).statusCode).toBe(401);
  });

  it('adds an app with a write-only secret and refuses what is not allowed', async () => {
    const created = await createApp({ key: 'mock-main' });
    expect(created).toMatchObject({ key: 'mock-main', hasSecret: true, secretHint: `…${MOCK_CLIENT_SECRET.slice(-4)}`, redirectUri: REDIRECT_URI });
    const list = await app.inject({ method: 'GET', url: '/api/oauth-apps', headers: HEADERS });
    expect(JSON.stringify(list.json())).not.toContain(MOCK_CLIENT_SECRET);
    const one = await app.inject({ method: 'GET', url: `/api/oauth-apps/${created.id}`, headers: HEADERS });
    expect(one.json().app).toMatchObject({ id: created.id, connections: { total: 0 } });
    expect(JSON.stringify(one.json())).not.toContain(MOCK_CLIENT_SECRET);
    const stored = await runWithTenantScope(TENANT_DB_NAME, (scoped) => scoped.findOAuthAppById(created.id));
    expect(stored?.sealedSecret).toMatch(/^b1\./);
    expect(stored?.sealedSecret).not.toContain(MOCK_CLIENT_SECRET);

    const again = await app.inject({ method: 'POST', url: '/api/oauth-apps', headers: HEADERS, payload: genericApp({ key: 'mock-main' }) });
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe('key_taken');

    const refused = async (payload: Record<string, unknown>, code: string) => {
      const res = await app.inject({ method: 'POST', url: '/api/oauth-apps', headers: HEADERS, payload });
      expect(res.statusCode, res.body).toBeGreaterThanOrEqual(400);
      expect(res.json().code, res.body).toBe(code);
    };
    // A known provider's tokens never go elsewhere than its hosts.
    await refused(genericApp({ provider: 'google', endpoints: undefined, grants: ['authorization_code'], allowedHosts: ['evil.example.com'] }), 'invalid_host');
    await refused(genericApp({ allowedHosts: ['*'] }), 'invalid_host');
    await refused(genericApp({ allowedHosts: [] }), 'hosts_required');
    await refused(genericApp({ clientSecret: '••••••' }), 'invalid_input');
    await refused(genericApp({ clientSecret: undefined }), 'secret_required');
    await refused(genericApp({ endpoints: { token: 'ftp://example.com/token' } }), 'invalid_url');
    await refused(genericApp({ provider: 'microsoft', endpoints: undefined, grants: ['authorization_code'], allowedHosts: undefined }), 'invalid_input');
  });

  it('connects the workspace, hands the token out for an allowed use, renews it, and asks again once the grant is revoked', async () => {
    const created = await createApp();
    const { authorizationUrl, params, code, state, binding } = await signIn(created.id);
    expect(`${authorizationUrl.origin}${authorizationUrl.pathname}`).toBe(mock.authorizeUrl);
    expect(params.get('response_type')).toBe('code');
    expect(params.get('client_id')).toBe(MOCK_CLIENT_ID);
    expect(params.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('scope')).toBe('mcp_api refresh_token');
    expect(authorizationUrl.toString()).not.toContain('verifier');

    const done = await callback({ code, state }, binding);
    expect(done.statusCode, done.body).toBe(303);
    expect(done.headers.location).toBe(`https://console.example.test/dashboard/oauth-apps/${created.id}?oauth=connected`);
    const exchange = mock.tokenRequests[0];
    expect(exchange).toMatchObject({ grant_type: 'authorization_code', code, client_id: MOCK_CLIENT_ID, redirect_uri: REDIRECT_URI });
    expect(createHash('sha256').update(exchange.code_verifier).digest('base64url')).toBe(params.get('code_challenge'));

    const connections = await app.inject({ method: 'GET', url: `/api/oauth-apps/${created.id}/connections`, headers: HEADERS });
    expect(connections.json().connections).toHaveLength(1);
    expect(connections.json().connections[0]).toMatchObject({ ownerType: 'tenant', status: 'active', current: true, scopes: ['mcp_api', 'refresh_token'] });
    expect(JSON.stringify(connections.json())).not.toMatch(/mock-access-token|mock-refresh-token/);

    // A use the app allows gets the token; anything else is refused before a token is read.
    const first = await tokenFor(created.id);
    expect(mock.accessTokens.has(first.accessToken)).toBe(true);
    expect(await refusalOf(tokenFor(created.id, { target: 'https://evil.example.com/mcp' }))).toBe('host_not_allowed');
    expect(await refusalOf(tokenFor(created.id, { consumer: 'personal' }))).toBe('consumer_not_allowed');
    expect(await refusalOf(tokenFor(created.id, { scopes: ['admin'] }))).toBe('scope_not_allowed');
    expect(await refusalOf(tokenFor(created.id, { owner: { ownerType: 'project', ownerId: 'p1' } }))).toBe('not_connected');

    // The resource server refused the token: renewed with the refresh token.
    const renewed = await tokenFor(created.id, { rejectedToken: true });
    expect(renewed.accessToken).not.toBe(first.accessToken);
    expect(mock.tokenRequests.at(-1)).toMatchObject({ grant_type: 'refresh_token', client_id: MOCK_CLIENT_ID });

    // The grant is revoked at the provider: the connection needs a new sign-in.
    mock.revokeAllRefreshTokens();
    expect(await refusalOf(tokenFor(created.id, { rejectedToken: true }))).toBe('needs_reauth');
    const after = await app.inject({ method: 'GET', url: `/api/oauth-apps/${created.id}`, headers: HEADERS });
    expect(after.json().app.connections).toMatchObject({ total: 1, needsReauth: 1 });

    // Signing in again replaces the connection; it works again.
    const again = await signIn(created.id);
    expect((await callback({ code: again.code, state: again.state }, again.binding)).headers.location).toContain('oauth=connected');
    expect((await tokenFor(created.id)).accessToken).toBeTruthy();
  });

  it('refuses a token whose renewal granted less than the call needs, and asks for a new sign-in', async () => {
    const created = await createApp();
    const { code, state, binding } = await signIn(created.id);
    await callback({ code, state }, binding);
    expect((await tokenFor(created.id)).accessToken).toBeTruthy();

    // The authorization server now grants only `refresh_token` on a renewal.
    mock.options.refreshScope = 'refresh_token';
    expect(await refusalOf(tokenFor(created.id, { rejectedToken: true }))).toBe('scope_missing');
    expect(mock.tokenRequests.at(-1)).toMatchObject({ grant_type: 'refresh_token' });
    // A call that needs only what is still granted goes through.
    expect((await tokenFor(created.id, { scopes: ['refresh_token'] })).accessToken).toBeTruthy();
    // Every later call needing `mcp_api` is refused too, without asking the server again.
    const requests = mock.tokenRequests.length;
    expect(await refusalOf(tokenFor(created.id))).toBe('scope_missing');
    expect(mock.tokenRequests).toHaveLength(requests);
  });

  it('a client change removes only the connections of the client it replaced, not those of a newer change', async () => {
    const created = await createApp();
    // Another revocation address is another client (it is part of a generic app's client revision).
    const endpointsWith = (revocation: string) => ({ ...genericApp().endpoints, revocation });
    const patch = (payload: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url: `/api/oauth-apps/${created.id}`, headers: HEADERS, payload });
    const db = await getDatabase();
    const original = db.updateOAuthApp.bind(db);
    let interleaved = false;
    // Update A has committed its client; before its cleanup reads the connections, update B changes the client again
    // and a sign-in finishes under B's client.
    const spy = vi.spyOn(db, 'updateOAuthApp').mockImplementation(async (...args: Parameters<DatabaseProvider['updateOAuthApp']>) => {
      const result = await original(...args);
      if (!interleaved && result && result !== 'conflict') {
        interleaved = true;
        const b = await patch({ revision: result.revision, endpoints: endpointsWith(`${mock.revokeUrl}?client=b`), clientSecret: MOCK_CLIENT_SECRET });
        expect(b.statusCode, b.body).toBe(200);
        const signed = await signIn(created.id);
        expect((await callback({ code: signed.code, state: signed.state }, signed.binding)).headers.location).toContain('oauth=connected');
      }
      return result;
    });
    try {
      const a = await patch({ revision: created.revision, endpoints: endpointsWith(`${mock.revokeUrl}?client=a`), clientSecret: MOCK_CLIENT_SECRET });
      expect(a.statusCode, a.body).toBe(200);
    } finally {
      spy.mockRestore();
    }
    expect(interleaved).toBe(true);
    // B's connection is kept and works; nothing was revoked.
    expect(await runWithTenantScope(TENANT_DB_NAME, (scoped) => scoped.listOAuthConnections({ appId: created.id }))).toHaveLength(1);
    expect((await tokenFor(created.id)).accessToken).toBeTruthy();
    expect(mock.revocations).toHaveLength(0);
  });

  it('a client change that is undone meanwhile keeps the sign-in made under the restored client', async () => {
    const created = await createApp();
    const patch = (payload: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url: `/api/oauth-apps/${created.id}`, headers: HEADERS, payload });
    const db = await getDatabase();
    const original = db.updateOAuthApp.bind(db);
    let interleaved = false;
    // Update A moves the client away; before its cleanup reads the connections, update B puts the original client back
    // and a sign-in finishes under it. The restored client is a new generation: A's cleanup does not reach it.
    const spy = vi.spyOn(db, 'updateOAuthApp').mockImplementation(async (...args: Parameters<DatabaseProvider['updateOAuthApp']>) => {
      const result = await original(...args);
      if (!interleaved && result && result !== 'conflict') {
        interleaved = true;
        const b = await patch({ revision: result.revision, endpoints: genericApp().endpoints, clientSecret: MOCK_CLIENT_SECRET });
        expect(b.statusCode, b.body).toBe(200);
        const signed = await signIn(created.id);
        expect((await callback({ code: signed.code, state: signed.state }, signed.binding)).headers.location).toContain('oauth=connected');
      }
      return result;
    });
    try {
      const a = await patch({
        revision: created.revision,
        endpoints: { ...genericApp().endpoints, revocation: `${mock.revokeUrl}?client=a` },
        clientSecret: MOCK_CLIENT_SECRET,
      });
      expect(a.statusCode, a.body).toBe(200);
    } finally {
      spy.mockRestore();
    }
    expect(interleaved).toBe(true);
    expect(await runWithTenantScope(TENANT_DB_NAME, (scoped) => scoped.listOAuthConnections({ appId: created.id }))).toHaveLength(1);
    expect((await tokenFor(created.id)).accessToken).toBeTruthy();
    expect(mock.revocations).toHaveLength(0);
  });

  it('a sign-in started before a client change and its undoing does not finish', async () => {
    const created = await createApp();
    const signed = await signIn(created.id);
    const moved = await app.inject({
      method: 'PATCH',
      url: `/api/oauth-apps/${created.id}`,
      headers: HEADERS,
      payload: { revision: created.revision, endpoints: { ...genericApp().endpoints, revocation: `${mock.revokeUrl}?client=a` }, clientSecret: MOCK_CLIENT_SECRET },
    });
    expect(moved.statusCode, moved.body).toBe(200);
    const back = await app.inject({
      method: 'PATCH',
      url: `/api/oauth-apps/${created.id}`,
      headers: HEADERS,
      payload: { revision: moved.json().app.revision, endpoints: genericApp().endpoints, clientSecret: MOCK_CLIENT_SECRET },
    });
    expect(back.statusCode, back.body).toBe(200);
    expect(String((await callback({ code: signed.code, state: signed.state }, signed.binding)).headers.location)).toContain('code=app_changed');
    expect(await runWithTenantScope(TENANT_DB_NAME, (scoped) => scoped.listOAuthConnections({ appId: created.id }))).toHaveLength(0);
  });

  it('refuses a replayed, unbound, someone else\'s or sessionless callback, and a denied consent', async () => {
    const created = await createApp();
    const { code, state, binding } = await signIn(created.id);
    const location = (res: { headers: Record<string, unknown> }) => String(res.headers.location);

    expect(location(await callback({ code, state }, null))).toContain('code=binding_mismatch');
    expect(location(await callback({ code, state }, 'another-browser-value'))).toContain('code=binding_mismatch');
    expect(location(await callback({ code, state }, binding, null))).toContain('code=session_missing');
    const stranger = { ...HEADERS, 'x-user-id': otherAdminId, 'x-user-email': 'admin@example.com', 'x-user-role': 'admin' };
    expect(location(await callback({ code, state }, binding, stranger))).toContain('code=state_invalid');
    expect(location(await callback({ code, state: `${state.slice(0, -4)}AAAA` }, binding))).toContain('code=state_invalid');
    expect(location(await callback({ code, state, iss: 'https://evil.example.test' }, binding))).toContain('code=issuer_mismatch');

    // The issuer check spent the state's nonce: a fresh sign-in, finished once, is not finished twice.
    const fresh = await signIn(created.id);
    expect(location(await callback({ code: fresh.code, state: fresh.state }, fresh.binding))).toContain('oauth=connected');
    expect(location(await callback({ code: fresh.code, state: fresh.state }, fresh.binding))).toContain('code=state_used');

    const denied = await signIn(created.id);
    expect(location(await callback({ error: 'access_denied', state: denied.state }, denied.binding))).toContain('code=denied');
    // Nothing of any of this is a token or a code in the address.
    expect(location(await callback({ code, state }, null))).not.toContain(code);
  });

  it('reads a generic server\'s endpoints from its metadata, storing nothing', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/oauth-apps/discover', headers: HEADERS, payload: { issuer: mock.baseUrl } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().discovery).toMatchObject({
      endpoints: { issuer: mock.baseUrl, authorization: mock.authorizeUrl, token: mock.tokenUrl, revocation: mock.revokeUrl },
      pkce: true,
    });
    const missing = await app.inject({ method: 'POST', url: '/api/oauth-apps/discover', headers: HEADERS, payload: { issuer: `${mock.baseUrl}/nothing-here` } });
    expect(missing.statusCode).toBe(422);
    expect(missing.json().code).toBe('discovery_failed');
    expect((await app.inject({ method: 'POST', url: '/api/oauth-apps/discover', headers: memberHeaders, payload: { issuer: mock.baseUrl } })).statusCode).toBe(403);
  });

  it('connects with the client credentials grant', async () => {
    const created = await createApp();
    const res = await app.inject({ method: 'POST', url: `/api/oauth-apps/${created.id}/connections`, headers: HEADERS, payload: { grant: 'client_credentials' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ connected: true });
    expect(mock.tokenRequests.at(-1)).toMatchObject({ grant_type: 'client_credentials', client_id: MOCK_CLIENT_ID, scope: 'mcp_api refresh_token' });
    const token = await tokenFor(created.id);
    expect(mock.accessTokens.has(token.accessToken)).toBe(true);
  });

  it('asks for the secret and a confirmation when the client changes, and removes the old connections', async () => {
    const created = await createApp();
    const { code, state, binding } = await signIn(created.id);
    await callback({ code, state }, binding);
    const patch = (payload: Record<string, unknown>, revision = created.revision) =>
      app.inject({ method: 'PATCH', url: `/api/oauth-apps/${created.id}`, headers: HEADERS, payload: { revision, ...payload } });

    // Only the name: no secret needed, the connection stays.
    const renamed = await patch({ name: 'Renamed' });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json().app.connections.total).toBe(1);
    // A stale revision is refused.
    expect((await patch({ name: 'Stale' })).json().code).toBe('app_changed');
    const revision = renamed.json().app.revision as string;

    // Another client id: the secret is needed again (the stored one stays sealed to the old client).
    const noSecret = await patch({ clientId: 'mock-client-id-2' }, revision);
    expect(noSecret.statusCode).toBe(400);
    expect(noSecret.json()).toMatchObject({ code: 'secret_required', field: 'clientSecret' });
    const unconfirmed = await patch({ clientId: 'mock-client-id-2', clientSecret: 'another-secret-value-1234' }, revision);
    expect(unconfirmed.statusCode).toBe(409);
    expect(unconfirmed.json()).toMatchObject({ code: 'connections_would_drop', details: { connections: 1 } });
    const confirmed = await patch({ clientId: 'mock-client-id-2', clientSecret: 'another-secret-value-1234', confirm: { dropConnections: 1 } }, revision);
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(confirmed.json().app.connections.total).toBe(0);
    expect(await runWithTenantScope(TENANT_DB_NAME, (scoped) => scoped.listOAuthConnections({ appId: created.id }))).toEqual([]);
    // Revoked with the client the tokens were issued to, authenticated as at its token endpoint (client_secret_post).
    expect(mock.revocations).toHaveLength(1);
    expect(mock.revocations[0]).toMatchObject({ token_type_hint: 'refresh_token', client_id: MOCK_CLIENT_ID, client_secret: MOCK_CLIENT_SECRET });

    // Wider hosts: confirmed first.
    const wider = await patch({ allowedHosts: [mockHost(), 'api.example.com'] }, confirmed.json().app.revision);
    expect(wider.statusCode).toBe(409);
    expect(wider.json()).toMatchObject({ code: 'hosts_widen', details: { added: ['api.example.com'] } });
    const widened = await patch({ allowedHosts: [mockHost(), 'api.example.com'], confirm: { widenHosts: true } }, confirmed.json().app.revision);
    expect(widened.statusCode, widened.body).toBe(200);
    // Narrowing needs nothing.
    expect((await patch({ allowedHosts: [mockHost()] }, widened.json().app.revision)).statusCode).toBe(200);
  });

  it('rotates the secret without touching connections, and deletes an app in use only with its key', async () => {
    const created = await createApp();
    const { code, state, binding } = await signIn(created.id);
    await callback({ code, state }, binding);

    const rotated = await app.inject({
      method: 'PUT',
      url: `/api/oauth-apps/${created.id}/secret`,
      headers: HEADERS,
      payload: { clientSecret: MOCK_CLIENT_SECRET, revision: created.revision, secretExpiresAt: '2031-01-01T00:00:00.000Z' },
    });
    expect(rotated.statusCode, rotated.body).toBe(200);
    expect(rotated.json().app).toMatchObject({ connections: { total: 1 }, secretExpiresAt: '2031-01-01T00:00:00.000Z' });
    expect((await tokenFor(created.id)).accessToken).toBeTruthy();

    const inUse = await app.inject({ method: 'DELETE', url: `/api/oauth-apps/${created.id}`, headers: HEADERS });
    expect(inUse.statusCode).toBe(409);
    expect(inUse.json()).toMatchObject({ code: 'app_in_use', details: { connections: 1 } });
    expect((await app.inject({ method: 'DELETE', url: `/api/oauth-apps/${created.id}?confirmKey=wrong`, headers: HEADERS })).statusCode).toBe(409);
    const deleted = await app.inject({ method: 'DELETE', url: `/api/oauth-apps/${created.id}?confirmKey=${created.key}`, headers: HEADERS });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(deleted.json()).toMatchObject({ deleted: true, connectionsRemoved: 1 });
    expect(await refusalOf(tokenFor(created.id))).toBe('app_missing');
    expect((await app.inject({ method: 'GET', url: `/api/oauth-apps/${created.id}`, headers: HEADERS })).statusCode).toBe(404);
  });

  it('disconnects a connection and audits every change without a secret', async () => {
    const created = await createApp();
    const { code, state, binding } = await signIn(created.id);
    await callback({ code, state }, binding);
    const [connection] = (await app.inject({ method: 'GET', url: `/api/oauth-apps/${created.id}/connections`, headers: HEADERS })).json().connections;
    const res = await app.inject({ method: 'DELETE', url: `/api/oauth-apps/${created.id}/connections/${connection.id}`, headers: HEADERS });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ revoked: true });
    expect((await app.inject({ method: 'DELETE', url: `/api/oauth-apps/${created.id}/connections/${connection.id}`, headers: HEADERS })).statusCode).toBe(404);

    const rows = await runWithTenantScope(TENANT_DB_NAME, (scoped) => scoped.listAuditLogs({ service: 'oauth-apps', limit: 200 }));
    const events = new Set(rows.map((r) => r.event));
    for (const event of ['oauth-app.create', 'oauth-app.update', 'oauth-app.secret.rotate', 'oauth-app.delete', 'oauth-connection.connect', 'oauth-connection.disconnect']) {
      expect(events.has(event), event).toBe(true);
    }
    const text = JSON.stringify(rows);
    expect(text).not.toContain(MOCK_CLIENT_SECRET);
    expect(text).not.toMatch(/mock-access-token|mock-refresh-token/);
  });

  it('refuses a member\'s sign-in start and a project the app may not be used in', async () => {
    const created = await createApp({ usage: { consumers: ['mcp'], projects: [] } });
    expect((await app.inject({ method: 'POST', url: `/api/oauth-apps/${created.id}/connections`, headers: memberHeaders, payload: {} })).statusCode).toBe(403);
    const project = await app.inject({ method: 'POST', url: `/api/oauth-apps/${created.id}/connections`, headers: HEADERS, payload: { projectId: 'project-x' } });
    expect(project.statusCode).toBe(409);
    expect(project.json().code).toBe('project_not_allowed');
  });
});
