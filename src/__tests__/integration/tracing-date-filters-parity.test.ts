/**
 * Tracing reads with a `from` / `to` bound, through the live routes, on every provider (SQLite, MongoDB, and Postgres
 * when PARITY_POSTGRES_URL is set).
 *
 * The defect being pinned: the routes handed the query text to the providers as it was. MongoDB reads text with
 * `new Date(text)`, so it worked there; the Postgres and SQLite thread lists called `.toISOString()` on it
 * (`GET /client/v1/tracing/threads?from=2026-08-01T00:00:00.000Z` → 500 "filters.from.toISOString is not a function"),
 * and Postgres failed on any text it cannot read as a timestamp (epoch milliseconds, `notadate` → 500). The bounds are
 * now parsed once at the route: ISO text and epoch milliseconds filter the same rows on every provider, anything else
 * is a 400.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  projectContext: vi.fn(),
  tokens: new Map<string, unknown>(),
}));

import type { DatabaseProvider } from '@/lib/database';
vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    runWithTenantScope: async (tenantDbName: string, fn: (db: DatabaseProvider) => unknown) => {
      const db: DatabaseProvider = await hoisted.getDatabase();
      return db.runWithTenant?.(tenantDbName, () => fn(db));
    },
  };
});

vi.mock('@/lib/services/apiTokenAuth', () => {
  class ApiTokenAuthError extends Error {
    status: number;
    constructor(message: string, status = 401) {
      super(message);
      this.name = 'ApiTokenAuthError';
      this.status = status;
    }
  }
  return {
    ApiTokenAuthError,
    requireApiTokenFromHeader: async (header: string | null) => {
      const ctx = hoisted.tokens.get(String(header).replace(/^Bearer /, ''));
      if (!ctx) throw new ApiTokenAuthError('Invalid API token', 401);
      return ctx;
    },
  };
});

// The console routes' signed-in project context is the seeded tenant's owner.
vi.mock('@/server/api/fastify-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/api/fastify-utils')>();
  return { ...actual, requireProjectContextForRequest: hoisted.projectContext };
});

import { drainPendingTasks } from '@/lib/core/asyncTask';
import { __resetEntityMetricsRollupForTests, flushEntityMetricsRollup } from '@/lib/services/entityMetrics/entityMetricsRollup';
import { flushUsageRollup } from '@/lib/services/usage/usageRollup';
import { clientTracingApiPlugin } from '@/server/api/plugins/client-tracing';
import { tracingApiPlugin } from '@/server/api/plugins/tracing';
import { createFastifyApiTestApp } from '../helpers/fastify-api';
import { describeForEachProvider } from './db-parity.helper';

const DAY_MS = 24 * 60 * 60 * 1000;

describeForEachProvider('tracing reads with from / to bounds', (getDb) => {
  let db: DatabaseProvider;
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
  let token = '';
  let consoleHeaders: Record<string, string> = {};
  let run = 0;
  const agent = 'date-filter-agent';
  let sessionId = '';
  let threadId = '';

  beforeEach(async () => {
    run += 1;
    hoisted.getDatabase.mockImplementation(async () => getDb());
    hoisted.tokens.clear();
    __resetEntityMetricsRollupForTests();
    db = getDb();

    const slug = `datefilter-${Date.now()}-${run}-${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'Date Filter', slug, dbName, licenseType: 'ENTERPRISE', ownerId: 'pending' });
    const tenantId = String(tenant._id);
    const { owner, projectId } = await db.runWithTenant!(dbName, async () => ({
      owner: await db.createUser({
        tenantId, email: 'owner@datefilter.io', name: 'Owner', password: '$2b$10$x', role: 'owner', licenseId: 'ENTERPRISE', features: [],
      }),
      projectId: String((await db.createProject({ tenantId, key: 'main', name: 'Main', createdBy: 'test' }))._id),
    }));
    token = `tok-datefilter-${run}`;
    hoisted.tokens.set(token, {
      token,
      tokenRecord: { _id: `${token}-id`, userId: String(owner._id), servicePermissions: null, projectId },
      tenant: { licenseType: 'ENTERPRISE' },
      tenantId,
      tenantSlug: slug,
      tenantDbName: dbName,
      projectId,
      user: owner,
    });
    // The signed-in session the console routes' access checks read (the gateway sets these headers).
    consoleHeaders = {
      'x-tenant-db-name': dbName,
      'x-tenant-id': tenantId,
      'x-tenant-slug': slug,
      'x-user-email': 'owner@datefilter.io',
      'x-user-id': String(owner._id),
      'x-user-role': 'owner',
      'x-license-type': 'ENTERPRISE',
    };
    hoisted.projectContext.mockResolvedValue({
      projectId,
      user: owner,
      session: { tenantDbName: dbName, tenantId, userId: String(owner._id), role: 'owner' },
    });

    app = await createFastifyApiTestApp(async (instance) => {
      await instance.register(clientTracingApiPlugin);
      await instance.register(tracingApiPlugin);
    });
    await app.ready();

    // One session of one thread, started now (the providers stamp createdAt on write, so the window is around now).
    sessionId = `sess-datefilter-${run}`;
    threadId = `thread-datefilter-${run}`;
    const startedAt = new Date().toISOString();
    const ingest = await app.inject({
      method: 'POST',
      url: '/api/client/v1/tracing/sessions',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: JSON.stringify({
        sessionId, threadId, agent: { name: agent }, startedAt, endedAt: startedAt,
        events: [{
          id: `evt-${run}`, type: 'ai_call', status: 'success', model: 'gpt-x', inputTokens: 10, outputTokens: 5,
          durationMs: 100, sequence: 1, timestamp: startedAt,
        }],
      }),
    });
    expect(ingest.statusCode, ingest.body).toBe(200);
    await drainPendingTasks();
    await flushEntityMetricsRollup();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    await drainPendingTasks();
    await flushUsageRollup();
    __resetEntityMetricsRollupForTests();
  });

  const clientGet = (url: string) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
  const consoleGet = (url: string) => app.inject({ method: 'GET', url, headers: consoleHeaders });
  const qs = (bounds: Record<string, string>) => new URLSearchParams(bounds).toString();

  const threadIdsOf = (body: string) => (JSON.parse(body).threads as Array<{ threadId: string }>).map((thread) => thread.threadId);
  const sessionIdsOf = (body: string) => (JSON.parse(body).sessions as Array<{ sessionId: string }>).map((session) => session.sessionId);

  /** Bounds around the seeded session in every accepted form, and whether each window holds it. */
  function windows(): Array<{ bounds: Record<string, string>; holds: boolean }> {
    const now = Date.now();
    const dayAgo = new Date(now - DAY_MS);
    const dayAhead = new Date(now + DAY_MS);
    const twoDaysAgo = new Date(now - 2 * DAY_MS).toISOString().slice(0, 10);
    return [
      { bounds: { from: dayAgo.toISOString() }, holds: true },
      { bounds: { from: dayAhead.toISOString() }, holds: false },
      { bounds: { to: dayAgo.toISOString() }, holds: false },
      { bounds: { to: dayAhead.toISOString() }, holds: true },
      { bounds: { from: dayAgo.toISOString(), to: dayAhead.toISOString() }, holds: true },
      // An offset instead of Z: the same instant.
      { bounds: { from: dayAgo.toISOString().replace('Z', '+00:00') }, holds: true },
      { bounds: { from: String(dayAgo.getTime()), to: String(dayAhead.getTime()) }, holds: true },
      { bounds: { from: String(dayAhead.getTime()) }, holds: false },
      { bounds: { from: twoDaysAgo }, holds: true },
    ];
  }

  it('the client thread list filters by ISO, offset, date-only and epoch-ms bounds (the QA repro is a 200)', async () => {
    const repro = await clientGet('/api/client/v1/tracing/threads?from=2026-08-01T00:00:00.000Z');
    expect(repro.statusCode, repro.body).toBe(200);
    const reproTo = await clientGet('/api/client/v1/tracing/threads?to=2026-08-01T00:00:00.000Z');
    expect(reproTo.statusCode, reproTo.body).toBe(200);

    for (const { bounds, holds } of windows()) {
      const res = await clientGet(`/api/client/v1/tracing/threads?${qs(bounds)}`);
      expect(res.statusCode, `${JSON.stringify(bounds)}: ${res.body}`).toBe(200);
      expect(threadIdsOf(res.body), JSON.stringify(bounds)).toEqual(holds ? [threadId] : []);
    }
  });

  it('the console thread and session lists filter by the same bounds', async () => {
    for (const { bounds, holds } of windows()) {
      const threads = await consoleGet(`/api/tracing/threads?${qs(bounds)}`);
      expect(threads.statusCode, `${JSON.stringify(bounds)}: ${threads.body}`).toBe(200);
      expect(threadIdsOf(threads.body), JSON.stringify(bounds)).toEqual(holds ? [threadId] : []);

      const sessions = await consoleGet(`/api/tracing/sessions?${qs(bounds)}`);
      expect(sessions.statusCode, `${JSON.stringify(bounds)}: ${sessions.body}`).toBe(200);
      expect(sessionIdsOf(sessions.body), JSON.stringify(bounds)).toEqual(holds ? [sessionId] : []);
    }
  });

  it('the dashboard, agent directory and agent / model overviews answer 200 for ISO and epoch-ms bounds', async () => {
    const dayAgo = Date.now() - DAY_MS;
    const dayAhead = Date.now() + DAY_MS;
    for (const bounds of [
      { from: new Date(dayAgo).toISOString(), to: new Date(dayAhead).toISOString() },
      { from: String(dayAgo), to: String(dayAhead) },
    ]) {
      const dashboard = await consoleGet(`/api/tracing/dashboard?${qs(bounds)}`);
      expect(dashboard.statusCode, dashboard.body).toBe(200);
      expect(JSON.parse(dashboard.body).analytics.totals.sessionsCount).toBe(1);

      const agents = await consoleGet(`/api/tracing/agents?${qs(bounds)}`);
      expect(agents.statusCode, agents.body).toBe(200);
      expect((JSON.parse(agents.body).agents as Array<{ name: string }>).map((row) => row.name)).toEqual([agent]);

      const agentOverview = await consoleGet(`/api/tracing/agents/${agent}/overview?${qs(bounds)}`);
      expect(agentOverview.statusCode, agentOverview.body).toBe(200);
      const modelOverview = await consoleGet(`/api/tracing/models/gpt-x/overview?${qs(bounds)}`);
      expect(modelOverview.statusCode, modelOverview.body).toBe(200);
    }

    const empty = await consoleGet(`/api/tracing/dashboard?${qs({ from: new Date(dayAhead).toISOString() })}`);
    expect(empty.statusCode, empty.body).toBe(200);
    expect(JSON.parse(empty.body).analytics.totals.sessionsCount).toBe(0);
  });

  it('a bound that is not a date is a 400 on every read', async () => {
    const urls = [
      '/api/tracing/sessions',
      '/api/tracing/threads',
      '/api/tracing/dashboard',
      '/api/tracing/agents',
      `/api/tracing/agents/${agent}/overview`,
      '/api/tracing/models/gpt-x/overview',
    ];
    for (const [field, value] of [['from', 'notadate'], ['to', 'notadate'], ['from', '0000-01-01']]) {
      const client = await clientGet(`/api/client/v1/tracing/threads?${field}=${value}`);
      expect(client.statusCode, client.body).toBe(400);
      expect(JSON.parse(client.body).error).toContain(`\`${field}\``);
      for (const url of urls) {
        const res = await consoleGet(`${url}?${field}=${value}`);
        expect(res.statusCode, `${url}?${field}=${value}: ${res.body}`).toBe(400);
      }
    }
  });
});
