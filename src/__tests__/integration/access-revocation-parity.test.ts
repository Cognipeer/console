/**
 * Changing and removing access, on BOTH SQLite and MongoDB with the real stores, as the permission and
 * project-access resolvers see it afterwards.
 *
 *   group tenant role   cleared through the client API (null or ''), the members lose what the role gave them
 *   memberships         user→project, user→group and group→project: a removal removes the membership, a change is
 *                       what the resolvers read, writes that overlap end as the later one, and a membership removed
 *                       and granted again while an earlier write finishes stays granted
 *   directory           a user removed from a workspace no longer finds it at sign-in
 *
 * On MongoDB each membership case starts from a key that holds more than one record (SQLite's UNIQUE constraints
 * keep one), so the cases cover how the provider keeps a key's records consistent.
 */
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { Collection, FindCursor, ObjectId, type Db } from 'mongodb';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const h = vi.hoisted(() => ({ getDatabase: vi.fn(), auth: null as unknown }));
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
vi.mock('@/lib/services/apiTokenAuth', () => {
  class ApiTokenAuthError extends Error {
    status: number;
    constructor(message: string, status = 401) {
      super(message);
      this.status = status;
    }
  }
  return {
    ApiTokenAuthError,
    requireApiTokenFromHeader: vi.fn(async () => h.auth),
    invalidateApiTokenAuthCache: vi.fn().mockResolvedValue(undefined),
  };
});
vi.mock('@/lib/core/lifecycle', () => ({ isShuttingDown: vi.fn().mockReturnValue(false) }));
vi.mock('@/lib/core/cache', () => ({
  getCache: vi.fn(async () => ({ get: vi.fn(), set: vi.fn(), del: vi.fn() })),
}));
vi.mock('@/lib/services/audit/auditService', () => ({ recordAuditLog: vi.fn().mockResolvedValue(undefined) }));

import { drainPendingTasks } from '@/lib/core/asyncTask';
import type { DatabaseProvider } from '@/lib/database';
import { MongoDBProvider } from '@/lib/database/mongodb.provider';
import { loadGroupGrants } from '@/lib/iam/groupGrants';
import { getEffectiveServicePermissionWithGroups } from '@/lib/security/rbac';
import { canAccessProject, resolveProjectMembership } from '@/lib/services/projects/projectAccess';
import { clientMembersApiPlugin } from '@/server/api/plugins/client-members';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import { describeForEachProvider } from './db-parity.helper';

describeForEachProvider('taking access away', (getDb) => {
  let db: DatabaseProvider;
  let tenantId: string;
  let tenantDbName: string;
  let slug: string;
  let projectId: string;
  let adminId: string;
  let memberId: string;
  const memberEmail = `member-${Date.now()}@acme.example`;
  const run = <T,>(fn: () => Promise<T>): Promise<T> => db.runWithTenant!(tenantDbName, fn);
  const isMongo = () => db instanceof MongoDBProvider;

  beforeAll(async () => {
    h.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    slug = `revoke-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    tenantDbName = `tenant_${slug}`;
    tenantId = String((await db.createTenant({ companyName: 'Acme', slug, dbName: tenantDbName, licenseType: 'ENTERPRISE', ownerId: 'pending' }))._id);
    await run(async () => {
      projectId = String((await db.createProject({ tenantId, key: 'one', name: 'One', createdBy: 't' }))._id);
      adminId = String((await db.createUser({
        tenantId, email: `admin-${Date.now()}@acme.example`, name: 'Admin', password: '$2b$10$x', role: 'admin', licenseId: 'ENTERPRISE', features: [],
      }))._id);
      memberId = String((await db.createUser({
        tenantId, email: memberEmail, name: 'Member', password: '$2b$10$x', role: 'user', licenseId: 'ENTERPRISE', features: [],
      }))._id);
    });
    h.auth = {
      projectId,
      tenant: { _id: tenantId, companyName: 'Acme', dbName: tenantDbName, licenseType: 'ENTERPRISE', slug },
      tenantDbName,
      tenantId,
      tenantSlug: slug,
      token: 'tok_test',
      tokenRecord: { _id: 'token-1', servicePermissions: null, userId: adminId },
      user: { _id: adminId, email: 'admin@acme.example', role: 'admin', tenantId },
    };
  });

  afterAll(async () => {
    await drainPendingTasks();
    h.getDatabase.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** On MongoDB, a second record with the same key. False where the key is unique. */
  async function copyRow(collection: 'user_projects' | 'group_members' | 'group_projects', key: Record<string, unknown>): Promise<boolean> {
    if (!isMongo()) return false;
    const col = (db as unknown as { getTenantDb(): Db }).getTenantDb().collection(collection);
    const row = await col.findOne(key);
    expect(row).toBeTruthy();
    const copy: Record<string, unknown> = { ...row! };
    delete copy._id;
    await col.insertOne(copy);
    expect(await col.countDocuments(key)).toBe(2);
    return true;
  }

  /** What the member may do in the members service, with the grants of their groups. */
  const membersLevel = () => run(async () =>
    getEffectiveServicePermissionWithGroups({ role: 'user', servicePermissions: null }, await loadGroupGrants(db, memberId, tenantId), 'members'));
  const canReachProject = () => run(() => canAccessProject(db, { userId: memberId, userRole: 'user', projectId }));

  async function newGroup(name: string, tenantRole?: 'admin'): Promise<string> {
    return run(async () => String((await db.createGroup({
      tenantId, name: `${name}-${Math.random().toString(36).slice(2, 7)}`, createdBy: adminId, source: 'local',
      ...(tenantRole ? { tenantRole } : {}),
    } as never))._id));
  }

  for (const cleared of [null, ''] as const) {
    it(`clearing a group's tenant role through the client API (${JSON.stringify(cleared)}) takes the role's access away`, async () => {
      const groupId = await newGroup('admins', 'admin');
      await run(() => db.addGroupMember({ tenantId, groupId, userId: memberId, source: 'local' } as never));
      expect(await membersLevel()).toBe('admin');

      const app = await createFastifyApiTestApp(clientMembersApiPlugin);
      try {
        const res = await app.inject({
          method: 'PATCH',
          url: `/api/client/v1/members/groups/${groupId}`,
          headers: { authorization: 'Bearer tok_test', 'content-type': 'application/json' },
          payload: JSON.stringify({ tenantRole: cleared }),
        });
        expect(res.statusCode, res.body).toBe(200);
        expect(parseJsonBody<{ group: { tenantRole: unknown } }>(res.body).group.tenantRole ?? null).toBeNull();
      } finally {
        await app.close();
      }

      expect((await run(() => db.findGroupById(groupId)))?.tenantRole ?? null).toBeNull();
      expect(await membersLevel()).toBe('none');
      await run(() => db.removeGroupMember(groupId, memberId));
    });
  }

  it('removing a user from a project removes the membership', async () => {
    await run(() => db.upsertUserProject({ tenantId, userId: memberId, projectId, role: 'project_admin', invitedBy: adminId } as never));
    await run(() => copyRow('user_projects', { userId: memberId, projectId }));
    expect(await canReachProject()).toBe(true);

    expect(await run(() => db.deleteUserProject(memberId, projectId))).toBe(true);
    expect(await canReachProject()).toBe(false);
    expect(await run(() => db.listUserProjectsByUser(memberId))).toEqual([]);
  });

  it('a project role change is what the membership holds afterwards, in one record', async () => {
    await run(() => db.upsertUserProject({ tenantId, userId: memberId, projectId, role: 'project_admin', invitedBy: adminId } as never));
    await run(() => copyRow('user_projects', { userId: memberId, projectId }));

    await run(() => db.upsertUserProject({ tenantId, userId: memberId, projectId, role: 'member', invitedBy: adminId } as never));
    const rows = (await run(() => db.listUserProjectsByProject(projectId))).filter((r) => String(r.userId) === memberId);
    expect(rows.map((r) => r.role)).toEqual(['member']);
    expect((await run(() => resolveProjectMembership(db, { userId: memberId, userRole: 'user', projectId })))?.role).toBe('member');
    await run(() => db.deleteUserProject(memberId, projectId));
  });

  it('removing a user from a group: the group grants them nothing after', async () => {
    const groupId = await newGroup('admins', 'admin');
    await run(() => db.upsertGroupProject({ tenantId, groupId, projectId, role: 'member' } as never));
    await run(() => db.addGroupMember({ tenantId, groupId, userId: memberId, source: 'local' } as never));
    await run(() => copyRow('group_members', { groupId, userId: memberId }));
    expect(await membersLevel()).toBe('admin');
    expect(await canReachProject()).toBe(true);

    expect(await run(() => db.removeGroupMember(groupId, memberId))).toBe(true);
    expect(await run(() => db.listGroupMembersByUser(memberId))).toEqual([]);
    expect(await membersLevel()).toBe('none');
    expect(await canReachProject()).toBe(false);
    await run(() => db.removeGroupProject(groupId, projectId));
  });

  it("a group's project role change is what its members get, and removing the group from the project removes it", async () => {
    const groupId = await newGroup('team');
    await run(() => db.addGroupMember({ tenantId, groupId, userId: memberId, source: 'local' } as never));
    await run(() => db.upsertGroupProject({ tenantId, groupId, projectId, role: 'project_admin' } as never));
    await run(() => copyRow('group_projects', { groupId, projectId }));
    const role = async () => (await run(() => resolveProjectMembership(db, { userId: memberId, userRole: 'user', projectId })))?.role;
    expect(await role()).toBe('project_admin');

    await run(() => db.upsertGroupProject({ tenantId, groupId, projectId, role: 'member' } as never));
    expect(await role()).toBe('member');

    expect(await run(() => db.removeGroupProject(groupId, projectId))).toBe(true);
    expect(await canReachProject()).toBe(false);
    expect((await run(() => db.listGroupProjectsByProject(projectId))).filter((gp) => String(gp.groupId) === groupId)).toEqual([]);
    await run(() => db.removeGroupMember(groupId, memberId));
  });

  it('a user removed from a workspace no longer finds it at sign-in', async () => {
    const entry = { email: memberEmail, tenantId, tenantSlug: slug, tenantDbName, tenantCompanyName: 'Acme' };
    await db.registerUserInDirectory(entry as never);
    if (isMongo()) {
      const col = (db as unknown as { getMainDb(): Db }).getMainDb().collection('tenant_user_directory');
      const row = await col.findOne({ email: memberEmail, tenantId });
      const copy: Record<string, unknown> = { ...row! };
      delete copy._id;
      await col.insertOne(copy);
    }
    expect((await db.listTenantsForUser(memberEmail)).map((t) => t.tenantId)).toContain(tenantId);

    await db.unregisterUserFromDirectory(memberEmail, tenantId);
    expect((await db.listTenantsForUser(memberEmail)).map((t) => t.tenantId)).not.toContain(tenantId);
  });

  // ── Writes that overlap ───────────────────────────────────────────────────

  /**
   * On MongoDB, stops the next membership write to `collection` right after its record write returns, until
   * `release()`: the call has written its record and has not finished. Null where a write is one statement.
   */
  function holdAfterRecordWrite(collection: string) {
    if (!isMongo()) return null;
    type Method = (this: Collection, ...args: unknown[]) => Promise<unknown>;
    const proto = Collection.prototype as unknown as { findOneAndUpdate: Method };
    const original = proto.findOneAndUpdate;
    let release!: () => void;
    let markReached!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { markReached = resolve; });
    let held = false;
    vi.spyOn(proto, 'findOneAndUpdate').mockImplementation(async function (this: Collection, ...args: unknown[]) {
      const result = await original.apply(this, args);
      if (!held && this.collectionName === collection) {
        held = true;
        markReached();
        await gate;
      }
      return result;
    });
    return { reached, release };
  }

  /** `first` writes its record and waits while `second` runs to its end, then finishes (in order where nothing waits). */
  async function overlap(collection: string, first: () => Promise<unknown>, second: () => Promise<unknown>): Promise<void> {
    const hold = holdAfterRecordWrite(collection);
    if (!hold) {
      await first();
      await second();
      return;
    }
    const pending = first();
    try {
      await Promise.race([hold.reached, pending]);
      await second();
    } finally {
      hold.release();
    }
    await pending;
  }

  const groupRecords = async (groupId: string) =>
    (await run(() => db.listGroupProjectsByProject(projectId))).filter((gp) => String(gp.groupId) === groupId);
  const membership = () => run(() => resolveProjectMembership(db, { userId: memberId, userRole: 'user', projectId }));

  it("a group's project role written while a later downgrade runs ends as the downgrade", async () => {
    const groupId = await newGroup('overlap');
    await run(() => db.addGroupMember({ tenantId, groupId, userId: memberId, source: 'local' } as never));
    await run(() => db.upsertGroupProject({ tenantId, groupId, projectId, role: 'member' } as never));
    await run(() => copyRow('group_projects', { groupId, projectId }));

    await run(() => overlap(
      'group_projects',
      () => db.upsertGroupProject({ tenantId, groupId, projectId, role: 'project_admin' } as never),
      () => db.upsertGroupProject({ tenantId, groupId, projectId, role: 'member' } as never),
    ));

    expect((await groupRecords(groupId)).map((gp) => gp.role)).toEqual(['member']);
    expect((await membership())?.role).toBe('member');
    await run(() => db.removeGroupProject(groupId, projectId));
    await run(() => db.removeGroupMember(groupId, memberId));
  });

  it("a group's project permissions replaced by two overlapping writes are the later write's, not both", async () => {
    const groupId = await newGroup('perms');
    await run(() => db.addGroupMember({ tenantId, groupId, userId: memberId, source: 'local' } as never));
    await run(() => db.upsertGroupProject({ tenantId, groupId, projectId, role: 'member', servicePermissions: {} } as never));
    await run(() => copyRow('group_projects', { groupId, projectId }));

    await run(() => overlap(
      'group_projects',
      () => db.upsertGroupProject({ tenantId, groupId, projectId, role: 'member', servicePermissions: { prompts: 'write' } } as never),
      () => db.upsertGroupProject({ tenantId, groupId, projectId, role: 'member', servicePermissions: { agents: 'write' } } as never),
    ));

    const records = await groupRecords(groupId);
    expect(records).toHaveLength(1);
    expect(records[0].servicePermissions).toEqual({ agents: 'write' });
    expect((await membership())?.servicePermissions).toEqual({ agents: 'write' });
    await run(() => db.removeGroupProject(groupId, projectId));
    await run(() => db.removeGroupMember(groupId, memberId));
  });

  it("a user's project role written while a later downgrade runs ends as the downgrade", async () => {
    await run(() => db.upsertUserProject({ tenantId, userId: memberId, projectId, role: 'member', invitedBy: adminId } as never));
    await run(() => copyRow('user_projects', { userId: memberId, projectId }));

    await run(() => overlap(
      'user_projects',
      () => db.upsertUserProject({ tenantId, userId: memberId, projectId, role: 'project_admin', invitedBy: adminId } as never),
      () => db.upsertUserProject({ tenantId, userId: memberId, projectId, role: 'member', invitedBy: adminId } as never),
    ));

    const rows = (await run(() => db.listUserProjectsByProject(projectId))).filter((r) => String(r.userId) === memberId);
    expect(rows.map((r) => r.role)).toEqual(['member']);
    expect((await membership())?.role).toBe('member');
    await run(() => db.deleteUserProject(memberId, projectId));
  });

  // ── Removed and granted again while an earlier write finishes ─────────────

  /**
   * On MongoDB, stops the next membership write to `collection` after the first read of `collection` that follows its
   * record write (the read its cleanup decides on), until `release()`. Null where a write is one statement.
   */
  function holdAfterCleanupRead(collection: string) {
    if (!isMongo()) return null;
    type Method = (this: Collection, ...args: unknown[]) => unknown;
    type Cursor = { next(): Promise<unknown>; toArray(): Promise<unknown> };
    const proto = Collection.prototype as unknown as { findOneAndUpdate: Method; find: Method };
    const originalWrite = proto.findOneAndUpdate;
    const originalFind = proto.find;
    let release!: () => void;
    let markReached!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { markReached = resolve; });
    let written = false;
    let held = false;
    vi.spyOn(proto, 'findOneAndUpdate').mockImplementation(async function (this: Collection, ...args: unknown[]) {
      const result = await originalWrite.apply(this, args);
      if (this.collectionName === collection) written = true;
      return result;
    });
    vi.spyOn(proto, 'find').mockImplementation(function (this: Collection, ...args: unknown[]) {
      const cursor = originalFind.apply(this, args) as Cursor;
      if (!written || held || this.collectionName !== collection) return cursor;
      held = true;
      // The read goes through `next` (findOne) or `toArray`: whichever runs first is held after it returns.
      let fired = false;
      const holdAfter = <T,>(read: () => Promise<T>) => async (): Promise<T> => {
        const value = await read();
        if (!fired) {
          fired = true;
          markReached();
          await gate;
        }
        return value;
      };
      cursor.next = holdAfter(cursor.next.bind(cursor));
      cursor.toArray = holdAfter(cursor.toArray.bind(cursor));
      return cursor;
    });
    return { reached, release };
  }

  /**
   * On MongoDB, stops the first cursor of `collection` that asks for a second reply (`getMore`) before it asks, until
   * `release()`: a cleanup read of a key too large for one reply, with its first reply read. Null on SQLite.
   */
  function holdBeforeSecondReply(collection: string) {
    if (!isMongo()) return null;
    type Method = (this: FindCursor, ...args: unknown[]) => Promise<unknown>;
    const proto = FindCursor.prototype as unknown as { getMore: Method };
    const original = proto.getMore;
    let release!: () => void;
    let markReached!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { markReached = resolve; });
    let held = false;
    vi.spyOn(proto, 'getMore').mockImplementation(async function (this: FindCursor, ...args: unknown[]) {
      if (!held && this.namespace.collection === collection) {
        held = true;
        markReached();
        await gate;
      }
      return original.apply(this, args);
    });
    return { reached, release };
  }

  /**
   * `first` runs up to the point `hold` stops it and waits there while `second` runs to its end, then finishes; on
   * MongoDB the test fails if `first` never got there. In order where nothing is held (SQLite).
   */
  async function whileHeld(
    hold: { reached: Promise<void>; release: () => void } | null,
    first: () => Promise<unknown>,
    second: () => Promise<void>,
  ): Promise<void> {
    if (!hold) {
      await first();
      await second();
      return;
    }
    const pending = first();
    try {
      const stopped = await Promise.race([hold.reached.then(() => 'held'), pending.then(() => 'finished')]);
      expect(stopped, 'the earlier write never reached the point it is held at').toBe('held');
      await second();
    } finally {
      hold.release();
    }
    await pending;
  }

  /** `first` runs up to its cleanup read and waits while `second` runs to its end (in order where nothing waits). */
  const duringCleanup = (collection: string, first: () => Promise<unknown>, second: () => Promise<void>) =>
    whileHeld(holdAfterCleanupRead(collection), first, second);

  /** `first` reads the first reply of its cleanup read and waits while `second` runs to its end. */
  const betweenReplies = (collection: string, first: () => Promise<unknown>, second: () => Promise<void>) =>
    whileHeld(holdBeforeSecondReply(collection), first, second);

  it('a user removed from a project and added again while an earlier write finishes keeps the new membership', async () => {
    await run(() => db.upsertUserProject({ tenantId, userId: memberId, projectId, role: 'member', invitedBy: adminId } as never));

    await run(() => duringCleanup(
      'user_projects',
      () => db.upsertUserProject({ tenantId, userId: memberId, projectId, role: 'project_admin', invitedBy: adminId } as never),
      async () => {
        expect(await db.deleteUserProject(memberId, projectId)).toBe(true);
        await db.upsertUserProject({ tenantId, userId: memberId, projectId, role: 'member', invitedBy: adminId } as never);
        expect(await canAccessProject(db, { userId: memberId, userRole: 'user', projectId })).toBe(true);
      },
    ));

    expect(await canReachProject()).toBe(true);
    const rows = (await run(() => db.listUserProjectsByProject(projectId))).filter((r) => String(r.userId) === memberId);
    expect(rows.map((r) => r.role)).toEqual(['member']);
    await run(() => db.deleteUserProject(memberId, projectId));
  });

  it('a group removed from a project and added again while an earlier write finishes keeps the new membership', async () => {
    const groupId = await newGroup('regrant');
    await run(() => db.addGroupMember({ tenantId, groupId, userId: memberId, source: 'local' } as never));
    await run(() => db.upsertGroupProject({ tenantId, groupId, projectId, role: 'member' } as never));
    // With a second record too: the earlier write reads both and may delete the second, not what comes after.
    await run(() => copyRow('group_projects', { groupId, projectId }));

    await run(() => duringCleanup(
      'group_projects',
      () => db.upsertGroupProject({ tenantId, groupId, projectId, role: 'project_admin' } as never),
      async () => {
        expect(await db.removeGroupProject(groupId, projectId)).toBe(true);
        await db.upsertGroupProject({ tenantId, groupId, projectId, role: 'member' } as never);
        expect(await canAccessProject(db, { userId: memberId, userRole: 'user', projectId })).toBe(true);
      },
    ));

    expect(await canReachProject()).toBe(true);
    expect((await groupRecords(groupId)).map((gp) => gp.role)).toEqual(['member']);
    await run(() => db.removeGroupProject(groupId, projectId));
    await run(() => db.removeGroupMember(groupId, memberId));
  });

  // ── Keys holding many records ─────────────────────────────────────────────

  /** On MongoDB, copies of the key's record until it holds `total` records. False where the key is unique. */
  async function fillTo(collection: 'user_projects' | 'group_projects', key: Record<string, unknown>, total: number): Promise<boolean> {
    if (!isMongo()) return false;
    const col = (db as unknown as { getTenantDb(): Db }).getTenantDb().collection(collection);
    const row = await col.findOne(key);
    expect(row).toBeTruthy();
    const copy: Record<string, unknown> = { ...row! };
    delete copy._id;
    // Ids from an hour ago (ObjectIds start with their creation second): every record the test writes later sorts
    // after these, wherever the database generates its ids.
    const second = (Math.floor(Date.now() / 1000) - 3600).toString(16).padStart(8, '0');
    const stamp = Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0');
    await col.insertMany(Array.from({ length: total - 1 }, (_, i) => ({
      ...copy,
      _id: ObjectId.createFromHexString(`${second}${stamp}${i.toString(16).padStart(10, '0')}`),
    })));
    expect(await col.countDocuments(key)).toBe(total);
    return true;
  }

  // 1002: more copies than one delete takes (1000 ids), so they go in two.
  for (const total of [50, 51, 101, 1002]) {
    it(`a group's project role and permissions downgraded on a key holding ${total} records end as the downgrade, in one record`, async () => {
      const groupId = await newGroup(`many-${total}`);
      await run(() => db.addGroupMember({ tenantId, groupId, userId: memberId, source: 'local' } as never));
      await run(() => db.upsertGroupProject({
        tenantId, groupId, projectId, role: 'project_admin', servicePermissions: { prompts: 'write' },
      } as never));
      await run(() => fillTo('group_projects', { groupId, projectId }, total));

      await run(() => db.upsertGroupProject({
        tenantId, groupId, projectId, role: 'member', servicePermissions: { agents: 'write' },
      } as never));

      const records = await groupRecords(groupId);
      expect(records.map((gp) => gp.role)).toEqual(['member']);
      expect(records[0].servicePermissions).toEqual({ agents: 'write' });
      const resolved = await membership();
      expect(resolved?.role).toBe('member');
      expect(resolved?.servicePermissions).toEqual({ agents: 'write' });
      await run(() => db.removeGroupProject(groupId, projectId));
      await run(() => db.removeGroupMember(groupId, memberId));
    });
  }

  it("a user's project role downgraded on a key holding 101 records ends as the downgrade, in one record", async () => {
    await run(() => db.upsertUserProject({
      tenantId, userId: memberId, projectId, role: 'project_admin', servicePermissions: { prompts: 'write' }, invitedBy: adminId,
    } as never));
    await run(() => fillTo('user_projects', { userId: memberId, projectId }, 101));

    await run(() => db.upsertUserProject({
      tenantId, userId: memberId, projectId, role: 'member', servicePermissions: { agents: 'write' }, invitedBy: adminId,
    } as never));

    const rows = (await run(() => db.listUserProjectsByProject(projectId))).filter((r) => String(r.userId) === memberId);
    expect(rows.map((r) => r.role)).toEqual(['member']);
    const resolved = await membership();
    expect(resolved?.role).toBe('member');
    expect(resolved?.servicePermissions).toEqual({ agents: 'write' });
    await run(() => db.deleteUserProject(memberId, projectId));
  });

  // ── Removed and granted again while an earlier write reads a large key ────

  /** Records on the key: more than one reply of the cleanup read holds, so it asks for more (`getMore`). */
  const MORE_THAN_ONE_REPLY = 2_500;

  it('a user removed from a project and added again between two replies of an earlier write\'s read keeps the new membership', async () => {
    await run(() => db.upsertUserProject({ tenantId, userId: memberId, projectId, role: 'member', invitedBy: adminId } as never));
    await run(() => fillTo('user_projects', { userId: memberId, projectId }, MORE_THAN_ONE_REPLY));

    await run(() => betweenReplies(
      'user_projects',
      () => db.upsertUserProject({ tenantId, userId: memberId, projectId, role: 'project_admin', invitedBy: adminId } as never),
      async () => {
        expect(await db.deleteUserProject(memberId, projectId)).toBe(true);
        await db.upsertUserProject({ tenantId, userId: memberId, projectId, role: 'member', invitedBy: adminId } as never);
        expect(await canAccessProject(db, { userId: memberId, userRole: 'user', projectId })).toBe(true);
      },
    ));

    expect(await canReachProject()).toBe(true);
    const rows = (await run(() => db.listUserProjectsByProject(projectId))).filter((r) => String(r.userId) === memberId);
    expect(rows.map((r) => r.role)).toEqual(['member']);
    await run(() => db.deleteUserProject(memberId, projectId));
  });

  it('a group removed from a project and added again between two replies of an earlier write\'s read keeps the new membership', async () => {
    const groupId = await newGroup('replies');
    await run(() => db.addGroupMember({ tenantId, groupId, userId: memberId, source: 'local' } as never));
    await run(() => db.upsertGroupProject({ tenantId, groupId, projectId, role: 'member' } as never));
    await run(() => fillTo('group_projects', { groupId, projectId }, MORE_THAN_ONE_REPLY));

    await run(() => betweenReplies(
      'group_projects',
      () => db.upsertGroupProject({ tenantId, groupId, projectId, role: 'project_admin' } as never),
      async () => {
        expect(await db.removeGroupProject(groupId, projectId)).toBe(true);
        await db.upsertGroupProject({ tenantId, groupId, projectId, role: 'member' } as never);
        expect(await canAccessProject(db, { userId: memberId, userRole: 'user', projectId })).toBe(true);
      },
    ));

    expect(await canReachProject()).toBe(true);
    expect((await groupRecords(groupId)).map((gp) => gp.role)).toEqual(['member']);
    await run(() => db.removeGroupProject(groupId, projectId));
    await run(() => db.removeGroupMember(groupId, memberId));
  });

  it('a large key downgraded with nothing else running still ends as the downgrade, in one record', async () => {
    const groupId = await newGroup('large');
    await run(() => db.addGroupMember({ tenantId, groupId, userId: memberId, source: 'local' } as never));
    await run(() => db.upsertGroupProject({
      tenantId, groupId, projectId, role: 'project_admin', servicePermissions: { prompts: 'write' },
    } as never));
    await run(() => fillTo('group_projects', { groupId, projectId }, MORE_THAN_ONE_REPLY));

    await run(() => db.upsertGroupProject({
      tenantId, groupId, projectId, role: 'member', servicePermissions: { agents: 'write' },
    } as never));

    const records = await groupRecords(groupId);
    expect(records.map((gp) => gp.role)).toEqual(['member']);
    expect((await membership())?.servicePermissions).toEqual({ agents: 'write' });
    await run(() => db.removeGroupProject(groupId, projectId));
    await run(() => db.removeGroupMember(groupId, memberId));
  });
});
