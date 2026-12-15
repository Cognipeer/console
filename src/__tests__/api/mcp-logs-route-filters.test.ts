/**
 * GET /api/mcp/:id/logs: the outcome / tool / caller filters, the rejection of an unknown outcome and the
 * resolution of the callers of the returned page (a person's name, a token's label, never its value).
 *
 * Real SQLite, the live Fastify plugin; the by-id lookup is stubbed to hand back a server of the active project.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'cognipeer-mcp-logs-filters-'));
process.env.DB_PROVIDER = 'sqlite';
process.env.SQLITE_DATA_DIR = tmpRoot;
process.env.MAIN_DB_NAME = 'mcp_logs_filters_main';

const ACTIVE_PROJECT_ID = 'project-active';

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

const TENANT_DB_NAME = 'mcp_logs_filters_tenant';
const TENANT_ID = 'tenant-mcp-logs-filters';
const HEADERS: Record<string, string> = {
  'x-tenant-db-name': TENANT_DB_NAME,
  'x-tenant-id': TENANT_ID,
  'x-tenant-slug': 'mcplogs',
  'x-user-id': 'pending',
  'x-user-email': 'owner@example.com',
  'x-user-role': 'owner',
  'x-license-type': 'FREE',
};

let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
let db: DatabaseProvider;
let ownerId = '';
let tokenId = '';
let stub: { mockRestore: () => void };

beforeAll(async () => {
  reloadConfig();
  db = await getDatabase();
  await db.createTenant({ companyName: 'Logs', slug: 'mcplogs', dbName: TENANT_DB_NAME, licenseType: 'FREE', ownerId: 'pending' });
  await db.switchToTenant(TENANT_DB_NAME);
  const owner = await db.createUser({
    tenantId: TENANT_ID, email: 'owner@example.com', name: 'Olivia Owner', password: '$2b$10$x', role: 'owner', licenseId: 'FREE', features: [],
  });
  ownerId = String(owner._id);
  HEADERS['x-user-id'] = ownerId;
  const token = await db.createApiToken({
    userId: ownerId, tenantId: TENANT_ID, label: 'CI pipeline', tokenHash: 'hash-not-exposed', tokenPrefix: 'tok_',
  });
  tokenId = String(token._id);

  const base = { tenantId: TENANT_ID, projectId: ACTIVE_PROJECT_ID, serverId: 'srv-1', serverKey: 'crm' };
  await db.createMcpRequestLog({ ...base, toolName: 'lookup', status: 'success', callerType: 'dashboard', callerUserId: ownerId });
  await db.createMcpRequestLog({ ...base, toolName: 'lookup', status: 'error', errorMessage: 'Blocked by guardrail "pii": email', callerType: 'api', callerTokenId: tokenId });
  await db.createMcpRequestLog({ ...base, toolName: 'update', status: 'error', errorMessage: 'Rate limit reached for tool "update"', callerType: 'api', callerTokenId: tokenId });

  const now = new Date();
  stub = vi.spyOn(db as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>, 'findMcpServerById')
    .mockResolvedValue({
      _id: 'srv-1', tenantId: TENANT_ID, projectId: ACTIVE_PROJECT_ID, key: 'crm', name: 'CRM',
      status: 'active', transport: 'http', tools: [], createdAt: now, updatedAt: now,
    });
  app = await createFastifyApiTestApp(mcpApiPlugin);
}, 60_000);

afterAll(async () => {
  stub?.mockRestore();
  vi.restoreAllMocks();
  await app?.close();
  await disconnectDatabase();
  rmSync(tmpRoot, { recursive: true, force: true });
});

async function logs(query: string) {
  const res = await app.inject({ method: 'GET', url: `/api/mcp/srv-1/logs${query}`, headers: HEADERS });
  return res;
}

describe('GET /api/mcp/:id/logs filters', () => {
  it('keeps the unfiltered list working', async () => {
    const res = await logs('');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().total).toBe(3);
  });

  it('filters by outcome', async () => {
    const blocked = (await logs('?outcome=blocked')).json();
    expect(blocked.total).toBe(1);
    expect(blocked.logs[0].toolName).toBe('lookup');
    const limited = (await logs('?outcome=rate_limited')).json();
    expect(limited.logs.map((l: { toolName: string }) => l.toolName)).toEqual(['update']);
    expect((await logs('?outcome=success')).json().total).toBe(1);
    expect((await logs('?outcome=error')).json().total).toBe(0);
  });

  it('filters by tool, caller type and caller', async () => {
    expect((await logs('?toolName=lookup')).json().total).toBe(2);
    expect((await logs('?callerType=api')).json().total).toBe(2);
    expect((await logs(`?callerTokenId=${tokenId}&toolName=update`)).json().total).toBe(1);
    expect((await logs(`?callerUserId=${ownerId}`)).json().total).toBe(1);
  });

  it('rejects an unknown outcome or caller type', async () => {
    expect((await logs('?outcome=everything')).statusCode).toBe(400);
    expect((await logs('?callerType=robot')).statusCode).toBe(400);
  });

  it('resolves the callers of the page: names and labels, never a token value', async () => {
    const body = (await logs('')).json();
    // The name only: the e-mail stands in only for a person without a name.
    expect(body.callers.users[ownerId]).toEqual({ name: 'Olivia Owner' });
    expect(body.callers.tokens[tokenId]).toEqual({ label: 'CI pipeline' });
    expect(JSON.stringify(body.callers)).not.toContain('hash-not-exposed');
  });
});
