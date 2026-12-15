/**
 * The scopes each grant sends, on the wire, for a Microsoft Entra ID app (live routes, real SQLite):
 *
 *   client credentials → exactly one `<resource>/.default` (asked, or taken from the app's ceiling), never the sign-in
 *   defaults or `offline_access`; anything else is refused before Entra ID is asked. Renewal sends the same scope.
 *   authorization code → the ceiling's delegated scopes plus `offline_access`, never the app-only `/.default`.
 *
 * Entra ID is never called: `safeFetch` answers its token endpoint here and keeps what was sent. Every value is fake.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyPluginAsync } from 'fastify';

const wire = vi.hoisted(() => ({
  requests: [] as { url: string; fields: URLSearchParams }[],
  expiresIn: 3599,
}));
vi.mock('@/lib/security/outboundFetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/security/outboundFetch')>();
  return {
    ...actual,
    safeFetch: async (url: string | URL, init: RequestInit = {}) => {
      if (!String(url).startsWith('https://login.microsoftonline.com/')) throw new Error(`unexpected call to ${String(url)}`);
      wire.requests.push({ url: String(url), fields: new URLSearchParams(String(init.body ?? '')) });
      const body = { access_token: `fake-app-token-${wire.requests.length}`, token_type: 'Bearer', expires_in: wire.expiresIn };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
});

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'cognipeer-oauth-grant-scopes-'));
process.env.DB_PROVIDER = 'sqlite';
process.env.SQLITE_DATA_DIR = tmpRoot;
process.env.MAIN_DB_NAME = 'oauth_grant_scopes_main';
process.env.APP_URL = 'https://console.example.test';

import { reloadConfig } from '@/lib/core/config';
import { disconnectDatabase, getDatabase } from '@/lib/database';
import { oauthAppsApiPlugin } from '@/server/api/plugins/oauth-apps';
import { resolveOAuthAccessToken } from '@/lib/services/oauth';
import { createFastifyApiTestApp } from '../helpers/fastify-api';

const TENANT_DB_NAME = 'oauth_grant_scopes_tenant';
const TENANT_ID = 'tenant-oauth-grant-scopes';
const HEADERS: Record<string, string> = {
  'x-tenant-db-name': TENANT_DB_NAME,
  'x-tenant-id': TENANT_ID,
  'x-tenant-slug': 'grant-scopes',
  'x-user-id': 'pending',
  'x-user-email': 'owner@example.com',
  'x-user-role': 'owner',
  'x-license-type': 'FREE',
};
const GRAPH_DEFAULT = 'https://graph.microsoft.com/.default';
const DIRECTORY = 'contoso.example';

const plugins: FastifyPluginAsync = async (app) => {
  await app.register(oauthAppsApiPlugin);
};

let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;

beforeAll(async () => {
  reloadConfig();
  const db = await getDatabase();
  await db.createTenant({ companyName: 'Grant scopes', slug: 'grant-scopes', dbName: TENANT_DB_NAME, licenseType: 'FREE', ownerId: 'pending' });
  await db.switchToTenant(TENANT_DB_NAME);
  const owner = await db.createUser({
    tenantId: TENANT_ID, email: 'owner@example.com', name: 'Owner', password: '$2b$10$x', role: 'owner', licenseId: 'FREE', features: [],
  });
  HEADERS['x-user-id'] = String(owner._id);
  app = await createFastifyApiTestApp(plugins, { rawJsonBody: true });
}, 60_000);

afterAll(async () => {
  await app?.close();
  await disconnectDatabase();
  rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  wire.requests.length = 0;
  wire.expiresIn = 3599;
});

async function microsoftApp(over: Record<string, unknown> = {}) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/oauth-apps',
    headers: HEADERS,
    payload: {
      key: `entra-${Math.random().toString(36).slice(2, 8)}`,
      name: 'Entra ID',
      provider: 'microsoft',
      providerSettings: { directory: DIRECTORY },
      grants: ['client_credentials'],
      clientId: 'fake-entra-client',
      clientSecret: 'fake-entra-secret',
      allowedScopes: null,
      ...over,
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().app as { id: string };
}

const connect = (appId: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: `/api/oauth-apps/${appId}/connections`, headers: HEADERS, payload });

const tokenFor = (appId: string) => resolveOAuthAccessToken({ tenantDbName: TENANT_DB_NAME }, {
  appId,
  consumer: 'mcp',
  owner: { ownerType: 'tenant', ownerId: TENANT_ID },
  scopes: [GRAPH_DEFAULT],
  target: 'https://graph.microsoft.com/v1.0/users',
});

describe('client credentials with Microsoft Entra ID', () => {
  it('asks for an app-only token with the resource\'s /.default alone, and renews it with the same scope', async () => {
    wire.expiresIn = 30; // within the renewal window: the first use renews it
    const created = await microsoftApp();
    const res = await connect(created.id, { grant: 'client_credentials', scopes: [GRAPH_DEFAULT] });
    expect(res.statusCode, res.body).toBe(200);
    expect(wire.requests).toHaveLength(1);
    expect(wire.requests[0].url).toBe(`https://login.microsoftonline.com/${DIRECTORY}/oauth2/v2.0/token`);
    expect(Object.fromEntries(wire.requests[0].fields)).toMatchObject({ grant_type: 'client_credentials', client_id: 'fake-entra-client', scope: GRAPH_DEFAULT });

    const token = await tokenFor(created.id);
    expect(wire.requests).toHaveLength(2);
    expect(wire.requests[1].fields.get('grant_type')).toBe('client_credentials');
    expect(wire.requests[1].fields.get('scope')).toBe(GRAPH_DEFAULT);
    expect(token.accessToken).toBe('fake-app-token-2');
  });

  it('takes the /.default from the app\'s scopes, never its delegated ones', async () => {
    const created = await microsoftApp({
      grants: ['authorization_code', 'client_credentials'],
      allowedScopes: ['User.Read', 'offline_access', GRAPH_DEFAULT],
    });
    const res = await connect(created.id, { grant: 'client_credentials' });
    expect(res.statusCode, res.body).toBe(200);
    expect(wire.requests.map((r) => r.fields.get('scope'))).toEqual([GRAPH_DEFAULT]);
  });

  it('refuses scopes Entra ID would not take, before it is asked', async () => {
    const unrestricted = await microsoftApp();
    const delegatedOnly = await microsoftApp({ allowedScopes: ['User.Read', 'offline_access'] });
    const twoResources = await microsoftApp({ allowedScopes: [GRAPH_DEFAULT, 'https://storage.azure.com/.default'] });
    for (const [appId, scopes] of [
      [unrestricted.id, undefined], // the sign-in defaults are not an app-only request
      [unrestricted.id, ['User.Read']],
      [unrestricted.id, [GRAPH_DEFAULT, 'offline_access']],
      [unrestricted.id, [GRAPH_DEFAULT, 'https://storage.azure.com/.default']],
      [delegatedOnly.id, undefined],
      [twoResources.id, undefined],
    ] as const) {
      const res = await connect(appId, { grant: 'client_credentials', ...(scopes ? { scopes } : {}) });
      expect(res.statusCode, `${JSON.stringify(scopes)}: ${res.body}`).toBe(400);
      expect(res.json().code).toBe('scope_resource_default');
    }
    // Outside the app's ceiling is refused as such.
    const outside = await connect(delegatedOnly.id, { grant: 'client_credentials', scopes: [GRAPH_DEFAULT] });
    expect(outside.statusCode).toBe(400);
    expect(outside.json().code).toBe('scope_not_allowed');
    expect(wire.requests).toHaveLength(0);
  });
});

describe('a sign-in with Microsoft Entra ID', () => {
  it('asks for the delegated scopes and offline_access, never the app-only /.default', async () => {
    const created = await microsoftApp({
      grants: ['authorization_code', 'client_credentials'],
      allowedScopes: ['User.Read', GRAPH_DEFAULT],
    });
    const res = await connect(created.id, {});
    expect(res.statusCode, res.body).toBe(200);
    const url = new URL(res.json().authorizationUrl as string);
    expect(url.origin + url.pathname).toBe(`https://login.microsoftonline.com/${DIRECTORY}/oauth2/v2.0/authorize`);
    expect(url.searchParams.get('scope')?.split(' ').sort()).toEqual(['User.Read', 'offline_access']);
    expect(wire.requests).toHaveLength(0);
  });

  it('does not take the app-only /.default of the same owner\'s client credentials token into a sign-in', async () => {
    const created = await microsoftApp({
      grants: ['authorization_code', 'client_credentials'],
      allowedScopes: ['User.Read', GRAPH_DEFAULT],
    });
    expect((await connect(created.id, { grant: 'client_credentials' })).statusCode).toBe(200);
    expect(wire.requests.map((r) => r.fields.get('scope'))).toEqual([GRAPH_DEFAULT]);
    const res = await connect(created.id, {});
    expect(res.statusCode, res.body).toBe(200);
    const scope = new URL(res.json().authorizationUrl as string).searchParams.get('scope');
    expect(scope?.split(' ').sort()).toEqual(['User.Read', 'offline_access']);
  });

  it('asks for a /.default alone or the resource\'s other scopes, never both in one sign-in', async () => {
    const created = await microsoftApp({ grants: ['authorization_code'] });
    const alone = await connect(created.id, { scopes: [GRAPH_DEFAULT] });
    expect(alone.statusCode, alone.body).toBe(200);
    const scope = new URL(alone.json().authorizationUrl as string).searchParams.get('scope');
    expect(scope?.split(' ').sort()).toEqual([GRAPH_DEFAULT, 'offline_access']);
    for (const scopes of [['User.Read', GRAPH_DEFAULT], [GRAPH_DEFAULT, 'https://storage.azure.com/.default']]) {
      const mixed = await connect(created.id, { scopes });
      expect(mixed.statusCode, mixed.body).toBe(400);
      expect(mixed.json().code).toBe('scope_default_mixed');
    }
    expect(wire.requests).toHaveLength(0);
  });
});
