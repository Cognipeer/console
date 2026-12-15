/**
 * External accounts over time, on every database provider (SQLite and MongoDB; PostgreSQL when PARITY_POSTGRES_URL is set):
 *
 *   lastSeenAt   written at creation, refreshed by a sign-in at most hourly, read back identically by every provider
 *   sweep        an external account unseen for 90 days is disabled BY THE SYSTEM; members and portal users are never touched
 *   way back     the person who comes back after that is let in again (through the portal seat check); an account an
 *                administrator disabled stays refused
 *   removal      a year after it was disabled, name and address are replaced; the identity link and the account stay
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
import { INACTIVITY_DISABLED_BY, REMOVED_NAME, sweepExternalAccounts } from '@/lib/iam/externalLifecycle';
import { countPortalSeatSplit } from '@/lib/limits/seats';
import { describeForEachProvider } from './db-parity.helper';

const ISSUER = 'https://host-app.example.com';
const DAY = 86_400_000;

describeForEachProvider('external account lifecycle', (getDb) => {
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

  beforeAll(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    const slug = `extlife-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    tenantDbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: 'Lifecycle', slug, dbName: tenantDbName, licenseType: 'FREE', ownerId: 'pending' });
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

  it('writes lastSeenAt at creation and reads it back the same on every provider', async () => {
    const before = Date.now();
    const { user } = await arrive('seen-1');
    const stored = (await reread(user))!;
    expect(stored.lastSeenAt).toBeInstanceOf(Date);
    expect(stored.lastSeenAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(stored.lastSeenAt!.getTime()).toBeLessThanOrEqual(Date.now() + 1000);

    const earlier = new Date(Date.now() - 30 * DAY);
    await run(() => db.updateUser(String(user._id), { lastSeenAt: earlier }));
    expect((await reread(user))!.lastSeenAt!.getTime()).toBe(earlier.getTime());
    // listed the same way (the sweep reads accounts through the list)
    const listed = await run(() => db.iamListUsers({ tenantId, external: true, status: 'active', limit: 10, offset: 0 }));
    expect(listed.items.map((u) => u.lastSeenAt?.getTime())).toEqual([earlier.getTime()]);
  });

  it('refreshes lastSeenAt on a sign-in only when it is more than an hour old', async () => {
    const fresh = await arriveSeenAgo('seen-2', 0);
    const freshAt = fresh.lastSeenAt!.getTime();
    await arrive('seen-2');
    expect((await reread(fresh))!.lastSeenAt!.getTime()).toBe(freshAt);

    const stale = await arriveSeenAgo('seen-3', 5);
    await arrive('seen-3');
    expect(Date.now() - (await reread(stale))!.lastSeenAt!.getTime()).toBeLessThan(60_000);
  });

  it('disables the people who stopped coming, as the system, and nobody else', async () => {
    const gone = await arriveSeenAgo('gone', 91);
    const active = await arriveSeenAgo('active', 10);
    const member = await run(() => db.createUser({ tenantId, email: 'member@host.example.com', name: 'Member', password: 'x', role: 'user', licenseId: 'FREE', features: [] }));
    const portalUser = await run(() => db.createUser({ tenantId, email: 'portal@host.example.com', name: 'Portal', password: 'x', role: 'portal_user', licenseId: 'FREE', features: [] }));

    const result = await sweepExternalAccounts(context());
    // (only the accounts that are DUE are listed: the one seen ten days ago is not looked at)
    expect(result).toMatchObject({ checked: 1, disabled: 1 });
    expect(await reread(gone)).toMatchObject({ status: 'disabled', disabledBy: INACTIVITY_DISABLED_BY, disabledReason: 'inactive' });
    expect((await reread(gone))!.disabledAt).toBeInstanceOf(Date);
    // (an account that was never disabled has no status or 'active': both are in use)
    for (const account of [active, member, portalUser]) expect((await reread(account))!.status).not.toBe('disabled');
    // a disabled account is no longer a seat
    expect(await run(() => countPortalSeatSplit(tenantId))).toEqual({ members: 1, externals: 1 });
    await drainPendingTasks();
    const audit = await run(async () => (await db.listAuditLogs({ limit: 100 })).filter((row) => row.event === 'user.disable'));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: 'system', actorUserId: INACTIVITY_DISABLED_BY, resourceId: String(gone._id) });
  });

  it('lets the person in again when they come back, with the same account and a fresh lastSeenAt', async () => {
    const gone = await arriveSeenAgo('returning', 120, { name: 'Rita Return' });
    await sweepExternalAccounts(context());
    expect((await reread(gone))!.status).toBe('disabled');

    const back = await arrive('returning', { name: 'Rita Return' });
    expect(back.created).toBe(false);
    expect(String(back.user._id)).toBe(String(gone._id));
    const stored = (await reread(gone))!;
    expect(stored.status).not.toBe('disabled');
    expect(stored.disabledBy ?? null).toBeNull();
    expect(Date.now() - stored.lastSeenAt!.getTime()).toBeLessThan(60_000);
    expect(await run(() => countPortalSeatSplit(tenantId))).toEqual({ members: 0, externals: 1 });
  });

  it('keeps an account an administrator disabled refused, and the sweep does not change who disabled it', async () => {
    const person = await arriveSeenAgo('blocked', 5);
    await run(() => db.updateUser(String(person._id), { status: 'disabled', disabledAt: new Date(), disabledBy: 'an-admin-user-id', disabledReason: 'abuse' }));
    resetDelegatedIdentityCachesForTests();
    const error = await arrive('blocked').then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(DelegatedIdentityError);
    expect((error as DelegatedIdentityError).code).toBe('disabled');
    await sweepExternalAccounts(context());
    expect(await reread(person)).toMatchObject({ status: 'disabled', disabledBy: 'an-admin-user-id' });
  });

  it('removes name and address a year after the account was disabled, and keeps the identity link and the account', async () => {
    const old = await arriveSeenAgo('old-timer', 500, { name: 'Olga Oldtimer', email: 'olga@host.example.com' });
    await sweepExternalAccounts(context()); // disabled now, by the system
    // ... a year and a month ago
    await run(() => db.updateUser(String(old._id), { disabledAt: new Date(Date.now() - 400 * DAY) }));
    const recent = await arriveSeenAgo('recent', 200, { name: 'Rex Recent', email: 'rex@host.example.com' });
    await sweepExternalAccounts(context()); // 'recent' is disabled today: its profile stays

    const result = await sweepExternalAccounts(context());
    expect(result.anonymized).toBe(0); // (the sweep before this one did it)
    const removed = (await reread(old))!;
    expect(removed).toMatchObject({ name: REMOVED_NAME, kind: 'external', status: 'disabled' });
    expect(removed.email ?? '').toBe('');
    expect(removed.externalIds).toEqual({ [ISSUER]: 'old-timer' });
    expect(await reread(recent)).toMatchObject({ name: 'Rex Recent', email: 'rex@host.example.com' });
    // the link survives: the same person arriving again finds the same account, and the token fills the profile in again
    const found = await run(() => db.findUsersByExternalIdentity(ISSUER, 'old-timer'));
    expect(found.map((u) => String(u._id))).toEqual([String(old._id)]);
    const again = await arrive('old-timer', { name: 'Olga Oldtimer', email: 'olga@host.example.com' });
    expect(String(again.user._id)).toBe(String(old._id));
    const returned = (await reread(old))!;
    expect(returned.status).not.toBe('disabled');
    expect(returned).toMatchObject({ name: 'Olga Oldtimer', email: 'olga@host.example.com' });
  });
});
