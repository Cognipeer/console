/**
 * The lifecycle of external accounts, on a fake workspace: what counts as inactive, what is due for profile removal, the
 * sweep (it must not skip accounts while it disables them), and the way back for a person the sweep disabled.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  users: [] as any[],
  updates: [] as Array<{ id: string; patch: any; guard: any }>,
  statusCalls: [] as any[],
  seats: { refuse: false },
  /** Runs once after the next list is read and before anything is written: another writer getting in between. */
  afterList: null as null | (() => void),
}));

// (a fake workspace: the list honours the "due" filters the sweep asks for, a guarded write is refused when the account no longer
// matches its guard - the same rule the providers apply)
vi.mock('@/lib/database', async () => {
  const { lastSeenTimeOf, userMatchesGuard, REMOVED_PERSON_NAME } = await import('@/lib/database/provider/userGuard');
  return {
    runWithTenantScope: async (_name: string, fn: (db: unknown) => unknown) =>
      fn({
        iamListUsers: async (filter: any) => {
          const rows = h.users
            .filter((u) => u.kind === 'external' === Boolean(filter.external) && (u.status === 'disabled') === (filter.status === 'disabled'))
            .filter((u) => !filter.lastSeenBefore || lastSeenTimeOf(u) < filter.lastSeenBefore.getTime())
            .filter((u) => !filter.disabledBefore || (u.disabledAt && new Date(u.disabledAt).getTime() < filter.disabledBefore.getTime()))
            .filter((u) => filter.profileRemoved === undefined || (!u.email && u.name === REMOVED_PERSON_NAME) === filter.profileRemoved)
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
          const items = rows.slice(filter.offset, filter.offset + filter.limit);
          const page = { items: items.map((u) => ({ ...u })), hasMore: filter.offset + filter.limit < rows.length };
          const hook = h.afterList;
          h.afterList = null;
          hook?.();
          return page;
        },
        updateUser: async (id: string, patch: any, guard?: any) => {
          const user = h.users.find((u) => String(u._id) === id);
          if (!user || (guard && !userMatchesGuard(user, guard))) return null;
          h.updates.push({ id, patch, guard });
          Object.assign(user, patch);
          return user;
        },
      }),
  };
});
vi.mock('@/lib/limits/seats', async () => {
  const { PlanLimitError } = await import('@/lib/limits/errors');
  return {
    assertSeats: vi.fn(async () => {
      if (h.seats.refuse) throw new PlanLimitError({ code: 'seat_limit_reached', message: 'All 3 portal seats are in use.', kind: 'seats', dimension: 'portal', limit: 3, used: 3 });
    }),
  };
});
vi.mock('@/lib/services/users/userLifecycle', async () => {
  const { lastSeenTimeOf } = await import('@/lib/database/provider/userGuard');
  return {
    // (what the real one decides, in short: nothing is written for a state the account is in, or for a condition it no longer meets)
    setUserStatus: vi.fn(async (input: any) => {
      h.statusCalls.push(input);
      const user = h.users.find((u) => String(u._id) === input.targetUserId);
      if (input.status === 'disabled') {
        if (input.ifInactiveSince && !(user.kind === 'external' && lastSeenTimeOf(user) < input.ifInactiveSince.getTime())) return { ok: true, user, changed: false };
        if (user.status === 'disabled') return { ok: true, user, changed: false };
        Object.assign(user, { status: 'disabled', disabledAt: new Date(), disabledBy: input.actor.userId });
        return { ok: true, user, changed: true };
      }
      if (user.status !== 'disabled') return { ok: true, user, changed: false };
      if (input.ifDisabled && (user.disabledBy ?? null) !== input.ifDisabled.by) return { ok: true, user, changed: false };
      // (the portal seat check is made here, with the write: a refusal changes nothing)
      const { assertSeats: checkSeats } = await import('@/lib/limits/seats');
      await checkSeats({ tenantId: input.tenantId, kind: 'portal' });
      Object.assign(user, { status: 'active', disabledAt: null, disabledBy: null });
      return { ok: true, user, changed: true };
    }),
  };
});

import { assertSeats } from '@/lib/limits/seats';
import {
  EXTERNAL_INACTIVITY_DAYS,
  EXTERNAL_PII_DAYS,
  ExternalSeatRefusal,
  INACTIVITY_DISABLED_BY,
  REMOVED_NAME,
  isDueForPiiRemoval,
  isInactiveExternal,
  lastSeenOf,
  reviveInactiveExternal,
  sweepExternalAccounts,
  wasDisabledBySystem,
  wasDisabledForInactivity,
} from '@/lib/iam/externalLifecycle';
import { ADMISSION_WITHDRAWN_BY } from '@/lib/limits/admittedAccounts';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0);
const ago = (days: number) => new Date(NOW - days * DAY);

let sequence = 0;
function external(patch: Record<string, unknown> = {}) {
  sequence += 1;
  return {
    _id: `u${sequence}`,
    kind: 'external',
    status: 'active',
    name: `Person ${sequence}`,
    email: `p${sequence}@host.example.com`,
    createdAt: new Date(NOW - 1000 * 1000 + sequence),
    ...patch,
  } as any;
}

beforeEach(() => {
  h.users.length = 0;
  h.updates.length = 0;
  h.statusCalls.length = 0;
  h.seats.refuse = false;
  sequence = 0;
  vi.mocked(assertSeats).mockClear();
});

describe('the rules', () => {
  it('reads the inactivity window from the last sign-in, else from creation', () => {
    expect(EXTERNAL_INACTIVITY_DAYS).toBe(90);
    expect(EXTERNAL_PII_DAYS).toBe(365);
    expect(lastSeenOf({ lastSeenAt: ago(5), createdAt: ago(400) })).toBe(ago(5).getTime());
    expect(lastSeenOf({ createdAt: ago(40) })).toBe(ago(40).getTime());
    // (a document read back from a store can hold the date as a string)
    expect(lastSeenOf({ createdAt: ago(3).toISOString() as unknown as Date })).toBe(ago(3).getTime());
    expect(lastSeenOf({ createdAt: 'nonsense' as unknown as Date })).toBe(0);
  });

  it('is inactive from the 90th day on, only for an active external account', () => {
    expect(isInactiveExternal(external({ lastSeenAt: ago(89) }), NOW)).toBe(false);
    expect(isInactiveExternal(external({ lastSeenAt: ago(90) }), NOW)).toBe(true);
    expect(isInactiveExternal(external({ lastSeenAt: ago(400) }), NOW)).toBe(true);
    // never seen, created long ago: counts from creation
    expect(isInactiveExternal(external({ createdAt: ago(120) }), NOW)).toBe(true);
    expect(isInactiveExternal(external({ createdAt: ago(10) }), NOW)).toBe(false);
    // disabled already, a member, a portal user: never touched
    expect(isInactiveExternal(external({ status: 'disabled', lastSeenAt: ago(400) }), NOW)).toBe(false);
    expect(isInactiveExternal(external({ kind: undefined, lastSeenAt: ago(400) }), NOW)).toBe(false);
  });

  it('is due for profile removal a year after it was disabled, once', () => {
    const disabled = (days: number, patch: Record<string, unknown> = {}) => external({ status: 'disabled', disabledAt: ago(days), ...patch });
    expect(isDueForPiiRemoval(disabled(364), NOW)).toBe(false);
    expect(isDueForPiiRemoval(disabled(365), NOW)).toBe(true);
    expect(isDueForPiiRemoval(disabled(365, { name: REMOVED_NAME, email: '' }), NOW)).toBe(false);
    // an address already gone but a name still there is not "done"
    expect(isDueForPiiRemoval(disabled(365, { email: '' }), NOW)).toBe(true);
    expect(isDueForPiiRemoval(disabled(900, { kind: undefined }), NOW)).toBe(false);
    expect(isDueForPiiRemoval(external({ lastSeenAt: ago(900) }), NOW)).toBe(false);
    expect(isDueForPiiRemoval(external({ status: 'disabled' }), NOW)).toBe(false); // no disabledAt: unknown, kept
  });

  it('knows only the system\'s own disabling', () => {
    expect(wasDisabledForInactivity(external({ status: 'disabled', disabledBy: INACTIVITY_DISABLED_BY }))).toBe(true);
    expect(wasDisabledForInactivity(external({ status: 'disabled', disabledBy: 'some-admin-id' }))).toBe(false);
    expect(wasDisabledForInactivity(external({ status: 'disabled' }))).toBe(false);
    expect(wasDisabledForInactivity(external({ status: 'active', disabledBy: INACTIVITY_DISABLED_BY }))).toBe(false);
    expect(wasDisabledForInactivity(external({ kind: undefined, status: 'disabled', disabledBy: INACTIVITY_DISABLED_BY }))).toBe(false);
  });

  it('knows the two disables a sign-in may undo: the inactivity sweep\'s and a portal admission\'s', () => {
    expect(wasDisabledBySystem(external({ status: 'disabled', disabledBy: INACTIVITY_DISABLED_BY }))).toBe(true);
    expect(wasDisabledBySystem(external({ status: 'disabled', disabledBy: ADMISSION_WITHDRAWN_BY }))).toBe(true);
    expect(wasDisabledBySystem(external({ status: 'disabled', disabledBy: 'some-admin-id' }))).toBe(false);
    expect(wasDisabledBySystem(external({ status: 'disabled', disabledBy: 'system:something-else' }))).toBe(false);
    expect(wasDisabledBySystem(external({ status: 'active', disabledBy: ADMISSION_WITHDRAWN_BY }))).toBe(false);
    expect(wasDisabledBySystem(external({ kind: undefined, status: 'disabled', disabledBy: ADMISSION_WITHDRAWN_BY }))).toBe(false);
  });
});

describe('sweepExternalAccounts', () => {
  const context = { tenantDbName: 'tenant_x', tenantId: 't1' };

  it('disables the inactive, keeps the active, and writes the system as the actor', async () => {
    h.users.push(external({ lastSeenAt: ago(100) }), external({ lastSeenAt: ago(2) }), external({ createdAt: ago(200) }));
    const result = await sweepExternalAccounts(context, NOW);
    // (only the accounts that are due are listed: the one seen two days ago is not even looked at)
    expect(result).toEqual({ checked: 2, disabled: 2, anonymized: 0 });
    expect(h.users.map((u) => u.status)).toEqual(['disabled', 'active', 'disabled']);
    expect(h.statusCalls).toHaveLength(2);
    expect(h.statusCalls[0]).toMatchObject({
      tenantDbName: 'tenant_x', tenantId: 't1', status: 'disabled', reason: 'inactive',
      actor: { type: 'system', userId: INACTIVITY_DISABLED_BY },
    });
    // each disable is conditional on the person still being unseen since the cutoff when it is written
    expect(h.statusCalls[0].ifInactiveSince).toEqual(new Date(NOW - EXTERNAL_INACTIVITY_DAYS * DAY));
    expect(h.users[0].disabledBy).toBe(INACTIVITY_DISABLED_BY);
  });

  it('leaves a person who signed in after the sweep listed them (the disable is refused as the person is not inactive any more)', async () => {
    h.users.push(external({ lastSeenAt: ago(100) }), external({ lastSeenAt: ago(100) }));
    h.afterList = () => { h.users[0].lastSeenAt = new Date(NOW); };
    const result = await sweepExternalAccounts(context, NOW);
    expect(result).toEqual({ checked: 2, disabled: 1, anonymized: 0 });
    expect(h.users.map((u) => u.status)).toEqual(['active', 'disabled']);
  });

  it('reaches the accounts that are due when a sweep stops at its page cap, however many that are not due stand before them', async () => {
    for (let i = 0; i < 6; i += 1) h.users.push(external({ lastSeenAt: ago(1) }));
    for (let i = 0; i < 5; i += 1) h.users.push(external({ lastSeenAt: ago(200) }));
    const small = { page: 2, maxPages: 2 };
    expect((await sweepExternalAccounts(context, NOW, small)).disabled).toBe(4);
    expect((await sweepExternalAccounts(context, NOW, small)).disabled).toBe(1);
    expect((await sweepExternalAccounts(context, NOW, small)).disabled).toBe(0);
    expect(h.users.filter((u) => u.status === 'active')).toHaveLength(6);
  });

  it('reaches the profiles that are due when removed ones and not-yet-due ones stand before them', async () => {
    for (let i = 0; i < 5; i += 1) h.users.push(external({ status: 'disabled', disabledAt: ago(500), name: REMOVED_NAME, email: '' }));
    for (let i = 0; i < 3; i += 1) h.users.push(external({ status: 'disabled', disabledAt: ago(20), disabledBy: INACTIVITY_DISABLED_BY }));
    for (let i = 0; i < 3; i += 1) h.users.push(external({ status: 'disabled', disabledAt: ago(400), disabledBy: INACTIVITY_DISABLED_BY }));
    const small = { page: 2, maxPages: 1 };
    expect((await sweepExternalAccounts(context, NOW, small)).anonymized).toBe(2);
    expect((await sweepExternalAccounts(context, NOW, small)).anonymized).toBe(1);
    expect((await sweepExternalAccounts(context, NOW, small)).anonymized).toBe(0);
  });

  it('does not erase the profile of a person who came back after the sweep listed them, or of an account disabled again since', async () => {
    h.users.push(
      external({ status: 'disabled', disabledAt: ago(400), disabledBy: INACTIVITY_DISABLED_BY }),
      external({ status: 'disabled', disabledAt: ago(400), disabledBy: INACTIVITY_DISABLED_BY }),
    );
    h.afterList = () => {
      Object.assign(h.users[0], { status: 'active', disabledAt: null, disabledBy: null }); // came back
      Object.assign(h.users[1], { disabledAt: new Date(NOW), disabledBy: 'some-admin-id' }); // a person's new disable
    };
    const result = await sweepExternalAccounts(context, NOW);
    expect(result.anonymized).toBe(0);
    expect(h.updates).toHaveLength(0);
    expect(h.users.map((u) => u.name)).toEqual(['Person 1', 'Person 2']);
  });

  it('does not skip accounts while it disables the ones before them (the active list shrinks under the page)', async () => {
    for (let i = 0; i < 450; i += 1) h.users.push(external({ lastSeenAt: ago(200) }));
    h.users.push(external({ lastSeenAt: ago(1) })); // stays
    const result = await sweepExternalAccounts(context, NOW);
    expect(result.disabled).toBe(450);
    expect(h.users.filter((u) => u.status === 'active')).toHaveLength(1);
  });

  it('removes name and email of the long-disabled, and nobody else', async () => {
    h.users.push(
      external({ status: 'disabled', disabledAt: ago(400), disabledBy: 'some-admin-id' }),
      external({ status: 'disabled', disabledAt: ago(100), disabledBy: INACTIVITY_DISABLED_BY }),
      external({ status: 'disabled', disabledAt: ago(500), name: REMOVED_NAME, email: '' }),
      external({ lastSeenAt: ago(1) }),
    );
    const result = await sweepExternalAccounts(context, NOW);
    expect(result).toEqual({ checked: 0, disabled: 0, anonymized: 1 });
    // (written only while the account is still disabled by the very disable that was listed)
    expect(h.updates).toEqual([{
      id: 'u1',
      patch: { name: REMOVED_NAME, email: '', emailLower: '' },
      guard: { status: 'disabled', disabledBy: 'some-admin-id', disabledAt: ago(400) },
    }]);
    // the identity link and the account stay
    expect(h.users).toHaveLength(4);
  });

  it('is idempotent: a second sweep finds nothing to do', async () => {
    h.users.push(external({ lastSeenAt: ago(100) }), external({ status: 'disabled', disabledAt: ago(400), disabledBy: 'x' }));
    await sweepExternalAccounts(context, NOW);
    h.updates.length = 0;
    h.statusCalls.length = 0;
    expect(await sweepExternalAccounts(context, NOW)).toEqual({ checked: 0, disabled: 0, anonymized: 0 });
    expect(h.updates).toHaveLength(0);
    expect(h.statusCalls).toHaveLength(0);
  });
});

describe('reviveInactiveExternal', () => {
  const context = { tenantDbName: 'tenant_x', tenantId: 't1' };

  it('brings back a person the inactivity sweep disabled, through the status change that makes the portal seat check', async () => {
    const person = external({ status: 'disabled', disabledAt: ago(20), disabledBy: INACTIVITY_DISABLED_BY });
    h.users.push(person);
    const back = await reviveInactiveExternal(context, person);
    expect(back).toMatchObject({ status: 'active', disabledBy: null });
    expect(assertSeats).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't1', kind: 'portal' }));
    expect(h.statusCalls[0]).toMatchObject({ status: 'active', actor: { type: 'system', userId: INACTIVITY_DISABLED_BY } });
    // ... and only for the disable the sign-in saw: by the system, at that moment
    expect(h.statusCalls[0].ifDisabled).toEqual({ by: INACTIVITY_DISABLED_BY, at: ago(20) });
  });

  it('also brings back a person a portal admission took out of a full pool (not an administrator\'s disable), by that very disable', async () => {
    const person = external({ status: 'disabled', disabledAt: ago(1), disabledBy: ADMISSION_WITHDRAWN_BY });
    h.users.push(person);
    const back = await reviveInactiveExternal(context, person);
    expect(back).toMatchObject({ status: 'active', disabledBy: null });
    expect(assertSeats).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't1', kind: 'portal' }));
    expect(h.statusCalls[0]).toMatchObject({ status: 'active', actor: { type: 'system', userId: ADMISSION_WITHDRAWN_BY } });
    expect(h.statusCalls[0].ifDisabled).toEqual({ by: ADMISSION_WITHDRAWN_BY, at: ago(1) });
  });

  it('does not bring back an account that an administrator disabled after the sign-in read it (nothing is written), and lets in one that is active already', async () => {
    const stale = external({ status: 'disabled', disabledAt: ago(20), disabledBy: INACTIVITY_DISABLED_BY });
    const live = external({ status: 'disabled', disabledAt: ago(20), disabledBy: 'some-admin-id' }); // what the store holds now
    live._id = stale._id;
    h.users.push(live);
    expect(await reviveInactiveExternal(context, stale)).toBeNull();
    expect(live.status).toBe('disabled');

    // another node brought the same person back a moment ago: the sign-in is let in
    Object.assign(live, { status: 'active', disabledBy: null, disabledAt: null });
    await expect(reviveInactiveExternal(context, stale)).resolves.toMatchObject({ status: 'active' });
  });

  it('never brings back an account an administrator (or anything else) disabled, and checks no seat for it', async () => {
    const byAdmin = external({ status: 'disabled', disabledBy: 'some-admin-id' });
    const unknown = external({ status: 'disabled' });
    h.users.push(byAdmin, unknown);
    expect(await reviveInactiveExternal(context, byAdmin)).toBeNull();
    expect(await reviveInactiveExternal(context, unknown)).toBeNull();
    expect(assertSeats).not.toHaveBeenCalled();
    expect(h.statusCalls).toHaveLength(0);
  });

  it('is refused, and stays disabled, when the workspace has no portal seat left', async () => {
    const person = external({ status: 'disabled', disabledAt: ago(20), disabledBy: INACTIVITY_DISABLED_BY });
    h.users.push(person);
    h.seats.refuse = true;
    await expect(reviveInactiveExternal(context, person)).rejects.toBeInstanceOf(ExternalSeatRefusal);
    expect(person.status).toBe('disabled');
  });

  it('does not turn a failure that is not a refusal of the seat into one (a busy admission is passed on as it is)', async () => {
    const { PlanLimitError } = await import('@/lib/limits/errors');
    const person = external({ status: 'disabled', disabledAt: ago(20), disabledBy: INACTIVITY_DISABLED_BY });
    h.users.push(person);
    vi.mocked(assertSeats).mockRejectedValueOnce(new PlanLimitError({ code: 'tenant_concurrency_limited', message: 'busy', kind: 'seats', dimension: 'portal' }));
    const outcome = await reviveInactiveExternal(context, person).catch((error: unknown) => error);
    expect(outcome).not.toBeInstanceOf(ExternalSeatRefusal);
    expect(outcome).toMatchObject({ code: 'tenant_concurrency_limited' });
    expect(person.status).toBe('disabled');
  });
});
