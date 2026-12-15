/**
 * The client analytics overview applies the dashboard overview's per-section read checks: a token whose scope
 * or owner cannot read tracing, vector or models gets those sections blanked, like the dashboard's.
 * The service checks are stubbed per service; the route and the shared blanking are real.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  allowed: { models: true, vector: true, tracing: true } as Record<string, boolean>,
  getDashboardData: vi.fn(),
}));

vi.mock('@/server/api/fastify-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/api/fastify-utils')>();
  return {
    ...actual,
    withClientApiRequestContext: (handler: (request: unknown, reply: unknown, auth: unknown) => unknown) =>
      (request: unknown, reply: unknown) =>
        handler(request, reply, { tenantDbName: 'db', tenantId: 't1', projectId: 'p1' }),
    authorizeServiceForRequest: vi.fn(async (_request: unknown, service: string) => ({ allowed: h.allowed[service] })),
  };
});
vi.mock('@/lib/services/dashboard/dashboardService', () => ({ getDashboardData: h.getDashboardData }));

import { clientAnalyticsApiPlugin } from '@/server/api/plugins/client-analytics';
import { createFastifyApiTestApp } from '../helpers/fastify-api';

const dashboardData = () => ({
  stats: {
    models: { total: 3, llm: 2, embedding: 1 },
    vectors: { providers: 1, indexes: 4 },
    tracing: { totalSessions: 9, totalTokens: 100, activeSessions: 1 },
    apiCalls: { total: 50, trend: 5 },
  },
  recentActivity: [{ id: 'a' }],
  recentSessions: [{ id: 's1', agentName: 'Agent' }],
  daily: [{ date: '2026-11-01' }],
});

describe('GET /api/client/v1/analytics/overview', () => {
  beforeEach(() => {
    h.allowed = { models: true, vector: true, tracing: true };
    h.getDashboardData.mockImplementation(async () => dashboardData());
  });

  it('keeps every section for a caller that can read all three services', async () => {
    const app = await createFastifyApiTestApp(clientAnalyticsApiPlugin);
    const body = (await app.inject({ method: 'GET', url: '/api/client/v1/analytics/overview' })).json();
    expect(body.recent_sessions).toHaveLength(1);
    expect(body.stats.tracing.totalSessions).toBe(9);
    expect(body.stats.vectors.indexes).toBe(4);
  });

  it('blanks tracing and vector sections the caller cannot read', async () => {
    h.allowed = { models: true, vector: false, tracing: false };
    const app = await createFastifyApiTestApp(clientAnalyticsApiPlugin);
    const res = await app.inject({ method: 'GET', url: '/api/client/v1/analytics/overview' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.recent_sessions).toEqual([]);
    expect(body.daily).toEqual([]);
    expect(body.stats.tracing).toEqual({ totalSessions: 0, totalTokens: 0, activeSessions: 0 });
    expect(body.stats.vectors).toEqual({ providers: 0, indexes: 0 });
    expect(body.stats.models.total).toBe(3);
  });
});
