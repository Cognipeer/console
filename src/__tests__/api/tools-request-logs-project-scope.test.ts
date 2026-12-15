/**
 * Tool request logs are read in one project scope. Tool keys are unique per project, so another project of
 * the tenant may hold a tool with the same key.
 *  - a project-owned tool reads the rows of its own project;
 *  - a tenant-wide tool (no project) reads the rows of the ACTIVE project only; rows written without a project
 *    stay out of project views.
 *
 * Real SQLite, the live Fastify plugin; the by-id lookup is stubbed to hand back the tool under test.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'cognipeer-tool-logs-scope-'));
process.env.DB_PROVIDER = 'sqlite';
process.env.SQLITE_DATA_DIR = tmpRoot;
process.env.MAIN_DB_NAME = 'tool_logs_scope_main';

const state = vi.hoisted(() => ({ activeProjectId: 'p1' }));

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
import { toolsApiPlugin } from '@/server/api/plugins/tools';
import { createFastifyApiTestApp } from '../helpers/fastify-api';

const TENANT_DB_NAME = 'tool_logs_scope_tenant';
const TENANT_ID = 'tenant-tool-logs-scope';
const HEADERS: Record<string, string> = {
  'x-tenant-db-name': TENANT_DB_NAME,
  'x-tenant-id': TENANT_ID,
  'x-tenant-slug': 'toollogs',
  'x-user-id': 'pending',
  'x-user-email': 'owner@example.com',
  'x-user-role': 'owner',
  'x-license-type': 'FREE',
};

let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
let db: DatabaseProvider;

async function seed(toolKey: string, projectId: string | undefined, status: 'success' | 'error') {
  await db.createToolRequestLog({
    tenantId: TENANT_ID, projectId, toolKey, actionKey: 'run', actionName: 'Run', status,
    errorMessage: status === 'error' ? 'failed' : undefined,
  });
}

function stubTool(tool: { _id: string; key: string; projectId?: string }) {
  const now = new Date();
  return vi.spyOn(db as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>, 'findToolById')
    .mockResolvedValue({
      tenantId: TENANT_ID, name: tool.key, type: 'openapi', status: 'active', actions: [], createdBy: 'u',
      createdAt: now, updatedAt: now, ...tool,
    });
}

async function readAll(toolId: string, activeProjectId: string) {
  state.activeProjectId = activeProjectId;
  const logsRes = await app.inject({ method: 'GET', url: `/api/tools/${toolId}/logs`, headers: HEADERS });
  expect(logsRes.statusCode, logsRes.body).toBe(200);
  const detailRes = await app.inject({ method: 'GET', url: `/api/tools/${toolId}?includeAggregate=true`, headers: HEADERS });
  expect(detailRes.statusCode, detailRes.body).toBe(200);
  const body = logsRes.json() as { logs: Array<{ projectId?: string | null; status: string }>; total: number };
  return {
    rows: body.logs,
    total: body.total,
    aggregateTotal: (detailRes.json().aggregate as { totalRequests: number }).totalRequests,
  };
}

beforeAll(async () => {
  reloadConfig();
  db = await getDatabase();
  await db.createTenant({ companyName: 'Logs', slug: 'toollogs', dbName: TENANT_DB_NAME, licenseType: 'FREE', ownerId: 'pending' });
  await db.switchToTenant(TENANT_DB_NAME);
  const owner = await db.createUser({
    tenantId: TENANT_ID, email: 'owner@example.com', name: 'Owner', password: '$2b$10$x', role: 'owner', licenseId: 'FREE', features: [],
  });
  HEADERS['x-user-id'] = String(owner._id);
  app = await createFastifyApiTestApp(toolsApiPlugin);

  // A tenant-wide tool: executed from p1 (success + error), from p2, plus a historical row of no project.
  await seed('wide', 'p1', 'success');
  await seed('wide', 'p1', 'error');
  await seed('wide', 'p2', 'success');
  await seed('wide', undefined, 'success');
  // The same key in two projects.
  await seed('dup', 'p1', 'success');
  await seed('dup', 'p2', 'success');
  await seed('dup', 'p2', 'error');
}, 60_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await app?.close();
  await disconnectDatabase();
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('tool request logs of a tenant-wide tool (no project)', () => {
  it('shows the active project executions (success and error) in list, count and aggregate', async () => {
    const spy = stubTool({ _id: 'wide-1', key: 'wide' });
    try {
      const p1 = await readAll('wide-1', 'p1');
      expect(p1.total).toBe(2);
      expect(p1.rows).toHaveLength(2);
      expect(p1.aggregateTotal).toBe(2);
      expect(p1.rows.map((r) => r.status).sort()).toEqual(['error', 'success']);
      expect(p1.rows.every((r) => r.projectId === 'p1')).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not show the rows of p1 under p2, and rows written without a project show under neither', async () => {
    const spy = stubTool({ _id: 'wide-1', key: 'wide' });
    try {
      const p2 = await readAll('wide-1', 'p2');
      expect(p2.total).toBe(1);
      expect(p2.aggregateTotal).toBe(1);
      expect(p2.rows.every((r) => r.projectId === 'p2')).toBe(true);

      const p1 = await readAll('wide-1', 'p1');
      expect(p1.rows.some((r) => !r.projectId)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('tool request logs of same-key tools in two projects', () => {
  it('keeps each project on its own rows', async () => {
    const spyA = stubTool({ _id: 'dup-a', key: 'dup', projectId: 'p1' });
    try {
      const a = await readAll('dup-a', 'p1');
      expect(a.total).toBe(1);
      expect(a.aggregateTotal).toBe(1);
      expect(a.rows.every((r) => r.projectId === 'p1')).toBe(true);
    } finally {
      spyA.mockRestore();
    }
    const spyB = stubTool({ _id: 'dup-b', key: 'dup', projectId: 'p2' });
    try {
      const b = await readAll('dup-b', 'p2');
      expect(b.total).toBe(2);
      expect(b.aggregateTotal).toBe(2);
      expect(b.rows.every((r) => r.projectId === 'p2')).toBe(true);
    } finally {
      spyB.mockRestore();
    }
  });
});
