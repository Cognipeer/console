/**
 * /api/client/v1/budgets and /budgets/status: the counting period (`window`,
 * `time_zone`) and the alert thresholds. The quota service and its validation
 * are real; the token context and the guard's usage read are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockDb } from '../helpers/db.mock';

const h = vi.hoisted(() => ({
  db: null as unknown,
  role: 'owner',
  getBudgetUsage: vi.fn(),
}));

vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(async () => h.db),
  runWithTenantScope: vi.fn(async (_name: string, fn: (db: unknown) => unknown) => fn(h.db)),
}));
vi.mock('@/lib/core/cache', () => ({
  getCache: vi.fn(async () => ({ get: vi.fn(), set: vi.fn(), del: vi.fn() })),
}));
vi.mock('@/lib/quota', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/quota')>()),
  getBudgetUsage: (...args: unknown[]) => h.getBudgetUsage(...args),
}));
vi.mock('@/server/api/fastify-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/api/fastify-utils')>();
  return {
    ...actual,
    withClientApiRequestContext: (handler: (request: unknown, reply: unknown) => unknown) => handler,
    getApiTokenContextForRequest: vi.fn(async () => ({
      tenantDbName: 'tenant_acme',
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      tenant: { licenseType: 'ENTERPRISE' },
      tokenRecord: { _id: 'tok-1', userId: 'user-1' },
      user: { role: h.role },
    })),
  };
});

import { clientSpendApiPlugin } from '@/server/api/plugins/client-spend';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';

type BudgetBody = Record<string, unknown>;

describe('client spend API: budgets', () => {
  let db: ReturnType<typeof createMockDb>;
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;

  const storedPolicy = (overrides: Record<string, unknown> = {}) => ({
    _id: 'b-1',
    tenantId: 'tenant-1',
    projectId: 'proj-1',
    scope: 'tenant',
    domain: 'llm',
    priority: 100,
    enabled: true,
    label: 'Cap',
    limits: { budget: { monthlySpendLimit: 100, window: 'calendar', timeZone: 'Europe/Istanbul', alertThresholds: [0.8] } },
    ...overrides,
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    h.role = 'owner';
    db = createMockDb();
    h.db = db;
    db.createQuotaPolicy.mockImplementation(async (p: object) => ({ _id: 'b-new', ...p }) as never);
    db.updateQuotaPolicy.mockImplementation(async (id: string, _t: string, data: object) => ({ ...storedPolicy(), _id: id, ...data }) as never);
    db.listQuotaPolicies.mockResolvedValue([storedPolicy()] as never);
    app = await createFastifyApiTestApp(clientSpendApiPlugin);
  });

  afterEach(async () => {
    await app.close();
  });

  const call = (method: 'POST' | 'PATCH' | 'GET' | 'DELETE', url: string, body?: unknown) =>
    app.inject({
      method,
      url: `/api/client/v1${url}`,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, payload: JSON.stringify(body) }),
    });
  const stored = () => (db.createQuotaPolicy.mock.calls[0][0] as unknown as { limits: { budget: Record<string, unknown> } }).limits.budget;
  const updated = () => (db.updateQuotaPolicy.mock.calls[0][2] as { limits: { budget: Record<string, unknown> } }).limits.budget;

  describe('POST /budgets', () => {
    it('creates a calendar budget and returns its window and time zone', async () => {
      const res = await call('POST', '/budgets', { monthly_limit_usd: 100, window: 'calendar', time_zone: 'Europe/Istanbul', alert_thresholds: [0.5, 0.8] });
      expect(res.statusCode).toBe(201);
      expect(parseJsonBody<BudgetBody>(res.body)).toMatchObject({
        object: 'budget', window: 'calendar', time_zone: 'Europe/Istanbul', alert_thresholds: [0.5, 0.8],
      });
      expect(stored()).toMatchObject({ monthlySpendLimit: 100, window: 'calendar', timeZone: 'Europe/Istanbul' });
    });

    it('defaults to a rolling window with no time zone', async () => {
      const res = await call('POST', '/budgets', { daily_limit_usd: 10 });
      expect(res.statusCode).toBe(201);
      expect(parseJsonBody<BudgetBody>(res.body)).toMatchObject({ window: 'rolling', time_zone: null });
      expect(stored()).not.toHaveProperty('window');
    });

    it('drops the time zone of a rolling budget', async () => {
      await call('POST', '/budgets', { daily_limit_usd: 10, window: 'rolling', time_zone: 'Europe/Istanbul' });
      expect(stored()).not.toHaveProperty('timeZone');
    });

    it('reports a calendar budget without a zone as UTC', async () => {
      const res = await call('POST', '/budgets', { daily_limit_usd: 10, window: 'calendar' });
      expect(parseJsonBody<BudgetBody>(res.body)).toMatchObject({ window: 'calendar', time_zone: 'UTC' });
    });

    it('refuses an unknown window or time zone with a code', async () => {
      const window = await call('POST', '/budgets', { daily_limit_usd: 10, window: 'weekly' });
      expect(window.statusCode).toBe(400);
      expect(parseJsonBody<BudgetBody>(window.body).code).toBe('invalid_budget_window');

      const zone = await call('POST', '/budgets', { daily_limit_usd: 10, window: 'calendar', time_zone: 'Mars/Olympus' });
      expect(zone.statusCode).toBe(400);
      expect(parseJsonBody<BudgetBody>(zone.body).code).toBe('invalid_time_zone');
      expect(db.createQuotaPolicy).not.toHaveBeenCalled();
    });

    it('stores thresholds sorted and de-duplicated, dropping non-numeric entries as documented', async () => {
      const res = await call('POST', '/budgets', { daily_limit_usd: 10, alert_thresholds: [1, 'nope', 0.5, 0.5] });
      expect(res.statusCode).toBe(201);
      expect(stored().alertThresholds).toEqual([0.5, 1]);
    });

    it.each([[[80]], [[0]], [[-0.5]], [[0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 0.95]]])(
      'refuses thresholds %j with invalid_alert_thresholds',
      async (thresholds) => {
        const res = await call('POST', '/budgets', { daily_limit_usd: 10, alert_thresholds: thresholds });
        expect(res.statusCode).toBe(400);
        expect(parseJsonBody<BudgetBody>(res.body).code).toBe('invalid_alert_thresholds');
        expect(db.createQuotaPolicy).not.toHaveBeenCalled();
      },
    );

    it('still needs an owner or admin token', async () => {
      h.role = 'user';
      const res = await call('POST', '/budgets', { daily_limit_usd: 10 });
      expect(res.statusCode).toBe(403);
    });
  });

  describe('PATCH /budgets/:budgetId', () => {
    it('changes the window and zone and keeps the rest', async () => {
      const res = await call('PATCH', '/budgets/b-1', { window: 'calendar', time_zone: 'America/Chicago' });
      expect(res.statusCode).toBe(200);
      expect(updated()).toMatchObject({ monthlySpendLimit: 100, window: 'calendar', timeZone: 'America/Chicago', alertThresholds: [0.8] });
      expect(parseJsonBody<BudgetBody>(res.body)).toMatchObject({ window: 'calendar', time_zone: 'America/Chicago' });
    });

    it('switching to rolling drops the stored zone', async () => {
      const res = await call('PATCH', '/budgets/b-1', { window: 'rolling' });
      expect(res.statusCode).toBe(200);
      expect(updated()).not.toHaveProperty('timeZone');
      expect(parseJsonBody<BudgetBody>(res.body)).toMatchObject({ window: 'rolling', time_zone: null });
    });

    it('clears the zone with null (the window then counts in UTC)', async () => {
      await call('PATCH', '/budgets/b-1', { time_zone: null });
      expect(updated()).toMatchObject({ window: 'calendar' });
      expect(updated()).not.toHaveProperty('timeZone');
    });

    it('does not touch the period when the body does not mention it', async () => {
      await call('PATCH', '/budgets/b-1', { monthly_limit_usd: 150 });
      expect(updated()).toMatchObject({ monthlySpendLimit: 150, window: 'calendar', timeZone: 'Europe/Istanbul' });
    });

    it('refuses out-of-range thresholds and an unknown zone', async () => {
      const thresholds = await call('PATCH', '/budgets/b-1', { alert_thresholds: [3] });
      expect(thresholds.statusCode).toBe(400);
      expect(parseJsonBody<BudgetBody>(thresholds.body).code).toBe('invalid_alert_thresholds');

      const zone = await call('PATCH', '/budgets/b-1', { time_zone: 'Nowhere/Land' });
      expect(zone.statusCode).toBe(400);
      expect(parseJsonBody<BudgetBody>(zone.body).code).toBe('invalid_time_zone');
      expect(db.updateQuotaPolicy).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /budgets/:budgetId', () => {
    it('removes a budget policy of the project', async () => {
      db.deleteQuotaPolicy.mockResolvedValue(true as never);
      const res = await call('DELETE', '/budgets/b-1');
      expect(res.statusCode).toBe(200);
      expect(parseJsonBody<BudgetBody>(res.body)).toEqual({ deleted: true, id: 'b-1' });
    });

    it('answers 404 for an id that is not a budget', async () => {
      const res = await call('DELETE', '/budgets/other');
      expect(res.statusCode).toBe(404);
    });
  });

  describe('GET /budgets', () => {
    it('lists the window fields of each budget', async () => {
      const res = await call('GET', '/budgets');
      expect(res.statusCode).toBe(200);
      expect(parseJsonBody<{ data: BudgetBody[] }>(res.body).data[0]).toMatchObject({
        id: 'b-1', window: 'calendar', time_zone: 'Europe/Istanbul',
      });
    });

    it('shows a budget stored before windows existed as rolling', async () => {
      db.listQuotaPolicies.mockResolvedValue([storedPolicy({ limits: { budget: { dailySpendLimit: 5 } } })] as never);
      const res = await call('GET', '/budgets');
      expect(parseJsonBody<{ data: BudgetBody[] }>(res.body).data[0]).toMatchObject({ window: 'rolling', time_zone: null });
    });
  });

  describe('GET /budgets/status', () => {
    it('adds the period of each window', async () => {
      h.getBudgetUsage.mockResolvedValue({
        configured: true,
        perDay: {
          limitUsd: 10, usedUsd: 2, remainingUsd: 8, window: 'calendar', timeZone: 'Europe/Istanbul',
          periodId: '2027-07-10', periodStart: '2027-07-09T21:00:00.000Z', resetsAt: '2027-07-10T21:00:00.000Z',
        },
        perMonth: { limitUsd: null, usedUsd: 0, remainingUsd: null, window: 'rolling' },
        alertThresholds: [0.8],
      });
      const res = await call('GET', '/budgets/status?domain=llm');
      expect(res.statusCode).toBe(200);
      const body = parseJsonBody<Record<string, Record<string, unknown>>>(res.body);
      expect(body.per_day).toEqual({
        limit_usd: 10, used_usd: 2, remaining_usd: 8, window: 'calendar', time_zone: 'Europe/Istanbul',
        period_id: '2027-07-10', period_start: '2027-07-09T21:00:00.000Z', resets_at: '2027-07-10T21:00:00.000Z',
      });
      expect(body.per_month).toEqual({
        limit_usd: null, used_usd: 0, remaining_usd: null, window: 'rolling', time_zone: null,
        period_id: null, period_start: null, resets_at: null,
      });
    });
  });
});
