/**
 * Differential suite of identity, access and infrastructure (community edition): users, groups, memberships, the IAM
 * document store and directory queries, API tokens, quota policies, plan limit meters, beta access codes, cluster
 * nodes, models, providers, inference servers, config, tools, MCP servers and the retention primitives. MongoDB is the
 * reference (see differential.helper.ts).
 *
 * The cluster, beta-code and tenant listings read the shared MAIN database: every scenario tags its rows with the
 * tenant slug so that rows of other scenarios do not leak into the answer.
 */

import { afterEach, expect, it, vi } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import { describeForEachProvider } from './db-parity.helper';
import { describeDifferential } from './differential.helper';

afterEach(() => {
  vi.useRealTimers();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `fn` with the Date clock fixed at `iso`. */
async function at<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

/** A thrown error as a comparable value. */
async function outcome(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    return { ok: await fn() };
  } catch (error) {
    return { threw: (error as Error)?.name ?? 'unknown' };
  }
}


const mkUser = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
  db.createUser({
    email: `u${Math.random().toString(36).slice(2, 8)}@example.com`,
    password: 'hash',
    name: 'User',
    tenantId,
    role: 'user',
    licenseId: 'lic',
    ...over,
  } as never);

// ── Users ────────────────────────────────────────────────────────────────────

describeDifferential('Users', (scenario) => {
  scenario('find by email is case-insensitive and by id; malformed id answers null', async (db, { tenantId }) => {
    const u = await mkUser(db, tenantId, { email: 'Mixed.Case@Example.com', name: 'Ada' });
    return {
      lower: (await db.findUserByEmail('mixed.case@example.com'))?.name ?? null,
      upper: (await db.findUserByEmail('MIXED.CASE@EXAMPLE.COM'))?.name ?? null,
      byId: (await db.findUserById(String(u._id)))?.name ?? null,
      unknownEmail: await db.findUserByEmail('nobody@example.com'),
      stored: u.email,
    };
  });

  // A malformed id finds nothing on every provider (null), never a BSONError.
  scenario('findUserById with a malformed id', async (db) => ({
    notHex: await outcome(() => db.findUserById('not-an-id')),
    twelveChars: await outcome(() => db.findUserById('abcdefghijkl')),
    empty: await outcome(() => db.findUserById('')),
  }), { strictNull: true });

  scenario('Turkish letters in the e-mail local part: lookup with the other case of İ ı Ş Ü', async (db, { tenantId }) => {
    await mkUser(db, tenantId, { email: 'ışıl.şükrü@example.com', name: 'Isil' });
    return {
      same: (await db.findUserByEmail('ışıl.şükrü@example.com'))?.name ?? null,
      upper: (await db.findUserByEmail('IŞIL.ŞÜKRÜ@EXAMPLE.COM'))?.name ?? null,
      dotted: (await db.findUserByEmail('İŞİL.şükrü@example.com'))?.name ?? null,
    };
  });

  scenario('duplicate e-mail in one tenant: second create is rejected or accepted the same way', async (db, { tenantId }) => {
    await mkUser(db, tenantId, { email: 'dup@example.com' });
    const second = await outcome(() => mkUser(db, tenantId, { email: 'DUP@example.com' }));
    return { secondCreated: Boolean((second as { ok?: unknown }).ok), second: (second as { threw?: string }).threw ?? null, count: (await db.listUsers()).length };
  });

  scenario('a created user row: defaults the provider adds to what the caller did not send', async (db, { tenantId }) => {
    const u = await mkUser(db, tenantId, { name: 'Shape', email: 'shape@example.com' });
    return u;
  }, {
    strictNull: true, ignoreKeys: ['createdAt', 'updatedAt', 'emailLower'],
    knownDiff: { sqlite: 'SQLite fills servicePermissions {}, features [], projectIds [], mustChangePassword false, invitedBy null and passwordChangedAt on create; MongoDB stores only what was sent' },
  });

  scenario('update with an empty string and with null', async (db, { tenantId }) => {
    const u = await mkUser(db, tenantId, { name: 'Keep', externalId: 'dn=1', authProvider: 'ldap' });
    await db.updateUser(String(u._id), { externalId: '' });
    const back = await db.findUserById(String(u._id));
    return { name: back?.name, externalId: back?.externalId, authProvider: back?.authProvider };
  }, { strictNull: true });

  scenario('update with null: the field reads back as null', async (db, { tenantId }) => {
    const u = await mkUser(db, tenantId, { name: 'Keep', disabledReason: 'x' });
    await db.updateUser(String(u._id), { disabledReason: null });
    const back = await db.findUserById(String(u._id));
    return { reason: back?.disabledReason === undefined ? 'undefined' : back?.disabledReason };
  }, { strictNull: true, knownDiff: { postgres: 'accepted (hub C2): null and absent are one value; PostgreSQL and MongoDB differ only in which of the two an unset field reads back as', sqlite: 'a field patched to null reads back as null on MongoDB and as undefined (key absent) on SQLite' } });

  scenario('update with an undefined field (MongoDB $set stores undefined as null)', async (db, { tenantId }) => {
    const u = await mkUser(db, tenantId, { name: 'Keep' });
    await db.updateUser(String(u._id), { name: undefined } as never);
    return { name: (await db.findUserById(String(u._id)))?.name ?? null };
  }, { strictNull: true, knownDiff: { postgres: 'accepted (hub C1): an undefined field in a patch leaves the stored value on PostgreSQL, as on SQLite; MongoDB $set stores null. Callers that mean to clear pass null', sqlite: 'MongoDB turns an undefined patch value into null (the name is wiped); SQLite ignores undefined keys and keeps the name' } });

  scenario('update returns the new row; unknown id returns null; delete twice', async (db, { tenantId }) => {
    const u = await mkUser(db, tenantId, { name: 'A' });
    const updated = await db.updateUser(String(u._id), { name: 'B' });
    const unknown = await db.updateUser('0123456789abcdef01234567', { name: 'C' });
    const first = await db.deleteUser(String(u._id));
    const second = await db.deleteUser(String(u._id));
    return { name: updated?.name, unknown, first, second };
  });

  scenario('Date fields round trip to the millisecond and come back as Dates', async (db, { tenantId }) => {
    const invitedAt = new Date('2026-02-03T04:05:06.789Z');
    const u = await mkUser(db, tenantId, { invitedAt });
    await db.updateUser(String(u._id), { accessRequest: { at: new Date('2026-03-04T05:06:07.891Z'), message: 'please' } });
    const back = await db.findUserById(String(u._id));
    return {
      invitedAt: back?.invitedAt instanceof Date ? back.invitedAt.toISOString() : back?.invitedAt,
      accessAt: back?.accessRequest?.at instanceof Date ? back.accessRequest.at.toISOString() : back?.accessRequest?.at,
      message: back?.accessRequest?.message,
    };
  }, { keepDates: true });

  scenario('accessRequest sent on create', async (db, { tenantId }) => {
    const u = await mkUser(db, tenantId, { accessRequest: { at: new Date('2026-03-04T05:06:07.891Z'), message: 'please' } });
    return (await db.findUserById(String(u._id)))?.accessRequest?.message ?? null;
  }, { knownDiff: { sqlite: 'SQLite createUser drops accessRequest (only updateUser stores it); MongoDB stores it on create' } });

  scenario('listUsers leaves external accounts out unless asked; countExternalUsers is a number', async (db, { tenantId }) => {
    await mkUser(db, tenantId, { name: 'Member', email: 'm@example.com' });
    await mkUser(db, tenantId, { name: 'Ext', email: 'e@example.com', kind: 'external', externalIds: { 'https://issuer': 'sub-1' } });
    const count = await db.countExternalUsers();
    return {
      default: (await db.listUsers()).map((u) => u.name).sort(),
      all: (await db.listUsers({ includeExternal: true })).map((u) => u.name).sort(),
      count, countType: typeof count,
    };
  });

  scenario('external identity: link, already, conflict, not_found, lookup with dots in the issuer', async (db, { tenantId }) => {
    const u = await mkUser(db, tenantId, { name: 'Ext', kind: 'external' });
    const id = String(u._id);
    const issuer = 'https://idp.example.com/realm.a';
    return {
      first: await db.linkUserExternalIdentity(id, issuer, 'sub-1'),
      again: await db.linkUserExternalIdentity(id, issuer, 'sub-1'),
      conflict: await db.linkUserExternalIdentity(id, issuer, 'sub-2'),
      other: await db.linkUserExternalIdentity(id, 'https://other', 'sub-9'),
      missing: await db.linkUserExternalIdentity('0123456789abcdef01234567', issuer, 'sub-1'),
      found: (await db.findUsersByExternalIdentity(issuer, 'sub-1')).map((x) => x.name),
      notFound: (await db.findUsersByExternalIdentity(issuer, 'sub-2')).length,
      externalIds: (await db.findUserById(id))?.externalIds,
    };
  });

  scenario('findUserByExternalId by auth provider', async (db, { tenantId }) => {
    await mkUser(db, tenantId, { name: 'L', authProvider: 'ldap', externalId: 'cn=a,dc=x' });
    await mkUser(db, tenantId, { name: 'O', authProvider: 'oidc', externalId: 'cn=a,dc=x' });
    return {
      ldap: (await db.findUserByExternalId('ldap', 'cn=a,dc=x'))?.name,
      oidc: (await db.findUserByExternalId('oidc', 'cn=a,dc=x'))?.name,
      saml: await db.findUserByExternalId('saml', 'cn=a,dc=x'),
    };
  });
});

// ── Projects, memberships, groups ───────────────────────────────────────────

describeDifferential('Projects, memberships and groups', (scenario) => {
  scenario('project keys are unique per tenant; find by key; update keeps the key', async (db, { tenantId }) => {
    const p = await db.createProject({ tenantId, key: 'alpha', name: 'Alpha', createdBy: 'u1' });
    const updated = await db.updateProject(String(p._id), { name: 'Alpha 2', description: '' });
    return {
      byKey: (await db.findProjectByKey(tenantId, 'alpha'))?.name,
      otherTenant: await db.findProjectByKey('other-tenant', 'alpha'),
      updated: { name: updated?.name, description: updated?.description, key: updated?.key },
      malformed: await outcome(() => db.findProjectById('zzz')),
    };
  });

  scenario('a second project with the same key in one tenant', async (db, { tenantId }) => {
    await db.createProject({ tenantId, key: 'alpha', name: 'Alpha', createdBy: 'u1' });
    const dup = await outcome(() => db.createProject({ tenantId, key: 'alpha', name: 'Again', createdBy: 'u1' }));
    return { dup: (dup as { threw?: string }).threw ?? 'created', count: (await db.listProjects(tenantId)).length };
  }, { knownDiff: { postgres: 'accepted (hub Q2): PostgreSQL enforces this natural key with a conflict error; MongoDB stores the duplicate (the pre-migration duplicate scan reports them)', sqlite: 'MongoDB has no unique (tenantId, key) index and stores the duplicate; SQLite throws a raw SqliteError (not a neutral error class)' } });

  scenario('user project upsert is one row per pair and keeps the createdAt', async (db, { tenantId }) => {
    const a = await db.upsertUserProject({ tenantId, userId: 'u1', projectId: 'p1', role: 'member' });
    await sleep(5);
    const b = await db.upsertUserProject({ tenantId, userId: 'u1', projectId: 'p1', role: 'project_admin', source: 'directory' });
    return {
      same: String(a._id) === String(b._id),
      createdSame: new Date(a.createdAt as Date).getTime() === new Date(b.createdAt as Date).getTime(),
      row: await db.findUserProject('u1', 'p1'),
      byUser: (await db.listUserProjectsByUser('u1')).length,
    };
  }, { ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('membership listings by user, project and tenant; deletes report what they removed', async (db, { tenantId }) => {
    await db.upsertUserProject({ tenantId, userId: 'u1', projectId: 'p1', role: 'member' });
    await db.upsertUserProject({ tenantId, userId: 'u1', projectId: 'p2', role: 'member' });
    await db.upsertUserProject({ tenantId, userId: 'u2', projectId: 'p1', role: 'project_admin' });
    const pairs = (rows: Array<{ userId: string; projectId: string }>) => rows.map((r) => `${r.userId}/${r.projectId}`).sort();
    const out = {
      byUser: pairs(await db.listUserProjectsByUser('u1')),
      byProject: pairs(await db.listUserProjectsByProject('p1')),
      byTenant: pairs(await db.listUserProjectsByTenant(tenantId)),
      otherTenant: (await db.listUserProjectsByTenant('nope')).length,
      del: await db.deleteUserProject('u1', 'p1'),
      delAgain: await db.deleteUserProject('u1', 'p1'),
    };
    await db.deleteUserProjectsByProject('p1');
    const afterProject = pairs(await db.listUserProjectsByTenant(tenantId));
    await db.deleteUserProjectsByUser('u1');
    return { ...out, afterProject, afterUser: pairs(await db.listUserProjectsByTenant(tenantId)) };
  });

  scenario('group lifecycle: create, member cascade on delete, project grants, listings by tenant', async (db, { tenantId }) => {
    const g1 = await db.createGroup({ tenantId, name: 'Eng', createdBy: 'u1', tenantRole: 'admin', servicePermissions: { models: 'read' } as never });
    const g2 = await db.createGroup({ tenantId, name: 'Ops', createdBy: 'u1' });
    const gid = String(g1._id);
    await db.addGroupMember({ tenantId, groupId: gid, userId: 'u1', role: 'admin' });
    await db.addGroupMember({ tenantId, groupId: gid, userId: 'u2', role: 'member', source: 'ldap' });
    await db.addGroupMember({ tenantId, groupId: String(g2._id), userId: 'u1', role: 'member' });
    await db.upsertGroupProject({ tenantId, groupId: gid, projectId: 'p1', role: 'member' });
    await db.upsertGroupProject({ tenantId, groupId: gid, projectId: 'p1', role: 'project_admin' });
    await db.upsertGroupProject({ tenantId, groupId: String(g2._id), projectId: 'p1', role: 'member' });
    const before = {
      groups: (await db.listGroups(tenantId)).map((g) => g.name).sort(),
      members: (await db.listGroupMembers(gid)).map((m) => `${m.userId}:${m.role}:${m.source ?? '-'}`).sort(),
      byUser: (await db.listGroupMembersByUser('u1')).length,
      byTenant: (await db.listGroupMembersByTenant(tenantId)).length,
      projByProject: (await db.listGroupProjectsByProject('p1')).map((r) => r.role).sort(),
      projByGroup: (await db.listGroupProjectsByGroup(gid)).length,
      projByTenant: (await db.listGroupProjectsByTenant(tenantId)).length,
      permissions: (await db.findGroupById(gid))?.servicePermissions,
    };
    await db.deleteGroupMembersByGroup(gid);
    await db.deleteGroupProjectsByGroup(gid);
    const deleted = await db.deleteGroup(gid);
    return {
      before, deleted, again: await db.deleteGroup(gid),
      groupsAfter: (await db.listGroups(tenantId)).length,
      membersAfter: (await db.listGroupMembersByTenant(tenantId)).length,
      projectsAfter: (await db.listGroupProjectsByTenant(tenantId)).length,
    };
  });

  scenario('removing a member / project grant twice; duplicate member insert', async (db, { tenantId }) => {
    const g = await db.createGroup({ tenantId, name: 'G', createdBy: 'u1' });
    const gid = String(g._id);
    await db.addGroupMember({ tenantId, groupId: gid, userId: 'u1', role: 'member' });
    const dup = await outcome(() => db.addGroupMember({ tenantId, groupId: gid, userId: 'u1', role: 'admin' }));
    await db.upsertGroupProject({ tenantId, groupId: gid, projectId: 'p1', role: 'member' });
    return {
      dup,
      members: (await db.listGroupMembers(gid)).map((m) => m.role),
      r1: await db.removeGroupMember(gid, 'u1'), r2: await db.removeGroupMember(gid, 'u1'),
      p1: await db.removeGroupProject(gid, 'p1'), p2: await db.removeGroupProject(gid, 'p1'),
    };
  }, { knownDiff: { postgres: 'accepted (hub C5 / Q2): PostgreSQL refuses a duplicate member or project grant with the neutral conflict error; MongoDB stores the duplicate (the pre-migration scan reports them)' } });

  scenario('directory group lookup by external id; update with undefined and empty strings', async (db, { tenantId }) => {
    const g = await db.createGroup({ tenantId, name: 'Dir', createdBy: 'u1', source: 'ldap', externalId: 'cn=dir,dc=x', description: 'd' });
    const upd = await db.updateGroup(String(g._id), { description: '' });
    return {
      byExternal: (await db.findGroupByExternalId('cn=dir,dc=x'))?.name,
      missing: await db.findGroupByExternalId('cn=nope'),
      description: upd?.description, source: upd?.source, externalId: upd?.externalId,
    };
  }, { strictNull: true });

  scenario('group update with undefined fields (MongoDB $set stores undefined as null)', async (db, { tenantId }) => {
    const g = await db.createGroup({ tenantId, name: 'Keep', createdBy: 'u1', tenantRole: 'admin' });
    const upd = await db.updateGroup(String(g._id), { name: undefined, tenantRole: undefined } as never);
    return { name: upd?.name ?? null, tenantRole: upd?.tenantRole ?? null };
  }, { strictNull: true, knownDiff: { postgres: 'accepted (hub C1): an undefined field in a patch leaves the stored value on PostgreSQL, as on SQLite; MongoDB $set stores null. Callers that mean to clear pass null', sqlite: 'MongoDB turns undefined into null (name and tenantRole wiped); SQLite ignores undefined keys' } });

  scenario('findGroupById with a malformed id', async (db) => outcome(() => db.findGroupById('x')), { strictNull: true });
});

// ── IAM document store ──────────────────────────────────────────────────────

describeDifferential('IAM document store', (scenario) => {
  scenario('put replaces the whole document; get of a missing id is null', async (db) => {
    await db.iamDocPut('iam_policies', 'p1', { a: 1, nested: { list: [1, 'x', null], deep: { ok: true } } });
    await db.iamDocPut('iam_policies', 'p1', { b: 'two' });
    return {
      doc: (await db.iamDocGet('iam_policies', 'p1'))?.data,
      missing: await db.iamDocGet('iam_policies', 'nope'),
      updatedAtIsDate: (await db.iamDocGet('iam_policies', 'p1'))?.updatedAt instanceof Date,
    };
  });

  scenario('JSON round trip: unicode, empty strings, empty arrays, nulls, numbers', async (db) => {
    const data = { tr: 'İıŞşÜü çğö', empty: '', arr: [], obj: {}, nul: null, big: 9007199254740991, float: 0.1 + 0.2, neg: -0, emoji: '😀' };
    await db.iamDocPut('iam_meta', 'm', data);
    return (await db.iamDocGet('iam_meta', 'm'))?.data;
  }, { strictNull: true });

  scenario('list is ordered by id, supports prefix (with % _ in it) and limit', async (db) => {
    for (const id of ['b', 'a', 'a_1', 'a%1', 'ab', 'A', 'c']) await db.iamDocPut('iam_policies', id, { id });
    const idsOf = async (opts?: { idPrefix?: string; limit?: number }) => (await db.iamDocList('iam_policies', opts)).map((d) => d.id);
    return {
      all: await idsOf(), limit: await idsOf({ limit: 2 }),
      prefixA: await idsOf({ idPrefix: 'a' }), prefixUnderscore: await idsOf({ idPrefix: 'a_' }),
      prefixPercent: await idsOf({ idPrefix: 'a%' }), prefixUpper: await idsOf({ idPrefix: 'A' }),
    };
  });

  scenario('delete reports existence; clear counts and leaves other collections alone', async (db) => {
    await db.iamDocPut('iam_policies', 'x', { v: 1 });
    await db.iamDocPut('iam_policies', 'y', { v: 1 });
    await db.iamDocPut('iam_meta', 'x', { v: 1 });
    return {
      del: await db.iamDocDelete('iam_policies', 'x'), delAgain: await db.iamDocDelete('iam_policies', 'x'),
      clear: await db.iamDocClear('iam_policies'), clearAgain: await db.iamDocClear('iam_policies'),
      meta: (await db.iamDocList('iam_meta')).length,
    };
  });

  scenario('increment creates the document and field, adds negatives and fractions, returns numbers', async (db) => {
    const first = await db.iamDocIncrement('iam_meta', 'ver', 'n');
    const second = await db.iamDocIncrement('iam_meta', 'ver', 'n', 5);
    const third = await db.iamDocIncrement('iam_meta', 'ver', 'n', -2.5);
    const other = await db.iamDocIncrement('iam_meta', 'ver', 'm', 1);
    return { first, second, third, other, types: [typeof first, typeof third], doc: (await db.iamDocGet('iam_meta', 'ver'))?.data };
  });

  scenario('30 concurrent increments lose no update', async (db) => {
    const results = await Promise.all(Array.from({ length: 30 }, () => db.iamDocIncrement('iam_meta', 'counter', 'n', 1)));
    return { sorted: [...results].sort((a, b) => a - b), final: (await db.iamDocGet('iam_meta', 'counter'))?.data };
  });

  scenario('documents are tenant scoped', async (db, { tenantId }) => {
    await db.iamDocPut('iam_policies', 'shared-id', { tenantId });
    const other = await db.createTenant({ companyName: 'Other', slug: `other-${tenantId}`, dbName: `tenant_other_${tenantId}`, licenseType: 'FREE', ownerId: 'o' });
    void other;
    await db.switchToTenant(`tenant_other_${tenantId}`);
    const seenInOther = await db.iamDocGet('iam_policies', 'shared-id');
    return { seenInOther };
  });
});

// ── IAM directory queries ───────────────────────────────────────────────────

describeDifferential('IAM directory queries', (scenario) => {
  const seed = async (db: DatabaseProvider, tenantId: string) => {
    const names: Array<[string, string, Record<string, unknown>]> = [
      ['Ayşe Yılmaz', 'ayse@example.com', {}],
      ['İlker Şahin', 'ilker@example.com', { role: 'admin' }],
      ['ilker small', 'ILKER2@example.com', { status: 'disabled' }],
      ['Özlem Çelik', 'ozlem@example.com', { canLogin: false }],
      ['100% Real', 'pct@example.com', {}],
      ['under_score', 'us@example.com', {}],
      ['back\\slash', 'bs@example.com', { authProvider: 'ldap' }],
      ['Zed', 'zed@example.com', { authProvider: 'oidc' }],
      ['Ext Person', 'ext@example.com', { kind: 'external' }],
    ];
    const out: Record<string, string> = {};
    for (const [name, email, over] of names) {
      const u = await mkUser(db, tenantId, { name, email, ...over });
      out[name] = String(u._id);
      if (name === 'Zed') await db.updateUser(String(u._id), { accessRequest: { at: new Date('2026-01-01T00:00:00Z'), message: 'hi' } });
      await sleep(2);
    }
    return out;
  };
  const namesOf = (page: { items: Array<{ name: string }> }) => page.items.map((u) => u.name);

  scenario('users: default ordering by name, offset paging with hasMore, password blanked', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const p1 = await db.iamListUsers({ tenantId, limit: 3 });
    const p2 = await db.iamListUsers({ tenantId, limit: 3, offset: 3 });
    const last = await db.iamListUsers({ tenantId, limit: 3, offset: 6 });
    const beyond = await db.iamListUsers({ tenantId, limit: 3, offset: 60 });
    return { p1: namesOf(p1), h1: p1.hasMore, p2: namesOf(p2), h2: p2.hasMore, last: namesOf(last), hl: last.hasMore, beyond, passwords: p1.items.map((u) => u.password) };
  });

  scenario('users: sort by email and createdAt in both directions', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const q = async (sort: 'name' | 'email' | 'createdAt', dir: 'asc' | 'desc') => namesOf(await db.iamListUsers({ tenantId, limit: 50, sort, dir }));
    return { nameDesc: await q('name', 'desc'), emailAsc: await q('email', 'asc'), emailDesc: await q('email', 'desc'), createdAsc: await q('createdAt', 'asc'), createdDesc: await q('createdAt', 'desc') };
  });

  scenario('users: case-insensitive search, Turkish letters, % _ and backslash are literal', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const q = async (text: string) => namesOf(await db.iamListUsers({ tenantId, limit: 50, q: text }));
    return {
      ayse: await q('AYŞE'), ayseAscii: await q('ayse'), ilker: await q('ilker'), ilkerUpper: await q('İLKER'), sigma: await q('ŞAHİN'),
      pct: await q('100%'), onlyPct: await q('%'), underscore: await q('_'), under: await q('der_sc'), backslash: await q('\\'), dotted: await q('ı'),
      email: await q('EXAMPLE.COM'), empty: await q(''),
    };
  });

  scenario('users: filters (roles, status, canLogin, external, authProviders, invited, accessRequested, ids)', async (db, { tenantId }) => {
    const idByName = await seed(db, tenantId);
    const q = async (f: Record<string, unknown>) => namesOf(await db.iamListUsers({ tenantId, limit: 50, ...f }));
    return {
      roles: await q({ roles: ['admin'] }), active: await q({ status: 'active' }), disabled: await q({ status: 'disabled' }),
      noLogin: await q({ canLogin: false }), canLogin: await q({ canLogin: true }), external: await q({ external: true }), notExternal: await q({ external: false }),
      ldap: await q({ authProviders: ['ldap'] }), local: await q({ authProviders: ['local'] }), localOidc: await q({ authProviders: ['local', 'oidc'] }),
      accessRequested: await q({ accessRequested: true }), notRequested: await q({ accessRequested: false }),
      ids: await q({ ids: [idByName.Zed, idByName['İlker Şahin']] }), excl: await q({ excludeIds: [idByName.Zed] }),
      invited: await q({ invited: true }), notInvited: await q({ invited: false }),
    };
  });

  scenario('users: invited filter needs an invitation, no acceptance, can login, not disabled', async (db, { tenantId }) => {
    const invitedAt = new Date('2026-01-01T00:00:00Z');
    await mkUser(db, tenantId, { name: 'Pending', invitedAt });
    await mkUser(db, tenantId, { name: 'Accepted', invitedAt, inviteAcceptedAt: new Date('2026-01-02T00:00:00Z') });
    await mkUser(db, tenantId, { name: 'PendingDisabled', invitedAt, status: 'disabled' });
    await mkUser(db, tenantId, { name: 'PendingNoLogin', invitedAt, canLogin: false });
    await mkUser(db, tenantId, { name: 'NeverInvited' });
    const q = async (invited: boolean) => namesOf(await db.iamListUsers({ tenantId, limit: 50, invited }));
    return { yes: await q(true), no: await q(false), countYes: await db.iamCountUsers({ tenantId, invited: true }) };
  });

  scenario('users: filter by group and by project (direct, legacy list, via group)', async (db, { tenantId }) => {
    const a = await mkUser(db, tenantId, { name: 'Direct' });
    const b = await mkUser(db, tenantId, { name: 'Legacy', projectIds: ['p1'] });
    const c = await mkUser(db, tenantId, { name: 'ViaGroup' });
    await mkUser(db, tenantId, { name: 'Nobody' });
    await db.upsertUserProject({ tenantId, userId: String(a._id), projectId: 'p1', role: 'member' });
    const g = await db.createGroup({ tenantId, name: 'G', createdBy: 'u' });
    await db.addGroupMember({ tenantId, groupId: String(g._id), userId: String(c._id), role: 'member' });
    await db.upsertGroupProject({ tenantId, groupId: String(g._id), projectId: 'p1', role: 'member' });
    void b;
    return {
      project: namesOf(await db.iamListUsers({ tenantId, limit: 50, projectId: 'p1' })),
      group: namesOf(await db.iamListUsers({ tenantId, limit: 50, groupId: String(g._id) })),
      projectCount: await db.iamCountUsers({ tenantId, projectId: 'p1' }),
    };
  });

  scenario('users: counts are numbers and match the listing filters', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const all = await db.iamCountUsers({ tenantId });
    const some = await db.iamCountUsers({ tenantId, q: 'ilker' });
    return { all, some, types: [typeof all, typeof some], other: await db.iamCountUsers({ tenantId: 'nobody' }) };
  });

  scenario('users: ties on name page without gaps or duplicates (invariant, ordered by the id)', async (db, { tenantId }) => {
    for (let i = 0; i < 7; i += 1) await mkUser(db, tenantId, { name: 'Same', email: `same${i}@example.com` });
    const seen: string[] = [];
    for (let offset = 0; offset < 7; offset += 2) seen.push(...(await db.iamListUsers({ tenantId, limit: 2, offset })).items.map((u) => String(u._id)));
    return { distinct: new Set(seen).size, total: seen.length };
  });

  scenario('groups: ordered by name, search, sources, project filter, counts', async (db, { tenantId }) => {
    await db.createGroup({ tenantId, name: 'Ğ Grubu', createdBy: 'u' });
    await db.createGroup({ tenantId, name: 'alpha', createdBy: 'u', description: 'Eng team' });
    const l = await db.createGroup({ tenantId, name: 'Beta', createdBy: 'u', source: 'ldap', externalId: 'cn=b' });
    await db.createGroup({ tenantId, name: '50%_off', createdBy: 'u', source: 'oidc' });
    await db.upsertGroupProject({ tenantId, groupId: String(l._id), projectId: 'p1', role: 'member' });
    const q = async (f: Record<string, unknown>) => namesOf(await db.iamListGroups({ tenantId, limit: 50, ...f }));
    return {
      all: await q({}), search: await q({ q: 'ALPHA' }), byDescription: await q({ q: 'eng' }), pct: await q({ q: '%' }), underscore: await q({ q: '_' }),
      local: await q({ sources: ['local'] }), ldap: await q({ sources: ['ldap'] }), project: await q({ projectId: 'p1' }),
      page: await q({ limit: 2, offset: 1 }), count: await db.iamCountGroups({ tenantId }), countLocal: await db.iamCountGroups({ tenantId, sources: ['local'] }),
    };
  });

  scenario('group member counts (numbers, 0 for empty groups) and member id paging', async (db, { tenantId }) => {
    const g1 = await db.createGroup({ tenantId, name: 'G1', createdBy: 'u' });
    const g2 = await db.createGroup({ tenantId, name: 'G2', createdBy: 'u' });
    for (const u of ['u3', 'u1', 'u2']) await db.addGroupMember({ tenantId, groupId: String(g1._id), userId: u, role: 'member' });
    const counts = await db.iamCountGroupMembers([String(g1._id), String(g2._id)]);
    const p1 = await db.iamListGroupMemberIds(String(g1._id), { limit: 2 });
    const p2 = await db.iamListGroupMemberIds(String(g1._id), { limit: 2, offset: 2 });
    return { counts: Object.values(counts), types: Object.values(counts).map((c) => typeof c), p1, p2, none: await db.iamCountGroupMembers([]) };
  });

  scenario('tokens: newest first, secrets never returned, filters, counts', async (db, { tenantId }) => {
    const now = new Date('2026-06-01T00:00:00Z');
    const mk = async (label: string, over: Record<string, unknown> = {}) => { await db.createApiToken({ tenantId, userId: 'u1', label, tokenHash: `hash-${label}`, tokenPrefix: `pre-${label}`, ...over } as never); await sleep(3); };
    await mk('İstanbul prod');
    await mk('expired', { expiresAt: new Date('2026-01-01T00:00:00Z') });
    await mk('future', { userId: 'u2', expiresAt: new Date('2027-01-01T00:00:00Z'), projectId: 'p1' });
    await mk('scoped', { servicePermissions: { models: 'read' } });
    await mk('empty-scope', { servicePermissions: {} });
    const q = async (f: Record<string, unknown>) => (await db.iamListTokens({ tenantId, limit: 50, now, ...f })).items.map((t) => t.label);
    const page = await db.iamListTokens({ tenantId, limit: 50, now });
    return {
      all: await q({}), search: await q({ q: 'İSTANBUL' }), searchAscii: await q({ q: 'istanbul' }), prefix: await q({ q: 'PRE-fut' }),
      expired: await q({ status: 'expired' }), active: await q({ status: 'active' }), scoped: await q({ scoped: true }), unscoped: await q({ scoped: false }),
      user: await q({ userId: 'u2' }), project: await q({ projectId: 'p1' }), userIds: await q({ userIds: ['u2'] }), emptyUserIds: await q({ userIds: [] }), excl: await q({ excludeUserIds: ['u2'] }),
      secrets: page.items.map((t) => [t.token, t.tokenHash]), count: await db.iamCountTokens({ tenantId, now }), countExpired: await db.iamCountTokens({ tenantId, now, status: 'expired' }),
    };
  });

  scenario('audit feed: newest first, filters, metadata key match, alsoEvents, paging', async (db, { tenantId }) => {
    const mk = async (event: string, over: Record<string, unknown> = {}) => { await db.createAuditLog({ tenantId, actorType: 'user', service: 'models', action: 'read', event, outcome: 'success', ...over } as never); await sleep(3); };
    await mk('e1', { actorUserId: 'u1' });
    await mk('e2', { actorUserId: 'u2', outcome: 'denied', resourceType: 'model' });
    await mk('e3', { service: 'tools', resourceType: 'tool', metadata: { group: 'g1', n: 3, flag: true } });
    await mk('e4', { service: 'auth', metadata: { group: 'g2' } });
    const q = async (f: Record<string, unknown>) => (await db.iamListAuditEvents({ tenantId, limit: 50, ...f })).items.map((a) => a.event);
    const p = await db.iamListAuditEvents({ tenantId, limit: 2 });
    return {
      all: await q({}), service: await q({ service: 'tools' }), outcome: await q({ outcome: 'denied' }), actor: await q({ actorUserId: 'u1' }), actors: await q({ actorUserIds: ['u1', 'u2'] }),
      resource: await q({ resourceTypes: ['model', 'tool'] }), also: await q({ service: 'models', alsoEvents: ['e4'] }),
      metaStr: await q({ metadata: { key: 'group', value: 'g1' } }), metaNum: await q({ metadata: { key: 'n', value: 3 } }), metaBool: await q({ metadata: { key: 'flag', value: true } }),
      page: p.items.map((a) => a.event), hasMore: p.hasMore,
    };
  });
});

// ── API tokens ──────────────────────────────────────────────────────────────

describeDifferential('API tokens', (scenario) => {
  const mk = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
    db.createApiToken({ tenantId, userId: 'u1', label: 'tok', tokenHash: `hash-${Math.random().toString(36).slice(2)}`, tokenPrefix: 'cp_abc', ...over } as never);

  scenario('hash lookup finds the token; an unknown hash and the empty hash do not', async (db, { tenantId }) => {
    await mk(db, tenantId, { tokenHash: `h-1-${tenantId}`, label: 'one' });
    return { hit: (await db.findApiTokenByHash(`h-1-${tenantId}`))?.label, miss: await db.findApiTokenByHash(`h-2-${tenantId}`), empty: await db.findApiTokenByHash('') };
  });

  scenario('a second token with the same hash', async (db, { tenantId }) => {
    await mk(db, tenantId, { tokenHash: `dup-${tenantId}` });
    const second = await outcome(() => mk(db, tenantId, { tokenHash: `dup-${tenantId}`, label: 'second' }));
    return { second: (second as { threw?: string }).threw ? 'rejected' : 'created', count: (await db.listTenantApiTokens(tenantId)).length };
  }, { knownDiff: { postgres: 'accepted (hub Q2): PostgreSQL enforces this natural key with a conflict error; MongoDB stores the duplicate (the pre-migration duplicate scan reports them)', sqlite: 'MongoDB has no unique index on tokenHash and stores the duplicate; SQLite throws a raw SqliteError (UNIQUE constraint failed: api_tokens.tokenHash)' } });

  scenario('last-used update stamps a Date; unknown hash is a no-op', async (db, { tenantId }) => {
    const hash = `h-lu-${tenantId}`;
    await mk(db, tenantId, { tokenHash: hash });
    const before = await db.findApiTokenByHash(hash);
    await db.updateTokenLastUsedByHash(hash);
    await db.updateTokenLastUsedByHash(`unknown-${tenantId}`);
    const after = await db.findApiTokenByHash(hash);
    return { before: before?.lastUsed ?? null, afterIsDate: after?.lastUsed instanceof Date };
  });

  scenario('IP allowlist and MCP allowlist: set, clear with null, clear with [] , expiry cleared with null', async (db, { tenantId }) => {
    const t = await mk(db, tenantId, { allowedIpRanges: ['10.0.0.0/8'], allowedMcpServerIds: ['s1'], expiresAt: new Date('2030-01-01T00:00:00.000Z') });
    const id = String(t._id);
    const read = async () => { const r = await db.findApiTokenById(id, tenantId); return { ip: r?.allowedIpRanges ?? null, mcp: r?.allowedMcpServerIds ?? null, exp: r?.expiresAt instanceof Date ? r.expiresAt.toISOString() : (r?.expiresAt ?? null) }; };
    const initial = await read();
    await db.updateApiToken(id, tenantId, { allowedIpRanges: null });
    const clearedIp = await read();
    await db.updateApiToken(id, tenantId, { allowedMcpServerIds: [] });
    const emptyMcp = await read();
    await db.updateApiToken(id, tenantId, { expiresAt: null, label: 'renamed' });
    const clearedExp = await read();
    return { initial, clearedIp, emptyMcp, clearedExp, label: (await db.findApiTokenById(id, tenantId))?.label };
  }, { strictNull: true, keepDates: true });

  scenario('update of a token of another tenant answers null; a malformed id', async (db, { tenantId }) => {
    const t = await mk(db, tenantId);
    return {
      other: await db.updateApiToken(String(t._id), 'other-tenant', { label: 'x' }),
      malformed: await outcome(() => db.updateApiToken('zzz', tenantId, { label: 'x' })),
      findOther: await db.findApiTokenById(String(t._id), 'other-tenant'),
      findMalformed: await outcome(() => db.findApiTokenById('zzz', tenantId)),
    };
  }, { strictNull: true });

  scenario('listings: by user, tenant, project; project scope keeps project-less tokens apart', async (db, { tenantId }) => {
    const u1 = `u1-${tenantId}`;
    await mk(db, tenantId, { label: 'a', userId: u1 });
    await mk(db, tenantId, { label: 'b', userId: `u2-${tenantId}`, projectId: 'p1' });
    await mk(db, tenantId, { label: 'c', userId: u1, projectId: 'p1' });
    await mk(db, tenantId, { label: 'd', userId: u1, projectId: 'p2' });
    const labels = (rows: Array<{ label: string }>) => rows.map((r) => r.label).sort();
    return { user: labels(await db.listApiTokens(u1)), tenant: labels(await db.listTenantApiTokens(tenantId)), project: labels(await db.listProjectApiTokens(tenantId, 'p1')), none: labels(await db.listProjectApiTokens(tenantId, 'p9')) };
  });

  scenario('deletes are scoped (owner, tenant, project) and report existence', async (db, { tenantId }) => {
    const a = await mk(db, tenantId, { userId: 'u1', projectId: 'p1' });
    const b = await mk(db, tenantId, { userId: 'u1', projectId: 'p1' });
    const c = await mk(db, tenantId, { userId: 'u1', projectId: 'p1' });
    return {
      wrongOwner: await db.deleteApiToken(String(a._id), 'u2'), owner: await db.deleteApiToken(String(a._id), 'u1'),
      wrongTenant: await db.deleteTenantApiToken(String(b._id), 'other'), tenant: await db.deleteTenantApiToken(String(b._id), tenantId),
      wrongProject: await db.deleteProjectApiToken(String(c._id), tenantId, 'p2'), project: await db.deleteProjectApiToken(String(c._id), tenantId, 'p1'),
      left: (await db.listTenantApiTokens(tenantId)).length,
    };
  });

  scenario('service permission scope and requireUserToken round trip', async (db, { tenantId }) => {
    const t = await mk(db, tenantId, { servicePermissions: { models: 'read', tools: 'write' }, requireUserToken: true, createdBy: 'admin-1' });
    const back = await db.findApiTokenById(String(t._id), tenantId);
    return { scope: back?.servicePermissions, require: back?.requireUserToken, createdBy: back?.createdBy };
  });
});

// ── Quota policies ──────────────────────────────────────────────────────────

describeDifferential('Quota policies', (scenario) => {
  const mk = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
    db.createQuotaPolicy({ tenantId, scope: 'tenant', domain: 'llm', limits: { rateLimit: { requests: 10, windowSeconds: 60 } }, enabled: true, ...over } as never);

  scenario('tenant-wide listing: projectId absent, null and empty string are all tenant-wide', async (db, { tenantId }) => {
    await mk(db, tenantId, { domain: 'llm' });
    await mk(db, tenantId, { domain: 'embedding', projectId: null });
    await mk(db, tenantId, { domain: 'vector', projectId: '' });
    await mk(db, tenantId, { domain: 'file', projectId: 'p1' });
    const d = (rows: Array<{ domain: string }>) => rows.map((r) => r.domain).sort();
    return { wide: d(await db.listTenantWideQuotaPolicies(tenantId)), p1: d(await db.listQuotaPolicies(tenantId, 'p1')), all: d(await db.listQuotaPolicies(tenantId)), other: d(await db.listQuotaPolicies('nope')) };
  });

  scenario('update and delete are scoped by tenant and project', async (db, { tenantId }) => {
    const a = await mk(db, tenantId, { projectId: 'p1' });
    await db.updateQuotaPolicy(String(a._id), tenantId, { enabled: false }, 'p2');
    await db.updateQuotaPolicy(String(a._id), 'other', { enabled: false });
    const stillEnabled = (await db.listQuotaPolicies(tenantId, 'p1'))[0]?.enabled;
    const ok = await db.updateQuotaPolicy(String(a._id), tenantId, { limits: { rateLimit: { requests: { perSecond: 99 } } } }, 'p1');
    return {
      stillEnabled, limits: ok?.limits,
      delWrongProject: await db.deleteQuotaPolicy(String(a._id), tenantId, 'p2'), delOther: await db.deleteQuotaPolicy(String(a._id), 'other'),
      del: await db.deleteQuotaPolicy(String(a._id), tenantId, 'p1'), delAgain: await db.deleteQuotaPolicy(String(a._id), tenantId, 'p1'),
    };
  });

  scenario('update of another project\'s or tenant\'s policy answers null', async (db, { tenantId }) => {
    const a = await mk(db, tenantId, { projectId: 'p1' });
    return {
      wrongProject: await db.updateQuotaPolicy(String(a._id), tenantId, { enabled: false }, 'p2'),
      wrongTenant: await db.updateQuotaPolicy(String(a._id), 'other', { enabled: false }),
      unknown: await db.updateQuotaPolicy('000000000000000000000000', tenantId, { enabled: false }),
      stillEnabled: (await db.listQuotaPolicies(tenantId)).find((policy) => String(policy._id) === String(a._id))?.enabled,
      moved: (await db.updateQuotaPolicy(String(a._id), tenantId, { projectId: 'p3' }, 'p1'))?.projectId,
    };
  }, { strictNull: true });

  scenario('delete with a malformed id', async (db, { tenantId }) => outcome(() => db.deleteQuotaPolicy('zzz', tenantId)), { strictNull: true });

  scenario('nested limits and numbers round trip', async (db, { tenantId }) => {
    const limits = { rateLimit: { requests: 5, windowSeconds: 60 }, perRequest: { maxTokens: 4096 }, budget: { usd: 0.1 + 0.2, period: 'month' } };
    const a = await mk(db, tenantId, { limits, scope: 'group', scopeId: 'g1' });
    const back = (await db.listQuotaPolicies(tenantId))[0];
    return { same: String(back._id) === String(a._id), limits: back.limits, scope: back.scope, scopeId: back.scopeId };
  });
});

// ── Plan limits ─────────────────────────────────────────────────────────────

/** The four meters, with a missing one read as 0 (SQLite lists every meter, MongoDB only the ones that were incremented). */
const meters = (u: Record<string, number | string | undefined>) =>
  Object.fromEntries(['searches', 'flowRuns', 'crawlerPages', 'sandboxSeconds'].map((m) => [m, u[m] ?? 0]));

describeDifferential('Plan limits usage', (scenario) => {
  scenario('the usage read of a period lists the incremented meters', async (db, { tenantId }) => {
    await db.incrementPlanUsageMonthly(tenantId, '2026-11', { searches: 3 });
    return { usage: await db.getPlanUsageMonthly(tenantId, '2026-11'), empty: await db.getPlanUsageMonthly(tenantId, '2027-01') };
  }, { strictNull: true, knownDiff: { sqlite: 'getPlanUsageMonthly returns all four meters (0 for those never incremented); MongoDB returns only the incremented ones and {} for an empty period' } });

  scenario('30 concurrent increments of the monthly meters lose no update', async (db, { tenantId }) => {
    await Promise.all(Array.from({ length: 30 }, () => db.incrementPlanUsageMonthly(tenantId, '2026-11', { searches: 1, flowRuns: 2, sandboxSeconds: 0.5 })));
    const usage = await db.getPlanUsageMonthly(tenantId, '2026-11');
    return { usage: meters(usage as never), types: Object.values(usage).map((v) => typeof v).filter((t, i, a) => a.indexOf(t) === i) };
  });

  scenario('a period without usage reads as empty; periods and tenants are separate', async (db, { tenantId }) => {
    await db.incrementPlanUsageMonthly(tenantId, '2026-11', { searches: 3 });
    await db.incrementPlanUsageMonthly(tenantId, '2026-12', { crawlerPages: 4 });
    await db.incrementPlanUsageMonthly(`${tenantId}-b`, '2026-11', { searches: 100 });
    const m = async (p: string) => meters((await db.getPlanUsageMonthly(tenantId, p)) as never);
    return { nov: await m('2026-11'), dec: await m('2026-12'), jan: await m('2027-01') };
  });

  scenario('empty and zero deltas, negative delta', async (db, { tenantId }) => {
    await db.incrementPlanUsageMonthly(tenantId, '2026-11', {});
    const afterEmpty = meters((await db.getPlanUsageMonthly(tenantId, '2026-11')) as never);
    await db.incrementPlanUsageMonthly(tenantId, '2026-11', { searches: 0 });
    await db.incrementPlanUsageMonthly(tenantId, '2026-11', { searches: 5 });
    await db.incrementPlanUsageMonthly(tenantId, '2026-11', { searches: -2 });
    return { afterEmpty, after: meters((await db.getPlanUsageMonthly(tenantId, '2026-11')) as never) };
  });

  scenario('listing of a period, restricted to given tenants', async (db, { tenantId }) => {
    await db.incrementPlanUsageMonthly(tenantId, '2026-11', { searches: 3, flowRuns: 1 });
    await db.incrementPlanUsageMonthly(`${tenantId}-b`, '2026-11', { searches: 7 });
    const rows = await db.listPlanUsageMonthly('2026-11', { tenantIds: [tenantId, `${tenantId}-b`] });
    const mine = await db.listPlanUsageMonthly('2026-11', { tenantIds: [tenantId] });
    const none = await db.listPlanUsageMonthly('2026-11', { tenantIds: [] });
    return { rows: rows.map((r) => ({ ...meters(r as never), period: r.period, tenantId: r.tenantId.endsWith('-b') ? 'b' : 'a' })).sort((a, b) => a.tenantId.localeCompare(b.tenantId)), mine: mine.length, none: none.length };
  });

  scenario('plan limit events: newest first, since / kind filters, limit, delete before a cutoff', async (db, { tenantId }) => {
    const ev = (n: number, kind: string) => ({ tenantId, kind, outcome: 'refused', mode: 'on', count: 1, at: new Date(Date.UTC(2026, 10, n)), limit: n, used: n + 1 });
    await db.insertPlanLimitEvents([ev(1, 'monthly'), ev(2, 'seats'), ev(3, 'monthly'), ev(4, 'monthly')] as never);
    await db.insertPlanLimitEvents([]);
    const q = async (o: Record<string, unknown>) => (await db.listPlanLimitEvents(tenantId, { limit: 50, ...o } as never)).map((e) => e.at.toISOString());
    const out = { all: await q({}), kind: await q({ kind: 'monthly' }), since: await q({ since: new Date(Date.UTC(2026, 10, 3)) }), limit: await q({ limit: 2 }) };
    const deleted = await db.deletePlanLimitEventsBefore(new Date(Date.UTC(2026, 10, 3)));
    return { ...out, deleted, left: await q({}), deletedType: typeof deleted };
  }, { keepDates: true });

  scenario('usage peaks keep the highest value per day/dimension/hour; concurrent writers', async (db, { tenantId }) => {
    await Promise.all([5, 9, 3, 7, 9, 1].map((v) => db.maxPlanUsagePeak(tenantId, '2026-11-14', 'agent', 10, v)));
    await db.maxPlanUsagePeak(tenantId, '2026-11-14', 'agent', 11, 2);
    await db.maxPlanUsagePeak(tenantId, '2026-11-14', 'flow', 10, 4);
    await db.maxPlanUsagePeak(tenantId, '2026-11-15', 'agent', 10, 8);
    const rows = await db.getPlanUsagePeaks(tenantId, ['2026-11-14', '2026-11-15', '2026-11-16']);
    return rows.sort((a, b) => `${a.day}${a.dimension}${a.hour}`.localeCompare(`${b.day}${b.dimension}${b.hour}`));
  });

  scenario('a peak dimension that is not an identifier is refused the same way', async (db, { tenantId }) => outcome(() => db.maxPlanUsagePeak(tenantId, '2026-11-14', 'bad dim; drop', 1, 1)), { strictNull: true });
});

// ── Beta access codes, cluster ──────────────────────────────────────────────

describeDifferential('Beta access codes (main database)', (scenario) => {
  scenario('create is idempotent, codes are normalized to trimmed upper case', async (db, { tenantSlug }) => {
    const code = `  beta-${tenantSlug}  `;
    const a = await db.createBetaAccessCode({ code, note: 'first' });
    const again = await db.createBetaAccessCode({ code: code.toUpperCase().trim(), note: 'second' });
    const norm = (c: { code: string }) => c.code.replace(tenantSlug.toUpperCase(), '<slug>');
    return {
      a: { code: norm(a), status: a.status, note: a.note }, again: { code: norm(again), note: again.note },
      found: (await db.findBetaAccessCode(`beta-${tenantSlug}`))?.status, missing: await db.findBetaAccessCode(`zz-${tenantSlug}`),
    };
  });

  scenario('20 racers consume one code: exactly one wins; release makes it usable again', async (db, { tenantSlug }) => {
    const code = `RACE-${tenantSlug}`;
    await db.createBetaAccessCode({ code });
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => db.consumeBetaAccessCode(code, { email: `u${i}@example.com` })));
    const used = await db.findBetaAccessCode(code);
    const released = await db.releaseBetaAccessCode(code);
    const releasedAgain = await db.releaseBetaAccessCode(code);
    const after = await db.findBetaAccessCode(code);
    return {
      winners: results.filter(Boolean).length, status: used?.status, hasUsedBy: Boolean(used?.usedByEmail), usedAtIsDate: used?.usedAt instanceof Date,
      released, releasedAgain, after: { status: after?.status, usedByEmail: after?.usedByEmail ?? null, usedAt: after?.usedAt ?? null },
      unknown: await db.consumeBetaAccessCode(`NOPE-${tenantSlug}`, { email: 'x@example.com' }), reuse: await db.consumeBetaAccessCode(code, { email: 'again@example.com' }),
    };
  }, { strictNull: true });

  scenario('list by status contains this scenario\'s codes in a stable shape', async (db, { tenantSlug }) => {
    await db.createBetaAccessCode({ code: `L1-${tenantSlug}`, note: null });
    await db.createBetaAccessCode({ code: `L2-${tenantSlug}` });
    await db.consumeBetaAccessCode(`L2-${tenantSlug}`, { email: 'x@example.com' });
    const mine = (rows: Array<{ code: string }>) => rows.filter((r) => r.code.endsWith(tenantSlug.toUpperCase())).map((r) => r.code.slice(0, 2));
    return { all: mine(await db.listBetaAccessCodes()).sort(), active: mine(await db.listBetaAccessCodes({ status: 'active' })), used: mine(await db.listBetaAccessCodes({ status: 'used' })) };
  });
});

describeDifferential('Cluster nodes and instance assignments (main database)', (scenario) => {
  const node = (name: string, over: Record<string, unknown> = {}) => ({ name, role: 'worker', url: null, tags: ['a', 'b'], status: 'online', startedAt: new Date('2026-01-01T00:00:00.000Z'), version: '1.0.0', hostname: 'h', pid: 42, ...over });

  scenario('upsert, heartbeat, status, find; unknown node reads null', async (db, { tenantSlug }) => {
    const name = `n-${tenantSlug}`;
    const first = await db.upsertNode(node(name) as never);
    await sleep(5);
    await db.heartbeatNode(name);
    await db.setNodeStatus(name, 'draining');
    const second = await db.upsertNode(node(name, { role: 'all', url: 'http://x', tags: [] }) as never);
    const found = await db.findNode(name);
    await db.heartbeatNode(`ghost-${tenantSlug}`);
    return {
      first: { ...first, name: '<n>' }, second: { ...second, name: '<n>' }, found: found && { ...found, name: '<n>' },
      beatIsDate: found?.lastHeartbeatAt instanceof Date, ghost: await db.findNode(`ghost-${tenantSlug}`),
    };
  }, { strictNull: true });

  scenario('stale nodes are marked offline by cutoff; the count is a number', async (db, { tenantSlug }) => {
    const old = new Date('2026-01-01T00:00:00.000Z');
    await db.upsertNode(node(`old-${tenantSlug}`, { lastHeartbeatAt: old }) as never);
    await db.upsertNode(node(`fresh-${tenantSlug}`) as never);
    const marked = await db.markStaleNodesOffline(new Date('2026-06-01T00:00:00.000Z'));
    const mine = (await db.listNodes()).filter((n) => n.name.endsWith(tenantSlug));
    return { marked: marked >= 1, markedType: typeof marked, statuses: mine.map((n) => `${n.name.split('-')[0]}:${n.status}`).sort(), offline: (await db.listNodes({ status: 'offline' })).filter((n) => n.name.endsWith(tenantSlug)).length };
  });

  scenario('instance assignments: upsert by entity, list filters, delete', async (db, { tenantSlug }) => {
    const e1 = `e1-${tenantSlug}`; const e2 = `e2-${tenantSlug}`;
    await db.setInstanceAssignment({ entityType: 'agent', entityId: e1, nodeName: 'n1', mode: 'strict', updatedBy: 'u' });
    const moved = await db.setInstanceAssignment({ entityType: 'agent', entityId: e1, nodeName: 'n2', mode: 'preferred', updatedBy: null });
    await db.setInstanceAssignment({ entityType: 'mcp', entityId: e2, nodeName: 'n2', mode: 'strict', updatedBy: 'u' });
    const mine = (rows: Array<{ entityId: string }>) => rows.filter((r) => r.entityId.endsWith(tenantSlug)).map((r) => r.entityId.split('-')[0]).sort();
    const found = await db.findInstanceAssignment('agent', e1);
    return {
      moved: { ...moved, entityId: '<e>' }, found: found && { ...found, entityId: '<e>' }, missing: await db.findInstanceAssignment('agent', e2),
      byType: mine(await db.listInstanceAssignments({ entityType: 'agent' })), byNode: mine(await db.listInstanceAssignments({ nodeName: 'n2' })),
      del: await db.deleteInstanceAssignment('agent', e1), delAgain: await db.deleteInstanceAssignment('agent', e1),
    };
  }, { strictNull: true, ignoreKeys: ['updatedAt'] });
});

// ── Scheduler claims and retention ──────────────────────────────────────────

describeDifferential('Scheduler claims', (scenario) => {
  scenario('20 racers claim one slot: exactly one wins; a second key is independent', async (db) => {
    const exp = new Date(Date.now() + 60_000);
    const results = await Promise.all(Array.from({ length: 20 }, () => db.claimSchedulerSlot('slot-a', exp)));
    return { winners: results.filter(Boolean).length, other: await db.claimSchedulerSlot('slot-b', exp), again: await db.claimSchedulerSlot('slot-a', exp) };
  });

  scenario('cleanup removes claims expired before the cutoff and frees their keys', async (db) => {
    await db.claimSchedulerSlot('old', new Date('2026-01-01T00:00:00.000Z'));
    await db.claimSchedulerSlot('new', new Date('2099-01-01T00:00:00.000Z'));
    const removed = await db.cleanupSchedulerClaims(new Date('2026-06-01T00:00:00.000Z'));
    return { removed, type: typeof removed, reclaimOld: await db.claimSchedulerSlot('old', new Date('2099-01-01T00:00:00.000Z')), reclaimNew: await db.claimSchedulerSlot('new', new Date('2099-01-01T00:00:00.000Z')) };
  });
});

describeDifferential('Retention primitives', (scenario) => {
  const log = (db: DatabaseProvider, tenantId: string, iso: string, over: Record<string, unknown> = {}) =>
    at(iso, () => db.createToolRequestLog({ tenantId, toolKey: 't1', actionKey: 'a', actionName: 'A', status: 'success', requestPayload: { q: 'secret' }, responsePayload: { r: 'secret' }, ...over } as never));
  const filter = (before: string, over: Record<string, unknown> = {}) => ({ timeField: 'createdAt', before: new Date(before), ...over });
  const seed = async (db: DatabaseProvider, tenantId: string) => {
    await log(db, tenantId, '2026-01-01T00:00:00.000Z', { projectId: 'p1' });
    await log(db, tenantId, '2026-02-01T00:00:00.000Z', { projectId: 'p2', toolKey: 't2' });
    await log(db, tenantId, '2026-03-01T00:00:00.000Z', { projectId: 'p1', status: 'error' });
    await log(db, tenantId, '2026-04-01T00:00:00.000Z');
  };

  scenario('count: strictly older than before, at-or-after watermark, project and status filters', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const c = (f: Record<string, unknown>) => db.retentionCount('tool_request_logs', f as never);
    const out = {
      before: await c(filter('2026-03-01T00:00:00.000Z')), after: await c(filter('2026-12-01T00:00:00.000Z', { after: new Date('2026-02-01T00:00:00.000Z') })),
      projectIn: await c(filter('2026-12-01T00:00:00.000Z', { projectField: 'projectId', projectIn: ['p1'] })),
      projectNotIn: await c(filter('2026-12-01T00:00:00.000Z', { projectField: 'projectId', projectNotIn: ['p1'] })),
      whereIn: await c(filter('2026-12-01T00:00:00.000Z', { where: [{ field: 'status', in: ['error'] }] })),
      whereNotIn: await c(filter('2026-12-01T00:00:00.000Z', { where: [{ field: 'status', notIn: ['error'] }] })),
    };
    return { ...out, types: Object.values(out).map((v) => typeof v) };
  });

  scenario('a collection that does not exist yet counts as empty and deletes nothing', async (db) => {
    const f = filter('2030-01-01T00:00:00.000Z');
    return {
      count: await db.retentionCount('never_created_logs', f as never), del: await db.retentionDeleteBatch('never_created_logs', f as never, 10),
      redact: await db.retentionRedactBatch('never_created_logs', f as never, [{ field: 'x', clearTo: 'null' }], 10),
      redactable: await db.retentionCountRedactable('never_created_logs', f as never, [{ field: 'x', clearTo: 'null' }]),
      values: await db.retentionSelectValues('never_created_logs', f as never, 'x', 10), whereIn: await db.retentionDeleteWhereIn('never_created_logs', 'x', ['a']),
    };
  });

  scenario('delete batch honours the limit and the filter; the rest stays', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const f = filter('2026-03-15T00:00:00.000Z');
    const first = await db.retentionDeleteBatch('tool_request_logs', f as never, 2);
    const left = await db.retentionCount('tool_request_logs', f as never);
    const rest = await db.retentionDeleteBatch('tool_request_logs', f as never, 100);
    return { first, left, rest, total: await db.retentionCount('tool_request_logs', filter('2030-01-01T00:00:00.000Z') as never), zeroLimit: await db.retentionDeleteBatch('tool_request_logs', filter('2030-01-01T00:00:00.000Z') as never, 0) };
  });

  scenario('redact clears content fields once, counts only rows that still hold content', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const f = filter('2026-03-15T00:00:00.000Z');
    const fields = [{ field: 'requestPayload', clearTo: 'null' }, { field: 'responsePayload', clearTo: 'null' }] as never;
    const before = await db.retentionCountRedactable('tool_request_logs', f as never, fields);
    const changed = await db.retentionRedactBatch('tool_request_logs', f as never, fields, 2);
    const mid = await db.retentionCountRedactable('tool_request_logs', f as never, fields);
    const rest = await db.retentionRedactBatch('tool_request_logs', f as never, fields, 100);
    const again = await db.retentionRedactBatch('tool_request_logs', f as never, fields, 100);
    return { before, changed, mid, rest, again, redactableAfter: await db.retentionCountRedactable('tool_request_logs', f as never, fields) };
  });

  scenario('a redacted payload reads back as absent', async (db, { tenantId }) => {
    await log(db, tenantId, '2026-01-01T00:00:00.000Z');
    await db.retentionRedactBatch('tool_request_logs', filter('2026-06-01T00:00:00.000Z') as never, [{ field: 'requestPayload', clearTo: 'null' }, { field: 'responsePayload', clearTo: 'null' }], 10);
    const [row] = await db.listToolRequestLogs('t1', { limit: 5 });
    return { request: row.requestPayload ?? null, response: row.responsePayload ?? null };
  }, { strictNull: true });

  scenario('redact clearTo "empty" writes an empty string', async (db, { tenantId }) => {
    await at('2026-01-01T00:00:00.000Z', () => db.createRagQueryLog({ tenantId, ragModuleKey: 'kb', query: 'what is the salary of İlker?', topK: 3, matchCount: 1 } as never));
    const f = filter('2026-06-01T00:00:00.000Z');
    const changed = await db.retentionRedactBatch('rag_query_logs', f as never, [{ field: 'query', clearTo: 'empty' }], 10);
    const again = await db.retentionRedactBatch('rag_query_logs', f as never, [{ field: 'query', clearTo: 'empty' }], 10);
    const rows = await db.listRagQueryLogs('kb', { limit: 10 } as never);
    return { changed, again, queries: rows.map((r) => r.query) };
  }, { strictNull: true });

  scenario('select distinct non-empty values with a limit; delete where in (cascade)', async (db, { tenantId }) => {
    await seed(db, tenantId);
    await log(db, tenantId, '2026-01-15T00:00:00.000Z', { toolKey: '' });
    const f = filter('2026-12-01T00:00:00.000Z');
    const values = await db.retentionSelectValues('tool_request_logs', f as never, 'toolKey', 10);
    const limited = await db.retentionSelectValues('tool_request_logs', f as never, 'toolKey', 1);
    const deleted = await db.retentionDeleteWhereIn('tool_request_logs', 'toolKey', ['t2', 'nope']);
    return { values: [...values].sort(), limited: limited.length, deleted, left: await db.retentionCount('tool_request_logs', f as never), emptyList: await db.retentionDeleteWhereIn('tool_request_logs', 'toolKey', []) };
  });

  scenario('time boundaries: a row exactly at "before" is kept, exactly at "after" is included', async (db, { tenantId }) => {
    await log(db, tenantId, '2026-05-05T05:05:05.123Z');
    const at1 = new Date('2026-05-05T05:05:05.123Z');
    return {
      before: await db.retentionCount('tool_request_logs', { timeField: 'createdAt', before: at1 }),
      afterEq: await db.retentionCount('tool_request_logs', { timeField: 'createdAt', before: new Date('2027-01-01T00:00:00Z'), after: at1 }),
      afterPlus: await db.retentionCount('tool_request_logs', { timeField: 'createdAt', before: new Date('2027-01-01T00:00:00Z'), after: new Date(at1.getTime() + 1) }),
    };
  });
});

// ── Models, providers, inference servers ───────────────────────────────────

const mkModel = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
  db.createModel({
    tenantId, name: 'GPT', key: `m-${Math.random().toString(36).slice(2, 8)}`, providerKey: 'openai', providerDriver: 'openai', category: 'llm', modelId: 'gpt-x',
    settings: { temperature: 0.2, nested: { stop: ['\n', 'ş'] } }, pricing: { inputTokenPer1M: 0.15, outputTokenPer1M: 0.6, currency: 'USD' }, ...over,
  } as never);

describeDifferential('Models', (scenario) => {
  scenario('find by key and id, project scoping, malformed id', async (db, { tenantId }) => {
    const m = await mkModel(db, tenantId, { key: 'gpt', projectId: 'p1' });
    return {
      byKey: (await db.findModelByKey('gpt'))?.name, byKeyProject: (await db.findModelByKey('gpt', 'p1'))?.name, byKeyOtherProject: await db.findModelByKey('gpt', 'p2'),
      byId: (await db.findModelById(String(m._id)))?.key, byIdOtherProject: await db.findModelById(String(m._id), 'p2'), malformed: await outcome(() => db.findModelById('zzz')),
    };
  }, { strictNull: true });

  scenario('a second model with the same key', async (db, { tenantId }) => {
    await mkModel(db, tenantId, { key: 'dup' });
    const second = await outcome(() => mkModel(db, tenantId, { key: 'dup', name: 'second' }));
    return { second: (second as { threw?: string }).threw ? 'rejected' : 'created', count: (await db.listModels()).length };
  });

  scenario('listing filters: project, category, provider key, driver', async (db, { tenantId }) => {
    await mkModel(db, tenantId, { key: 'a', category: 'llm', projectId: 'p1' });
    await mkModel(db, tenantId, { key: 'b', category: 'embedding', providerKey: 'cohere', providerDriver: 'cohere' });
    await mkModel(db, tenantId, { key: 'c', category: 'llm', projectId: 'p2' });
    const k = async (f: Record<string, unknown>) => (await db.listModels(f)).map((m) => m.key).sort();
    return { all: await k({}), p1: await k({ projectId: 'p1' }), llm: await k({ category: 'llm' }), embedding: await k({ category: 'embedding' }), cohere: await k({ providerKey: 'cohere' }), driver: await k({ providerDriver: 'openai' }) };
  });

  scenario('settings, pricing and flags round trip; update with false / 0 / empty string', async (db, { tenantId }) => {
    const m = await mkModel(db, tenantId, { isMultimodal: true, supportsToolCalls: true, description: 'd' });
    const created = await db.findModelById(String(m._id));
    await db.updateModel(String(m._id), { isMultimodal: false, description: '', settings: { only: 1 } } as never);
    const back = await db.findModelById(String(m._id));
    return { createdPricing: created?.pricing, multimodal: back?.isMultimodal, tools: back?.supportsToolCalls, description: back?.description, settings: back?.settings };
  }, { strictNull: true });

  scenario('update with a smaller pricing object', async (db, { tenantId }) => {
    const m = await mkModel(db, tenantId);
    await db.updateModel(String(m._id), { pricing: { inputTokenPer1M: 0, outputTokenPer1M: 1e-7 } } as never);
    return (await db.findModelById(String(m._id)))?.pricing;
  }, { strictNull: true, knownDiff: { sqlite: 'MongoDB merges a partial pricing object into the stored one (currency kept); SQLite replaces the whole pricing object (currency dropped)' } });

  scenario('delete reports existence; update of an unknown id is null', async (db, { tenantId }) => {
    const m = await mkModel(db, tenantId);
    return { upd: await db.updateModel('0123456789abcdef01234567', { name: 'x' }), del: await db.deleteModel(String(m._id)), again: await db.deleteModel(String(m._id)) };
  });
});

describeDifferential('Providers registry', (scenario) => {
  const mk = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
    db.createProvider({ tenantId, key: 'openai', type: 'model', driver: 'openai', label: 'OpenAI', status: 'active', credentialsEnc: 'enc:v1:AbC+/=', settings: { baseUrl: 'https://x' }, createdBy: 'u1', ...over } as never);

  scenario('encrypted credentials and unicode settings round trip byte-exact', async (db, { tenantId }) => {
    const enc = 'v1:' + 'Zm9v/+==' + '\u0000'.repeat(0) + 'İıŞşÜüĞğ😀\\n"quoted"';
    const p = await mk(db, tenantId, { credentialsEnc: enc, settings: { tr: 'İıŞş', arr: [1, 'a', null, { deep: true }], empty: '' } });
    const back = await db.findProviderById(String(p._id));
    return { same: back?.credentialsEnc === enc, len: back?.credentialsEnc.length, settings: back?.settings };
  }, { strictNull: true });

  scenario('find by key honours project scope; listing filters', async (db, { tenantId }) => {
    await mk(db, tenantId, { key: 'a' });
    await mk(db, tenantId, { key: 'b', type: 'embedding', driver: 'cohere', status: 'disabled', projectId: 'p1' });
    await mk(db, tenantId, { key: 'c', type: 'model', driver: 'openai', projectId: 'p1' });
    const k = async (f: Record<string, unknown>) => (await db.listProviders(tenantId, f)).map((p) => p.key).sort();
    return {
      byKey: (await db.findProviderByKey(tenantId, 'a'))?.key, byKeyProject: (await db.findProviderByKey(tenantId, 'c', 'p1'))?.key, wrongProject: (await db.findProviderByKey(tenantId, 'c', 'p2'))?.key ?? null, tenantWideAsked: (await db.findProviderByKey(tenantId, 'c'))?.key ?? null,
      all: await k({}), type: await k({ type: 'embedding' }), driver: await k({ driver: 'openai' }), status: await k({ status: 'disabled' }), project: await k({ projectId: 'p1' }), otherTenant: (await db.listProviders('other')).length,
    };
  }, { strictNull: true });

  scenario('update: settings replaced, label emptied', async (db, { tenantId }) => {
    const p = await mk(db, tenantId);
    const upd = await db.updateProvider(String(p._id), { label: '', settings: { a: 1 } } as never);
    const back = await db.findProviderById(String(p._id));
    return { label: back?.label, settings: back?.settings, updReturned: upd?.label };
  }, { strictNull: true });

  scenario('lastTest round trip keeps its Date', async (db, { tenantId }) => {
    const p = await mk(db, tenantId);
    await db.updateProvider(String(p._id), { lastTest: { ok: true, at: new Date('2026-05-05T05:05:05.555Z'), message: 'fine' } } as never);
    const at1 = (await db.findProviderById(String(p._id)))?.lastTest?.at as unknown;
    return { isDate: at1 instanceof Date, value: at1 instanceof Date ? at1.toISOString() : at1 };
  }, { knownDiff: { sqlite: 'provider.lastTest.at is read back as an ISO string on SQLite and as a Date on MongoDB' } });

  scenario('a created provider row as returned by create', async (db, { tenantId }) => (await mk(db, tenantId)), { strictNull: true, ignoreKeys: ['createdAt', 'updatedAt'] });

  scenario('a second provider with the same key in one tenant', async (db, { tenantId }) => {
    await mk(db, tenantId);
    const second = await outcome(() => mk(db, tenantId, { label: 'second' }));
    return { second: (second as { threw?: string }).threw ? 'rejected' : 'created', count: (await db.listProviders(tenantId)).length };
  });

  scenario('delete reports existence', async (db, { tenantId }) => {
    const p = await mk(db, tenantId);
    return { del: await db.deleteProvider(String(p._id)), again: await db.deleteProvider(String(p._id)), malformed: await outcome(() => db.findProviderById('zzz')) };
  }, { strictNull: true });
});

describeDifferential('Inference servers and metrics', (scenario) => {
  const mk = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
    db.createInferenceServer({ tenantId, key: 'vllm-1', name: 'vLLM', type: 'vllm', baseUrl: 'http://x', pollIntervalSeconds: 30, status: 'active', createdBy: 'u1', ...over } as never);
  const metric = (db: DatabaseProvider, tenantId: string, serverKey: string, iso: string, over: Record<string, unknown> = {}) =>
    db.createInferenceServerMetrics({ tenantId, serverKey, timestamp: new Date(iso), ...over } as never);

  scenario('server CRUD, sealed key round trip, lookup by key per tenant', async (db, { tenantId }) => {
    const s = await mk(db, tenantId, { apiKeySealed: 'enc:İş😀/+=', metadata: { gpu: ['a100', 'h100'] } });
    const upd = await db.updateInferenceServer(String(s._id), { status: 'errored', lastPolledAt: new Date('2026-05-05T05:05:05.555Z') });
    const back = await db.findInferenceServerByKey(tenantId, 'vllm-1');
    return {
      sealed: back?.apiKeySealed, metadata: back?.metadata, status: upd?.status, polled: back?.lastPolledAt instanceof Date ? back.lastPolledAt.toISOString() : back?.lastPolledAt,
      otherTenant: await db.findInferenceServerByKey('other', 'vllm-1'), list: (await db.listInferenceServers(tenantId)).length, otherList: (await db.listInferenceServers('other')).length,
      del: await db.deleteInferenceServer(String(s._id)), again: await db.deleteInferenceServer(String(s._id)),
    };
  }, { strictNull: true, keepDates: true });

  scenario('an empty lastError reads back as an empty string', async (db, { tenantId }) => {
    const s = await mk(db, tenantId, { lastError: 'x' });
    await db.updateInferenceServer(String(s._id), { lastError: '' });
    const back = await db.findInferenceServerById(String(s._id));
    return back?.lastError === undefined ? 'undefined' : back.lastError;
  }, { strictNull: true, knownDiff: { sqlite: 'an empty-string lastError reads back as absent on SQLite and as "" on MongoDB' } });

  scenario('a second server with the same key', async (db, { tenantId }) => {
    await mk(db, tenantId);
    const second = await outcome(() => mk(db, tenantId, { name: 'second' }));
    return { second: (second as { threw?: string }).threw ? 'rejected' : 'created', count: (await db.listInferenceServers(tenantId)).length };
  });

  scenario('metrics: range filter is inclusive/exclusive like MongoDB, limit, newest-first order', async (db, { tenantId }) => {
    for (let i = 1; i <= 5; i += 1) await metric(db, tenantId, 'vllm-1', `2026-05-0${i}T00:00:00.000Z`, { numRequestsRunning: i, runningModels: [`m${i}`], raw: { i } });
    await metric(db, tenantId, 'other', '2026-05-03T00:00:00.000Z', { numRequestsRunning: 99 });
    const r = async (o: Record<string, unknown>) => (await db.listInferenceServerMetrics('vllm-1', o)).map((m) => m.numRequestsRunning);
    return {
      all: await r({}), limit: await r({ limit: 2 }), from: await r({ from: new Date('2026-05-03T00:00:00.000Z') }), to: await r({ to: new Date('2026-05-03T00:00:00.000Z') }),
      both: await r({ from: new Date('2026-05-02T00:00:00.000Z'), to: new Date('2026-05-04T00:00:00.000Z') }), models: (await db.listInferenceServerMetrics('vllm-1', { limit: 1 }))[0]?.runningModels,
      deleted: await db.deleteInferenceServerMetrics('vllm-1'), left: (await db.listInferenceServerMetrics('vllm-1')).length, other: (await db.listInferenceServerMetrics('other')).length,
    };
  });

  scenario('metric averages: numbers, counts, null when empty, window and server filters', async (db, { tenantId }) => {
    await metric(db, tenantId, 'a', '2026-05-01T10:00:00.000Z', { gpuCacheUsagePercent: 50, numRequestsWaiting: 2 });
    await metric(db, tenantId, 'a', '2026-05-01T11:00:00.000Z', { gpuCacheUsagePercent: 70, numRequestsWaiting: 0 });
    await metric(db, tenantId, 'b', '2026-05-01T11:00:00.000Z', { gpuCacheUsagePercent: 10 });
    await metric(db, tenantId, 'a', '2026-05-09T11:00:00.000Z', { gpuCacheUsagePercent: 99, numRequestsWaiting: 9 });
    const q = (o: Record<string, unknown>) => db.getInferenceServerMetricAverages({ tenantId, from: new Date('2026-05-01T00:00:00.000Z'), to: new Date('2026-05-02T00:00:00.000Z'), ...o });
    const all = await q({});
    return { gpu: all.gpuCacheUsage, waitingAvg: all.requestsWaiting.avg, a: (await q({ serverKey: 'a' })).gpuCacheUsage, none: await q({ serverKey: 'zzz' }), types: [typeof all.gpuCacheUsage.avg, typeof all.gpuCacheUsage.count], other: await q({ tenantId: 'other' }) };
  }, { strictNull: true });

  scenario('metric average count of a field that some rows lack', async (db, { tenantId }) => {
    await metric(db, tenantId, 'a', '2026-05-01T10:00:00.000Z', { gpuCacheUsagePercent: 50, numRequestsWaiting: 2 });
    await metric(db, tenantId, 'a', '2026-05-01T11:00:00.000Z', { gpuCacheUsagePercent: 70 });
    return (await db.getInferenceServerMetricAverages({ tenantId, from: new Date('2026-05-01T00:00:00.000Z'), to: new Date('2026-05-02T00:00:00.000Z') })).requestsWaiting;
  }, { strictNull: true, knownDiff: { sqlite: 'requestsWaiting.count is the number of rows that carry the field on SQLite (1) and the number of rows in the window on MongoDB (2); the average is over the rows that carry it on both' } });
});

// ── Config groups, items, audit ─────────────────────────────────────────────

describeDifferential('Config groups, items and audit', (scenario) => {
  const group = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) => db.createConfigGroup({ tenantId, key: 'g', name: 'Group', createdBy: 'u1', ...over } as never);
  const item = (db: DatabaseProvider, tenantId: string, groupId: string, over: Record<string, unknown> = {}) =>
    db.createConfigItem({ tenantId, groupId, key: 'k', name: 'Item', value: 'v', valueType: 'string', isSecret: false, version: 1, createdBy: 'u1', ...over } as never);

  scenario('secret values round trip exactly: unicode, quotes, backslashes, newlines, long, empty', async (db, { tenantId }) => {
    const g = await group(db, tenantId);
    const values = ['İıŞşÜüĞğ çöÇÖ 😀', 'a"b\'c\\d\n\te', '', ' padded ', 'x'.repeat(20_000), '{"json":[1,2,{"a":null}]}', '0123456789', '%_\\'];
    const out: Array<{ same: boolean; len: number }> = [];
    for (const [i, value] of values.entries()) {
      const created = await item(db, tenantId, String(g._id), { key: `k${i}`, value, isSecret: true });
      const back = await db.findConfigItemById(String(created._id));
      out.push({ same: back?.value === value, len: back?.value.length ?? -1 });
    }
    return out;
  });

  scenario('item update: value, version, tags; undefined keeps nothing the caller did not send', async (db, { tenantId }) => {
    const g = await group(db, tenantId);
    const i = await item(db, tenantId, String(g._id), { tags: ['a', 'b'], isSecret: true });
    const upd = await db.updateConfigItem(String(i._id), { value: 'new', version: 2, tags: [], description: '' } as never);
    return { value: upd?.value, version: upd?.version, tags: upd?.tags, description: upd?.description, isSecret: upd?.isSecret };
  }, { strictNull: true });

  scenario('keys are looked up per project; project-less item is not found with a project', async (db, { tenantId }) => {
    const g = await group(db, tenantId, { projectId: 'p1' });
    await item(db, tenantId, String(g._id), { key: 'dbhost', projectId: 'p1' });
    await item(db, tenantId, String(g._id), { key: 'wide' });
    return {
      p1: (await db.findConfigItemByKey('dbhost', 'p1'))?.key, p2: (await db.findConfigItemByKey('dbhost', 'p2'))?.key ?? null, noProject: (await db.findConfigItemByKey('dbhost'))?.key ?? null,
      wide: (await db.findConfigItemByKey('wide'))?.key, wideInProject: (await db.findConfigItemByKey('wide', 'p1'))?.key ?? null,
      group: (await db.findConfigGroupByKey('g', 'p1'))?.key, groupOther: (await db.findConfigGroupByKey('g', 'p2'))?.key ?? null,
    };
  }, { strictNull: true });

  scenario('duplicate group key and duplicate item key', async (db, { tenantId }) => {
    const g = await group(db, tenantId);
    const dupGroup = await outcome(() => group(db, tenantId, { name: 'again' }));
    await item(db, tenantId, String(g._id));
    const dupItem = await outcome(() => item(db, tenantId, String(g._id), { name: 'again' }));
    return { dupGroup: (dupGroup as { threw?: string }).threw ? 'rejected' : 'created', dupItem: (dupItem as { threw?: string }).threw ? 'rejected' : 'created' };
  });

  scenario('listing: search is case-insensitive and treats % _ \\ literally; tags; secret flag; group; counts are numbers', async (db, { tenantId }) => {
    const g = await group(db, tenantId, { key: 'g1', name: 'Ğ Grubu', tags: ['prod'] });
    await group(db, tenantId, { key: 'g2', name: '50%_off', description: 'discount', tags: ['dev', 'prod'] });
    await item(db, tenantId, String(g._id), { key: 'api_key', name: 'İstanbul key', isSecret: true, tags: ['prod'] });
    await item(db, tenantId, String(g._id), { key: 'apiXkey', name: 'plain' });
    await item(db, tenantId, String(g._id), { key: 'back\\slash', name: 'bs', tags: ['dev'] });
    const gk = async (f: Record<string, unknown>) => (await db.listConfigGroups(f)).map((x) => x.key).sort();
    const ik = async (f: Record<string, unknown>) => (await db.listConfigItems(f)).map((x) => x.key).sort();
    const counts = [await db.countConfigGroups(), await db.countConfigItems(), await db.countConfigGroups('p9'), await db.countConfigItems('p9')];
    return {
      gAll: await gk({}), gSearch: await gk({ search: 'GRUBU' }), gDescription: await gk({ search: 'DISCOUNT' }), gPct: await gk({ search: '%' }), gUnderscore: await gk({ search: '_' }), gTags: await gk({ tags: ['dev'] }), gTagsBoth: await gk({ tags: ['dev', 'prod'] }),
      iAll: await ik({}), iUnderscore: await ik({ search: 'api_' }), iTurkish: await ik({ search: 'istanbul' }), iTurkishDotted: await ik({ search: 'İSTANBUL' }),
      iSecret: await ik({ isSecret: true }), iNotSecret: await ik({ isSecret: false }), iGroup: await ik({ groupId: String(g._id) }), iTag: await ik({ tags: ['prod'] }),
      counts, countTypes: counts.map((c) => typeof c),
    };
  }, { acceptedKeys: { postgres: { keys: ['iTurkish'], why: 'PostgreSQL folds the dotted İ to i (builtin C.UTF-8 case mapping); MongoDB regex /i does not. Accepted: better for Turkish search' } } });

  scenario('deleting a group\'s items reports the count; item delete reports existence', async (db, { tenantId }) => {
    const g = await group(db, tenantId);
    const i1 = await item(db, tenantId, String(g._id), { key: 'a' });
    await item(db, tenantId, String(g._id), { key: 'b' });
    await item(db, tenantId, String(g._id), { key: 'c' });
    const del = await db.deleteConfigItem(String(i1._id));
    const bulk = await db.deleteConfigItemsByGroupId(String(g._id));
    return { del, delAgain: await db.deleteConfigItem(String(i1._id)), bulk, bulkType: typeof bulk, bulkAgain: await db.deleteConfigItemsByGroupId(String(g._id)), groupDel: await db.deleteConfigGroup(String(g._id)), groupAgain: await db.deleteConfigGroup(String(g._id)) };
  });

  scenario('audit log: newest first, secret previous/new values byte-exact, window and paging', async (db, { tenantId }) => {
    const mk = async (iso: string, action: string, previousValue?: string, newValue?: string) => at(iso, () => db.createConfigAuditLog({ tenantId, configKey: 'k1', action, previousValue, newValue, version: 1, performedBy: 'u1', metadata: { tr: 'İş' } } as never));
    await mk('2026-05-01T00:00:00.000Z', 'create', undefined, 'sécret-İş😀');
    await mk('2026-05-02T00:00:00.000Z', 'update', 'sécret-İş😀', '');
    await mk('2026-05-03T00:00:00.000Z', 'delete', '', undefined);
    await at('2026-05-03T00:00:00.000Z', () => db.createConfigAuditLog({ tenantId, configKey: 'other', action: 'read', performedBy: 'u1' } as never));
    const rows = await db.listConfigAuditLogs('k1');
    return {
      values: rows.map((r) => [r.action, r.previousValue ?? null, r.newValue ?? null]), meta: rows[0]?.metadata,
      from: (await db.listConfigAuditLogs('k1', { from: new Date('2026-05-02T00:00:00.000Z') })).length, to: (await db.listConfigAuditLogs('k1', { to: new Date('2026-05-02T00:00:00.000Z') })).length,
      page: (await db.listConfigAuditLogs('k1', { limit: 1, skip: 1 })).map((r) => r.action), none: (await db.listConfigAuditLogs('nope')).length,
    };
  }, { strictNull: true });
});

// ── Tools, MCP servers ──────────────────────────────────────────────────────

describeDifferential('Tools and tool request logs', (scenario) => {
  const tool = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
    db.createTool({ tenantId, key: `t-${Math.random().toString(36).slice(2, 7)}`, name: 'Tool', type: 'openapi', status: 'active', actions: [{ key: 'get', name: 'Get', method: 'GET', path: '/x' }], createdBy: 'u1', ...over } as never);
  const log = (db: DatabaseProvider, tenantId: string, iso: string, over: Record<string, unknown> = {}) =>
    at(iso, () => db.createToolRequestLog({ tenantId, toolKey: 't1', actionKey: 'get', actionName: 'Get', status: 'success', latencyMs: 100, ...over } as never));

  scenario('find by key honours project scope (undefined = any, null = tenant-wide only)', async (db, { tenantId }) => {
    await tool(db, tenantId, { key: 'wide' });
    await tool(db, tenantId, { key: 'scoped', projectId: 'p1' });
    return {
      wide: (await db.findToolByKey('wide'))?.key, wideNull: (await db.findToolByKey('wide', null))?.key, scopedNull: await db.findToolByKey('scoped', null),
      scopedAny: (await db.findToolByKey('scoped'))?.key, scopedP1: (await db.findToolByKey('scoped', 'p1'))?.key, scopedP2: await db.findToolByKey('scoped', 'p2'),
    };
  }, { strictNull: true });

  scenario('listing filters and search (case-insensitive, Turkish, % _), counts are numbers', async (db, { tenantId }) => {
    await tool(db, tenantId, { key: 'a', name: 'İstanbul Weather', description: 'forecast' });
    await tool(db, tenantId, { key: 'b', name: '100% data', type: 'mcp', status: 'disabled', projectId: 'p1' });
    await tool(db, tenantId, { key: 'c_d', name: 'under_score', type: 'connector' });
    const k = async (f: Record<string, unknown>) => (await db.listTools(f)).map((t) => t.key).sort();
    const counts = [await db.countTools(), await db.countTools('p1'), await db.countTools('nope')];
    return {
      all: await k({}), project: await k({ projectId: 'p1' }), type: await k({ type: 'mcp' }), status: await k({ status: 'disabled' }), turkish: await k({ search: 'İSTANBUL' }), ascii: await k({ search: 'istanbul' }), description: await k({ search: 'FORECAST' }),
      pct: await k({ search: '%' }), underscore: await k({ search: '_' }), keySearch: await k({ search: 'c_d' }), counts, types: counts.map((c) => typeof c),
    };
  }, { acceptedKeys: { postgres: { keys: ['ascii'], why: 'PostgreSQL folds the dotted İ to i (builtin C.UTF-8 case mapping); MongoDB regex /i does not. Accepted: better for Turkish search' } } });

  scenario('actions array and upstream auth round trip; update replaces actions', async (db, { tenantId }) => {
    const t = await tool(db, tenantId, { actions: [{ key: 'a', name: 'İşlem', method: 'POST', path: '/a', parameters: [{ name: 'q', in: 'query', required: true }] }], upstreamAuth: { type: 'bearer', secretEnc: 'enc/İş+=' }, metadata: { x: [1, 2] } });
    const upd = await db.updateTool(String(t._id), { actions: [] });
    const back = await db.findToolById(String(t._id));
    return { upd: upd?.actions, first: t.actions, auth: back?.upstreamAuth, metadata: back?.metadata };
  }, { strictNull: true });

  scenario('an empty-string description reads back as an empty string', async (db, { tenantId }) => {
    const t = await tool(db, tenantId, { description: 'x' });
    await db.updateTool(String(t._id), { description: '' });
    const back = await db.findToolById(String(t._id));
    return back?.description === undefined ? 'undefined' : back.description;
  }, { strictNull: true, knownDiff: { sqlite: 'an empty-string tool description reads back as absent on SQLite and as "" on MongoDB' } });

  scenario('request logs: newest first, filters, keyword, paging, counts', async (db, { tenantId }) => {
    await log(db, tenantId, '2026-05-01T00:00:00.000Z', { actionKey: 'get', requestPayload: { q: 'Merhaba İstanbul' } });
    await log(db, tenantId, '2026-05-02T00:00:00.000Z', { actionKey: 'post', status: 'error', errorMessage: '50% failed_upstream' });
    await log(db, tenantId, '2026-05-03T00:00:00.000Z', { actionKey: 'get', latencyMs: 300 });
    await log(db, tenantId, '2026-05-04T00:00:00.000Z', { toolKey: 't2' });
    const days = async (o: Record<string, unknown>) => (await db.listToolRequestLogs('t1', o)).map((r) => r.createdAt?.toISOString().slice(8, 10));
    const count = async (o: Record<string, unknown>) => db.countToolRequestLogs('t1', o);
    const counts = [await count({}), await count({ status: 'error' }), await count({ actionKey: 'get' }), await count({ keyword: 'istanbul' })];
    return {
      all: await days({}), status: await days({ status: 'error' }), action: await days({ actionKey: 'get' }), from: await days({ from: new Date('2026-05-02T00:00:00.000Z') }), to: await days({ to: new Date('2026-05-02T00:00:00.000Z') }),
      page: await days({ limit: 1, skip: 1 }), keywordPayload: await days({ keyword: 'istanbul' }), keywordError: await days({ keyword: '50%' }), keywordUnderscore: await days({ keyword: 'failed_' }), keywordPercent: await days({ keyword: '%' }),
      counts, types: counts.map((c) => typeof c),
    };
  });

  scenario('request log aggregate: totals, average latency, action breakdown, bucketed series', async (db, { tenantId }) => {
    await log(db, tenantId, '2026-05-01T01:00:00.000Z', { actionKey: 'get', latencyMs: 100 });
    await log(db, tenantId, '2026-05-01T01:30:00.000Z', { actionKey: 'get', latencyMs: 200 });
    await log(db, tenantId, '2026-05-02T02:00:00.000Z', { actionKey: 'post', status: 'error' });
    const agg = async (groupBy?: 'hour' | 'day' | 'month') => db.aggregateToolRequestLogs('t1', { groupBy });
    const day = await agg('day');
    return { totals: { ...(await agg()), timeseries: undefined }, day, hourBuckets: (await agg('hour')).timeseries?.length, month: (await agg('month')).timeseries, types: [typeof day.totalRequests, typeof day.avgLatencyMs] };
  }, { strictNull: true });

  scenario('request log aggregate: empty tool', async (db) => db.aggregateToolRequestLogs('nope', { groupBy: 'day' }), { strictNull: true });

  scenario('request log aggregate: no groupBy has no series; hour period label', async (db, { tenantId }) => {
    await log(db, tenantId, '2026-05-01T01:00:00.000Z');
    return { plain: (await db.aggregateToolRequestLogs('t1')).timeseries ?? null, hour: (await db.aggregateToolRequestLogs('t1', { groupBy: 'hour' })).timeseries?.map((p) => p.period) };
  }, { strictNull: true, knownDiff: { sqlite: 'without groupBy SQLite still returns a daily timeseries (MongoDB omits it); an hour bucket is labelled 2026-05-01T01:00 on SQLite and 2026-05-01T01:00:00Z on MongoDB' } });
});

describeDifferential('MCP servers and logs', (scenario) => {
  scenario('a redacted request log reads back without payloads; one never redacted keeps them', async (db, { tenantId }) => {
    await at('2026-01-01T00:00:00.000Z', () => db.createMcpRequestLog({ tenantId, serverId: 'sid1', serverKey: 's1', toolName: 'old', status: 'success', requestPayload: { q: 'secret' }, responsePayload: { r: 'secret' } } as never));
    await at('2026-09-01T00:00:00.000Z', () => db.createMcpRequestLog({ tenantId, serverId: 'sid1', serverKey: 's1', toolName: 'new', status: 'success', requestPayload: { q: 'kept' }, responsePayload: { r: 'kept' } } as never));
    const fields = [{ field: 'requestPayload', clearTo: 'null' }, { field: 'responsePayload', clearTo: 'null' }] as never;
    const redacted = await db.retentionRedactBatch('mcp_request_logs', { timeField: 'createdAt', before: new Date('2026-06-01T00:00:00.000Z') } as never, fields, 10);
    const rows = await db.listMcpRequestLogs({ serverId: 'sid1', serverKey: 's1' }, { limit: 5 });
    return { redacted, rows: rows.map((row) => ({ toolName: row.toolName, request: row.requestPayload ?? null, response: row.responsePayload ?? null })) };
  }, { strictNull: true });

  const server = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
    db.createMcpServer({ tenantId, key: `s-${Math.random().toString(36).slice(2, 7)}`, name: 'Server', tools: [], upstreamAuth: { type: 'none' }, status: 'active', endpointSlug: `slug-${Math.random().toString(36).slice(2, 9)}`, createdBy: 'u1', ...over } as never);
  const log = (db: DatabaseProvider, tenantId: string, iso: string, over: Record<string, unknown> = {}) =>
    at(iso, () => db.createMcpRequestLog({ tenantId, serverId: 'sid1', serverKey: 's1', toolName: 'search', status: 'success', latencyMs: 50, ...over } as never));
  const scope = { serverId: 'sid1', serverKey: 's1' };

  scenario('lookups: by key with project scope, by endpoint slug, malformed id', async (db, { tenantId }) => {
    const s = await server(db, tenantId, { key: 'wide', endpointSlug: 'wide-slug' });
    await server(db, tenantId, { key: 'scoped', projectId: 'p1', endpointSlug: 'scoped-slug' });
    return {
      byId: (await db.findMcpServerById(String(s._id)))?.key, wideNull: (await db.findMcpServerByKey('wide', null))?.key, scopedNull: await db.findMcpServerByKey('scoped', null),
      scopedAny: (await db.findMcpServerByKey('scoped'))?.key, scopedP2: await db.findMcpServerByKey('scoped', 'p2'), slug: (await db.findMcpServerByEndpointSlug('scoped-slug'))?.key, slugMissing: await db.findMcpServerByEndpointSlug('nope'),
    };
  }, { strictNull: true });

  scenario('findMcpServerById with a malformed id', async (db) => outcome(() => db.findMcpServerById('zzz')), { strictNull: true });

  scenario('a second server with the same endpoint slug or key', async (db, { tenantId }) => {
    await server(db, tenantId, { key: 'k1', endpointSlug: 'same-slug' });
    const dupSlug = await outcome(() => server(db, tenantId, { key: 'k2', endpointSlug: 'same-slug' }));
    const dupKey = await outcome(() => server(db, tenantId, { key: 'k1', endpointSlug: 'other-slug' }));
    return { dupSlug: (dupSlug as { threw?: string }).threw ? 'rejected' : 'created', dupKey: (dupKey as { threw?: string }).threw ? 'rejected' : 'created', count: (await db.listMcpServers()).length };
  });

  scenario('listing: status, project, search (Turkish, % _), tools and upstream auth round trip', async (db, { tenantId }) => {
    await server(db, tenantId, { key: 'a', name: 'İstanbul docs', tools: [{ name: 'search', description: 'ş', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }], upstreamAuth: { type: 'token', secretEnc: 'enc/İş' } });
    await server(db, tenantId, { key: 'b', name: '100% off', status: 'disabled', projectId: 'p1' });
    await server(db, tenantId, { key: 'c_d', name: 'under_score' });
    const k = async (f: Record<string, unknown>) => (await db.listMcpServers(f)).map((s) => s.key).sort();
    const a = await db.findMcpServerByKey('a');
    return { all: await k({}), status: await k({ status: 'disabled' }), project: await k({ projectId: 'p1' }), turkish: await k({ search: 'İSTANBUL' }), pct: await k({ search: '%' }), underscore: await k({ search: '_' }), tools: a?.tools, auth: a?.upstreamAuth };
  }, { strictNull: true });

  scenario('update with null lastError and Date toolsDiscoveredAt', async (db, { tenantId }) => {
    const s = await server(db, tenantId, { lastError: { message: 'boom', at: new Date('2026-05-05T05:05:05.555Z') } });
    await db.updateMcpServer(String(s._id), { lastError: null, toolsDiscoveredAt: new Date('2026-06-06T06:06:06.666Z'), totalRequests: 7 });
    const back = await db.findMcpServerById(String(s._id));
    return { lastError: back?.lastError ?? null, discovered: back?.toolsDiscoveredAt instanceof Date ? back.toolsDiscoveredAt.toISOString() : back?.toolsDiscoveredAt, total: back?.totalRequests, del: await db.deleteMcpServer(String(s._id)), again: await db.deleteMcpServer(String(s._id)) };
  }, { strictNull: true, keepDates: true });

  scenario('request logs: scope, filters, keyword, paging, counts', async (db, { tenantId }) => {
    await log(db, tenantId, '2026-05-01T00:00:00.000Z', { requestPayload: { q: 'Merhaba İstanbul' } });
    await log(db, tenantId, '2026-05-02T00:00:00.000Z', { status: 'error', errorMessage: '50% failed_upstream', toolName: 'fetch' });
    await log(db, tenantId, '2026-05-03T00:00:00.000Z');
    await log(db, tenantId, '2026-05-04T00:00:00.000Z', { serverId: 'sid2', serverKey: 's2' });
    const days = async (o: Record<string, unknown>) => (await db.listMcpRequestLogs(scope, o)).map((r) => r.createdAt?.toISOString().slice(8, 10));
    const counts = [await db.countMcpRequestLogs(scope), await db.countMcpRequestLogs(scope, { status: 'error' }), await db.countMcpRequestLogs(scope, { keyword: 'istanbul' })];
    return {
      all: await days({}), status: await days({ status: 'error' }), from: await days({ from: new Date('2026-05-02T00:00:00.000Z') }), to: await days({ to: new Date('2026-05-02T00:00:00.000Z') }), page: await days({ limit: 1, skip: 1 }),
      keyword: await days({ keyword: 'istanbul' }), tool: await days({ keyword: 'fetch' }), pct: await days({ keyword: '%' }), underscore: await days({ keyword: 'failed_' }), counts, types: counts.map((c) => typeof c),
    };
  });

  scenario('request logs written with only a serverKey are read by the scope', async (db, { tenantId }) => {
    await at('2026-05-01T00:00:00.000Z', () => db.createMcpRequestLog({ tenantId, serverKey: 's1', toolName: 'legacy', status: 'success' } as never));
    await log(db, tenantId, '2026-05-02T00:00:00.000Z');
    return { byScope: (await db.listMcpRequestLogs(scope)).map((r) => r.toolName), byKeyOnly: (await db.listMcpRequestLogs({ serverId: 'unknown', serverKey: 's1' })).map((r) => r.toolName) };
  });

  scenario('request log aggregate and the recent feed', async (db, { tenantId }) => {
    await log(db, tenantId, '2026-05-01T01:00:00.000Z', { latencyMs: 100 });
    await log(db, tenantId, '2026-05-01T01:30:00.000Z', { latencyMs: 200, toolName: 'fetch' });
    await log(db, tenantId, '2026-05-02T02:00:00.000Z', { status: 'error', projectId: 'p1' });
    const day = await db.aggregateMcpRequestLogs(scope, { groupBy: 'day' });
    const recent = async (o: Record<string, unknown>) => (await db.listRecentMcpRequestLogs(o)).map((r) => r.createdAt?.toISOString().slice(8, 10));
    return { day, totals: { ...(await db.aggregateMcpRequestLogs(scope)), timeseries: undefined }, empty: await db.aggregateMcpRequestLogs({ serverId: 'x', serverKey: 'x' }, { groupBy: 'day' }), recent: await recent({}), recentProject: await recent({ projectId: 'p1' }), recentError: await recent({ status: 'error' }), recentLimit: await recent({ limit: 1 }) };
  }, { strictNull: true });

  scenario('audit log: newest first, filters, paging, changes round trip', async (db, { tenantId }) => {
    const mk = (iso: string, over: Record<string, unknown>) => at(iso, () => db.createMcpAuditLog({ tenantId, serverId: 'sid1', serverKey: 's1', action: 'update', performedBy: 'u1', ...over } as never));
    await mk('2026-05-01T00:00:00.000Z', { action: 'create' });
    await mk('2026-05-02T00:00:00.000Z', { changes: { name: { from: 'İ', to: 'ı' }, enabled: { from: true, to: false } }, projectId: 'p1' });
    await mk('2026-05-03T00:00:00.000Z', { serverKey: 's2', action: 'delete' });
    const l = async (o: Record<string, unknown>) => (await db.listMcpAuditLogs(o)).map((r) => r.action);
    return { all: await l({}), server: await l({ serverKey: 's1' }), action: await l({ action: 'update' }), project: await l({ projectId: 'p1' }), page: await l({ limit: 1, skip: 1 }), changes: (await db.listMcpAuditLogs({ action: 'update' }))[0]?.changes };
  }, { strictNull: true });
});

// ── Invariants that are not comparisons ─────────────────────────────────────

describeForEachProvider('Ties and concurrency invariants', (getDb) => {
  it('listings of rows created in the same millisecond page without gaps or duplicates', async () => {
    const db = getDb();
    const tenant = await db.createTenant({ companyName: 'Ties', slug: `ties-${Math.random().toString(36).slice(2, 8)}`, dbName: `tenant_ties_${Math.random().toString(36).slice(2, 8)}`, licenseType: 'FREE', ownerId: 'o' });
    await db.switchToTenant(tenant.dbName);
    const tenantId = String(tenant._id);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-05T05:05:05.000Z'));
    for (let i = 0; i < 8; i += 1) await db.createAuditLog({ tenantId, actorType: 'user', service: 'models', action: 'read', event: `e${i}`, outcome: 'success' } as never);
    vi.useRealTimers();
    const seen: string[] = [];
    for (let offset = 0; offset < 8; offset += 3) seen.push(...(await db.iamListAuditEvents({ tenantId, limit: 3, offset })).items.map((a) => String(a._id)));
    expect(new Set(seen).size).toBe(8);
    expect(seen).toHaveLength(8);
  });
});

describeForEachProvider('Search text with a backslash', (getDb) => {
  it('a backslash in a config search matches literally and does not throw', async () => {
    const db = getDb();
    const tenant = await db.createTenant({ companyName: 'Bs', slug: `bs-${Math.random().toString(36).slice(2, 8)}`, dbName: `tenant_bs_${Math.random().toString(36).slice(2, 8)}`, licenseType: 'FREE', ownerId: 'o' });
    await db.switchToTenant(tenant.dbName);
    const tenantId = String(tenant._id);
    const g = await db.createConfigGroup({ tenantId, key: 'g', name: 'G', createdBy: 'u' } as never);
    await db.createConfigItem({ tenantId, groupId: String(g._id), key: 'back\\slash', name: 'bs', value: 'v', valueType: 'string', isSecret: false, version: 1, createdBy: 'u' } as never);
    await db.createConfigItem({ tenantId, groupId: String(g._id), key: 'plain', name: 'plain', value: 'v', valueType: 'string', isSecret: false, version: 1, createdBy: 'u' } as never);
    expect((await db.listConfigItems({ search: '\\' })).map((i) => i.key)).toEqual(['back\\slash']);
  });
});
