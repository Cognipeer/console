/**
 * Regression tests for F-04 (finance-institution assessment, 2026-09-05):
 * `checkBudget`'s counter used to round every cost to whole cents — a
 * $0.004 call rounded to 0, so 1,000 real $0.004 charges ($4 of actual
 * spend) left the counter at $0 — and a counter-lookup exception was only
 * logged, never denied, so a Redis/DB blip silently disabled a tenant's own
 * configured hard cap (fail-open).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMockDb } from '../helpers/db.mock';

const cacheStore = new Map<string, unknown>();
const config = { quota: { policyCacheTtlSeconds: 30 } };
const h = vi.hoisted(() => ({ publish: vi.fn() }));

vi.mock('@/lib/services/webhooks/webhookService', () => ({
  publishWebhookEvent: (...args: unknown[]) => h.publish(...args),
}));

vi.mock('@/lib/database', () => {
  const getDatabase = vi.fn();
  return {
    getDatabase,
    runWithTenantScope: vi.fn(async (_name: string, fn: (db: unknown) => unknown) => fn(await getDatabase())),
  };
});

vi.mock('@/lib/core/config', () => ({
  getConfig: () => config,
}));

vi.mock('@/lib/core/cache', () => ({
  getCache: async () => ({
    get: async (key: string) => cacheStore.get(key),
    set: async (key: string, value: unknown) => { cacheStore.set(key, value); },
    del: async (key: string) => { cacheStore.delete(key); },
  }),
}));

vi.mock('@/lib/core/logger', () => ({
  createLogger: () => ({
    debug: () => {}, info: () => {}, warn: (...a: unknown[]) => console.log("WARN", JSON.stringify(a)), error: () => {},
  }),
}));

import { getDatabase } from '@/lib/database';
import { checkBudget, getBudgetUsage, resetQuotaGroupCacheForTests, resolveEffectiveLimits } from '@/lib/quota/quotaGuard';
import type { QuotaContext } from '@/lib/quota/quotaGuard';
import type { ITenant, IQuotaPolicy } from '@/lib/database';

const DB_NAME = 'tenant_acme';
const TENANT_ID = 'tenant-1';
const PROJECT_ID = 'proj-1';

function makeContext(overrides: Partial<QuotaContext> = {}): QuotaContext {
  return {
    tenantDbName: DB_NAME,
    tenantId: TENANT_ID,
    projectId: PROJECT_ID,
    licenseType: 'enterprise',
    domain: 'llm',
    ...overrides,
  } as QuotaContext;
}

function budgetPolicy(dailySpendLimit: number): IQuotaPolicy {
  return {
    _id: 'p-budget',
    tenantId: TENANT_ID,
    domain: 'llm',
    scope: 'tenant',
    priority: 10,
    enabled: true,
    limits: { budget: { dailySpendLimit, monthlySpendLimit: -1 } },
  } as unknown as IQuotaPolicy;
}

describe('checkBudget — micro-dollar precision + fail-closed on counter error', () => {
  let db: ReturnType<typeof createMockDb>;

  beforeEach(() => {
    vi.clearAllMocks();
    cacheStore.clear();
    db = createMockDb();
    db.findTenantById.mockResolvedValue({ _id: TENANT_ID, slug: 'acme' } as unknown as ITenant);
    db.listQuotaPolicies.mockResolvedValue([budgetPolicy(10)]); // $10/day cap
    (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  });

  it('does not round a sub-cent cost away to zero', async () => {
    let counter = 0;
    db.incrementRateLimit.mockImplementation(async (_key, _windowSeconds, amount) => {
      counter += amount;
      return { count: counter, resetAt: new Date() };
    });

    // 1,000 calls at $0.004 each == $4 of real spend. Whole-cent rounding
    // used to turn every single one of these into a 0-cent increment.
    for (let i = 0; i < 1000; i += 1) {
      await checkBudget(makeContext(), { usd: 0.004 });
    }

    // 1,000 * $0.004 = $4 = 4,000,000 micros.
    expect(counter).toBe(4_000_000);
  });

  it('denies the request when the counter lookup fails and a hard cap IS configured (fail closed)', async () => {
    db.incrementRateLimit.mockRejectedValue(new Error('cache unavailable'));

    const result = await checkBudget(makeContext(), { usd: 1 });

    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/failing closed/i);
  });

  it('does not fail closed when the tenant has no budget limit configured', async () => {
    db.listQuotaPolicies.mockResolvedValue([]); // no budget policy at all
    db.incrementRateLimit.mockRejectedValue(new Error('cache unavailable'));

    const result = await checkBudget(makeContext(), { usd: 1 });

    // checkWindow's early-return for an unconfigured limit means the failing
    // counter is never even touched — a tenant who never opted into a hard
    // cap must not get a new failure mode from this fix.
    expect(result.allowed).toBe(true);
    expect(db.incrementRateLimit).not.toHaveBeenCalled();
  });

  it('rejects once the atomic increment itself pushes the window over the configured cap', async () => {
    db.incrementRateLimit.mockImplementation(async (_key, _windowSeconds, amount) => {
      // Peek (amount 0) reports just under the $10 cap; the real increment
      // (amount > 0) is what actually tips it over.
      if (amount === 0) return { count: 9_990_000, resetAt: new Date() };
      return { count: 9_990_000 + amount, resetAt: new Date() };
    });

    const result = await checkBudget(makeContext(), { usd: 0.02 }); // 20,000 micros

    expect(result.allowed).toBe(false);
    expect(result.reason).toMatch(/budget exceeded/i);
    // Dollars, not the counter's micro-dollars.
    expect(result.reason).not.toMatch(/micros/i);
    expect(result.reason).toContain('$10.01 of the $10.00');
  });
});

// ── calendar periods, merged windows and notifications ───────────────────

type Budget = NonNullable<IQuotaPolicy['limits']['budget']>;

function policyWith(id: string, priority: number, budget: Budget): IQuotaPolicy {
  return {
    _id: id, tenantId: TENANT_ID, domain: 'llm', scope: 'tenant', priority, enabled: true, limits: { budget },
  } as unknown as IQuotaPolicy;
}

/** A counter store with the provider's semantics: a window starts at the first write after the last one ended. */
function fakeCounters(db: ReturnType<typeof createMockDb>) {
  const rows = new Map<string, { count: number; resetAt: Date }>();
  const calls: Array<{ key: string; windowSeconds: number; amount: number }> = [];
  db.incrementRateLimit.mockImplementation(async (key: string, windowSeconds: number, amount: number) => {
    calls.push({ key, windowSeconds, amount });
    const row = rows.get(key);
    if (row && row.resetAt.getTime() > Date.now()) {
      row.count += amount;
      return { count: row.count, resetAt: row.resetAt };
    }
    const fresh = { count: amount, resetAt: new Date(Date.now() + windowSeconds * 1000) };
    rows.set(key, fresh);
    return { ...fresh };
  });
  return { rows, calls };
}

const flushNotices = () => new Promise((resolve) => setTimeout(resolve, 150));
const noticeKeys = (rows: Map<string, unknown>) => [...rows.keys()].filter((key) => key.startsWith('budget_notice:'));

describe('checkBudget: periods and notifications', () => {
  let db: ReturnType<typeof createMockDb>;
  let counters: ReturnType<typeof fakeCounters>;

  const setPolicies = (...policies: IQuotaPolicy[]) => db.listQuotaPolicies.mockResolvedValue(policies);

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-07-10T12:00:00Z'));
    cacheStore.clear();
    h.publish.mockResolvedValue({ eventId: 'evt_1', deliveries: 1 });
    db = createMockDb();
    db.findTenantById.mockResolvedValue({ _id: TENANT_ID, slug: 'acme' } as unknown as ITenant);
    (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
    counters = fakeCounters(db);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('counter keys', () => {
    it('keeps the rolling key and window exactly as they were', async () => {
      setPolicies(policyWith('p', 10, { dailySpendLimit: 10, monthlySpendLimit: 100 }));
      await checkBudget(makeContext(), { usd: 1 });
      expect(counters.calls).toContainEqual({ key: 'budget:llm:usd_micros:perDay:tenant:tenant-1', windowSeconds: 86400, amount: 1_000_000 });
      expect(counters.calls).toContainEqual({ key: 'budget:llm:usd_micros:perMonth:tenant:tenant-1', windowSeconds: 2592000, amount: 1_000_000 });
    });

    it('puts the zone and the period right after the window name for a calendar budget', async () => {
      setPolicies(policyWith('p', 10, { dailySpendLimit: 10, window: 'calendar', timeZone: 'Europe/Istanbul' }));
      await checkBudget(makeContext(), { usd: 1 });
      // 12:00 UTC is 15:00 in Istanbul; the day ends at 21:00 UTC, 9 h later, and the row lives an hour longer.
      expect(counters.calls).toContainEqual({
        key: 'budget:llm:usd_micros:perDay:cal:Europe/Istanbul:2027-07-10:tenant:tenant-1',
        windowSeconds: 9 * 3600 + 3600,
        amount: 1_000_000,
      });
    });

    it('changes the key at the period boundary, so the new period starts from zero', async () => {
      setPolicies(policyWith('p', 10, { dailySpendLimit: 10, window: 'calendar', timeZone: 'Europe/Istanbul' }));
      await checkBudget(makeContext(), { usd: 9 });
      vi.setSystemTime(new Date('2027-07-10T21:00:00Z'));
      const next = await checkBudget(makeContext(), { usd: 9 });
      expect(next.allowed).toBe(true);
      expect(counters.rows.has('budget:llm:usd_micros:perDay:cal:Europe/Istanbul:2027-07-10:tenant:tenant-1')).toBe(true);
      expect(counters.rows.get('budget:llm:usd_micros:perDay:cal:Europe/Istanbul:2027-07-11:tenant:tenant-1')?.count).toBe(9_000_000);
    });

    it('counts a calendar budget without a zone in UTC', async () => {
      setPolicies(policyWith('p', 10, { dailySpendLimit: 10, window: 'calendar' }));
      await checkBudget(makeContext(), { usd: 1 });
      expect(counters.calls.some((call) => call.key === 'budget:llm:usd_micros:perDay:cal:UTC:2027-07-10:tenant:tenant-1')).toBe(true);
    });
  });

  describe('merging policies', () => {
    it('keeps each limit with the window of the policy that set it', async () => {
      setPolicies(
        policyWith('monthly', 10, { monthlySpendLimit: 100, window: 'calendar', timeZone: 'Asia/Kolkata' }),
        policyWith('daily', 20, { dailySpendLimit: 10 }),
      );
      const effective = await resolveEffectiveLimits(makeContext());
      expect(effective.budget).toMatchObject({ dailySpendLimit: 10, monthlySpendLimit: 100 });
      expect(effective.budget?.periods).toEqual({ perMonth: { window: 'calendar', timeZone: 'Asia/Kolkata' } });

      await checkBudget(makeContext(), { usd: 1 });
      const keys = counters.calls.map((call) => call.key);
      expect(keys).toContain('budget:llm:usd_micros:perDay:tenant:tenant-1');
      expect(keys).toContain('budget:llm:usd_micros:perMonth:cal:Asia/Kolkata:2027-07:tenant:tenant-1');
    });

    it('lets a later rolling limit take the window back from an earlier calendar one', async () => {
      setPolicies(
        policyWith('a', 10, { monthlySpendLimit: 100, window: 'calendar', timeZone: 'UTC' }),
        policyWith('b', 20, { monthlySpendLimit: 50 }),
      );
      const effective = await resolveEffectiveLimits(makeContext());
      expect(effective.budget?.monthlySpendLimit).toBe(50);
      expect(effective.budget?.periods).toBeUndefined();
    });

    it('leaves the effective budget of a rolling policy as it was', async () => {
      setPolicies(policyWith('p', 10, { dailySpendLimit: 10, alertThresholds: [0.5] }));
      const effective = await resolveEffectiveLimits(makeContext());
      expect(effective.budget).toEqual({ dailySpendLimit: 10, alertThresholds: [0.5] });
    });
  });

  describe('tenant limits under a group budget in another period', () => {
    const USER = 'u1';
    const userContext = () => makeContext({ userId: USER });
    const groupPolicy = (budget: Budget): IQuotaPolicy => ({
      _id: 'grp', tenantId: TENANT_ID, domain: 'llm', scope: 'group', scopeId: 'g1', priority: 20, enabled: true, limits: { budget },
    } as unknown as IQuotaPolicy);
    /** Keys a debit (not a read) went to, under one window. */
    const debited = (prefix: string) => counters.calls.filter((call) => call.key.startsWith(prefix) && call.amount > 0).map((call) => call.key);
    const DAY = 'budget:llm:usd_micros:perDay:';
    const MONTH = 'budget:llm:usd_micros:perMonth:';

    beforeEach(() => {
      resetQuotaGroupCacheForTests();
      db.listGroupMembersByUser.mockResolvedValue([{ groupId: 'g1', userId: USER }] as never);
    });

    it('holds a rolling tenant limit across the midnight of a calendar group budget', async () => {
      vi.setSystemTime(new Date('2027-07-10T23:59:00Z'));
      setPolicies(
        policyWith('ceiling', 10, { dailySpendLimit: 10 }),
        groupPolicy({ dailySpendLimit: 20, window: 'calendar', timeZone: 'UTC' }),
      );
      expect((await checkBudget(userContext(), { usd: 9 })).allowed).toBe(true);
      vi.setSystemTime(new Date('2027-07-11T00:01:00Z'));
      const second = await checkBudget(userContext(), { usd: 9 });
      expect(second.allowed).toBe(false);
      expect(second.reason).toMatch(/budget exceeded/i);
    });

    it('counts the tenant limit on its own counter, in its own period, once per debit', async () => {
      setPolicies(
        policyWith('ceiling', 10, { dailySpendLimit: 10 }),
        groupPolicy({ dailySpendLimit: 20, window: 'calendar', timeZone: 'UTC' }),
      );
      await checkBudget(userContext(), { usd: 1 });
      expect(debited(DAY).sort()).toEqual([`${DAY}cal:UTC:2027-07-10:user:u1`, `${DAY}user:u1`]);
      // The group's amount is still held to the tenant's.
      const effective = await resolveEffectiveLimits(userContext());
      expect(effective.budget).toMatchObject({ dailySpendLimit: 10, periods: { perDay: { window: 'calendar', timeZone: 'UTC' } } });
    });

    it('keeps two calendar zones on two counters', async () => {
      setPolicies(
        policyWith('ceiling', 10, { dailySpendLimit: 10, window: 'calendar', timeZone: 'UTC' }),
        groupPolicy({ dailySpendLimit: 20, window: 'calendar', timeZone: 'Europe/Istanbul' }),
      );
      await checkBudget(userContext(), { usd: 1 });
      expect(debited(DAY).sort()).toEqual([
        `${DAY}cal:Europe/Istanbul:2027-07-10:user:u1`,
        `${DAY}cal:UTC:2027-07-10:user:u1`,
      ]);
      expect(counters.rows.get(`${DAY}cal:UTC:2027-07-10:user:u1`)?.count).toBe(1_000_000);
    });

    it('adds no counter when the group counts in the tenant limit\'s own period', async () => {
      setPolicies(
        policyWith('ceiling', 10, { dailySpendLimit: 10, window: 'calendar', timeZone: 'UTC' }),
        groupPolicy({ dailySpendLimit: 20, window: 'calendar', timeZone: 'UTC' }),
      );
      await checkBudget(userContext(), { usd: 1 });
      expect(debited(DAY)).toEqual([`${DAY}cal:UTC:2027-07-10:user:u1`]);
    });

    it('adds a counter only for the window the group changed', async () => {
      setPolicies(
        policyWith('ceiling', 10, { dailySpendLimit: 10, monthlySpendLimit: 100 }),
        groupPolicy({ monthlySpendLimit: 50, window: 'calendar', timeZone: 'UTC' }),
      );
      await checkBudget(userContext(), { usd: 1 });
      expect(debited(DAY)).toEqual([`${DAY}user:u1`]);
      expect(debited(MONTH).sort()).toEqual([`${MONTH}cal:UTC:2027-07:user:u1`, `${MONTH}user:u1`]);
    });

    it('leaves an explicit personal limit that outranks the group as it was', async () => {
      setPolicies(
        policyWith('ceiling', 10, { dailySpendLimit: 10 }),
        groupPolicy({ dailySpendLimit: 20, window: 'calendar', timeZone: 'UTC' }),
        {
          _id: 'mine', tenantId: TENANT_ID, domain: 'llm', scope: 'user', scopeId: USER, priority: 30, enabled: true,
          limits: { budget: { dailySpendLimit: 30, window: 'calendar', timeZone: 'UTC' } },
        } as unknown as IQuotaPolicy,
      );
      await checkBudget(userContext(), { usd: 1 });
      expect(debited(DAY)).toEqual([`${DAY}cal:UTC:2027-07-10:user:u1`]);
      expect((await resolveEffectiveLimits(userContext())).budget?.dailySpendLimit).toBe(30);
    });
  });

  describe('threshold notifications', () => {
    const thresholdPolicy = () => policyWith('p', 10, { dailySpendLimit: 10, alertThresholds: [0.5, 0.8] });

    it('publishes a crossed threshold once, with the documented payload', async () => {
      setPolicies(thresholdPolicy());
      await checkBudget(makeContext(), { usd: 6 });
      await flushNotices();
      expect(h.publish).toHaveBeenCalledTimes(1);
      expect(h.publish).toHaveBeenCalledWith({
        tenantDbName: DB_NAME,
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        type: 'spend_budget.threshold_crossed',
        data: {
          domain: 'llm',
          window: 'perDay',
          period: 'rolling',
          threshold: 0.5,
          limitUsd: 10,
          usedUsd: 6,
          subject: { type: 'tenant', id: TENANT_ID },
        },
      });
      expect(noticeKeys(counters.rows)).toEqual(['budget_notice:llm:perDay:t0.5:tenant:tenant-1']);
    });

    it('keeps two thresholds apart however close they are', async () => {
      // Both are valid and stored as written; a rounded marker used to make them one.
      setPolicies(policyWith('p', 10, { dailySpendLimit: 10, alertThresholds: [0.5, 0.50001] }));
      await checkBudget(makeContext(), { usd: 6 });
      await flushNotices();
      const thresholds = h.publish.mock.calls.map(([event]) => (event as { data: { threshold: number } }).data.threshold).sort();
      expect(thresholds).toEqual([0.5, 0.50001]);
      expect(new Set(noticeKeys(counters.rows))).toEqual(new Set([
        'budget_notice:llm:perDay:t0.5:tenant:tenant-1',
        'budget_notice:llm:perDay:t0.50001:tenant:tenant-1',
      ]));
    });

    it('publishes every threshold one debit crosses', async () => {
      setPolicies(thresholdPolicy());
      await checkBudget(makeContext(), { usd: 9 });
      await flushNotices();
      const thresholds = h.publish.mock.calls.map(([event]) => (event as { data: { threshold: number } }).data.threshold).sort();
      expect(thresholds).toEqual([0.5, 0.8]);
    });

    it('does not repeat a threshold the same debit pattern crosses again in the period (the marker)', async () => {
      setPolicies(thresholdPolicy());
      await checkBudget(makeContext(), { usd: 6 });
      await flushNotices();
      // The counter is lost (a flush of the store) and crosses 50 % again in the same day.
      counters.rows.delete('budget:llm:usd_micros:perDay:tenant:tenant-1');
      await checkBudget(makeContext(), { usd: 6 });
      await flushNotices();
      expect(h.publish).toHaveBeenCalledTimes(1);
    });

    it('announces again in the next calendar period', async () => {
      setPolicies(policyWith('p', 10, { dailySpendLimit: 10, alertThresholds: [0.5], window: 'calendar', timeZone: 'UTC' }));
      await checkBudget(makeContext(), { usd: 6 });
      await flushNotices();
      vi.setSystemTime(new Date('2027-07-11T01:00:00Z'));
      await checkBudget(makeContext(), { usd: 6 });
      await flushNotices();
      expect(h.publish).toHaveBeenCalledTimes(2);
      const periods = h.publish.mock.calls.map(([event]) => (event as { data: { periodId: string } }).data.periodId);
      expect(periods).toEqual(['2027-07-10', '2027-07-11']);
      expect((h.publish.mock.calls[0][0] as { data: Record<string, unknown> }).data).toMatchObject({ period: 'calendar', timeZone: 'UTC' });
    });

    it('lets a rolling marker live as long as the counter, so the next window notifies again', async () => {
      setPolicies(thresholdPolicy());
      await checkBudget(makeContext(), { usd: 6 });
      await flushNotices();
      const marker = counters.calls.find((call) => call.key.startsWith('budget_notice:'));
      expect(marker?.windowSeconds).toBe(86400);
      vi.setSystemTime(new Date('2027-07-11T12:00:01Z'));
      await checkBudget(makeContext(), { usd: 6 });
      await flushNotices();
      expect(h.publish).toHaveBeenCalledTimes(2);
    });

    it('never publishes on a read', async () => {
      setPolicies(thresholdPolicy());
      counters.rows.set('budget:llm:usd_micros:perDay:tenant:tenant-1', { count: 6_000_000, resetAt: new Date(Date.now() + 3600_000) });
      await checkBudget(makeContext());
      await getBudgetUsage(makeContext());
      await flushNotices();
      expect(h.publish).not.toHaveBeenCalled();
      expect(noticeKeys(counters.rows)).toEqual([]);
    });

    it('ignores thresholds that are not fractions of the limit', async () => {
      setPolicies(policyWith('p', 10, { dailySpendLimit: 10, alertThresholds: [0, -1, 5, Number.NaN] }));
      await checkBudget(makeContext(), { usd: 9 });
      await flushNotices();
      expect(h.publish).not.toHaveBeenCalled();
    });
  });

  describe('limit_reached', () => {
    const limitPolicy = () => policyWith('p', 10, { dailySpendLimit: 10 });
    const limitEvents = () => h.publish.mock.calls.filter(([event]) => (event as { type: string }).type === 'spend_budget.limit_reached');

    it('fires on the debit that reaches the limit', async () => {
      setPolicies(limitPolicy());
      counters.rows.set('budget:llm:usd_micros:perDay:tenant:tenant-1', { count: 9_000_000, resetAt: new Date(Date.now() + 3600_000) });
      const result = await checkBudget(makeContext(), { usd: 1 });
      await flushNotices();
      expect(result.allowed).toBe(true);
      expect(limitEvents()).toHaveLength(1);
      expect((limitEvents()[0][0] as { data: Record<string, unknown> }).data).toMatchObject({ limitUsd: 10, usedUsd: 10 });
      expect((limitEvents()[0][0] as { data: Record<string, unknown> }).data).not.toHaveProperty('threshold');
    });

    it('fires when a pre-flight check is refused, and only once', async () => {
      setPolicies(limitPolicy());
      counters.rows.set('budget:llm:usd_micros:perDay:tenant:tenant-1', { count: 10_000_000, resetAt: new Date(Date.now() + 3600_000) });
      for (let i = 0; i < 3; i += 1) {
        const result = await checkBudget(makeContext());
        expect(result.allowed).toBe(false);
      }
      await flushNotices();
      expect(limitEvents()).toHaveLength(1);
    });

    it('is announced once when the crossing debit is followed by refusals', async () => {
      setPolicies(limitPolicy());
      counters.rows.set('budget:llm:usd_micros:perDay:tenant:tenant-1', { count: 9_500_000, resetAt: new Date(Date.now() + 3600_000) });
      const crossing = await checkBudget(makeContext(), { usd: 1 });
      expect(crossing.allowed).toBe(false);
      await checkBudget(makeContext());
      await flushNotices();
      expect(limitEvents()).toHaveLength(1);
    });
  });

  describe('failing notifications', () => {
    it('never change what the guard decides', async () => {
      setPolicies(policyWith('p', 10, { dailySpendLimit: 10, alertThresholds: [0.5] }));

      h.publish.mockRejectedValue(new Error('queue down'));
      const allowed = await checkBudget(makeContext(), { usd: 6 });
      expect(allowed.allowed).toBe(true);

      const denied = await checkBudget(makeContext(), { usd: 6 });
      expect(denied.allowed).toBe(false);
      expect(denied.reason).toMatch(/budget exceeded/i);
      await flushNotices();
    });

    it('survive a marker that cannot be written', async () => {
      setPolicies(policyWith('p', 10, { dailySpendLimit: 10, alertThresholds: [0.5] }));
      const increment = db.incrementRateLimit.getMockImplementation()!;
      db.incrementRateLimit.mockImplementation(async (key: string, windowSeconds: number, amount: number) => {
        if (key.startsWith('budget_notice:')) throw new Error('marker store down');
        return increment(key, windowSeconds, amount);
      });

      const allowed = await checkBudget(makeContext(), { usd: 6 });
      const denied = await checkBudget(makeContext(), { usd: 6 });
      await flushNotices();
      expect(allowed.allowed).toBe(true);
      expect(denied.allowed).toBe(false);
      expect(h.publish).not.toHaveBeenCalled();
    });
  });

  describe('getBudgetUsage', () => {
    it('reports the calendar period and when it resets', async () => {
      setPolicies(policyWith('p', 10, { dailySpendLimit: 10, monthlySpendLimit: 100, window: 'calendar', timeZone: 'Europe/Istanbul' }));
      const usage = await getBudgetUsage(makeContext());
      expect(usage.perDay).toMatchObject({
        window: 'calendar',
        timeZone: 'Europe/Istanbul',
        periodId: '2027-07-10',
        periodStart: '2027-07-09T21:00:00.000Z',
        resetsAt: '2027-07-10T21:00:00.000Z',
      });
      expect(usage.perMonth).toMatchObject({ periodId: '2027-07', periodStart: '2027-06-30T21:00:00.000Z', resetsAt: '2027-07-31T21:00:00.000Z' });
    });

    it('reports a rolling window with the counter reset time once it has been debited', async () => {
      setPolicies(policyWith('p', 10, { dailySpendLimit: 10 }));
      const before = await getBudgetUsage(makeContext());
      expect(before.perDay.window).toBe('rolling');
      expect(before.perDay.resetsAt).toBeUndefined();
      expect(before.perDay.periodId).toBeUndefined();

      counters.rows.set('budget:llm:usd_micros:perDay:tenant:tenant-1', { count: 2_000_000, resetAt: new Date('2027-07-11T03:00:00Z') });
      const after = await getBudgetUsage(makeContext());
      expect(after.perDay).toMatchObject({ usedUsd: 2, resetsAt: '2027-07-11T03:00:00.000Z' });
    });
  });
});
