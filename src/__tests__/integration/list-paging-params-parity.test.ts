/**
 * List endpoints with a `?limit=` / `?skip=` that is not a usable number, through the live routes, on every provider
 * (SQLite, MongoDB, and Postgres when PARITY_POSTGRES_URL is set).
 *
 * The defect being pinned: the routes parsed the value with parseInt / Number and passed NaN or a negative number on
 * to the database. Postgres answered `column "NaN" does not exist` (`LIMIT NaN` written into the SQL text) and
 * `OFFSET must not be negative` — a 500. A limit that is not a whole number of at least 1 now falls back to the
 * route's default and a skip below 0 to 0, the way the console already treated a `?limit=` it could not read.
 *
 * Lists whose limit is optional (browser session events, OCR job items): a skip with no usable limit pages from the
 * skip to the end. SQLite only takes OFFSET after a LIMIT — `… OFFSET 1` alone is `near "OFFSET": syntax error`, a
 * 500 — so the provider writes `LIMIT -1 OFFSET n` there.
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

import { analysisApiPlugin } from '@/server/api/plugins/analysis';
import { browserApiPlugin } from '@/server/api/plugins/browser';
import { clientBrowserApiPlugin } from '@/server/api/plugins/client-browser';
import { clientOcrJobsApiPlugin } from '@/server/api/plugins/client-ocr-jobs';
import { ocrJobsApiPlugin } from '@/server/api/plugins/ocr-jobs';
import { createFastifyApiTestApp } from '../helpers/fastify-api';
import { describeForEachProvider } from './db-parity.helper';

const BAD_PAGING = ['limit=abc', 'skip=-1', 'limit=-5&skip=-10', 'limit=1e400&skip=abc', 'limit=0'];

/** Paging of an optional-limit list of three rows (0, 1, 2) → the rows of the page. */
const OPTIONAL_LIMIT_PAGES: Array<[string, number[]]> = [
  ['skip=1', [1, 2]],
  ['limit=-1&skip=1', [1, 2]],
  ['limit=0&skip=1', [1, 2]],
  ['limit=abc&skip=1', [1, 2]],
  ['limit=&skip=1', [1, 2]],
  ['limit=1&skip=1', [1]],
  ['limit=-1&skip=-1', [0, 1, 2]],
  ['limit=2', [0, 1]],
  ['skip=5', []],
];

describeForEachProvider('list endpoints with unusable limit / skip', (getDb) => {
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
  let token = '';
  let consoleHeaders: Record<string, string> = {};
  let run = 0;
  let tenant = { tenantId: '', projectId: '', dbName: '' };

  beforeEach(async () => {
    run += 1;
    hoisted.getDatabase.mockImplementation(async () => getDb());
    hoisted.tokens.clear();
    const db = getDb();

    const slug = `paging-${Date.now()}-${run}-${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tenant_${slug}`;
    const tenantId = String((await db.createTenant({ companyName: 'Paging', slug, dbName, licenseType: 'ENTERPRISE', ownerId: 'pending' }))._id);
    const { owner, projectId } = await db.runWithTenant!(dbName, async () => ({
      owner: await db.createUser({
        tenantId, email: 'owner@paging.io', name: 'Owner', password: '$2b$10$x', role: 'owner', licenseId: 'ENTERPRISE', features: [],
      }),
      projectId: String((await db.createProject({ tenantId, key: 'main', name: 'Main', createdBy: 'test' }))._id),
    }));
    tenant = { tenantId, projectId, dbName };
    token = `tok-paging-${run}`;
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
    consoleHeaders = {
      'x-tenant-db-name': dbName,
      'x-tenant-id': tenantId,
      'x-tenant-slug': slug,
      'x-user-email': 'owner@paging.io',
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
      await instance.register(analysisApiPlugin);
      await instance.register(browserApiPlugin);
      await instance.register(clientBrowserApiPlugin);
      await instance.register(ocrJobsApiPlugin);
      await instance.register(clientOcrJobsApiPlugin);
    });
    await app.ready();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  it.each([
    ['/api/analysis/conversations', 'conversations'],
    ['/api/analysis/runs', 'runs'],
    ['/api/browser/flow-runs', 'runs'],
  ])('console %s answers 200 for every unusable limit / skip', async (path, listKey) => {
    for (const paging of BAD_PAGING) {
      const res = await app.inject({ method: 'GET', url: `${path}?${paging}`, headers: consoleHeaders });
      expect(res.statusCode, `${path}?${paging}: ${res.body}`).toBe(200);
      expect(Array.isArray(JSON.parse(res.body)[listKey]), `${path}?${paging}`).toBe(true);
    }
  });

  it('client /client/v1/browser/flow-runs answers 200 for every unusable limit / skip', async () => {
    for (const paging of BAD_PAGING) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/client/v1/browser/flow-runs?${paging}`,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode, `?${paging}: ${res.body}`).toBe(200);
      expect(Array.isArray(JSON.parse(res.body).runs), `?${paging}`).toBe(true);
    }
  });

  /** Three session events (sequence 0-2) and three OCR job items (index 0-2) in the tenant's project. */
  async function seedOptionalLimitLists(): Promise<{ sessionId: string; jobId: string }> {
    const db = getDb();
    const { tenantId, projectId, dbName } = tenant;
    return db.runWithTenant!(dbName, async () => {
      const browserId = String((await db.createBrowser({
        tenantId, projectId, key: 'b1', name: 'b1', status: 'active', createdBy: 'u1',
      } as never))._id);
      const sessionId = String((await db.createBrowserSession({
        tenantId, projectId, browserId, sessionKey: 's1', status: 'running', config: { headless: true }, createdBy: 'u1',
      } as never))._id);
      for (let sequence = 0; sequence < 3; sequence += 1) {
        await db.createBrowserSessionEvent({ tenantId, projectId, sessionId, sequence, type: 'goto' } as never);
      }
      const jobId = String((await db.createOcrJob({
        tenantId, projectId, name: 'job', status: 'active', bucketKey: 'docs', ocrModelKey: 'ocr-1', outputs: ['full_text'],
        itemsTotal: 3, itemsProcessed: 0, itemsFailed: 0, createdBy: 'u1',
      } as never))._id);
      await db.createOcrJobItems([0, 1, 2].map((index) => ({
        tenantId, jobId, index, source: { kind: 'bucket', bucketKey: 'docs', objectKey: `f${index}.pdf` }, fileName: `f${index}.pdf`, status: 'pending',
      })) as never);
      return { sessionId, jobId };
    });
  }

  it.each([
    ['console session events', (ids: { sessionId: string }) => `/api/browser/sessions/${ids.sessionId}/events`, 'events', 'sequence', false],
    ['client session events', (ids: { sessionId: string }) => `/api/client/v1/browser/sessions/${ids.sessionId}/events`, 'events', 'sequence', true],
    ['console OCR job items', (ids: { jobId: string }) => `/api/ocr-jobs/${ids.jobId}/items`, 'items', 'index', false],
    ['client OCR job items', (ids: { jobId: string }) => `/api/client/v1/ocr-jobs/${ids.jobId}/items`, 'items', 'index', true],
  ] as const)('%s: a skip with no usable limit pages to the end', async (_name, pathOf, listKey, field, client) => {
    const ids = await seedOptionalLimitLists();
    const headers = client ? { authorization: `Bearer ${token}` } : consoleHeaders;
    for (const [paging, expected] of OPTIONAL_LIMIT_PAGES) {
      const url = `${pathOf(ids)}?${paging}`;
      const res = await app.inject({ method: 'GET', url, headers });
      expect(res.statusCode, `${url}: ${res.body}`).toBe(200);
      const rows = JSON.parse(res.body)[listKey] as Array<Record<string, unknown>>;
      expect(rows.map((row) => row[field]), url).toEqual(expected);
    }
  });

  it('provider lists with an optional limit page from a skip given without a usable limit', async () => {
    const db = getDb();
    const { tenantId, projectId, dbName } = tenant;
    const { sessionId, jobId } = await seedOptionalLimitLists();
    await db.runWithTenant!(dbName, async () => {
      for (let n = 1; n <= 3; n += 1) {
        await db.createAgentVersion({
          tenantId, projectId, agentId: 'agent-paging', agentKey: 'bot', version: n,
          snapshot: { name: 'bot', config: {}, status: 'active' }, publishedBy: 'u1',
        } as never);
        await db.createAgentConversation({ tenantId, projectId, agentKey: 'bot', title: `c${n}`, messages: [], createdBy: 'u1' } as never);
        await db.createConfigAuditLog({ tenantId, configKey: 'k-paging', action: 'update', version: n, performedBy: 'u1' } as never);
      }
      await db.createBatchJobItems([0, 1, 2].map((index) => ({
        tenantId, batchId: 'batch-paging', index, customId: `c-${index}`, requestBody: { model: 'm', messages: [] }, status: 'pending',
      })) as never);
      await db.createWebhookDeliveries([0, 1, 2].map((n) => ({
        tenantId, projectId, endpointId: 'ep-paging', eventId: `evt-${n}`, eventType: 'session.idled', payload: { id: `evt-${n}` },
        status: 'pending', attempts: 0, nextAttemptAt: new Date(), createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)),
      })) as never);

      for (const options of [{ skip: 1 }, { limit: 0, skip: 1 }, { limit: Number.NaN, skip: 1 }]) {
        const label = `limit=${options.limit} skip=1`;
        expect((await db.listAgentVersions('agent-paging', options)).versions.map((v) => v.version), label).toEqual([2, 1]);
        expect(await db.listAgentConversations('bot', options), label).toHaveLength(2);
        expect((await db.listBatchJobItems('batch-paging', options)).map((i) => i.index), label).toEqual([1, 2]);
        expect((await db.listBrowserSessionEvents(sessionId, options)).map((e) => e.sequence), label).toEqual([1, 2]);
        expect(await db.listConfigAuditLogs('k-paging', options), label).toHaveLength(2);
        expect((await db.listOcrJobItems(jobId, options)).map((i) => i.index), label).toEqual([1, 2]);
        expect(await db.listWebhookDeliveries('ep-paging', options), label).toHaveLength(2);
      }
    });
  });
});
