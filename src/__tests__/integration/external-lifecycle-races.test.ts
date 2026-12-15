/**
 * External account lifecycle when two things happen to the same account at once, on every database provider (SQLite and
 * MongoDB; PostgreSQL when PARITY_POSTGRES_URL is set).
 *
 * The sweep, a returning person's sign-in and an administrator all change the same account. Each decision is made from a read
 * and written with a guard (what the account must still be), so a change another writer made in between is never written over:
 *
 *   an administrator's disable of an account the system disabled takes the disable over (the person's sign-in no longer brings it back)
 *   a sign-in that read "disabled by the system" cannot bring back an account an administrator has disabled since
 *   the removal of a profile cannot erase the profile of a person who came back, or the new disable of an administrator
 *   the inactivity disable cannot land on a person who signed in after the sweep listed them
 *   a sweep that stops at its page cap leaves the rest at the head of the list: accounts that are not due hide nobody
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const hoisted = vi.hoisted(() => ({ getDatabase: vi.fn() }));
vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    runWithTenantScope: async (tenantDbName: string, fn: (db: any) => unknown) => {
      const db = await hoisted.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});

import { drainPendingTasks } from '@/lib/core/asyncTask';
import type { DatabaseProvider, IUser } from '@/lib/database';
import { DelegatedIdentityError, resetDelegatedIdentityCachesForTests, resolveDelegatedPrincipal } from '@/lib/iam/delegatedIdentity';
import { resetDelegatedGroupsForTests } from '@/lib/iam/delegatedGroups';
import { resetProjectNarrowingCachesForTests } from '@/lib/iam/projectNarrowing';
import { INACTIVITY_DISABLED_BY, REMOVED_NAME, reviveInactiveExternal, sweepExternalAccounts } from '@/lib/iam/externalLifecycle';
import { setUserStatus } from '@/lib/services/users/userLifecycle';
import Database from 'better-sqlite3';
import { describeForEachProvider, parityKindOf } from './db-parity.helper';

const ISSUER = 'https://host-app.example.com';
const DAY = 86_400_000;
const ADMIN = { type: 'user' as const, userId: 'an-admin-user-id', email: 'admin@acme.example.com', role: 'admin' };

describeForEachProvider('external account lifecycle: writers that overlap', (getDb) => {
  let db: DatabaseProvider;
  let tenantId: string;
  let tenantDbName: string;
  const run = <T,>(fn: () => Promise<T>): Promise<T> => db.runWithTenant!(tenantDbName, fn);
  const context = () => ({ tenantDbName, tenantId });

  const arrive = (subject: string, claims: { name?: string; email?: string } = {}) =>
    resolveDelegatedPrincipal({
      tenantDbName, tenantId, issuer: ISSUER, subject, ...claims,
      mapping: { matchBy: ['externalId'], jit: 'external' },
    });
  const reread = (user: IUser) => run(() => db.findUserById(String(user._id)));
  /** An external account that was last seen `days` ago. */
  const arriveSeenAgo = async (subject: string, days: number, claims: { name?: string; email?: string } = {}) => {
    const { user } = await arrive(subject, claims);
    await run(() => db.updateUser(String(user._id), { lastSeenAt: new Date(Date.now() - days * DAY) }));
    resetDelegatedIdentityCachesForTests();
    return (await reread(user))!;
  };
  /** An external account disabled by the system `daysAgo` days ago (written as the sweep writes it, with no sweep run). */
  const disabledByTheSystem = async (subject: string, daysAgo: number, claims: { name?: string; email?: string } = {}) => {
    const person = await arriveSeenAgo(subject, 500, claims);
    await run(() => db.updateUser(String(person._id), {
      status: 'disabled', disabledAt: new Date(Date.now() - daysAgo * DAY), disabledBy: INACTIVITY_DISABLED_BY, disabledReason: 'inactive',
    }));
    return (await reread(person))!;
  };
  /** ... a year and a month ago: long enough for the profile to go. */
  const disabledLongAgo = (subject: string, claims: { name?: string; email?: string } = {}) => disabledByTheSystem(subject, 400, claims);
  const adminDisables = (user: IUser, reason = 'abuse') =>
    setUserStatus({ tenantDbName, tenantId, actor: ADMIN, targetUserId: String(user._id), status: 'disabled', reason });

  beforeAll(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    const slug = `extrace-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    tenantDbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: 'Races', slug, dbName: tenantDbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(row._id);
    await run(async () => {
      await db.createProject({ tenantId, key: 'default', name: 'Default', createdBy: 't' });
    });
  });
  afterAll(() => {
    hoisted.getDatabase.mockReset();
  });
  beforeEach(async () => {
    resetDelegatedIdentityCachesForTests();
    resetDelegatedGroupsForTests();
    resetProjectNarrowingCachesForTests();
    await run(async () => {
      for (const user of await db.listUsers({ includeExternal: true })) await db.deleteUser(String(user._id));
    });
  });
  afterEach(async () => {
    await drainPendingTasks();
  });

  describe('a guarded write (the database does the check and the write as one step)', () => {
    it('is refused, and writes nothing, when the account is no longer what the guard says', async () => {
      const person = await arriveSeenAgo('guard-1', 10, { name: 'Gwen Guard' });
      const id = String(person._id);
      // not disabled, so a guard that wants it disabled refuses
      expect(await run(() => db.updateUser(id, { name: 'Nope' }, { status: 'disabled' }))).toBeNull();
      // seen ten days ago, so a guard that wants it unseen for 90 days refuses
      expect(await run(() => db.updateUser(id, { name: 'Nope' }, { lastSeenBefore: new Date(Date.now() - 90 * DAY) }))).toBeNull();
      // disabled by nobody, so a guard that wants the system's disable refuses
      expect(await run(() => db.updateUser(id, { name: 'Nope' }, { disabledBy: INACTIVITY_DISABLED_BY }))).toBeNull();
      expect((await reread(person))!.name).toBe('Gwen Guard');
      // every field of a guard that holds
      const written = await run(() => db.updateUser(id, { name: 'Gwen Written' }, {
        status: 'active', kind: 'external', disabledBy: null, disabledAt: null, lastSeenBefore: new Date(Date.now() - DAY),
      }));
      expect(written?.name).toBe('Gwen Written');
      expect((await reread(person))!.name).toBe('Gwen Written');
    });

    it('tells one disable from the next: the same disabler at another moment is another disable', async () => {
      const person = await disabledLongAgo('guard-2');
      const first = person.disabledAt!;
      const same = { status: 'disabled' as const, disabledBy: INACTIVITY_DISABLED_BY, disabledAt: first };
      expect(await run(() => db.updateUser(String(person._id), { disabledReason: 'checked' }, same))).not.toBeNull();
      expect(await run(() => db.updateUser(String(person._id), { disabledReason: 'stale' }, { ...same, disabledAt: new Date(first.getTime() + 1) }))).toBeNull();
      expect((await reread(person))!.disabledReason).toBe('checked');
    });

    it('lists only the accounts that are due, by last sign-in, by disable time and by whether the profile is already removed', async () => {
      const due = await arriveSeenAgo('list-due', 100);
      await arriveSeenAgo('list-fresh', 5);
      const query = { tenantId, external: true, status: 'active' as const, limit: 50, offset: 0 };
      const idsOf = (page: { items: IUser[] }) => page.items.map((user) => String(user._id));
      expect(idsOf(await run(() => db.iamListUsers({ ...query, lastSeenBefore: new Date(Date.now() - 90 * DAY) })))).toEqual([String(due._id)]);
      expect(await run(() => db.iamCountUsers({ ...query, lastSeenBefore: new Date(Date.now() - 90 * DAY) }))).toBe(1);

      const old = await disabledLongAgo('list-old', { name: 'Olga Old', email: 'olga@host.example.com' });
      const recent = await disabledByTheSystem('list-today', 0, { name: 'Rex Recent', email: 'rex@host.example.com' });
      const disabled = { tenantId, external: true, status: 'disabled' as const, limit: 50, offset: 0 };
      const yearAgo = new Date(Date.now() - 365 * DAY);
      expect(idsOf(await run(() => db.iamListUsers({ ...disabled, disabledBefore: yearAgo })))).toEqual([String(old._id)]);
      expect(idsOf(await run(() => db.iamListUsers({ ...disabled, disabledBefore: yearAgo, profileRemoved: false })))).toEqual([String(old._id)]);
      expect(idsOf(await run(() => db.iamListUsers({ ...disabled, disabledBefore: yearAgo, profileRemoved: true })))).toEqual([]);
      await run(() => db.updateUser(String(old._id), { name: REMOVED_NAME, email: '', emailLower: '' }));
      expect(idsOf(await run(() => db.iamListUsers({ ...disabled, disabledBefore: yearAgo, profileRemoved: false })))).toEqual([]);
      expect(idsOf(await run(() => db.iamListUsers({ ...disabled, disabledBefore: yearAgo, profileRemoved: true })))).toEqual([String(old._id)]);
      // a disable of today is not in the year-old list, and its profile is not removed
      expect(idsOf(await run(() => db.iamListUsers({ ...disabled, profileRemoved: false })))).toContain(String(recent._id));
    });

    it('on SQLite, reads the guard and writes the account under one write lock: no other connection can commit in between', async () => {
      if (parityKindOf(db) !== 'sqlite') return;
      const person = await disabledByTheSystem('lock-1', 20);
      const id = String(person._id);
      await run(async () => {
        const handle = (db as unknown as { getTenantDb(): { name: string } }).getTenantDb();
        // an independent connection to the same file (another process looks exactly like this to the provider)
        const other = new Database(handle.name, { timeout: 50 });
        let refusal: unknown;
        const original = (db as unknown as { mapUserRow(row: unknown): unknown }).mapUserRow.bind(db);
        const spy = vi.spyOn(db as unknown as { mapUserRow(row: unknown): unknown }, 'mapUserRow').mockImplementationOnce((row: unknown) => {
          // the guard is being judged: an administrator on another connection tries to take the disable over right now
          try {
            other.prepare('UPDATE users SET disabledBy = ?, disabledAt = ? WHERE id = ?').run('human-admin', new Date().toISOString(), id);
          } catch (error) {
            refusal = error;
          }
          return original(row);
        });
        try {
          const written = await db.updateUser(id, { status: 'active', disabledAt: null, disabledBy: null, disabledReason: null },
            { status: 'disabled', disabledBy: INACTIVITY_DISABLED_BY, disabledAt: person.disabledAt ?? null });
          expect(written?.status).toBe('active');
          // the other connection could not commit while the guarded write held the lock ...
          expect(refusal).toMatchObject({ code: 'SQLITE_BUSY' });
          expect((await db.findUserById(id))?.disabledBy ?? null).toBeNull();
          // ... and can as soon as it is done
          expect(other.prepare('UPDATE users SET disabledBy = ? WHERE id = ?').run('human-admin', id).changes).toBe(1);
        } finally {
          spy.mockRestore();
          other.close();
        }
      });
    });
  });

  describe('an administrator\'s disable of an account the system disabled', () => {
    it('takes the disable over: the account stays disabled, and the person\'s next sign-in does not bring it back', async () => {
      const person = await arriveSeenAgo('admin-over-system', 120, { name: 'Ada Admin' });
      await sweepExternalAccounts(context());
      const bySystem = (await reread(person))!;
      expect(bySystem).toMatchObject({ status: 'disabled', disabledBy: INACTIVITY_DISABLED_BY });

      // (the account is already disabled: before, this was a no-op that left the system's provenance in place)
      const result = await adminDisables(bySystem, 'abuse');
      expect(result).toMatchObject({ ok: true, changed: true });
      const taken = (await reread(person))!;
      expect(taken).toMatchObject({ status: 'disabled', disabledBy: ADMIN.userId, disabledReason: 'abuse' });
      expect(taken.disabledAt!.getTime()).toBeGreaterThanOrEqual(bySystem.disabledAt!.getTime());

      resetDelegatedIdentityCachesForTests();
      const error = await arrive('admin-over-system', { name: 'Ada Admin' }).then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(DelegatedIdentityError);
      expect((error as DelegatedIdentityError).code).toBe('disabled');
      expect(await reread(person)).toMatchObject({ status: 'disabled', disabledBy: ADMIN.userId });

      // it is audited as the meaningful change it is, naming what it took over from
      await drainPendingTasks();
      const rows = await run(async () => (await db.listAuditLogs({ limit: 500 }))
        .filter((row) => row.event === 'user.disable' && row.resourceId === String(person._id)));
      expect(rows).toHaveLength(2);
      const takeover = rows.find((row) => row.actorUserId === ADMIN.userId);
      expect(takeover).toBeTruthy();
      expect((takeover as { metadata?: Record<string, unknown> }).metadata).toMatchObject({ reason: 'abuse', tookOverFrom: INACTIVITY_DISABLED_BY });
    });

    it('is still idempotent for what an administrator already disabled (no write, no audit row)', async () => {
      const person = await arriveSeenAgo('admin-twice', 5);
      expect(await adminDisables(person)).toMatchObject({ ok: true, changed: true });
      const first = (await reread(person))!;
      expect(await adminDisables(first, 'again')).toMatchObject({ ok: true, changed: false });
      expect(await reread(person)).toMatchObject({ disabledBy: ADMIN.userId, disabledReason: 'abuse' });
    });

    it('is not overtaken by the sweep: the system does not take over an administrator\'s disable', async () => {
      const person = await arriveSeenAgo('system-after-admin', 120);
      await adminDisables(person);
      await sweepExternalAccounts(context());
      expect(await reread(person)).toMatchObject({ status: 'disabled', disabledBy: ADMIN.userId });
    });
  });

  describe('a returning person\'s sign-in (revival)', () => {
    it('cannot bring back an account an administrator disabled after the sign-in read it', async () => {
      const person = await arriveSeenAgo('revive-stale', 120);
      await sweepExternalAccounts(context());
      const snapshot = (await reread(person))!; // what the sign-in saw: disabled by the system
      await adminDisables(snapshot);
      await expect(reviveInactiveExternal(context(), snapshot)).resolves.toBeNull();
      expect(await reread(person)).toMatchObject({ status: 'disabled', disabledBy: ADMIN.userId });
    });

    it('cannot bring back an account an administrator disables between the revival\'s read and its write', async () => {
      const person = await arriveSeenAgo('revive-race', 120);
      await sweepExternalAccounts(context());
      const snapshot = (await reread(person))!;
      const write = db.updateUser.bind(db);
      const spy = vi.spyOn(db, 'updateUser').mockImplementationOnce(async (id: string, data: Partial<IUser>, guard?: any) => {
        // another node: the administrator's disable lands now, after the revival decided from its read
        await write(id, { disabledAt: new Date(), disabledBy: ADMIN.userId, disabledReason: 'abuse' });
        return write(id, data, guard);
      });
      try {
        await expect(reviveInactiveExternal(context(), snapshot)).resolves.toBeNull();
      } finally {
        spy.mockRestore();
      }
      expect(await reread(person)).toMatchObject({ status: 'disabled', disabledBy: ADMIN.userId, disabledReason: 'abuse' });
    });

    it('brings back only the disable it saw: another system disable, later, is another generation', async () => {
      const person = await arriveSeenAgo('revive-generation', 120);
      await sweepExternalAccounts(context());
      // make the first disable distinguishable from the next one
      await run(() => db.updateUser(String(person._id), { disabledAt: new Date(Date.now() - 5_000) }));
      const snapshot = (await reread(person))!;
      // an administrator enables the account, it goes unseen again, the sweep disables it again
      expect(await setUserStatus({ tenantDbName, tenantId, actor: ADMIN, targetUserId: String(person._id), status: 'active' })).toMatchObject({ changed: true });
      await run(() => db.updateUser(String(person._id), { lastSeenAt: new Date(Date.now() - 100 * DAY) }));
      await sweepExternalAccounts(context());
      expect((await reread(person))!.disabledBy).toBe(INACTIVITY_DISABLED_BY);
      await expect(reviveInactiveExternal(context(), snapshot)).resolves.toBeNull();
      expect((await reread(person))!.status).toBe('disabled');
    });

    it('brings back what the system disabled, once, and the same person arriving twice at once is let in both times', async () => {
      const person = await arriveSeenAgo('revive-twice', 120);
      await sweepExternalAccounts(context());
      const snapshot = (await reread(person))!;
      const [a, b] = await Promise.all([reviveInactiveExternal(context(), snapshot), reviveInactiveExternal(context(), snapshot)]);
      expect([a, b].every((user) => user !== null && user.status !== 'disabled')).toBe(true);
      expect((await reread(person))!.status).not.toBe('disabled');
      await drainPendingTasks();
      const enables = await run(async () => (await db.listAuditLogs({ limit: 500 }))
        .filter((row) => row.event === 'user.enable' && row.resourceId === String(person._id)));
      expect(enables).toHaveLength(1);
    });

    /** Runs `before` once, as the sign-in is about to note that it saw `person` (after it read the account as active). */
    const beforeTheActivityWrite = (person: IUser, before: () => Promise<unknown>) => {
      const update = db.updateUser.bind(db);
      let ran = false;
      const spy = vi.spyOn(db, 'updateUser').mockImplementation(async (...args: Parameters<typeof update>) => {
        if (!ran && args[0] === String(person._id) && args[1].lastSeenAt) {
          ran = true;
          await before();
        }
        return update(...args);
      });
      return { ran: () => ran, restore: () => spy.mockRestore() };
    };

    it('brings back a person the sweep disables after the sign-in read them, before it noted their visit', async () => {
      const person = await arriveSeenAgo('sweep-first', 120, { name: 'Pat Sweep' });
      const sweep = beforeTheActivityWrite(person, async () => expect((await sweepExternalAccounts(context())).disabled).toBe(1));
      let resolved;
      try {
        resolved = await arrive('sweep-first', { name: 'Pat Sweep' });
      } finally {
        sweep.restore();
      }
      expect(sweep.ran()).toBe(true);
      // the sign-in judged the account again as it now was: disabled by the system, so brought back through the seat check
      expect(String(resolved.user._id)).toBe(String(person._id));
      expect(resolved.user.status).not.toBe('disabled');
      const stored = (await reread(person))!;
      expect(stored.status).not.toBe('disabled');
      expect(Date.now() - stored.lastSeenAt!.getTime()).toBeLessThan(60_000);
    });

    it('still refuses a person an administrator disables after the sign-in read them, before it noted their visit', async () => {
      const person = await arriveSeenAgo('admin-first', 120);
      const disable = beforeTheActivityWrite(person, () => adminDisables(person));
      try {
        await expect(arrive('admin-first')).rejects.toMatchObject({ code: 'disabled' });
      } finally {
        disable.restore();
      }
      expect(disable.ran()).toBe(true);
      expect((await reread(person))!).toMatchObject({ status: 'disabled', disabledBy: ADMIN.userId });
    });
  });

  describe('the removal of a profile', () => {
    it('does not erase the profile of a person who came back after the sweep listed them', async () => {
      const old = await disabledLongAgo('scrub-vs-return', { name: 'Olga Old', email: 'olga@host.example.com' });
      const list = db.iamListUsers.bind(db);
      let returned = false;
      const spy = vi.spyOn(db, 'iamListUsers').mockImplementation(async (query: any) => {
        const page = await list(query);
        if (query.status === 'disabled' && page.items.length > 0 && !returned) {
          returned = true;
          // the person comes back right now, and the token fills their profile in again
          await arrive('scrub-vs-return', { name: 'Olga Fresh', email: 'fresh@host.example.com' });
        }
        return page;
      });
      let result;
      try {
        result = await sweepExternalAccounts(context());
      } finally {
        spy.mockRestore();
      }
      expect(returned).toBe(true);
      expect(result.anonymized).toBe(0);
      const stored = (await reread(old))!;
      expect(stored.status).not.toBe('disabled');
      expect(stored).toMatchObject({ name: 'Olga Fresh', email: 'fresh@host.example.com' });
    });

    it('does not erase the profile of an account an administrator disabled again after the sweep listed it', async () => {
      const old = await disabledLongAgo('scrub-vs-admin', { name: 'Ola Old', email: 'ola@host.example.com' });
      const list = db.iamListUsers.bind(db);
      let disabledAgain = false;
      const spy = vi.spyOn(db, 'iamListUsers').mockImplementation(async (query: any) => {
        const page = await list(query);
        if (query.status === 'disabled' && page.items.length > 0 && !disabledAgain) {
          disabledAgain = true;
          await adminDisables(old, 'abuse');
        }
        return page;
      });
      let result;
      try {
        result = await sweepExternalAccounts(context());
      } finally {
        spy.mockRestore();
      }
      expect(disabledAgain).toBe(true);
      expect(result.anonymized).toBe(0);
      expect(await reread(old)).toMatchObject({ name: 'Ola Old', email: 'ola@host.example.com', status: 'disabled', disabledBy: ADMIN.userId });
    });
  });

  describe('the inactivity disable', () => {
    it('does not land on a person who signed in after the sweep listed them', async () => {
      const person = await arriveSeenAgo('disable-vs-signin', 100, { name: 'Sam Signin' });
      const list = db.iamListUsers.bind(db);
      let signedIn = false;
      const spy = vi.spyOn(db, 'iamListUsers').mockImplementation(async (query: any) => {
        const page = await list(query);
        if (query.status === 'active' && page.items.length > 0 && !signedIn) {
          signedIn = true;
          await arrive('disable-vs-signin', { name: 'Sam Signin' }); // refreshes lastSeenAt: the person is not inactive any more
        }
        return page;
      });
      let result;
      try {
        result = await sweepExternalAccounts(context());
      } finally {
        spy.mockRestore();
      }
      expect(signedIn).toBe(true);
      expect(result.disabled).toBe(0);
      const stored = (await reread(person))!;
      expect(stored.status).not.toBe('disabled');
      expect(Date.now() - stored.lastSeenAt!.getTime()).toBeLessThan(60_000);
    });

    it('does not disable a person who is not inactive by the time it is written, however it was listed', async () => {
      const person = await arriveSeenAgo('disable-fresh', 5);
      const cutoff = new Date(Date.now() - 90 * DAY);
      const result = await setUserStatus({
        tenantDbName, tenantId, actor: { type: 'system', userId: INACTIVITY_DISABLED_BY }, targetUserId: String(person._id),
        status: 'disabled', reason: 'inactive', ifInactiveSince: cutoff,
      });
      expect(result).toMatchObject({ ok: true, changed: false });
      expect((await reread(person))!.status).not.toBe('disabled');
    });
  });

  describe('a sweep that stops at its page cap', () => {
    it('reaches the people who are due even when more recent accounts stand before them', async () => {
      // six people seen recently (made first: at the head of any list in creation order), then five who stopped coming
      for (let i = 1; i <= 6; i += 1) await arriveSeenAgo(`recent-${i}`, 5);
      for (let i = 1; i <= 5; i += 1) await arriveSeenAgo(`due-${i}`, 100);
      const small = { page: 2, maxPages: 2 }; // four accounts a sweep
      expect((await sweepExternalAccounts(context(), Date.now(), small)).disabled).toBe(4);
      expect((await sweepExternalAccounts(context(), Date.now(), small)).disabled).toBe(1);
      expect((await sweepExternalAccounts(context(), Date.now(), small)).disabled).toBe(0);
      const all = await run(() => db.iamListUsers({ tenantId, external: true, limit: 50, offset: 0 }));
      expect(all.items.filter((user) => user.status === 'disabled')).toHaveLength(5);
      expect(all.items.filter((user) => user.status !== 'disabled')).toHaveLength(6);
    });

    it('reaches the profiles that are due even when removed ones and not-yet-due ones stand before them', async () => {
      // four people disabled long ago whose profiles are removed already (made first) ...
      for (let i = 1; i <= 4; i += 1) await disabledLongAgo(`removed-${i}`, { name: `Gone ${i}`, email: `gone${i}@host.example.com` });
      expect((await sweepExternalAccounts(context())).anonymized).toBe(4);
      // ... one disabled only ten days ago, and three more that are due
      await disabledByTheSystem('not-yet', 10, { name: 'Not Yet', email: 'notyet@host.example.com' });
      for (let i = 1; i <= 3; i += 1) await disabledLongAgo(`late-${i}`, { name: `Late ${i}`, email: `late${i}@host.example.com` });
      const small = { page: 2, maxPages: 1 }; // two accounts a sweep
      expect((await sweepExternalAccounts(context(), Date.now(), small)).anonymized).toBe(2);
      expect((await sweepExternalAccounts(context(), Date.now(), small)).anonymized).toBe(1);
      expect((await sweepExternalAccounts(context(), Date.now(), small)).anonymized).toBe(0);
      const all = await run(() => db.iamListUsers({ tenantId, external: true, status: 'disabled', limit: 50, offset: 0 }));
      expect(all.items.filter((user) => user.name === REMOVED_NAME)).toHaveLength(7);
    });
  });
});
