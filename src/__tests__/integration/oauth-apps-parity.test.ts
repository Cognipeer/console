/**
 * Workspace OAuth apps (`oauth_apps`), their connections (`oauth_connections`) and the spent sign-in nonces
 * (`oauth_state_nonces`) on every provider (SQLite, MongoDB and, with PARITY_POSTGRES_URL, PostgreSQL), through the
 * real provider methods: a key is unique, an update is a compare-and-set on the revision, a connection is stored only
 * over the one that was read, the renewal lease fences writes, a nonce is spent once, and tenants never see each
 * other's rows.
 */
import { beforeEach, expect, it } from 'vitest';
import type { IOAuthApp, IOAuthConnection } from '@/lib/database';
import { describeForEachProvider } from './db-parity.helper';

describeForEachProvider('Workspace OAuth apps', (getDb) => {
  let tenantId: string;
  let dbName: string;

  const newTenant = async () => {
    const slug = `oapp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const name = `tenant_${slug}`;
    const tenant = await getDb().createTenant({ companyName: 'Acme', slug, dbName: name, licenseType: 'FREE', ownerId: 'pending' });
    return { id: String(tenant._id), dbName: name };
  };

  beforeEach(async () => {
    const t = await newTenant();
    tenantId = t.id;
    dbName = t.dbName;
    await getDb().switchToTenant(dbName);
  });

  const app = (over: Partial<Omit<IOAuthApp, '_id' | 'createdAt' | 'updatedAt'>> = {}): Omit<IOAuthApp, '_id' | 'createdAt' | 'updatedAt'> => ({
    tenantId,
    key: 'google-workspace',
    name: 'Google',
    provider: 'google',
    registration: 'manual',
    status: 'active',
    grants: ['authorization_code'],
    clientId: 'client-1',
    clientAuth: 'client_secret_post',
    sealedSecret: 'b1.sealed-fake',
    secretHint: '…abcd',
    secretUpdatedAt: new Date('2030-01-01T00:00:00.000Z'),
    pkce: true,
    allowedScopes: ['openid', 'email'],
    allowedHosts: ['*.googleapis.com'],
    usage: { consumers: ['mcp', 'connector'], projects: 'all' },
    clientFingerprint: 'fingerprint-1',
    clientRevision: 'rev-client-1',
    revision: 'rev-1',
    createdBy: 'user-admin',
    ...over,
  });

  const connection = (appId: string, over: Partial<Omit<IOAuthConnection, '_id' | 'createdAt' | 'updatedAt'>> = {}): Omit<IOAuthConnection, '_id' | 'createdAt' | 'updatedAt'> => ({
    tenantId,
    appId,
    clientRevision: 'rev-client-1',
    ownerType: 'tenant',
    ownerId: tenantId,
    accountKey: 'default',
    status: 'active',
    grant: 'authorization_code',
    credential: 'b1.sealed-credential-fake-1',
    hint: 'ab12',
    scopes: ['openid'],
    expiresAt: new Date('2030-01-01T10:00:00.000Z'),
    expirySource: 'expires_in',
    account: { label: 'admin@acme.example' },
    connectedAt: new Date('2029-12-31T10:00:00.000Z'),
    connectedBy: 'user-admin',
    revision: 'sign-in-1',
    ...over,
  });

  it('stores an app, reads it back with its dates and null ceiling, and keeps keys unique', async () => {
    const db = getDb();
    const created = await db.createOAuthApp(app({ allowedScopes: null, providerSettings: { directory: 'contoso.example' } }));
    expect(created?._id).toBeTruthy();
    const id = String(created!._id);
    const read = await db.findOAuthAppById(id);
    expect(read).toMatchObject({
      tenantId, key: 'google-workspace', provider: 'google', status: 'active', clientId: 'client-1', allowedScopes: null,
      allowedHosts: ['*.googleapis.com'], usage: { consumers: ['mcp', 'connector'], projects: 'all' }, providerSettings: { directory: 'contoso.example' },
    });
    expect(read?.secretUpdatedAt).toBeInstanceOf(Date);
    expect(read?.createdAt).toBeInstanceOf(Date);
    expect((await db.findOAuthAppByKey('google-workspace'))?._id).toEqual(created!._id);
    expect(await db.createOAuthApp(app({ name: 'Again' }))).toBeNull();
    await db.createOAuthApp(app({ key: 'github', provider: 'github', usage: { consumers: ['mcp'], projects: ['p1', 'p2'] } }));
    const list = await db.listOAuthApps();
    expect(list.map((a) => a.key)).toEqual(['google-workspace', 'github']);
    expect(list[1].usage.projects).toEqual(['p1', 'p2']);
    expect(await db.findOAuthAppById('000000000000000000000000')).toBeNull();
    expect(await db.findOAuthAppById('not-an-id')).toBeNull();
  });

  it('updates only at the revision it read, merges, unsets, and never changes the key', async () => {
    const db = getDb();
    const id = String((await db.createOAuthApp(app({ description: 'old' })))!._id);
    const updated = await db.updateOAuthApp(id, 'rev-1', { name: 'Google Workspace', revision: 'rev-2', updatedBy: 'user-2' }, ['description', 'sealedSecret', 'secretHint']);
    expect(updated).not.toBe('conflict');
    expect(updated).toMatchObject({ name: 'Google Workspace', revision: 'rev-2', key: 'google-workspace', clientId: 'client-1' });
    const read = await db.findOAuthAppById(id);
    expect(read?.description ?? null).toBeNull();
    expect(read?.sealedSecret ?? null).toBeNull();
    expect(read?.secretHint ?? null).toBeNull();
    expect(read?.updatedBy).toBe('user-2');
    expect(await db.updateOAuthApp(id, 'rev-1', { name: 'Stale', revision: 'rev-3' })).toBe('conflict');
    expect((await db.findOAuthAppById(id))?.name).toBe('Google Workspace');
    expect(await db.updateOAuthApp('000000000000000000000000', 'rev-1', { name: 'Gone', revision: 'rev-3' })).toBeNull();
    expect(await db.deleteOAuthApp(id, 'rev-1')).toBe(false);
    expect(await db.deleteOAuthApp(id, 'rev-2')).toBe(true);
    expect(await db.findOAuthAppById(id)).toBeNull();
  });

  it('stores a connection only over the one it read; a sign-in stored meanwhile is kept', async () => {
    const db = getDb();
    const appId = 'app-1';
    const first = await db.putOAuthConnectionIfUnchanged(connection(appId), null);
    expect(first?._id).toBeTruthy();
    // Another sign-in that read "none" is refused: one is stored now.
    expect(await db.putOAuthConnectionIfUnchanged(connection(appId, { revision: 'sign-in-x' }), null)).toBeNull();
    // A stale read is refused.
    expect(await db.putOAuthConnectionIfUnchanged(connection(appId, { revision: 'sign-in-y' }), { _id: String(first!._id), revision: 'other' })).toBeNull();
    const second = await db.putOAuthConnectionIfUnchanged(
      connection(appId, { revision: 'sign-in-2', credential: 'b1.sealed-credential-fake-2', expiresAt: undefined, account: undefined }),
      { _id: String(first!._id), revision: 'sign-in-1' },
    );
    expect(String(second!._id)).toBe(String(first!._id));
    const read = await db.findOAuthConnection(appId, 'tenant', tenantId, 'default');
    expect(read).toMatchObject({ revision: 'sign-in-2', credential: 'b1.sealed-credential-fake-2', clientRevision: 'rev-client-1' });
    expect(read?.expiresAt ?? null).toBeNull();
    expect(read?.account ?? null).toBeNull();
    expect(read?.createdAt?.getTime()).toBe(first!.createdAt?.getTime());

    await db.putOAuthConnectionIfUnchanged(connection(appId, { ownerType: 'user', ownerId: 'user-7', revision: 'u-1' }), null);
    await db.putOAuthConnectionIfUnchanged(connection(appId, { ownerType: 'project', ownerId: 'proj-1', revision: 'p-1' }), null);
    await db.putOAuthConnectionIfUnchanged(connection('app-2', { revision: 'other-app' }), null);
    expect((await db.listOAuthConnections({ appId })).map((c) => c.ownerType)).toEqual(['tenant', 'user', 'project']);
    expect((await db.listOAuthConnections({ ownerType: 'user', ownerId: 'user-7' })).map((c) => c.appId)).toEqual([appId]);
    expect(await db.listOAuthConnections({})).toHaveLength(4);
    expect(await db.findOAuthConnection(appId, 'user', 'user-8', 'default')).toBeNull();
    expect((await db.findOAuthConnectionById(String(first!._id)))?.revision).toBe('sign-in-2');
  });

  it('fences renewal writes by the lease and deletes only the sign-in that was read', async () => {
    const db = getDb();
    const stored = await db.putOAuthConnectionIfUnchanged(connection('app-1'), null);
    const id = String(stored!._id);
    const now = new Date();
    expect(await db.claimOAuthConnectionRefresh(id, 'node-a', now, new Date(now.getTime() + 30_000))).toBe(true);
    expect(await db.claimOAuthConnectionRefresh(id, 'node-b', now, new Date(now.getTime() + 30_000))).toBe(false);
    expect(await db.updateOAuthConnection(id, { credential: 'b1.from-b' }, [], { leaseOwner: 'node-b' })).toBeNull();
    const renewed = await db.updateOAuthConnection(id, { credential: 'b1.from-a', lastRefreshedAt: new Date() }, ['expiresAt', 'expirySource'], { leaseOwner: 'node-a' });
    expect(renewed).toMatchObject({ credential: 'b1.from-a', revision: 'sign-in-1' });
    expect(renewed?.expiresAt ?? null).toBeNull();
    await db.releaseOAuthConnectionRefresh(id, 'node-b');
    expect((await db.findOAuthConnectionById(id))?.refreshLease?.owner).toBe('node-a');
    await db.releaseOAuthConnectionRefresh(id, 'node-a');
    expect((await db.findOAuthConnectionById(id))?.refreshLease ?? null).toBeNull();
    // An ended lease can be taken over.
    const past = new Date(Date.now() - 60_000);
    expect(await db.claimOAuthConnectionRefresh(id, 'node-a', past, new Date(past.getTime() + 1_000))).toBe(true);
    expect(await db.claimOAuthConnectionRefresh(id, 'node-b', new Date(), new Date(Date.now() + 30_000))).toBe(true);

    expect(await db.deleteOAuthConnection(id, { revision: 'sign-in-other' })).toBe(false);
    expect(await db.deleteOAuthConnection(id, { revision: 'sign-in-1' })).toBe(true);
    expect(await db.findOAuthConnectionById(id)).toBeNull();
  });

  it('spends a sign-in nonce once', async () => {
    const db = getDb();
    const until = new Date(Date.now() + 10 * 60_000);
    expect(await db.spendOAuthStateNonce('nonce-aaaaaaaaaaaaaaaaaaaaaaaa', until)).toBe(true);
    expect(await db.spendOAuthStateNonce('nonce-aaaaaaaaaaaaaaaaaaaaaaaa', until)).toBe(false);
    expect(await db.spendOAuthStateNonce('nonce-bbbbbbbbbbbbbbbbbbbbbbbb', until)).toBe(true);
  });

  it('keeps tenants apart', async () => {
    const db = getDb();
    const id = String((await db.createOAuthApp(app()))!._id);
    await db.putOAuthConnectionIfUnchanged(connection(id), null);
    const other = await newTenant();
    await db.switchToTenant(other.dbName);
    expect(await db.listOAuthApps()).toEqual([]);
    expect(await db.listOAuthConnections({})).toEqual([]);
    // The same key is free in another workspace.
    expect(await db.createOAuthApp(app({ tenantId: other.id }))).not.toBeNull();
    await db.switchToTenant(dbName);
    expect(await db.listOAuthApps()).toHaveLength(1);
  });
});
