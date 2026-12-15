/**
 * Seat limits at the places a seat is taken: console seats are HARD (402 `seat_limit_reached` with the plan-limit envelope),
 * portal seats are SOFT (people are admitted past the limit, reported as an overage, until the license's ceiling; no
 * ceiling = never refused). Off mode counts nothing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  plan: { tenantId: 't1', mode: 'on', limits: null } as any,
  db: {
    iamCountUsers: vi.fn(async (_f: unknown) => 0),
    iamListUsers: vi.fn(async (_f: unknown) => ({ items: [] as any[], hasMore: false })),
  },
  events: [] as any[],
  peaks: [] as Array<[string, string, number]>,
}));

vi.mock('@/lib/limits/tenantLimits', () => ({ resolveTenantPlan: async () => h.plan }));
vi.mock('@/lib/database', () => ({ getDatabase: async () => h.db }));
vi.mock('@/lib/limits/events', () => ({
  outcomeEventFor: (d: unknown, c: unknown) => h.events.push({ d, c }),
  recordLimitEvent: vi.fn(),
}));
vi.mock('@/lib/limits/peaks', () => ({
  notePeak: (tenantId: string, dimension: string, value: number) => h.peaks.push([tenantId, dimension, value]),
}));

import {
  assertSeatForReEnable,
  assertSeats,
  checkSeats,
  countPortalSeatSplit,
  countSeats,
  externalSeatsByIssuer,
  isServiceAccount,
  noteSeatsAfterChange,
  portalSeatZone,
  seatKindOfAccount,
  seatKindOfRole,
} from '@/lib/limits/seats';
import { sendPlanLimitRefusal } from '@/server/api/planLimitReply';

function setPlan(mode: 'on' | 'off', seats: { console?: number; portal?: number; portalCeiling?: number }) {
  h.plan = { tenantId: 't1', mode, limits: { concurrency: {}, monthly: {}, seats, credits: {} } };
}

/** The portal count is two reads: invited portal users, then external people. */
function countPortal(members: number, externals: number) {
  h.db.iamCountUsers.mockImplementation(async (filter: any) => (filter.external === true ? externals : members));
}

function fakeReply() {
  const sent: { status?: number; headers: Record<string, string>; body?: unknown } = { headers: {} };
  const reply: any = {
    headers(values: Record<string, string>) {
      Object.assign(sent.headers, values);
      return reply;
    },
    code(status: number) {
      sent.status = status;
      return reply;
    },
    send(body: unknown) {
      sent.body = body;
      return reply;
    },
  };
  return { reply, sent };
}

beforeEach(() => {
  h.events.length = 0;
  h.peaks.length = 0;
  h.db.iamCountUsers.mockReset();
  h.db.iamCountUsers.mockResolvedValue(0);
  h.db.iamListUsers.mockReset();
  h.db.iamListUsers.mockResolvedValue({ items: [], hasMore: false });
});

describe('seats at invitation, user creation and role change', () => {
  it('refuses a console seat when all are in use (on), counting console roles only', async () => {
    setPlan('on', { console: 3, portal: 10 });
    h.db.iamCountUsers.mockResolvedValue(3);
    await expect(assertSeats({ tenantId: 't1', kind: 'console' })).rejects.toMatchObject({ code: 'seat_limit_reached', status: 402 });
    expect(h.db.iamCountUsers).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 't1', canLogin: true, roles: ['owner', 'admin', 'project_admin', 'user'] }),
    );
  });

  it('counts portal seats as invited portal users plus external people, never console members', async () => {
    setPlan('on', { console: 1, portal: 5 });
    countPortal(2, 1);
    await expect(countSeats('t1', 'portal')).resolves.toBe(3);
    expect(h.db.iamCountUsers).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 't1', roles: ['portal_user'], status: 'active', canLogin: true, external: false }),
    );
    expect(h.db.iamCountUsers).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't1', status: 'active', external: true }));
    await expect(countPortalSeatSplit('t1')).resolves.toEqual({ members: 2, externals: 1 });
  });

  it('does not count anything when off or without a seat limit', async () => {
    setPlan('off', { console: 1 });
    h.db.iamCountUsers.mockResolvedValue(9);
    await expect(assertSeats({ tenantId: 't1', kind: 'console' })).resolves.toBeUndefined();
    setPlan('on', {});
    await expect(assertSeats({ tenantId: 't1', kind: 'console' })).resolves.toBeUndefined();
    expect(h.db.iamCountUsers).not.toHaveBeenCalled();
  });
});

describe('portal seats are soft', () => {
  it('admits people past the limit as an overage when the license has no ceiling, and reports it', async () => {
    setPlan('on', { console: 1, portal: 5 });
    countPortal(3, 5);
    const decision = await checkSeats({ tenantId: 't1', kind: 'portal', source: { type: 'portal' } });
    expect(decision).toMatchObject({ allowed: true, outcome: 'overage', used: 8, limit: 5 });
    await expect(assertSeats({ tenantId: 't1', kind: 'portal' })).resolves.toBeUndefined();
    expect(h.events).toHaveLength(2);
    expect(h.events[0].d).toMatchObject({ outcome: 'overage', dimension: 'portal' });
  });

  it('does not report anything inside the limit', async () => {
    setPlan('on', { portal: 5 });
    countPortal(2, 2);
    expect(await checkSeats({ tenantId: 't1', kind: 'portal' })).toMatchObject({ allowed: true, outcome: 'allowed' });
    expect(h.events).toHaveLength(0);
  });

  it('refuses at the ceiling, not at the limit, and tells the person the ceiling', async () => {
    setPlan('on', { portal: 10, portalCeiling: 15 });
    countPortal(10, 4);
    await expect(assertSeats({ tenantId: 't1', kind: 'portal' })).resolves.toBeUndefined();
    countPortal(10, 5);
    const error = await assertSeats({ tenantId: 't1', kind: 'portal' }).catch((e) => e);
    expect(error).toMatchObject({ code: 'seat_limit_reached', status: 402, dimension: 'portal', limit: 15, used: 15 });
    expect(error.message).toBe('All 15 portal seats are in use.');
  });

  it('reads a ceiling below the limit as the limit itself (never refuses inside the limit)', async () => {
    setPlan('on', { portal: 10, portalCeiling: 4 });
    countPortal(9, 0);
    await expect(assertSeats({ tenantId: 't1', kind: 'portal' })).resolves.toBeUndefined();
    countPortal(10, 0);
    await expect(assertSeats({ tenantId: 't1', kind: 'portal' })).rejects.toMatchObject({ code: 'seat_limit_reached', limit: 10 });
  });

  it('keeps the console hard even when the license carries a portal ceiling', async () => {
    setPlan('on', { console: 2, portal: 10, portalCeiling: 15 });
    h.db.iamCountUsers.mockResolvedValue(2);
    await expect(assertSeats({ tenantId: 't1', kind: 'console' })).rejects.toMatchObject({ code: 'seat_limit_reached' });
  });

  it('counts a portal limit of 0 with no ceiling as never refusing', async () => {
    setPlan('on', { portal: 0 });
    countPortal(0, 40);
    await expect(assertSeats({ tenantId: 't1', kind: 'portal' })).resolves.toBeUndefined();
  });

  it('notes the portal count as the 24 h peak, and only for portal seats', async () => {
    setPlan('on', { console: 5, portal: 5 });
    countPortal(1, 2);
    await checkSeats({ tenantId: 't1', kind: 'portal' });
    h.db.iamCountUsers.mockResolvedValue(1);
    await checkSeats({ tenantId: 't1', kind: 'console' });
    expect(h.peaks).toEqual([['t1', 'seats_portal', 3]]);
  });

  it('fails open when the seats cannot be counted', async () => {
    setPlan('on', { portal: 1, portalCeiling: 2 });
    h.db.iamCountUsers.mockRejectedValue(new Error('db down'));
    await expect(assertSeats({ tenantId: 't1', kind: 'portal' })).resolves.toBeUndefined();
  });
});

describe('who takes which seat', () => {
  it('puts external people and portal users on portal seats, every other role on console seats', () => {
    expect(seatKindOfAccount({ role: 'portal_user' })).toBe('portal');
    expect(seatKindOfAccount({ role: 'user', kind: 'external' })).toBe('portal');
    expect(seatKindOfAccount({ role: 'portal_user', kind: 'external' })).toBe('portal');
    expect(seatKindOfAccount({ role: 'admin' })).toBe('console');
    expect(seatKindOfAccount(null)).toBe('console');
    expect(seatKindOfRole('portal_user')).toBe('portal');
    expect(seatKindOfRole('user')).toBe('console');
  });

  it('knows a service account: it cannot sign in and is not an external person', () => {
    expect(isServiceAccount({ canLogin: false })).toBe(true);
    expect(isServiceAccount({ canLogin: false, kind: 'external' })).toBe(false);
    expect(isServiceAccount({ canLogin: true })).toBe(false);
    expect(isServiceAccount({})).toBe(false);
  });

  it('re-enabling a disabled account checks a console seat here; a portal seat is checked with the write (setUserStatus), a service account takes none', async () => {
    setPlan('on', { console: 2, portal: 2, portalCeiling: 2 });
    countPortal(1, 1);
    // (a portal seat: not asked here, the status change asks it as one admission with its write)
    await expect(
      assertSeatForReEnable({ tenantId: 't1', user: { role: 'portal_user', kind: 'external', status: 'disabled', canLogin: false } }),
    ).resolves.toBeUndefined();
    h.db.iamCountUsers.mockResolvedValue(2);
    await expect(
      assertSeatForReEnable({ tenantId: 't1', user: { role: 'user', status: 'disabled', canLogin: true } }),
    ).rejects.toMatchObject({ code: 'seat_limit_reached' });
    await expect(
      assertSeatForReEnable({ tenantId: 't1', user: { role: 'user', status: 'disabled', canLogin: false } }),
    ).resolves.toBeUndefined();
    await expect(
      assertSeatForReEnable({ tenantId: 't1', user: { role: 'portal_user', kind: 'external', status: 'active' } }),
    ).resolves.toBeUndefined();
  });
});

describe('portalSeatZone', () => {
  it.each([
    [3, 5, undefined, 'within'],
    [5, 5, undefined, 'within'],
    [6, 5, undefined, 'over'],
    [500, 5, undefined, 'over'],
    [6, 5, 8, 'over'],
    [8, 5, 8, 'full'],
    [9, 5, 8, 'full'],
    [6, 5, 3, 'full'],
    [9, undefined, 8, 'within'],
    // a pool that is full refuses the next person even when it is not past its limit
    [10, 10, 10, 'full'],
    [5, 5, 3, 'full'],
    [5, 5, 5, 'full'],
    // ... but a ceiling above the limit keeps the pool open at the limit, and below the ceiling a ceiling below the limit is the limit
    [5, 5, 8, 'within'],
    [4, 5, 3, 'within'],
    [0, 0, 0, 'full'],
  ] as const)('used %i limit %s ceiling %s -> %s', (used, limit, ceiling, zone) => {
    expect(portalSeatZone(used, limit, ceiling)).toBe(zone);
  });

  it('agrees with what decideLimit does to the next arrival: refused exactly when the zone is full', async () => {
    for (const [used, limit, ceiling] of [[5, 5, undefined], [5, 5, 5], [5, 5, 3], [5, 5, 8], [8, 5, 8], [7, 5, 8], [4, 5, 3]] as const) {
      setPlan('on', { portal: limit, ...(ceiling !== undefined ? { portalCeiling: ceiling } : {}) });
      countPortal(0, used);
      const decision = await checkSeats({ tenantId: 't1', kind: 'portal' });
      expect([used, limit, ceiling, decision.allowed]).toEqual([used, limit, ceiling, portalSeatZone(used, limit, ceiling) !== 'full']);
    }
  });
});

describe('noteSeatsAfterChange', () => {
  beforeEach(() => {
    h.peaks.length = 0;
  });

  it('notes the pool as it is AFTER the write, not the one the seat check saw', async () => {
    setPlan('on', { portal: 10 });
    countPortal(1, 0);
    // the check before admitting the person notes the pool without them ...
    await checkSeats({ tenantId: 't1', kind: 'portal' });
    expect(h.peaks).toEqual([['t1', 'seats_portal', 1]]);
    // ... the person is created, and the sample after the write notes the pool that holds them
    countPortal(1, 1);
    await noteSeatsAfterChange('t1', 'portal');
    expect(h.peaks).toEqual([['t1', 'seats_portal', 1], ['t1', 'seats_portal', 2]]);
  });

  it('notes the pool even when the licence names no portal limit (the measure does not need one)', async () => {
    setPlan('on', {});
    countPortal(2, 3);
    await noteSeatsAfterChange('t1', 'portal');
    expect(h.peaks).toEqual([['t1', 'seats_portal', 5]]);
  });

  it('notes nothing for console seats, when limits are off, or when the count fails - and never throws', async () => {
    setPlan('on', { portal: 10 });
    countPortal(2, 3);
    await noteSeatsAfterChange('t1', 'console');
    setPlan('off', { portal: 10 });
    await noteSeatsAfterChange('t1', 'portal');
    setPlan('on', { portal: 10 });
    h.db.iamCountUsers.mockRejectedValue(new Error('db down'));
    await expect(noteSeatsAfterChange('t1', 'portal')).resolves.toBeUndefined();
    expect(h.peaks).toEqual([]);
  });
});

describe('externalSeatsByIssuer', () => {
  it('tallies the active external accounts by issuer, largest first, empty issuer last among equals', async () => {
    h.db.iamListUsers.mockResolvedValue({
      items: [
        { externalIds: { 'support-app': 'a' } },
        { externalIds: { 'support-app': 'b' } },
        { externalIds: { 'other-app': 'c' } },
        { externalIds: {} },
      ],
      hasMore: false,
    });
    const result = await externalSeatsByIssuer('t1');
    expect(result.truncated).toBe(false);
    expect(result.issuers).toEqual([
      { issuer: 'support-app', count: 2 },
      { issuer: '', count: 1 },
      { issuer: 'other-app', count: 1 },
    ]);
    expect(h.db.iamListUsers).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't1', external: true, status: 'active' }));
  });

  it('marks the tally partial when there are more accounts than it walks', async () => {
    h.db.iamListUsers.mockResolvedValue({ items: [{ externalIds: { a: '1' } }], hasMore: true });
    const result = await externalSeatsByIssuer('t1');
    expect(result.truncated).toBe(true);
    expect(h.db.iamListUsers).toHaveBeenCalledTimes(25);
  });
});

describe('sendPlanLimitRefusal', () => {
  it('answers a seat refusal with its status and envelope, and ignores other errors', async () => {
    setPlan('on', { console: 1 });
    h.db.iamCountUsers.mockResolvedValue(1);
    const error = await assertSeats({ tenantId: 't1', kind: 'console' }).catch((e) => e);
    const { reply, sent } = fakeReply();
    expect(sendPlanLimitRefusal(reply, error)).toBe(reply);
    expect(sent.status).toBe(402);
    expect(sent.headers['x-cognipeer-error-code']).toBe('seat_limit_reached');
    expect(sent.body).toMatchObject({ code: 'seat_limit_reached', kind: 'seats', dimension: 'console', limit: 1, used: 1 });
    expect(sendPlanLimitRefusal(fakeReply().reply, new Error('x'))).toBeNull();
  });
});
