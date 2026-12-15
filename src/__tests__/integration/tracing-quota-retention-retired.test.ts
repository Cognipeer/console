/**
 * Tracing ingest never deletes stored traces, whatever a quota policy says. A
 * quota policy used to carry `quotas.maxTracingRetentionDays`, and both client
 * tracing ingest routes hard-deleted every session older than that (0 = all of
 * them) on the tenant's next ingest, with no dry run and no record. Traces now
 * age out only under the tenant's retention policy (`src/lib/retention`).
 *
 * On every backend: a policy that still stores the limit leaves old sessions and
 * their events in place on both ingest routes; the policy API leaves the limit out
 * on read, refuses it on write, and an edit sent back from a read drops it from the row.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

// Policies must be read fresh: each test stores its own.
process.env.QUOTA_POLICY_CACHE_TTL_SECONDS = '0';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  tokens: new Map<string, unknown>(),
}));

import type { DatabaseProvider, IQuotaPolicy } from '@/lib/database';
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

import { drainPendingTasks } from '@/lib/core/asyncTask';
import { reloadConfig } from '@/lib/core/config';
import { __resetEntityMetricsRollupForTests, flushEntityMetricsRollup } from '@/lib/services/entityMetrics/entityMetricsRollup';
import {
  QuotaPolicyValidationError,
  assertValidQuotaPolicy,
  listQuotaPolicies,
  updateQuotaPolicy,
} from '@/lib/services/quota/quotaService';
import { flushUsageRollup } from '@/lib/services/usage/usageRollup';
import { clientTracingApiPlugin } from '@/server/api/plugins/client-tracing';
import { createFastifyApiTestApp } from '../helpers/fastify-api';
import { describeForEachProvider } from './db-parity.helper';

beforeAll(() => reloadConfig());
afterAll(() => {
  delete process.env.QUOTA_POLICY_CACHE_TTL_SECONDS;
  reloadConfig();
});

const DAY_MS = 86_400_000;

describeForEachProvider('tracing: the quota retention limit is retired', (getDb) => {
  let db: DatabaseProvider;
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
  let run = 0;
  let token: string;
  let dbName: string;
  let tenantId: string;
  let projectId: string;
  let policyId: string;

  const inTenant = <T>(fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  beforeEach(async () => {
    run += 1;
    hoisted.getDatabase.mockImplementation(async () => getDb());
    hoisted.tokens.clear();
    __resetEntityMetricsRollupForTests();
    db = getDb();

    const slug = `trr-${Date.now()}-${run}-${Math.random().toString(36).slice(2, 6)}`;
    dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'R', slug, dbName, licenseType: 'ENTERPRISE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    const owner = await inTenant(() => db.createUser({
      tenantId, email: `owner@${slug}.io`, name: 'Owner', password: '$2b$10$x', role: 'owner', licenseId: 'ENTERPRISE', features: [],
    }));
    projectId = String((await inTenant(() => db.createProject({ tenantId, key: 'main', name: 'Main', createdBy: 'test' })))._id);

    // A policy stored before the limit was retired: 0 days used to mean "delete every trace".
    const policy = await inTenant(() => db.createQuotaPolicy({
      tenantId,
      projectId,
      scope: 'tenant',
      domain: 'tracing',
      priority: 10,
      enabled: true,
      label: 'legacy tracing limits',
      limits: { quotas: { maxTracingSessions: 500, maxTracingRetentionDays: 0 } },
    } as unknown as Omit<IQuotaPolicy, '_id'>));
    policyId = String(policy._id);

    token = `tok-${slug}`;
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

    app = await createFastifyApiTestApp(async (instance) => {
      await instance.register(clientTracingApiPlugin);
    });
    await app.ready();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
    await drainPendingTasks();
    await flushUsageRollup();
    await flushEntityMetricsRollup();
    __resetEntityMetricsRollupForTests();
  });

  const post = (url: string, payload: unknown) => app.inject({
    method: 'POST',
    url,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    payload: JSON.stringify(payload),
  });

  /** A finished session (and one event) from 400 days ago, as an earlier ingest left it. */
  async function seedOldSession(sessionId: string) {
    const startedAt = new Date(Date.now() - 400 * DAY_MS);
    await inTenant(async () => {
      await db.createAgentTracingSession({
        sessionId, tenantId, projectId, agentName: 'old-agent', status: 'success',
        startedAt, endedAt: new Date(startedAt.getTime() + 1_000), durationMs: 1_000,
      });
      await db.createAgentTracingEvent({
        sessionId, tenantId, projectId, id: `${sessionId}-e1`, type: 'ai_call', status: 'success', sequence: 1, timestamp: startedAt,
      });
    });
  }

  async function expectOldSessionKept(sessionId: string) {
    const stored = await inTenant(() => db.findAgentTracingSessionById(sessionId, projectId));
    expect(stored?.sessionId).toBe(sessionId);
    const events = await inTenant(() => db.listAgentTracingEvents(sessionId, projectId));
    expect(events.map((event) => event.id)).toEqual([`${sessionId}-e1`]);
  }

  it('session ingest keeps traces older than the retired limit', async () => {
    const oldId = `old-${run}`;
    await seedOldSession(oldId);

    const now = new Date().toISOString();
    const response = await post('/api/client/v1/tracing/sessions', {
      sessionId: `new-${run}`, agent: { name: 'new-agent' }, startedAt: now, endedAt: now,
      events: [{ id: 'n1', type: 'ai_call', status: 'success', model: 'gpt-x', inputTokens: 10, outputTokens: 5, sequence: 1, timestamp: now }],
    });
    expect(response.statusCode, response.body).toBe(200);
    await drainPendingTasks();

    await expectOldSessionKept(oldId);
    expect((await inTenant(() => db.findAgentTracingSessionById(`new-${run}`, projectId)))?.sessionId).toBe(`new-${run}`);
  });

  it('OTLP ingest keeps traces older than the retired limit', async () => {
    const oldId = `old-otlp-${run}`;
    await seedOldSession(oldId);

    const nano = (ms: number) => String(BigInt(ms) * BigInt(1_000_000));
    const attr = (key: string, value: string) => ({ key, value: { stringValue: value } });
    const at = Date.now();
    const response = await post('/api/client/v1/traces', {
      resourceSpans: [{
        resource: { attributes: [attr('service.name', 'otlp-agent'), attr('cognipeer.session.id', `new-otlp-${run}`)] },
        scopeSpans: [{
          spans: [{
            traceId: `trace-${run}-aaaaaaaaaaaaaaaa`, spanId: 'root', name: 'agent_session',
            startTimeUnixNano: nano(at - 2_000), endTimeUnixNano: nano(at - 1_000),
          }],
        }],
      }],
    });
    expect(response.statusCode, response.body).toBe(200);
    await drainPendingTasks();

    await expectOldSessionKept(oldId);
    expect((await inTenant(() => db.findAgentTracingSessionById(`new-otlp-${run}`, projectId)))?.sessionId).toBe(`new-otlp-${run}`);
  });

  it('the policy API leaves the retired limit out, refuses it, and an edit drops it from the row', async () => {
    const [listed] = await listQuotaPolicies(dbName, tenantId, { projectId });
    expect(listed?._id).toBe(policyId);
    expect(listed.limits.quotas).toEqual({ maxTracingSessions: 500 });

    for (const existing of [null, (await inTenant(() => db.listQuotaPolicies(tenantId, projectId)))[0]]) {
      const refused = await assertValidQuotaPolicy(dbName, tenantId, {
        scope: 'tenant',
        domain: 'tracing',
        limits: { quotas: { maxTracingRetentionDays: 30 } as never },
      }, existing).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(QuotaPolicyValidationError);
      expect(refused).toMatchObject({ code: 'retired_limit', status: 400 });
    }

    // The console sends back the limits it read: accepted, and the stored row loses the limit.
    await expect(assertValidQuotaPolicy(dbName, tenantId, { limits: listed.limits }, null)).resolves.toBeUndefined();
    const updated = await updateQuotaPolicy(dbName, tenantId, policyId, { limits: listed.limits }, projectId);
    expect(updated?.limits.quotas).toEqual({ maxTracingSessions: 500 });
    const [row] = await inTenant(() => db.listQuotaPolicies(tenantId, projectId));
    expect(row.limits.quotas).toEqual({ maxTracingSessions: 500 });
  });
});
