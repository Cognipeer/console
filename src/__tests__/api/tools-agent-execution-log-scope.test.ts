/**
 * An agent run that uses a tenant-wide tool (stored without a project) logs the execution under the INVOKING
 * project, as the dashboard does with its active project. Another project then reads neither its rows nor its
 * payloads: list, count and aggregate of the tool's logs are per project.
 *
 * Real SQLite, the real `buildBoundTools` path, the live Fastify plugin; only the upstream fetch is stubbed.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'cognipeer-tool-agent-logs-'));
process.env.DB_PROVIDER = 'sqlite';
process.env.SQLITE_DATA_DIR = tmpRoot;
process.env.MAIN_DB_NAME = 'tool_agent_logs_main';

const state = vi.hoisted(() => ({ activeProjectId: 'p1' }));
const fetchMock = vi.hoisted(() => ({ safeFetch: vi.fn() }));

// The tool service reads an answer through the real capped reader, so only the network call is replaced.
vi.mock('@/lib/security/outboundFetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/security/outboundFetch')>()),
  safeFetch: fetchMock.safeFetch,
}));
vi.mock('@/lib/services/projects/projectContext', () => ({
  ProjectContextError: class extends Error {
    status = 400;
  },
  resolveProjectContext: vi.fn(async (ctx: { tenantId: string; userId: string }) => ({
    projectId: state.activeProjectId,
    project: { _id: state.activeProjectId, tenantId: ctx.tenantId, name: 'Active', key: 'active', status: 'active' },
    user: { _id: ctx.userId, tenantId: ctx.tenantId, email: 'owner@example.com', role: 'owner', status: 'active' },
    userProject: null,
  })),
  requireProjectContext: vi.fn(),
}));

import { reloadConfig } from '@/lib/core/config';
import { disconnectDatabase, getDatabase, type DatabaseProvider } from '@/lib/database';
import { parseOpenApiToActions } from '@/lib/services/tools';
import { buildBoundTools } from '@/lib/services/agents/agentBoundTools';
import { toolsApiPlugin } from '@/server/api/plugins/tools';
import { createFastifyApiTestApp } from '../helpers/fastify-api';

const TENANT_DB_NAME = 'tool_agent_logs_tenant';
const TENANT_ID = 'tenant-tool-agent-logs';
const HEADERS: Record<string, string> = {
  'x-tenant-db-name': TENANT_DB_NAME,
  'x-tenant-id': TENANT_ID,
  'x-tenant-slug': 'toolagent',
  'x-user-id': 'pending',
  'x-user-email': 'owner@example.com',
  'x-user-role': 'owner',
  'x-license-type': 'FREE',
};

const SPEC = JSON.stringify({
  openapi: '3.0.0',
  info: { title: 'Upstream', version: '1.0.0' },
  servers: [{ url: 'https://api.example.com/v1' }],
  paths: { '/ping': { get: { operationId: 'ping' } } },
});

let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
let db: DatabaseProvider;
let toolId = '';
let actionKey = '';

/** One agent run of project `projectId` that calls the bound tool once. */
async function agentRun(projectId: string) {
  const guard = { protect: (_meta: unknown, fn: unknown) => fn } as never;
  const { tools } = await buildBoundTools(
    TENANT_DB_NAME, TENANT_ID, projectId,
    [{ source: 'tool', sourceKey: 'wide-tool', toolNames: [actionKey] }],
    ((def: Record<string, unknown>) => ({ ...def })) as never,
    z,
    guard,
  );
  expect(tools).toHaveLength(1);
  await (tools[0] as unknown as { func: (a: Record<string, unknown>) => Promise<unknown> }).func({});
}

async function readAll(activeProjectId: string) {
  state.activeProjectId = activeProjectId;
  const logsRes = await app.inject({ method: 'GET', url: `/api/tools/${toolId}/logs`, headers: HEADERS });
  expect(logsRes.statusCode, logsRes.body).toBe(200);
  const detailRes = await app.inject({ method: 'GET', url: `/api/tools/${toolId}?includeAggregate=true`, headers: HEADERS });
  expect(detailRes.statusCode, detailRes.body).toBe(200);
  const body = logsRes.json() as { logs: Array<{ projectId?: string | null }>; total: number };
  return {
    rows: body.logs,
    total: body.total,
    aggregateTotal: (detailRes.json().aggregate as { totalRequests: number }).totalRequests,
  };
}

async function waitForLogs(count: number) {
  for (let i = 0; i < 50; i++) {
    const rows = await db.listToolRequestLogs('wide-tool', {});
    if (rows.length >= count) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('request logs were not written');
}

beforeAll(async () => {
  reloadConfig();
  fetchMock.safeFetch.mockImplementation(async () => new Response(JSON.stringify({ secret: 'p2-only-payload' }), {
    headers: { 'content-type': 'application/json' },
  }));
  db = await getDatabase();
  await db.createTenant({ companyName: 'Logs', slug: 'toolagent', dbName: TENANT_DB_NAME, licenseType: 'FREE', ownerId: 'pending' });
  await db.switchToTenant(TENANT_DB_NAME);
  const owner = await db.createUser({
    tenantId: TENANT_ID, email: 'owner@example.com', name: 'Owner', password: '$2b$10$x', role: 'owner', licenseId: 'FREE', features: [],
  });
  HEADERS['x-user-id'] = String(owner._id);
  const parsed = parseOpenApiToActions(SPEC);
  actionKey = parsed.actions[0].key;
  // A tenant-wide tool: stored without a project.
  const tool = await db.createTool({
    tenantId: TENANT_ID, key: 'wide-tool', name: 'Wide', type: 'openapi', status: 'active',
    actions: parsed.actions, openApiSpec: parsed.normalizedSpec, upstreamBaseUrl: parsed.baseUrl,
    upstreamAuth: { type: 'none' }, createdBy: 'u',
  } as never);
  toolId = String(tool._id);
  app = await createFastifyApiTestApp(toolsApiPlugin);
}, 60_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await app?.close();
  await disconnectDatabase();
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('an agent run of one project using a tenant-wide tool', () => {
  it('stamps the invoking project; another project reads none of it, the invoking project reads it', async () => {
    await agentRun('p2');
    await waitForLogs(1);

    const stored = await db.listToolRequestLogs('wide-tool', {});
    expect(stored).toHaveLength(1);
    expect(stored[0].projectId).toBe('p2');

    const p1 = await readAll('p1');
    expect(p1.total).toBe(0);
    expect(p1.rows).toHaveLength(0);
    expect(p1.aggregateTotal).toBe(0);

    const p2 = await readAll('p2');
    expect(p2.total).toBe(1);
    expect(p2.rows).toHaveLength(1);
    expect(p2.aggregateTotal).toBe(1);
  });
});
