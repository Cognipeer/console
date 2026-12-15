/**
 * The MCP server detail returns the audit trail of the server's own project only: server keys are unique
 * per project, so another project may hold a server with the same key.
 *
 * Real SQLite, the live Fastify plugin; the by-id lookup is stubbed to hand back a server of the active project.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'cognipeer-mcp-audit-scope-'));
process.env.DB_PROVIDER = 'sqlite';
process.env.SQLITE_DATA_DIR = tmpRoot;
process.env.MAIN_DB_NAME = 'mcp_audit_scope_main';

const ACTIVE_PROJECT_ID = 'project-active';
const OTHER_PROJECT_ID = 'project-other';

vi.mock('@/lib/services/projects/projectContext', () => ({
  ProjectContextError: class extends Error {
    status = 400;
  },
  resolveProjectContext: vi.fn(async (ctx: { tenantId: string; userId: string }) => ({
    projectId: ACTIVE_PROJECT_ID,
    project: { _id: ACTIVE_PROJECT_ID, tenantId: ctx.tenantId, name: 'Active', key: 'active', status: 'active' },
    user: { _id: ctx.userId, tenantId: ctx.tenantId, email: 'owner@example.com', role: 'owner', status: 'active' },
    userProject: null,
  })),
  requireProjectContext: vi.fn(),
}));

import { reloadConfig } from '@/lib/core/config';
import { disconnectDatabase, getDatabase, type DatabaseProvider } from '@/lib/database';
import { mcpApiPlugin } from '@/server/api/plugins/mcp';
import { createFastifyApiTestApp } from '../helpers/fastify-api';

const TENANT_DB_NAME = 'mcp_audit_scope_tenant';
const TENANT_ID = 'tenant-mcp-audit-scope';
const HEADERS: Record<string, string> = {
  'x-tenant-db-name': TENANT_DB_NAME,
  'x-tenant-id': TENANT_ID,
  'x-tenant-slug': 'mcpaudit',
  'x-user-id': 'pending',
  'x-user-email': 'owner@example.com',
  'x-user-role': 'owner',
  'x-license-type': 'FREE',
};

let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
let db: DatabaseProvider;

beforeAll(async () => {
  reloadConfig();
  db = await getDatabase();
  await db.createTenant({ companyName: 'Audit', slug: 'mcpaudit', dbName: TENANT_DB_NAME, licenseType: 'FREE', ownerId: 'pending' });
  await db.switchToTenant(TENANT_DB_NAME);
  const owner = await db.createUser({
    tenantId: TENANT_ID, email: 'owner@example.com', name: 'Owner', password: '$2b$10$x', role: 'owner', licenseId: 'FREE', features: [],
  });
  HEADERS['x-user-id'] = String(owner._id);
  app = await createFastifyApiTestApp(mcpApiPlugin);
}, 60_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await app?.close();
  await disconnectDatabase();
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('GET /api/mcp/:id?includeAudit=true', () => {
  it('lists the audit rows of the active project only', async () => {
    for (const projectId of [ACTIVE_PROJECT_ID, OTHER_PROJECT_ID]) {
      await db.createMcpAuditLog({
        tenantId: TENANT_ID, projectId, serverKey: 'shared-key', action: 'update', performedBy: `${projectId}-user`,
      });
    }
    const now = new Date();
    const spy = vi.spyOn(db as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>, 'findMcpServerById')
      .mockResolvedValue({
        _id: 'srv-1', tenantId: TENANT_ID, projectId: ACTIVE_PROJECT_ID, key: 'shared-key', name: 'S',
        status: 'active', transport: 'http', tools: [], createdAt: now, updatedAt: now,
      });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/mcp/srv-1?includeAudit=true', headers: HEADERS });
      expect(res.statusCode, res.body).toBe(200);
      const audit = res.json().audit as Array<{ projectId: string }>;
      expect(audit).toHaveLength(1);
      expect(audit[0].projectId).toBe(ACTIVE_PROJECT_ID);
    } finally {
      spy.mockRestore();
    }
  });

  it('a tenant-wide server (no project) keeps its own project-less audit rows and none of a project', async () => {
    await db.createMcpAuditLog({ tenantId: TENANT_ID, serverKey: 'wide-key', action: 'update', performedBy: 'tenant-user' });
    await db.createMcpAuditLog({ tenantId: TENANT_ID, projectId: OTHER_PROJECT_ID, serverKey: 'wide-key', action: 'update', performedBy: 'other-user' });
    const now = new Date();
    const spy = vi.spyOn(db as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>, 'findMcpServerById')
      .mockResolvedValue({
        _id: 'srv-2', tenantId: TENANT_ID, key: 'wide-key', name: 'W',
        status: 'active', transport: 'http', tools: [], createdAt: now, updatedAt: now,
      });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/mcp/srv-2?includeAudit=true', headers: HEADERS });
      expect(res.statusCode, res.body).toBe(200);
      const audit = res.json().audit as Array<{ performedBy: string }>;
      expect(audit.map((a) => a.performedBy)).toEqual(['tenant-user']);
    } finally {
      spy.mockRestore();
    }
  });
});
