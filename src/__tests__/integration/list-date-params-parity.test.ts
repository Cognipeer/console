/**
 * `from` / `to` of the console's log and metrics reads (RAG, reranker, MCP, tools, guardrails, models, inference
 * monitoring), through the live routes, on every provider (SQLite, MongoDB, and Postgres when PARITY_POSTGRES_URL is
 * set).
 *
 * The defect being pinned: the routes handed `new Date(query.from)` to the services unchecked. A value that is not a
 * date became an Invalid Date, which Postgres and SQLite failed on (a 500) and MongoDB read as 1970-01-01 (a 200 with a
 * meaningless result). The bounds are now parsed once at the route (lib/utils/dateQueryParam.ts): ISO text, a calendar
 * day and epoch milliseconds are read the same way on every provider, and anything else answers 400.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  projectContext: vi.fn(),
}));

import type { DatabaseProvider } from '@/lib/database';
vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    getTenantDatabase: async (tenantDbName: string) => {
      const db: DatabaseProvider = await hoisted.getDatabase();
      await db.switchToTenant(tenantDbName);
      return db;
    },
    runWithTenantScope: async (tenantDbName: string, fn: (db: DatabaseProvider) => unknown) => {
      const db: DatabaseProvider = await hoisted.getDatabase();
      return db.runWithTenant?.(tenantDbName, () => fn(db));
    },
  };
});

// The console routes' signed-in project context is the seeded tenant's owner.
vi.mock('@/server/api/fastify-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/api/fastify-utils')>();
  return { ...actual, requireProjectContextForRequest: hoisted.projectContext };
});

import { guardrailsApiPlugin } from '@/server/api/plugins/guardrails';
import { inferenceMonitoringApiPlugin } from '@/server/api/plugins/inference-monitoring';
import { mcpApiPlugin } from '@/server/api/plugins/mcp';
import { modelsApiPlugin } from '@/server/api/plugins/models';
import { ragApiPlugin } from '@/server/api/plugins/rag';
import { rerankerApiPlugin } from '@/server/api/plugins/reranker';
import { toolsApiPlugin } from '@/server/api/plugins/tools';
import { createFastifyApiTestApp } from '../helpers/fastify-api';
import { describeForEachProvider } from './db-parity.helper';

/** Bounds every provider reads: ISO text, a calendar day, epoch milliseconds. */
const GOOD_RANGES = [
  'from=2026-08-01T00:00:00.000Z&to=2026-08-31T23:59:59.999Z',
  'from=2026-08-01&to=2026-08-31',
  'from=1785542400000&to=1788220799999',
];
/** Bounds that are not dates. */
const BAD_RANGES = ['from=notadate', 'to=notadate', 'from=2026-13-45', 'to=99999999999999999', 'from=undefined'];

describeForEachProvider('log and metrics reads with from / to', (getDb) => {
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
  let consoleHeaders: Record<string, string> = {};
  let paths: string[] = [];
  let run = 0;

  beforeEach(async () => {
    run += 1;
    hoisted.getDatabase.mockImplementation(async () => getDb());
    const db = getDb();

    const slug = `dates-${Date.now()}-${run}-${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'Dates', slug, dbName, licenseType: 'ENTERPRISE', ownerId: 'pending' });
    const tenantId = String(tenant._id);
    const by = 'test';

    const seeded = await db.runWithTenant!(dbName, async () => {
      const owner = await db.createUser({
        tenantId, email: 'owner@dates.io', name: 'Owner', password: '$2b$10$x', role: 'owner', licenseId: 'ENTERPRISE', features: [],
      });
      const projectId = String((await db.createProject({ tenantId, key: 'main', name: 'Main', createdBy: by }))._id);
      await db.createRagModule({
        tenantId, projectId, key: 'rag-1', name: 'RAG', embeddingModelKey: 'e', vectorProviderKey: 'v', vectorIndexKey: 'i',
        chunkConfig: { strategy: 'recursive_character', chunkSize: 100, chunkOverlap: 10 }, status: 'active', createdBy: by,
      });
      await db.createReranker({
        tenantId, projectId, key: 'rerank-1', name: 'Reranker', strategy: 'heuristic', config: {}, status: 'active', createdBy: by,
      });
      const mcp = await db.createMcpServer({
        tenantId, projectId, key: 'mcp-1', name: 'MCP', sourceType: 'openapi', tools: [], status: 'active',
        endpointSlug: `mcp-${slug}`, createdBy: by,
      } as never);
      const tool = await db.createTool({
        tenantId, projectId, key: 'tool-1', name: 'Tool', type: 'openapi', status: 'active', actions: [], createdBy: by,
      });
      const guardrail = await db.createGuardrail({
        tenantId, projectId, key: 'guard-1', name: 'Guardrail', type: 'preset', target: 'input', action: 'block', enabled: true,
        createdBy: by,
      });
      const model = await db.createModel({
        tenantId, projectId, name: 'Model', key: `m-${slug}`, providerKey: 'prov', providerDriver: 'openai', category: 'llm',
        modelId: 'gpt-x', settings: {}, pricing: { inputTokenPer1M: 1, outputTokenPer1M: 2 }, createdBy: by,
      });
      await db.createInferenceServer({
        tenantId, key: 'vllm-1', name: 'vLLM', type: 'vllm', baseUrl: 'http://x', pollIntervalSeconds: 30, status: 'active', createdBy: by,
      } as never);
      return {
        owner, projectId, mcpId: String(mcp._id), toolId: String(tool._id), guardrailId: String(guardrail._id), modelId: String(model._id),
      };
    });

    consoleHeaders = {
      'x-tenant-db-name': dbName,
      'x-tenant-id': tenantId,
      'x-tenant-slug': slug,
      'x-user-email': 'owner@dates.io',
      'x-user-id': String(seeded.owner._id),
      'x-user-role': 'owner',
      'x-license-type': 'ENTERPRISE',
    };
    hoisted.projectContext.mockResolvedValue({
      projectId: seeded.projectId,
      user: seeded.owner,
      session: { tenantDbName: dbName, tenantId, userId: String(seeded.owner._id), role: 'owner', userRole: 'owner' },
    });
    paths = [
      '/api/rag/modules/rag-1/usage',
      '/api/rag/modules/rag-1/queries',
      '/api/rag/modules/rag-1/score-distribution',
      '/api/reranker/rerank-1/runs',
      `/api/mcp/${seeded.mcpId}/logs`,
      `/api/tools/${seeded.toolId}/logs`,
      `/api/guardrails/${seeded.guardrailId}/evaluations`,
      `/api/models/${seeded.modelId}/logs`,
      `/api/models/${seeded.modelId}/usage`,
      `/api/models/${seeded.modelId}/usage/breakdown`,
      '/api/inference-monitoring/servers/vllm-1/metrics',
    ];

    app = await createFastifyApiTestApp(async (instance) => {
      await instance.register(ragApiPlugin);
      await instance.register(rerankerApiPlugin);
      await instance.register(mcpApiPlugin);
      await instance.register(toolsApiPlugin);
      await instance.register(guardrailsApiPlugin);
      await instance.register(modelsApiPlugin);
      await instance.register(inferenceMonitoringApiPlugin);
    });
    await app.ready();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  it('reads ISO text, a calendar day and epoch milliseconds on every route', async () => {
    for (const path of paths) {
      for (const range of GOOD_RANGES) {
        const res = await app.inject({ method: 'GET', url: `${path}?${range}`, headers: consoleHeaders });
        expect(res.statusCode, `${path}?${range}: ${res.body}`).toBe(200);
      }
    }
  });

  it('answers 400 naming the bound for a value that is not a date', async () => {
    for (const path of paths) {
      for (const range of BAD_RANGES) {
        const res = await app.inject({ method: 'GET', url: `${path}?${range}`, headers: consoleHeaders });
        expect(res.statusCode, `${path}?${range}: ${res.body}`).toBe(400);
        const field = range.slice(0, range.indexOf('='));
        expect(JSON.parse(res.body).error, `${path}?${range}`).toContain(`\`${field}\``);
      }
    }
  });
});
