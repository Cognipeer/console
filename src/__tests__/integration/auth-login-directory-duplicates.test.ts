/**
 * Password sign-in when the cross-tenant directory lists the same workspace twice, on BOTH SQLite and MongoDB with
 * the real stores and real password hashes.
 *
 * MongoDB's directory has only a non-unique email index, so two rows for one (email, workspace) can exist (SQLite's
 * UNIQUE key keeps one; there the case is the ordinary one-workspace flow). The duplicate is one candidate: the
 * only workspace the password opens is opened (200), not offered twice in a choice (409).
 */
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import bcrypt from 'bcryptjs';
import type { Db } from 'mongodb';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const h = vi.hoisted(() => ({ getDatabase: vi.fn() }));
vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: h.getDatabase,
    runWithTenantScope: async (tenantDbName: string, fn: (db: DatabaseProvider) => unknown) => {
      const db = await h.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});
vi.mock('@/lib/license/token-manager', () => ({
  TokenManager: { generateToken: vi.fn().mockResolvedValue('mock-jwt-token') },
}));
vi.mock('@/lib/services/projects/projectService', () => ({
  ensureDefaultProject: vi.fn().mockResolvedValue({ _id: 'proj-1', key: '__default__' }),
  DEFAULT_PROJECT_KEY: '__default__',
}));

import type { DatabaseProvider } from '@/lib/database';
import { MongoDBProvider } from '@/lib/database/mongodb.provider';
import { TokenManager } from '@/lib/license/token-manager';
import { authApiPlugin } from '@/server/api/plugins/auth';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import { describeForEachProvider } from './db-parity.helper';

describeForEachProvider('password sign-in with a duplicated directory row', (getDb) => {
  let db: DatabaseProvider;
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const email = `person-${stamp}@dup.example`;
  const password = 'correct-horse-battery';
  const otherPassword = 'another-password-entirely';
  const slugs = { a: `dup-a-${stamp}`, b: `dup-b-${stamp}` };
  const tenants: Record<'a' | 'b', { id: string; dbName: string }> = { a: { id: '', dbName: '' }, b: { id: '', dbName: '' } };

  async function addWorkspace(key: 'a' | 'b', userPassword: string) {
    const slug = slugs[key];
    const dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: `Dup ${key}`, slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    const tenantId = String(tenant._id);
    tenants[key] = { id: tenantId, dbName };
    await db.runWithTenant!(dbName, async () => {
      await db.createUser({
        tenantId, email, name: 'Person', password: await bcrypt.hash(userPassword, 4), role: 'owner', licenseId: 'FREE', features: [],
      });
    });
    await db.registerUserInDirectory({ email, tenantId, tenantSlug: slug, tenantDbName: dbName, tenantCompanyName: `Dup ${key}` });
  }

  /** A second directory row for (email, workspace) where the store allows it (MongoDB); a no-op elsewhere. */
  async function duplicateDirectoryRow(key: 'a' | 'b') {
    if (!(db instanceof MongoDBProvider)) return;
    const col = (db as unknown as { getMainDb(): Db }).getMainDb().collection('tenant_user_directory');
    const row = await col.findOne({ email: email.toLowerCase(), tenantId: tenants[key].id });
    expect(row).toBeTruthy();
    const { _id: _drop, ...rest } = row!;
    void _drop;
    await col.insertOne({ ...rest });
    expect(await col.countDocuments({ email: email.toLowerCase(), tenantId: tenants[key].id })).toBe(2);
  }

  beforeAll(async () => {
    h.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    await addWorkspace('a', password);
    await addWorkspace('b', otherPassword);
    app = await createFastifyApiTestApp(authApiPlugin);
  });

  afterAll(async () => {
    await app?.close();
  });

  afterEach(() => {
    vi.mocked(TokenManager.generateToken).mockClear();
  });

  const login = (body: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ email, ...body }),
    });

  it('opens the only workspace the password opens, though its directory row exists twice', async () => {
    await duplicateDirectoryRow('a');
    const compare = vi.spyOn(bcrypt, 'compare');
    try {
      const res = await login({ password });

      expect(res.statusCode).toBe(200);
      expect(TokenManager.generateToken).toHaveBeenCalledWith(expect.objectContaining({ tenantId: tenants.a.id, tenantSlug: slugs.a }));
      expect(compare.mock.calls.filter(([, hash]) => typeof hash === 'string' && hash.length > 0)).toHaveLength(2);
    } finally {
      compare.mockRestore();
    }
  });

  it('still asks which workspace when the password opens two, each listed once', async () => {
    // Same password in both workspaces (the second is rebuilt with it); a duplicate row for each.
    await db.runWithTenant!(tenants.b.dbName, async () => {
      const user = await db.findUserByEmail(email);
      await db.updateUser!(String(user!._id), { password: await bcrypt.hash(password, 4) });
    });
    await duplicateDirectoryRow('b');

    const res = await login({ password });

    expect(res.statusCode).toBe(409);
    const body = parseJsonBody<{ code?: string; workspaces?: Array<{ slug: string }> }>(res.body);
    expect(body.code).toBe('workspace_choice_required');
    expect((body.workspaces ?? []).map((w) => w.slug).sort()).toEqual([slugs.a, slugs.b].sort());
    expect(TokenManager.generateToken).not.toHaveBeenCalled();
  });
});
