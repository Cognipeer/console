/**
 * The tracing reads of the console API take `from` / `to` as ISO text or epoch milliseconds and hand the service
 * canonical ISO text; a bound that is not a date is a 400 before anything is read (on Postgres it was a 500).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/core/lifecycle', () => ({ isShuttingDown: vi.fn().mockReturnValue(false) }));
vi.mock('@/server/api/fastify-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/api/fastify-utils')>();
  return {
    ...actual,
    authorizeServiceForRequest: vi.fn(),
    requireProjectContextForRequest: vi.fn(),
    sendProjectContextError: vi.fn().mockReturnValue(null),
  };
});
// Who may see which session is the access module's own subject: here every row is visible.
vi.mock('@/server/api/plugins/agent-session-access', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/api/plugins/agent-session-access')>();
  return {
    ...actual,
    pageOfVisibleRows: vi.fn(async (_request: unknown, input: { start: unknown; limit: number; fetchPage: (p: unknown, n: number) => Promise<{ rows: unknown[]; after: (n: number) => unknown }> }) => {
      const page = await input.fetchPage(input.start, input.limit);
      return { restricted: false, rows: page.rows, next: page.after(page.rows.length) };
    }),
  };
});
vi.mock('@/lib/database', () => ({ getDatabase: vi.fn(), runWithTenantScope: vi.fn() }));
vi.mock('@/lib/services/agentTracing', () => ({
  AgentTracingService: {
    getAgentOverview: vi.fn(),
    getDashboardOverview: vi.fn(),
    getModelOverview: vi.fn(),
    listRecentAgents: vi.fn(),
    listSessions: vi.fn(),
    listThreads: vi.fn(),
  },
}));

import { AgentTracingService } from '@/lib/services/agentTracing';
import { requireProjectContextForRequest } from '@/server/api/fastify-utils';
import { tracingApiPlugin } from '@/server/api/plugins/tracing';
import { createFastifyApiTestApp } from '../helpers/fastify-api';

const mockFn = (fn: unknown) => fn as ReturnType<typeof vi.fn>;
let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;

/** Each read, with the service call it makes and where that call carries the bounds. */
const READS = [
  { name: 'sessions', path: '/api/tracing/sessions', service: () => AgentTracingService.listSessions, arg: 2 },
  { name: 'threads', path: '/api/tracing/threads', service: () => AgentTracingService.listThreads, arg: 2 },
  { name: 'dashboard', path: '/api/tracing/dashboard', service: () => AgentTracingService.getDashboardOverview, arg: 2 },
  { name: 'agents', path: '/api/tracing/agents', service: () => AgentTracingService.listRecentAgents, arg: 2 },
  { name: 'agent overview', path: '/api/tracing/agents/support/overview', service: () => AgentTracingService.getAgentOverview, arg: 3 },
  { name: 'model overview', path: '/api/tracing/models/gpt-x/overview', service: () => AgentTracingService.getModelOverview, arg: 3 },
] as const;

beforeEach(async () => {
  vi.clearAllMocks();
  mockFn(requireProjectContextForRequest).mockResolvedValue({
    projectId: 'proj-1',
    user: { _id: 'user-1', role: 'owner' },
    session: { tenantDbName: 'tenant_acme', tenantId: 'tenant-1', userId: 'user-1' },
  });
  mockFn(AgentTracingService.listSessions).mockResolvedValue({ sessions: [], total: 0 });
  mockFn(AgentTracingService.listThreads).mockResolvedValue({ threads: [], total: 0 });
  mockFn(AgentTracingService.getDashboardOverview).mockResolvedValue({});
  mockFn(AgentTracingService.listRecentAgents).mockResolvedValue({ agents: [], total: 0 });
  mockFn(AgentTracingService.getAgentOverview).mockResolvedValue({});
  mockFn(AgentTracingService.getModelOverview).mockResolvedValue({});
  app = await createFastifyApiTestApp(tracingApiPlugin);
});

afterEach(async () => {
  await app.close();
});

const get = (url: string) => app.inject({ method: 'GET', url, headers: { 'x-tenant-db-name': 'tenant_acme' } });

describe('tracing reads: from / to', () => {
  describe.each(READS)('$name', ({ path, service, arg }) => {
    it('hands the service canonical ISO text for ISO, offset, date-only and epoch-ms bounds', async () => {
      const res = await get(`${path}?from=${encodeURIComponent('2026-08-01T03:00:00+03:00')}&to=1754006400000`);
      expect(res.statusCode, res.body).toBe(200);
      expect(mockFn(service()).mock.calls[0][arg]).toMatchObject({
        from: '2026-08-01T00:00:00.000Z',
        to: '2025-08-01T00:00:00.000Z',
      });

      const dateOnly = await get(`${path}?from=2026-08-01`);
      expect(dateOnly.statusCode, dateOnly.body).toBe(200);
      expect(mockFn(service()).mock.calls[1][arg]).toMatchObject({ from: '2026-08-01T00:00:00.000Z' });
    });

    it.each([['from', 'notadate'], ['to', 'notadate'], ['from', '0000-01-01'], ['to', '99999999999999999']])(
      '?%s=%s is a 400 and reads nothing',
      async (field, value) => {
        const res = await get(`${path}?${field}=${encodeURIComponent(value)}`);
        expect(res.statusCode, res.body).toBe(400);
        expect(JSON.parse(res.body).error).toContain(`\`${field}\``);
        expect(mockFn(service())).not.toHaveBeenCalled();
      },
    );
  });

  it('the agent overview takes bucket=hour (and day), and refuses anything else', async () => {
    const hour = await get('/api/tracing/agents/support/overview?bucket=hour');
    expect(hour.statusCode, hour.body).toBe(200);
    expect(mockFn(AgentTracingService.getAgentOverview).mock.calls[0][3]).toMatchObject({ bucket: 'hour' });

    const day = await get('/api/tracing/agents/support/overview?bucket=day');
    expect(day.statusCode, day.body).toBe(200);
    expect(mockFn(AgentTracingService.getAgentOverview).mock.calls[1][3].bucket).toBeUndefined();

    const bad = await get('/api/tracing/agents/support/overview?bucket=minute');
    expect(bad.statusCode).toBe(400);
    expect(mockFn(AgentTracingService.getAgentOverview)).toHaveBeenCalledTimes(2);
  });

  it('a list without bounds reads without bounds', async () => {
    const res = await get('/api/tracing/threads');
    expect(res.statusCode).toBe(200);
    const filters = mockFn(AgentTracingService.listThreads).mock.calls[0][2];
    expect(filters.from).toBeUndefined();
    expect(filters.to).toBeUndefined();
  });

  it('the dashboard keeps the period window when no explicit bound is given', async () => {
    const res = await get('/api/tracing/dashboard?period=last_7_days');
    expect(res.statusCode).toBe(200);
    const filters = mockFn(AgentTracingService.getDashboardOverview).mock.calls[0][2];
    expect(Date.parse(filters.from)).toBeGreaterThan(Date.now() - 8 * 24 * 60 * 60 * 1000);
    expect(Date.parse(filters.to)).toBeLessThanOrEqual(Date.now());
  });

  it('the agent directory keeps its 30-day default', async () => {
    const res = await get('/api/tracing/agents');
    expect(res.statusCode).toBe(200);
    const filters = mockFn(AgentTracingService.listRecentAgents).mock.calls[0][2];
    expect(Date.parse(filters.from)).toBeGreaterThan(Date.now() - 31 * 24 * 60 * 60 * 1000);
    expect(filters.to).toBeUndefined();
  });
});
