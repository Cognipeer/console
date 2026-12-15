/**
 * The OAuth apps the deployment offers every workspace (`OAUTH_APP_<PROVIDER>_CLIENT_ID` / `_CLIENT_SECRET`,
 * lib/services/oauth/deployment.ts and `syncDeploymentApps`). Real SQLite: the record a workspace gets, no secret
 * stored, what a workspace may change of it, a changed client id ending the old connections, a removed client making
 * the app unusable, and the reserved key prefix.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'cognipeer-oauth-deployment-apps-'));
process.env.DB_PROVIDER = 'sqlite';
process.env.SQLITE_DATA_DIR = tmpRoot;
process.env.MAIN_DB_NAME = 'oauth_deployment_main';

import { reloadConfig } from '@/lib/core/config';
import { disconnectDatabase, getDatabase, runWithTenantScope, type DatabaseProvider, type IOAuthApp } from '@/lib/database';
import {
  appSecretOf,
  appUsable,
  createOAuthApp,
  deleteOAuthApp,
  deploymentAppKey,
  listOAuthAppViews,
  rotateOAuthAppSecret,
  syncDeploymentApps,
  updateOAuthApp,
  type OAuthActor,
} from '@/lib/services/oauth';
import { clientOf } from '@/lib/services/oauth/credential';
import { sealCredential } from '@/lib/services/oauth/seal';
import { listMcpOAuthAppChoices } from '@/lib/services/mcp/oauth/settings';

const TENANT_DB_NAME = 'oauth_deployment_tenant';
const TENANT = 'tenant-1';
const ACTOR: OAuthActor = { tenantId: TENANT, tenantDbName: TENANT_DB_NAME, userId: 'admin-1' };
const ENV_KEYS = [
  'OAUTH_APP_GITHUB_CLIENT_ID', 'OAUTH_APP_GITHUB_CLIENT_SECRET',
  'OAUTH_APP_MICROSOFT_CLIENT_ID', 'OAUTH_APP_MICROSOFT_CLIENT_SECRET', 'OAUTH_APP_MICROSOFT_DIRECTORY',
];

let db: DatabaseProvider;

beforeAll(async () => {
  reloadConfig();
  db = await getDatabase();
  await db.createTenant({ companyName: 'Deployment', slug: 'deployment', dbName: TENANT_DB_NAME, licenseType: 'FREE', ownerId: 'admin-1' });
  await db.switchToTenant(TENANT_DB_NAME);
}, 60_000);

afterEach(async () => {
  for (const key of ENV_KEYS) delete process.env[key];
  reloadConfig();
  await inTenant(async (scoped) => {
    for (const app of await scoped.listOAuthApps()) await scoped.deleteOAuthApp(String(app._id));
    for (const connection of await scoped.listOAuthConnections({})) await scoped.deleteOAuthConnection(String(connection._id));
  });
});

afterAll(async () => {
  await disconnectDatabase();
  rmSync(tmpRoot, { recursive: true, force: true });
});

const inTenant = <T>(work: (scoped: DatabaseProvider) => Promise<T>) => runWithTenantScope(TENANT_DB_NAME, work);

function offerGitHub(clientId = 'Iv1.deployment-github', clientSecret = 'deployment-github-secret-value') {
  process.env.OAUTH_APP_GITHUB_CLIENT_ID = clientId;
  process.env.OAUTH_APP_GITHUB_CLIENT_SECRET = clientSecret;
  reloadConfig();
}

const gitHubApp = () => inTenant((scoped) => scoped.findOAuthAppByKey(deploymentAppKey('github')));

async function connect(app: IOAuthApp): Promise<void> {
  await inTenant((scoped) => scoped.putOAuthConnectionIfUnchanged({
    tenantId: TENANT,
    appId: String(app._id),
    clientRevision: app.clientRevision,
    ownerType: 'tenant',
    ownerId: TENANT,
    accountKey: 'default',
    status: 'active',
    grant: 'authorization_code',
    credential: sealCredential({
      tenantId: TENANT, appId: String(app._id), ownerType: 'tenant', ownerId: TENANT, accountKey: 'default', clientRevision: app.clientRevision,
    }, { accessToken: 'gho_deployment_access_token' }),
    connectedAt: new Date(),
    connectedBy: 'admin-1',
    revision: randomUUID(),
  }, null));
}

describe('deployment OAuth apps', () => {
  it('offers nothing when the deployment sets no client', async () => {
    await inTenant((scoped) => syncDeploymentApps(scoped, TENANT));
    expect(await inTenant((scoped) => scoped.listOAuthApps())).toEqual([]);
  });

  it('gives each workspace a record of the client, without storing its secret', async () => {
    offerGitHub();
    const views = await listOAuthAppViews(ACTOR);
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({
      key: 'cognipeer-github',
      provider: 'github',
      registration: 'deployment',
      status: 'active',
      clientId: 'Iv1.deployment-github',
      grants: ['authorization_code'],
      hasSecret: true,
      allowedScopes: null,
      allowedHosts: ['api.github.com', 'api.githubcopilot.com'],
      usage: { consumers: ['mcp', 'connector'], projects: 'all' },
      warnings: [],
    });
    const stored = (await gitHubApp())!;
    expect(stored.sealedSecret).toBeUndefined();
    expect(JSON.stringify(stored)).not.toContain('deployment-github-secret-value');
    expect(clientOf(stored)).toEqual({ clientId: 'Iv1.deployment-github', clientSecret: 'deployment-github-secret-value' });

    // Listed again: nothing to bring up to date, nothing written.
    await listOAuthAppViews(ACTOR);
    expect((await gitHubApp())!.revision).toBe(stored.revision);
  });

  it('lets a workspace turn it off or limit it, never change its client', async () => {
    offerGitHub();
    const [view] = await listOAuthAppViews(ACTOR);

    await expect(updateOAuthApp(ACTOR, view.id, view.revision, { clientId: 'other' })).rejects.toMatchObject({ code: 'deployment_app', field: 'clientId' });
    await expect(updateOAuthApp(ACTOR, view.id, view.revision, { allowedHosts: ['api.github.com'] })).rejects.toMatchObject({ code: 'deployment_app' });
    await expect(rotateOAuthAppSecret(ACTOR, view.id, { clientSecret: 'a-new-secret-of-length' })).rejects.toMatchObject({ code: 'deployment_app' });
    await expect(deleteOAuthApp(ACTOR, view.id, {})).rejects.toMatchObject({ code: 'deployment_app' });

    const limited = await updateOAuthApp(ACTOR, view.id, view.revision, {
      status: 'disabled', allowedScopes: ['repo'], usage: { consumers: ['connector'], projects: 'all' },
    });
    expect(limited).toMatchObject({ status: 'disabled', allowedScopes: ['repo'], usage: { consumers: ['connector'] } });

    // What the workspace chose stays when the record is brought up to date.
    await listOAuthAppViews(ACTOR);
    expect(await gitHubApp()).toMatchObject({ status: 'disabled', allowedScopes: ['repo'] });
  });

  it('ends the connections of a client the deployment replaced', async () => {
    offerGitHub();
    await listOAuthAppViews(ACTOR);
    const before = (await gitHubApp())!;
    await connect(before);
    expect(await inTenant((scoped) => scoped.listOAuthConnections({ appId: String(before._id) }))).toHaveLength(1);

    offerGitHub('Iv1.replaced-github', 'replaced-github-secret-value');
    await listOAuthAppViews(ACTOR);
    const after = (await gitHubApp())!;
    expect(after.clientId).toBe('Iv1.replaced-github');
    expect(after.clientRevision).not.toBe(before.clientRevision);
    expect(await inTenant((scoped) => scoped.listOAuthConnections({ appId: String(before._id) }))).toEqual([]);
    // The record made for the previous client never gets the new client's secret.
    expect(appSecretOf(before)).toBeNull();
    expect(appSecretOf(after)).toEqual({ clientSecret: 'replaced-github-secret-value' });
  });

  it('keeps the record but stops using it when the deployment no longer offers the client', async () => {
    offerGitHub();
    await listOAuthAppViews(ACTOR);
    const project = await inTenant((scoped) => scoped.createProject({ tenantId: TENANT, name: 'P', key: 'p', createdBy: 'admin-1' } as never));
    expect((await listMcpOAuthAppChoices({ tenantDbName: TENANT_DB_NAME, tenantId: TENANT }, String(project._id))).map((c) => c.name)).toEqual(['GitHub (Cognipeer)']);

    delete process.env.OAUTH_APP_GITHUB_CLIENT_SECRET;
    reloadConfig();
    const [view] = await listOAuthAppViews(ACTOR);
    expect(view).toMatchObject({ key: 'cognipeer-github', hasSecret: false, warnings: ['deployment_unavailable'] });
    const app = (await gitHubApp())!;
    expect(appUsable(app)).toBe(false);
    expect(() => clientOf(app)).toThrow(expect.objectContaining({ code: 'app_disabled' }));
    expect(await listMcpOAuthAppChoices({ tenantDbName: TENANT_DB_NAME, tenantId: TENANT }, String(project._id))).toEqual([]);
  });

  it('signs a Microsoft app in to every directory unless the deployment names one', async () => {
    process.env.OAUTH_APP_MICROSOFT_CLIENT_ID = '00000000-0000-0000-0000-000000000001';
    process.env.OAUTH_APP_MICROSOFT_CLIENT_SECRET = 'deployment-microsoft-secret';
    reloadConfig();
    const [view] = await listOAuthAppViews(ACTOR);
    expect(view).toMatchObject({ key: 'cognipeer-microsoft', providerSettings: { directory: 'organizations' }, grants: ['authorization_code'] });
    expect(view.endpoints.authorization).toContain('/organizations/');
  });

  it('keeps the deployment key prefix for the deployment', async () => {
    await expect(createOAuthApp(ACTOR, {
      key: 'cognipeer-own', name: 'Own', provider: 'github', clientId: 'x', clientSecret: 'a-secret-long-enough',
    })).rejects.toMatchObject({ code: 'key_reserved', field: 'key' });
  });
});
