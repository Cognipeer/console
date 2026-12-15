/**
 * GET /api/client/v1/spend/report?group_by_entity=… : the department and cost centre breakdowns.
 * The service is stubbed; the route (validation, the `cost_center` spelling, the row shape) is real.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ getSpendEntityBreakdown: vi.fn(), getSpendReport: vi.fn() }));

vi.mock('@/server/api/fastify-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/api/fastify-utils')>();
  return {
    ...actual,
    withClientApiRequestContext: (handler: (request: unknown, reply: unknown, auth: unknown) => unknown) =>
      (request: unknown, reply: unknown) => handler(request, reply, { tenantDbName: 'db', tenantId: 't1', projectId: 'p1' }),
    getApiTokenContextForRequest: vi.fn(async () => ({ tenantDbName: 'db', tenantId: 't1', projectId: 'p1' })),
  };
});
vi.mock('@/lib/services/spend', () => ({
  getSpendEntityBreakdown: h.getSpendEntityBreakdown,
  getSpendReport: h.getSpendReport,
}));

import { clientSpendApiPlugin } from '@/server/api/plugins/client-spend';
import { createFastifyApiTestApp } from '../helpers/fastify-api';

const totals = { requests: 10, errors: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 6 };
const bucket = (over: Record<string, unknown>) => ({
  id: null, bucket: 'value', people: 0, requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, topUsers: [], ...over,
});

describe('GET /api/client/v1/spend/report with group_by_entity', () => {
  beforeEach(() => {
    h.getSpendEntityBreakdown.mockReset();
    h.getSpendEntityBreakdown.mockResolvedValue({
      entity: 'costCenter',
      groupBy: 'user',
      fromDay: '2026-11-01',
      toDay: '2026-11-30',
      totals,
      entries: [],
      buckets: [
        bucket({ id: 'CC-100', people: 2, requests: 6, costUsd: 4, topUsers: [{ userId: 'u1', name: 'Ada', costUsd: 3 }] }),
        bucket({ bucket: 'unassigned', people: 1, requests: 3, costUsd: 1.5 }),
        bucket({ bucket: 'no_user', requests: 1, costUsd: 0.5 }),
      ],
    });
  });

  it('cost_center: one row per bucket, the id null for the unassigned and no_user buckets', async () => {
    const app = await createFastifyApiTestApp(clientSpendApiPlugin);
    const res = await app.inject({ method: 'GET', url: '/api/client/v1/spend/report?group_by_entity=cost_center' });
    expect(res.statusCode).toBe(200);
    // the request spells it cost_center, the service calls it costCenter
    expect(h.getSpendEntityBreakdown.mock.calls[0][1]).toMatchObject({ entity: 'costCenter' });
    const body = res.json();
    expect(body).toMatchObject({ object: 'spend.breakdown', group_by_entity: 'cost_center', total_cost: 6 });
    expect(body.breakdown.map((row: Record<string, unknown>) => [row.cost_center, row.bucket, row.people])).toEqual([
      ['CC-100', 'value', 2],
      [null, 'unassigned', 1],
      [null, 'no_user', 0],
    ]);
    expect(body.breakdown[0]).toMatchObject({ requests: 6, cost: 4, total_tokens: 0 });
    expect(body.breakdown[0]).not.toHaveProperty('department');
  });

  it('department: the id field is `department`', async () => {
    h.getSpendEntityBreakdown.mockResolvedValue({
      entity: 'department',
      groupBy: 'user',
      totals,
      entries: [],
      buckets: [bucket({ id: 'Sales', people: 3, costUsd: 6 })],
    });
    const app = await createFastifyApiTestApp(clientSpendApiPlugin);
    const res = await app.inject({ method: 'GET', url: '/api/client/v1/spend/report?group_by_entity=department&model=gpt' });
    expect(res.statusCode).toBe(200);
    expect(h.getSpendEntityBreakdown.mock.calls[0][1]).toMatchObject({ entity: 'department', modelKey: 'gpt' });
    expect(res.json().breakdown).toEqual([expect.objectContaining({ department: 'Sales', bucket: 'value', people: 3, cost: 6 })]);
  });

  it('refuses a value that is not an entity, and does not accept the internal spelling', async () => {
    const app = await createFastifyApiTestApp(clientSpendApiPlugin);
    for (const value of ['team', 'costCenter']) {
      const res = await app.inject({ method: 'GET', url: `/api/client/v1/spend/report?group_by_entity=${value}` });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain('cost_center');
    }
    expect(h.getSpendEntityBreakdown).not.toHaveBeenCalled();
  });

  it('still answers the per-user breakdown as before', async () => {
    h.getSpendEntityBreakdown.mockResolvedValue({
      entity: 'user',
      groupBy: 'user',
      totals,
      entries: [{ id: 'u1', name: 'Ada', label: 'ada@x.io', requests: 10, errors: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 6 }],
    });
    const app = await createFastifyApiTestApp(clientSpendApiPlugin);
    const res = await app.inject({ method: 'GET', url: '/api/client/v1/spend/report?group_by_entity=user' });
    expect(res.json()).toMatchObject({ group_by_entity: 'user', breakdown: [{ user_id: 'u1', name: 'Ada', cost: 6 }] });
  });
});
