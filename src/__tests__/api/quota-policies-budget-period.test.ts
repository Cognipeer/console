/**
 * /api/quota/policies — the budget part of a limit: spend limits, the counting
 * period (rolling or a calendar day / month in a time zone) and alert thresholds
 * are checked when the policy is written, and stored in one normal form.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockDb } from '../helpers/db.mock';

const h = vi.hoisted(() => ({ db: null as unknown }));

vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(async () => h.db),
  runWithTenantScope: vi.fn(async (_name: string, fn: (db: unknown) => unknown) => fn(h.db)),
}));
vi.mock('@/lib/core/cache', () => ({
  getCache: vi.fn(async () => ({ get: vi.fn(), set: vi.fn(), del: vi.fn() })),
}));

import { quotaApiPlugin } from '@/server/api/plugins/quota';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';

const TENANT = 'tenant-1';
const OWNER = {
  'content-type': 'application/json',
  'x-license-type': 'STARTER',
  'x-tenant-db-name': 'tenant_acme',
  'x-tenant-id': TENANT,
  'x-tenant-slug': 'acme',
  'x-user-email': 'owner@acme.test',
  'x-user-id': 'owner-1',
  'x-user-role': 'owner',
};

describe('quota policy API: budgets', () => {
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
  let db: ReturnType<typeof createMockDb>;

  beforeEach(async () => {
    vi.clearAllMocks();
    db = createMockDb();
    h.db = db;
    db.findUserById.mockResolvedValue({ _id: 'owner-1', role: 'owner', tenantId: TENANT, email: 'owner@acme.test', name: 'Owner' } as never);
    db.findProjectById.mockResolvedValue({ _id: 'proj-1', tenantId: TENANT, name: 'p', key: 'p' } as never);
    db.createQuotaPolicy.mockImplementation(async (p: object) => ({ _id: 'new-policy', ...p }) as never);
    db.updateQuotaPolicy.mockImplementation(async (id: string, _t: string, data: object) => ({ _id: id, tenantId: TENANT, ...data }) as never);
    db.listQuotaPolicies.mockResolvedValue([
      { _id: 'existing', tenantId: TENANT, projectId: 'proj-1', scope: 'tenant', domain: 'llm', priority: 1, enabled: true, limits: {} },
    ] as never);
    app = await createFastifyApiTestApp(quotaApiPlugin);
  });

  afterEach(async () => {
    await app.close();
  });

  const post = (budget: unknown) =>
    app.inject({
      method: 'POST',
      url: '/api/quota/policies?projectId=proj-1',
      headers: OWNER,
      payload: JSON.stringify({ scope: 'tenant', domain: 'llm', limits: { budget } }),
    });
  const patch = (budget: unknown) =>
    app.inject({
      method: 'PATCH',
      url: '/api/quota/policies/existing?projectId=proj-1',
      headers: OWNER,
      payload: JSON.stringify({ limits: { budget } }),
    });
  const storedBudget = () => (db.createQuotaPolicy.mock.calls[0][0] as unknown as { limits: { budget: Record<string, unknown> } }).limits.budget;
  const codeOf = (res: { body: string }) => parseJsonBody<{ code: string }>(res.body).code;

  describe('spend limits', () => {
    it('accepts zero, a positive amount and -1 (unlimited)', async () => {
      expect((await post({ dailySpendLimit: 0, monthlySpendLimit: 250.5 })).statusCode).toBe(201);
      expect((await post({ dailySpendLimit: -1 })).statusCode).toBe(201);
    });

    it.each([
      ['negative', -5],
      ['text', '10'],
      ['an object', { amount: 10 }],
    ])('refuses a %s limit', async (_name, value) => {
      const res = await post({ dailySpendLimit: value });
      expect(res.statusCode).toBe(400);
      expect(codeOf(res)).toBe('invalid_spend_limit');
      expect(db.createQuotaPolicy).not.toHaveBeenCalled();
    });
  });

  describe('period', () => {
    it('stores a calendar window with its time zone', async () => {
      const res = await post({ monthlySpendLimit: 100, window: 'calendar', timeZone: 'Europe/Istanbul' });
      expect(res.statusCode).toBe(201);
      expect(storedBudget()).toMatchObject({ window: 'calendar', timeZone: 'Europe/Istanbul' });
    });

    it('accepts UTC and leaves a calendar window without a zone to count in UTC', async () => {
      expect((await post({ monthlySpendLimit: 100, window: 'calendar', timeZone: 'UTC' })).statusCode).toBe(201);
      expect((await post({ monthlySpendLimit: 100, window: 'calendar' })).statusCode).toBe(201);
    });

    it('refuses an unknown window and an unknown time zone', async () => {
      const window = await post({ monthlySpendLimit: 100, window: 'weekly' });
      expect(window.statusCode).toBe(400);
      expect(codeOf(window)).toBe('invalid_budget_window');

      const zone = await post({ monthlySpendLimit: 100, window: 'calendar', timeZone: 'Mars/Olympus' });
      expect(zone.statusCode).toBe(400);
      expect(codeOf(zone)).toBe('invalid_time_zone');
    });

    it('drops the time zone of a rolling budget, so switching back to rolling never fails', async () => {
      expect((await post({ monthlySpendLimit: 100, window: 'rolling', timeZone: 'Mars/Olympus' })).statusCode).toBe(201);
      expect(storedBudget()).not.toHaveProperty('timeZone');

      const update = await patch({ monthlySpendLimit: 100, window: 'rolling', timeZone: 'Europe/Istanbul' });
      expect(update.statusCode).toBe(200);
      const stored = (db.updateQuotaPolicy.mock.calls[0][2] as { limits: { budget: Record<string, unknown> } }).limits.budget;
      expect(stored).not.toHaveProperty('timeZone');
    });

    it('keeps a budget without a window as it was written (rolling)', async () => {
      await post({ dailySpendLimit: 10 });
      expect(storedBudget()).toEqual({ dailySpendLimit: 10 });
    });
  });

  describe('alert thresholds', () => {
    it('stores fractions de-duplicated and sorted', async () => {
      expect((await post({ dailySpendLimit: 10, alertThresholds: [1, 0.8, 0.5, 0.8] })).statusCode).toBe(201);
      expect(storedBudget().alertThresholds).toEqual([0.5, 0.8, 1]);
    });

    it.each([
      ['zero', [0]],
      ['negative', [-0.1]],
      ['above 1 (a percentage, not a fraction)', [80]],
      ['not a number', ['0.5']],
      ['not a list', 0.5],
    ])('refuses a threshold that is %s', async (_name, value) => {
      const res = await post({ dailySpendLimit: 10, alertThresholds: value });
      expect(res.statusCode).toBe(400);
      expect(codeOf(res)).toBe('invalid_alert_thresholds');
    });

    it('allows at most 10', async () => {
      const ten = Array.from({ length: 10 }, (_, i) => (i + 1) / 10);
      expect((await post({ dailySpendLimit: 10, alertThresholds: ten })).statusCode).toBe(201);
      const res = await post({ dailySpendLimit: 10, alertThresholds: [...ten, 0.05] });
      expect(res.statusCode).toBe(400);
      expect(codeOf(res)).toBe('invalid_alert_thresholds');
    });

    it('is checked on an update too', async () => {
      const res = await patch({ dailySpendLimit: 10, alertThresholds: [2] });
      expect(res.statusCode).toBe(400);
      expect(codeOf(res)).toBe('invalid_alert_thresholds');
      expect(db.updateQuotaPolicy).not.toHaveBeenCalled();
    });
  });
});
