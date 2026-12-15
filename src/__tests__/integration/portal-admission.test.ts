/**
 * The portal ceiling holds when people are admitted at the same moment, on every database provider (SQLite and MongoDB;
 * PostgreSQL when PARITY_POSTGRES_URL is set).
 *
 * A ceiling is only as good as the step that checks it. The check ("count the pool, compare with the ceiling") and the write that
 * takes the seat (an account created, an account enabled again) are ONE admission per workspace, with no other admission of that
 * workspace running at the same time, here or on another node. With one seat free and several people arriving together, exactly
 * one is admitted; the others are refused (`seat_limit`) and nothing of theirs is written. Without a ceiling nobody is refused and
 * no lease is taken.
 *
 *   distinct new people               first sign-ins of different people, at once
 *   returning people                  different people the inactivity sweep disabled, coming back at once
 *   a new person and a returning one  competing for the same seat
 *   an administrator's enable         several disabled people enabled at once
 *   no ceiling                        the soft pool admits everybody, and takes no lease
 *   a held admission                  a caller that cannot get in is told to try again, never let in unchecked
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  /** The plan the portal seat check reads (null: the real resolution, which is off in a test). */
  plan: null as null | { mode: 'on' | 'off'; limits: unknown },
}));
vi.mock('@/lib/limits/tenantLimits', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/limits/tenantLimits')>();
  return { ...actual, resolveTenantPlan: async (tenantId: string) => (hoisted.plan ? { ...hoisted.plan, tenantId } : actual.resolveTenantPlan(tenantId)) };
});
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
import { INACTIVITY_DISABLED_BY } from '@/lib/iam/externalLifecycle';
import { ADMISSION_WITHDRAWN_BY, restoreAdmittedAccount, unchangedSinceRead } from '@/lib/limits/admittedAccounts';
import { getUserAuthState } from '@/lib/services/users/userAuthState';
import { personStateBefore, updatePerson, updatePersonIntoPortalPool } from '@/lib/services/users/peopleService';
import { setPortalAdmissionTimingForTests } from '@/lib/limits/admission';
import { setUserStatus } from '@/lib/services/users/userLifecycle';
import Database from 'better-sqlite3';
import { describeForEachProvider, parityKindOf } from './db-parity.helper';

const ISSUER = 'https://host-app.example.com';
const DAY = 86_400_000;
const ADMIN = { type: 'user' as const, userId: 'an-admin-user-id', email: 'admin@acme.example.com', role: 'admin' };
const PEOPLE = 6;

describeForEachProvider('portal ceiling: people admitted at the same moment', (getDb) => {
  let db: DatabaseProvider;
  let tenantId: string;
  let tenantDbName: string;
  const run = <T,>(fn: () => Promise<T>): Promise<T> => db.runWithTenant!(tenantDbName, fn);

  const plan = (seats: { portal?: number; portalCeiling?: number }, mode: 'on' | 'off' = 'on') => {
    hoisted.plan = { mode, limits: { concurrency: {}, monthly: {}, seats, credits: {} } };
  };
  const arrive = (subject: string) =>
    resolveDelegatedPrincipal({
      tenantDbName, tenantId, issuer: ISSUER, subject, name: `Person ${subject}`,
      mapping: { matchBy: ['externalId'], jit: 'external' },
    });
  const reread = (user: IUser) => run(() => db.findUserById(String(user._id)));
  /** An external account the inactivity sweep disabled (written as the sweep writes it, with no sweep run). Takes no seat. */
  const disabledByTheSystem = async (subject: string) => {
    const { user } = await arrive(subject);
    await run(() => db.updateUser(String(user._id), {
      status: 'disabled', disabledAt: new Date(Date.now() - 120 * DAY), disabledBy: INACTIVITY_DISABLED_BY, disabledReason: 'inactive',
    }));
    resetDelegatedIdentityCachesForTests();
    return (await reread(user))!;
  };
  /** The account (active or not) that holds an identity of the issuer. */
  const byIdentity = (subject: string) => run(async () => (await db.findUsersByExternalIdentity(ISSUER, subject))[0] ?? null);
  const activeExternals = () => run(async () => (await db.listUsers({ includeExternal: true })).filter((u) => u.kind === 'external' && u.status !== 'disabled'));
  const settle = (promises: Array<Promise<unknown>>) => Promise.allSettled(promises);
  const outcomes = (results: PromiseSettledResult<unknown>[]) => ({
    admitted: results.filter((r) => r.status === 'fulfilled'),
    refused: results.filter((r): r is PromiseRejectedResult => r.status === 'rejected'),
  });

  beforeAll(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    const slug = `admit-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    tenantDbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: 'Admission', slug, dbName: tenantDbName, licenseType: 'FREE', ownerId: 'pending' });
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
    hoisted.plan = null;
    setPortalAdmissionTimingForTests();
    await run(async () => {
      for (const user of await db.listUsers({ includeExternal: true })) await db.deleteUser(String(user._id));
    });
  });
  afterEach(async () => {
    hoisted.plan = null;
    setPortalAdmissionTimingForTests();
    await drainPendingTasks();
  });

  it('admits exactly one of several new people arriving together, with one seat free', async () => {
    plan({ portal: 1, portalCeiling: 1 });
    const { admitted, refused } = outcomes(await settle(Array.from({ length: PEOPLE }, (_, n) => arrive(`new-${n}`))));
    expect(admitted).toHaveLength(1);
    expect(refused).toHaveLength(PEOPLE - 1);
    for (const failure of refused) {
      expect(failure.reason).toBeInstanceOf(DelegatedIdentityError);
      expect(failure.reason).toMatchObject({ code: 'seat_limit' });
    }
    expect(await activeExternals()).toHaveLength(1);
  });

  it('counts the people already inside: with two of three seats taken, one of several arrivals gets the last', async () => {
    plan({ portal: 2, portalCeiling: 3 });
    await run(async () => {
      for (const n of [1, 2]) {
        await db.createUser({ tenantId, email: `portal${n}@admit.example.com`, name: `Portal ${n}`, password: 'x', role: 'portal_user', licenseId: 'FREE', features: [] });
      }
    });
    const { admitted, refused } = outcomes(await settle(Array.from({ length: PEOPLE }, (_, n) => arrive(`late-${n}`))));
    expect(admitted).toHaveLength(1);
    expect(refused).toHaveLength(PEOPLE - 1);
    expect(await activeExternals()).toHaveLength(1);
  });

  it('brings back exactly one of several people the sweep disabled, coming back together, with one seat free', async () => {
    const people = [];
    for (let n = 0; n < 4; n += 1) people.push(await disabledByTheSystem(`back-${n}`));
    plan({ portal: 1, portalCeiling: 1 });
    const { admitted, refused } = outcomes(await settle(people.map((_, n) => arrive(`back-${n}`))));
    expect(admitted).toHaveLength(1);
    expect(refused).toHaveLength(3);
    for (const failure of refused) expect(failure.reason).toMatchObject({ code: 'seat_limit' });
    expect(await activeExternals()).toHaveLength(1);
    // the ones that were refused are still disabled by the system, so their next sign-in can try again
    const still = await Promise.all(people.map(reread));
    expect(still.filter((u) => u!.status === 'disabled' && u!.disabledBy === INACTIVITY_DISABLED_BY)).toHaveLength(3);
  });

  it('admits exactly one when a new person and a returning one compete for the last seat', async () => {
    await disabledByTheSystem('returning');
    plan({ portal: 1, portalCeiling: 1 });
    const results = await settle([arrive('returning'), arrive('brand-new'), arrive('brand-new-2'), arrive('returning')]);
    expect(outcomes(results).admitted.length).toBeGreaterThanOrEqual(1);
    expect(await activeExternals()).toHaveLength(1);
  });

  it('enables exactly one of several disabled people an administrator enables together, with one seat free', async () => {
    const people = [];
    for (let n = 0; n < 4; n += 1) {
      const person = await disabledByTheSystem(`admin-${n}`);
      await run(() => db.updateUser(String(person._id), { disabledBy: 'some-admin-id' }));
      people.push(person);
    }
    plan({ portal: 1, portalCeiling: 1 });
    const results = await settle(people.map((person) =>
      setUserStatus({ tenantDbName, tenantId, actor: ADMIN, targetUserId: String(person._id), status: 'active' })));
    const { admitted, refused } = outcomes(results);
    expect(admitted).toHaveLength(1);
    expect(refused).toHaveLength(3);
    for (const failure of refused) expect(failure.reason).toMatchObject({ code: 'seat_limit_reached' });
    expect(await activeExternals()).toHaveLength(1);
  });

  it('refuses nobody and takes no lease when the licence names no ceiling (the soft pool)', async () => {
    plan({ portal: 1 });
    const claim = vi.spyOn(db, 'claimSchedulerLease');
    const { admitted, refused } = outcomes(await settle(Array.from({ length: PEOPLE }, (_, n) => arrive(`soft-${n}`))));
    expect(admitted).toHaveLength(PEOPLE);
    expect(refused).toHaveLength(0);
    expect(claim).not.toHaveBeenCalled();
    claim.mockRestore();
    expect(await activeExternals()).toHaveLength(PEOPLE);
  });

  it('frees the admission after each person, so the next one is not held up', async () => {
    plan({ portal: 3, portalCeiling: 3 });
    for (const subject of ['one', 'two', 'three']) expect((await arrive(subject)).created).toBe(true);
    // the ceiling is reached: refused at once (not after a wait), and the lease is free again for whoever comes next
    await expect(arrive('four')).rejects.toMatchObject({ code: 'seat_limit' });
    expect(await run(() => db.claimSchedulerLease(`portal-admission:${tenantId}`, new Date(), new Date(Date.now() + 1_000)))).toBe(true);
  });

  it('tells a caller that cannot get in to try again, writes nothing, and still lets in a person who is inside already', async () => {
    plan({ portal: 5, portalCeiling: 5 });
    const inside = await arrive('inside');
    resetDelegatedIdentityCachesForTests();
    setPortalAdmissionTimingForTests({ waitMs: 250, pollMinMs: 5, pollMaxMs: 20 });
    // somebody else holds the workspace's admission (and does not let go within the wait)
    const key = `portal-admission:${tenantId}`;
    const until = new Date(Date.now() + 60_000);
    expect(await run(() => db.claimSchedulerLease(key, new Date(), until))).toBe(true);
    await expect(arrive('waiting')).rejects.toMatchObject({ name: 'PlanLimitError', code: 'tenant_concurrency_limited', status: 429 });
    expect(await activeExternals()).toHaveLength(1);
    // somebody who already has an account takes no seat, so they are not held up
    expect((await arrive('inside')).user._id).toEqual(inside.user._id);
    // the holder lets go: the next arrival is admitted
    await run(() => db.releaseSchedulerLease(key, until));
    expect((await arrive('waiting')).created).toBe(true);
  });

  describe('a holder that stalls past its lease and then writes (another admission got in meanwhile)', () => {
    const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    beforeEach(() => {
      // a lease that ends long before the stalled holder writes
      setPortalAdmissionTimingForTests({ leaseMs: 30, waitMs: 5_000, pollMinMs: 5, pollMaxMs: 20 });
    });

    it('a new person who stalls after the seat check is not admitted when somebody else took the last seat meanwhile', async () => {
      plan({ portal: 1, portalCeiling: 1 });
      const original = db.createUser.bind(db);
      const stall = vi.spyOn(db, 'createUser').mockImplementationOnce(async (...args: Parameters<typeof original>) => {
        await sleep(250); // past its lease: the seat check is behind it, the write is ahead
        return original(...args);
      });
      try {
        const stalled = arrive('stalled'); // passes the seat check, stalls before it creates its account
        await sleep(120);
        const fresh = await arrive('fresh'); // takes over the ended lease, takes the last seat
        expect(fresh.created).toBe(true);
        // the stalled one writes now: the pool is over its ceiling, so it takes its write back and is told to try again
        await expect(stalled).rejects.toMatchObject({ name: 'PlanLimitError', code: 'tenant_concurrency_limited', status: 429 });
      } finally {
        stall.mockRestore();
      }
      const active = await activeExternals();
      expect(active).toHaveLength(1);
      expect(active[0].externalIds).toMatchObject({ [ISSUER]: 'fresh' });
      // the stalled person's account is out of the pool, disabled by the admission (never deleted), and comes back through the seat check
      expect(await byIdentity('stalled')).toMatchObject({ status: 'disabled', disabledBy: ADMISSION_WITHDRAWN_BY });
    });

    it('an exception after the account was written (the lookup of the identity holders fails) cannot leave the pool over its ceiling', async () => {
      plan({ portal: 1, portalCeiling: 1 });
      const originalCreate = db.createUser.bind(db);
      const originalFind = db.findUsersByExternalIdentity.bind(db);
      let afterWrite = false;
      const stall = vi.spyOn(db, 'createUser').mockImplementationOnce(async (...args: Parameters<typeof originalCreate>) => {
        await sleep(250); // past its lease: the seat check is behind it, the write is ahead
        const made = await originalCreate(...args);
        afterWrite = true;
        return made;
      });
      const fail = vi.spyOn(db, 'findUsersByExternalIdentity').mockImplementation(async (...args: Parameters<typeof originalFind>) => {
        if (afterWrite && args[1] === 'stalled') {
          afterWrite = false;
          throw new Error('the store dropped the lookup');
        }
        return originalFind(...args);
      });
      try {
        const stalled = arrive('stalled');
        await sleep(120);
        expect((await arrive('fresh')).created).toBe(true); // takes the last seat while the other one is stalled
        // the stalled one writes its account, then its next step throws: the failure is what it is told, and its account is not in the pool
        await expect(stalled).rejects.toThrow('the store dropped the lookup');
      } finally {
        stall.mockRestore();
        fail.mockRestore();
      }
      const active = await activeExternals();
      expect(active).toHaveLength(1);
      expect(active[0].externalIds).toMatchObject({ [ISSUER]: 'fresh' });
      expect(await byIdentity('stalled')).toMatchObject({ status: 'disabled', disabledBy: ADMISSION_WITHDRAWN_BY });
    });

    it('an account another request has been handed meanwhile is never deleted by the admission that made it: it is taken out of the pool, and its person comes back when a seat is free', async () => {
      plan({ portal: 1, portalCeiling: 1 });
      const originalCreate = db.createUser.bind(db);
      const originalFind = db.findUsersByExternalIdentity.bind(db);
      let pauseAfterWrite = false;
      const stall = vi.spyOn(db, 'createUser').mockImplementationOnce(async (...args: Parameters<typeof originalCreate>) => {
        await sleep(250); // past its lease: the seat check is behind it, the write is ahead
        const made = await originalCreate(...args);
        pauseAfterWrite = true;
        return made;
      });
      const pause = vi.spyOn(db, 'findUsersByExternalIdentity').mockImplementation(async (...args: Parameters<typeof originalFind>) => {
        if (pauseAfterWrite && args[1] === 'stalled') {
          pauseAfterWrite = false;
          await sleep(500); // the account is written and visible; the admission has not settled yet
        }
        return originalFind(...args);
      });
      let handed: IUser | undefined;
      try {
        const stalled = arrive('stalled');
        await sleep(120);
        expect((await arrive('fresh')).created).toBe(true); // takes the last seat while the other one is stalled
        await sleep(300); // the stalled one has written its account by now and is paused before it settles
        resetDelegatedIdentityCachesForTests(); // (another replica: no shared in-flight resolution)
        // a request of the same person, which does not go through the admission, resolves the account that was just written
        const second = await arrive('stalled');
        expect(second.created).toBe(false);
        handed = second.user;
        // the admission that wrote it finds the pool over its ceiling: it is told to try again
        await expect(stalled).rejects.toMatchObject({ name: 'PlanLimitError', code: 'tenant_concurrency_limited' });
      } finally {
        stall.mockRestore();
        pause.mockRestore();
      }
      // the account the second request was handed still exists (it is not deleted), out of the pool
      const still = (await reread(handed!))!;
      expect(still).toBeTruthy();
      expect(still).toMatchObject({ status: 'disabled', disabledBy: ADMISSION_WITHDRAWN_BY });
      expect(await activeExternals()).toHaveLength(1);
      // a seat is free again: the person's next request brings the very same account back
      plan({ portal: 2, portalCeiling: 2 });
      resetDelegatedIdentityCachesForTests();
      const back = await arrive('stalled');
      expect(String(back.user._id)).toBe(String(handed!._id));
      expect(await activeExternals()).toHaveLength(2);
    });

    it('with no ceiling the same exception takes nothing back: the soft pool refuses nobody', async () => {
      plan({ portal: 1 });
      const originalFind = db.findUsersByExternalIdentity.bind(db);
      let calls = 0;
      const fail = vi.spyOn(db, 'findUsersByExternalIdentity').mockImplementation(async (...args: Parameters<typeof originalFind>) => {
        calls += 1;
        if (calls === 2) throw new Error('the store dropped the lookup'); // (the first is the lookup before the account is written)
        return originalFind(...args);
      });
      try {
        await expect(arrive('soft-a')).rejects.toThrow('the store dropped the lookup');
      } finally {
        fail.mockRestore();
      }
      expect((await arrive('soft-b')).created).toBe(true);
      expect(await activeExternals()).toHaveLength(2);
    });

    it('a returning person who stalls after the seat check stays disabled, as it was, when somebody else took the last seat meanwhile', async () => {
      const returning = await disabledByTheSystem('returning');
      plan({ portal: 1, portalCeiling: 1 });
      const original = db.updateUser.bind(db);
      const stall = vi.spyOn(db, 'updateUser').mockImplementationOnce(async (...args: Parameters<typeof original>) => {
        await sleep(250);
        return original(...args);
      });
      try {
        const stalled = arrive('returning'); // the seat check passes; the write that enables the account is delayed
        await sleep(120);
        expect((await arrive('fresh')).created).toBe(true);
        await expect(stalled).rejects.toMatchObject({ name: 'PlanLimitError', code: 'tenant_concurrency_limited' });
      } finally {
        stall.mockRestore();
      }
      expect(await activeExternals()).toHaveLength(1);
      // the returning person is back exactly where they were: disabled by the system, at the same moment
      const again = (await reread(returning))!;
      expect(again).toMatchObject({ status: 'disabled', disabledBy: INACTIVITY_DISABLED_BY });
      expect(new Date(again.disabledAt!).getTime()).toBe(new Date(returning.disabledAt!).getTime());
    });

    it('a revival that is taken back leaves no stale "active" behind: a request that saw it active sees the disable at once', async () => {
      const returning = await disabledByTheSystem('returning');
      plan({ portal: 1, portalCeiling: 1 });
      // (gates, not timing: the stalled write waits until the test lets it go on)
      const signal = () => { let open!: () => void; const opened = new Promise<void>((resolve) => { open = resolve; }); return { open, opened }; };
      const entered = signal();
      const write = signal();
      const written = signal();
      const settleNow = signal();
      const original = db.updateUser.bind(db);
      const stall = vi.spyOn(db, 'updateUser').mockImplementationOnce(async (...args: Parameters<typeof original>) => {
        entered.open(); // the seat check is behind it; its lease runs out while it waits
        await write.opened;
        const result = await original(...args);
        written.open(); // the account is active and visible; the admission has not settled yet
        await settleNow.opened;
        return result;
      });
      try {
        const stalled = arrive('returning');
        await entered.opened;
        expect((await arrive('fresh')).created).toBe(true); // takes the last seat
        write.open();
        await written.opened;
        // a request checks the account's state while it is active (and the answer is cached)
        expect(await getUserAuthState(tenantDbName, tenantId, String(returning._id))).toBe('active');
        settleNow.open();
        await expect(stalled).rejects.toMatchObject({ name: 'PlanLimitError', code: 'tenant_concurrency_limited' });
      } finally {
        stall.mockRestore();
      }
      expect(await reread(returning)).toMatchObject({ status: 'disabled', disabledBy: INACTIVITY_DISABLED_BY });
      // the revival was taken back: the very next check sees the disable, not the cached "active"
      expect(await getUserAuthState(tenantDbName, tenantId, String(returning._id))).toBe('disabled');
    });

    it('keeps both when the pool still fits them (the stall alone is no reason to refuse anybody)', async () => {
      plan({ portal: 2, portalCeiling: 2 });
      const original = db.createUser.bind(db);
      const stall = vi.spyOn(db, 'createUser').mockImplementationOnce(async (...args: Parameters<typeof original>) => {
        await sleep(250);
        return original(...args);
      });
      try {
        const stalled = arrive('stalled');
        await sleep(120);
        expect((await arrive('fresh')).created).toBe(true);
        expect((await stalled).created).toBe(true);
      } finally {
        stall.mockRestore();
      }
      expect(await activeExternals()).toHaveLength(2);
    });
  });

  describe('a role an admission gives', () => {
    const CONTEXT = () => ({ tenantDbName, tenantId, actor: { type: 'user' as const, userId: ADMIN.userId, email: ADMIN.email, role: ADMIN.role } });
    const administrator = async (name: string) => (await run(() => db.createUser({
      tenantId, email: `${name}@acme.example.com`, name, password: '$2b$10$x', role: 'admin', licenseId: 'FREE', features: [],
    })))!;
    const later = () => new Promise<void>((resolve) => setTimeout(resolve, 5)); // (two writes never share a revision)
    /** Service permissions of a console member's own (a move to the portal clears them). */
    const PERMISSIONS = { agents: 'admin', models: 'read' } as const;
    const member = async (name: string) => (await run(() => db.createUser({
      tenantId, email: `${name}@acme.example.com`, name, password: '$2b$10$x', role: 'user', licenseId: 'FREE', features: [],
      servicePermissions: { ...PERMISSIONS },
    })))!;
    const TO_PORTAL = { role: 'portal_user' as const };

    it('is written only while the account is still as it was read (a demotion, or a permission change, made before the write stays)', async () => {
      const read = await administrator('dana');
      await later();
      await run(() => db.updateUser(String(read._id), { role: 'user' })); // demoted after the admission read the account
      expect(await updatePerson(CONTEXT(), read, TO_PORTAL, unchangedSinceRead(read))).toBeNull();
      expect(await reread(read)).toMatchObject({ role: 'user' });

      // the same role, but its permissions were changed after it was read: not written either (a take-back could not give them back)
      const seen = await member('erin');
      await later();
      await run(() => db.updateUser(String(seen._id), { servicePermissions: { agents: 'read' } }));
      expect(await updatePerson(CONTEXT(), seen, TO_PORTAL, unchangedSinceRead(seen))).toBeNull();
      expect(await reread(seen)).toMatchObject({ role: 'user', servicePermissions: { agents: 'read' } });
    });

    it('is taken back only while the account is exactly as that write left it: any later write keeps it as it is', async () => {
      // nobody wrote since: the role it had comes back
      const one = await administrator('one');
      const given = (await updatePerson(CONTEXT(), one, TO_PORTAL, unchangedSinceRead(one)))!;
      await run(() => restoreAdmittedAccount(db, tenantDbName, given, personStateBefore(one, TO_PORTAL)));
      expect(await reread(one)).toMatchObject({ role: 'admin' });

      // an administrator demoted the account after the write: that decision stays
      const two = await administrator('two');
      const givenTwo = (await updatePerson(CONTEXT(), two, TO_PORTAL, unchangedSinceRead(two)))!;
      await later();
      await run(() => db.updateUser(String(two._id), { role: 'user' }));
      await run(() => restoreAdmittedAccount(db, tenantDbName, givenTwo, personStateBefore(two, TO_PORTAL)));
      expect(await reread(two)).toMatchObject({ role: 'user' });

      // ... even when the administrator's decision ends on the very role the admission gave (no ABA)
      const three = await administrator('three');
      const givenThree = (await updatePerson(CONTEXT(), three, TO_PORTAL, unchangedSinceRead(three)))!;
      await later();
      await run(() => db.updateUser(String(three._id), { role: 'user' }));
      await later();
      await run(() => db.updateUser(String(three._id), { role: 'portal_user' }));
      await run(() => restoreAdmittedAccount(db, tenantDbName, givenThree, personStateBefore(three, TO_PORTAL)));
      expect(await reread(three)).toMatchObject({ role: 'portal_user' });

      // ... or when the permissions were given again after the write: the account keeps them, with the role it has now
      const four = await member('four');
      const givenFour = (await updatePerson(CONTEXT(), four, TO_PORTAL, unchangedSinceRead(four)))!;
      expect(givenFour.servicePermissions ?? {}).toEqual({});
      await later();
      await run(() => db.updateUser(String(four._id), { servicePermissions: { prompts: 'write' } }));
      await run(() => restoreAdmittedAccount(db, tenantDbName, givenFour, personStateBefore(four, TO_PORTAL)));
      expect(await reread(four)).toMatchObject({ role: 'portal_user', servicePermissions: { prompts: 'write' } });
    });

    /** Runs `write` with the clock standing at `at` (the database's clock is the application's: every write is timed here). */
    const atTheSameMoment = async <T,>(at: Date | undefined, write: () => Promise<T>): Promise<T> => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(at!) });
      try {
        return await write();
      } finally {
        vi.useRealTimers();
      }
    };
    const revisionOf = (user: IUser | null) => new Date(user!.updatedAt!).getTime();

    it('every write of an account moves its revision strictly forward, even within one millisecond', async () => {
      const account = await member('gina');
      const id = String(account._id);
      const revisions = await atTheSameMoment(account.updatedAt, async () => {
        const first = await run(() => db.updateUser(id, { name: 'Gina One' }));
        const second = await run(() => db.updateUser(id, { name: 'Gina Two' }, { role: 'user' }));
        expect(await run(() => db.linkUserExternalIdentity(id, ISSUER, 'gina'))).toBe('linked');
        const third = await reread(account);
        return [revisionOf(account), revisionOf(first), revisionOf(second), revisionOf(third)];
      });
      for (let n = 1; n < revisions.length; n += 1) expect(revisions[n]).toBeGreaterThan(revisions[n - 1]);
    });

    it('a write made in the very millisecond of another is still a change: a role write over it is refused, and a take-back keeps it', async () => {
      // an administrator restricts the permissions in the millisecond the account was read: the role write is not made
      const read = await member('hana');
      await atTheSameMoment(read.updatedAt, () => run(() => db.updateUser(String(read._id), { servicePermissions: { agents: 'none' } })));
      expect(await updatePerson(CONTEXT(), read, TO_PORTAL, unchangedSinceRead(read))).toBeNull();
      expect(await reread(read)).toMatchObject({ role: 'user', servicePermissions: { agents: 'none' } });

      // an administrator renames the account in the millisecond the admission wrote it: the take-back leaves it as it is
      const renamed = await member('ivo');
      const given = (await updatePerson(CONTEXT(), renamed, TO_PORTAL, unchangedSinceRead(renamed)))!;
      await atTheSameMoment(given.updatedAt, () => run(() => db.updateUser(String(renamed._id), { name: 'Ivo Renamed' })));
      await run(() => restoreAdmittedAccount(db, tenantDbName, given, personStateBefore(renamed, TO_PORTAL)));
      expect(await reread(renamed)).toMatchObject({ role: 'portal_user', name: 'Ivo Renamed' });
    });

    it('on SQLite, returns the account as its own write left it: another connection that commits right after it is not taken for it', async () => {
      if (parityKindOf(db) !== 'sqlite') return;
      const read = await member('kai');
      const id = String(read._id);
      await run(async () => {
        type Transaction = ((...args: unknown[]) => unknown) & { immediate(...args: unknown[]): unknown };
        const handle = (db as unknown as { getTenantDb(): { name: string; transaction(fn: (...args: unknown[]) => unknown): Transaction } }).getTenantDb();
        // an independent connection to the same file (another process looks exactly like this to the provider)
        const other = new Database(handle.name, { timeout: 1_000 });
        const transaction = handle.transaction.bind(handle);
        let competed = false;
        // the moment the role write commits, an administrator on the other connection restricts the account (a newer revision)
        const spy = vi.spyOn(handle, 'transaction').mockImplementation((fn: (...args: unknown[]) => unknown) => {
          const inner = transaction(fn);
          const commitThenCompete = (result: unknown) => {
            if (!competed) {
              competed = true;
              other.prepare('UPDATE users SET servicePermissions = ?, updatedAt = ? WHERE id = ?')
                .run(JSON.stringify({ agents: 'none' }), new Date(Date.now() + 60_000).toISOString(), id);
            }
            return result;
          };
          return Object.assign((...args: unknown[]) => commitThenCompete(inner(...args)), {
            immediate: (...args: unknown[]) => commitThenCompete(inner.immediate(...args)),
          }) as Transaction;
        });
        let given: IUser;
        try {
          given = (await updatePerson(CONTEXT(), read, TO_PORTAL, unchangedSinceRead(read)))!;
        } finally {
          spy.mockRestore();
          other.close();
        }
        expect(competed).toBe(true);
        // what the admission got back is its own write, not the administrator's
        expect(given).toMatchObject({ role: 'portal_user' });
        expect(given.servicePermissions ?? {}).toEqual({});
        // so its take-back names its own revision, and leaves the administrator's newer restriction as it is
        await restoreAdmittedAccount(db, tenantDbName, given, personStateBefore(read, TO_PORTAL));
      });
      expect(await reread(read)).toMatchObject({ role: 'portal_user', servicePermissions: { agents: 'none' } });
    });

    it('a restriction made while a role admission waits, in the millisecond the account was read, is never undone', async () => {
      setPortalAdmissionTimingForTests({ leaseMs: 30, waitMs: 5_000, pollMinMs: 5, pollMaxMs: 20 }); // (a lease that ends while it waits)
      plan({ portal: 1, portalCeiling: 1 });
      const read = await member('jo');
      const signal = () => { let open!: () => void; const opened = new Promise<void>((resolve) => { open = resolve; }); return { open, opened }; };
      const entered = signal();
      const write = signal();
      const original = db.updateUser.bind(db);
      const stall = vi.spyOn(db, 'updateUser').mockImplementationOnce(async (...args: Parameters<typeof original>) => {
        entered.open(); // the seat check is behind it; the account is written below while it waits
        await write.opened;
        return original(...args);
      });
      try {
        const moving = run(() => updatePersonIntoPortalPool(CONTEXT(), read, TO_PORTAL, { type: 'user', id: ADMIN.userId }));
        await entered.opened;
        await atTheSameMoment(read.updatedAt, () => run(() => original(String(read._id), { servicePermissions: { agents: 'none' } })));
        expect((await arrive('fresh')).created).toBe(true); // takes the last seat while the role change waits
        write.open();
        // not written: the account changed since it was read (the route answers `user_changed`); nothing to take back
        expect(await moving).toBeNull();
      } finally {
        stall.mockRestore();
      }
      expect(await reread(read)).toMatchObject({ role: 'user', servicePermissions: { agents: 'none' } });
      expect(await activeExternals()).toHaveLength(1);
    });

    it('a rejected role admission gives back everything its write replaced: the role, the service permissions it cleared, a name and an email changed with it', async () => {
      setPortalAdmissionTimingForTests({ leaseMs: 30, waitMs: 5_000, pollMinMs: 5, pollMaxMs: 20 }); // (a lease that ends while it waits)
      plan({ portal: 1, portalCeiling: 1 });
      const read = await member('frank');
      expect(read.servicePermissions).toEqual(PERMISSIONS);
      // (gates, not timing: the stalled write waits until the test lets it go on)
      const signal = () => { let open!: () => void; const opened = new Promise<void>((resolve) => { open = resolve; }); return { open, opened }; };
      const entered = signal();
      const write = signal();
      const original = db.updateUser.bind(db);
      const stall = vi.spyOn(db, 'updateUser').mockImplementationOnce(async (...args: Parameters<typeof original>) => {
        entered.open(); // the seat check is behind it; its lease runs out while it waits
        await write.opened;
        return original(...args);
      });
      try {
        // (inside the workspace's scope, as the route runs it)
        const moving = run(() => updatePersonIntoPortalPool(
          CONTEXT(), read, { ...TO_PORTAL, name: 'Frank Portal', email: 'frank.portal@acme.example.com' }, { type: 'user', id: ADMIN.userId },
        ));
        await entered.opened;
        expect((await arrive('fresh')).created).toBe(true); // takes the last seat while the role change waits
        write.open();
        await expect(moving).rejects.toMatchObject({ name: 'PlanLimitError', code: 'tenant_concurrency_limited' });
      } finally {
        stall.mockRestore();
      }
      // the account is as it was before the change: the console role, its own permissions, its name and its email
      const after = (await reread(read))!;
      expect(after).toMatchObject({ role: 'user', name: 'frank', email: 'frank@acme.example.com' });
      expect(after.servicePermissions).toEqual(PERMISSIONS);
      expect(await activeExternals()).toHaveLength(1);
    });
  });

  it('takes the admission over from a holder that died (its lease ended)', async () => {
    plan({ portal: 5, portalCeiling: 5 });
    const key = `portal-admission:${tenantId}`;
    expect(await run(() => db.claimSchedulerLease(key, new Date(Date.now() - 60_000), new Date(Date.now() - 30_000)))).toBe(true);
    expect((await arrive('after-a-crash')).created).toBe(true);
  });
});
