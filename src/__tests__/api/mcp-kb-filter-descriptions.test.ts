/**
 * The tool list of a knowledge base MCP server (public and token endpoints): the filter description of the search tool
 * carries no value taken from records once the module has document access control, also for a definition that was stored
 * before access control was switched on. A module without access control is listed as stored.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';

vi.mock('@/lib/services/apiTokenAuth', () => ({
  ApiTokenAuthError: class ApiTokenAuthError extends Error { status = 401; },
  requireApiTokenFromHeader: vi.fn(),
}));

vi.mock('@/lib/database', async (importActual) => {
  const getDatabase = vi.fn();
  return {
    ...(await importActual<typeof import('@/lib/database')>()),
    getDatabase,
    runWithTenantScope: async (_tenantDbName: string, fn: (db: unknown) => unknown) => fn(await getDatabase()),
  };
});

import { getDatabase, type IMcpServer } from '@/lib/database';
import { requireApiTokenFromHeader } from '@/lib/services/apiTokenAuth';
import { resetRateLimitStore } from '@/lib/services/auth/rateLimiter';
import { clientMcpApiPlugin } from '@/server/api/plugins/client-mcp';
import { publicMcpApiPlugin } from '@/server/api/plugins/public-mcp';
import { requireInternalMcpProvider } from '@/lib/services/mcp/internal/registry';
import { createMockDb, type MockDb } from '../helpers/db.mock';
import { buildMcpTestApp } from '../helpers/mcp-http';

const SLUG = 'slugslugslug1234';
const URL = `/api/public/mcp/tenant-1/${SLUG}/message`;
const SECRET = 'Maaş-Bandı-Gizli';
const MODULE = {
  key: 'docs',
  projectId: 'proj-1',
  filterableFields: ['kategori'],
  fieldGuide: { kategori: { label: 'Kategori', type: 'enum', values: ['Kablo', SECRET] } },
};

let app: FastifyInstance;
let db: MockDb;
let storedTools: unknown[];

async function listTools() {
  const response = await app.inject({
    method: 'POST',
    url: URL,
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  expect(response.statusCode).toBe(200);
  return JSON.parse(response.body).result.tools as Array<{ name: string; inputSchema: { properties: { filter: { description: string } } } }>;
}

beforeEach(async () => {
  vi.resetAllMocks();
  resetRateLimitStore();
  db = createMockDb();
  vi.mocked(getDatabase).mockResolvedValue(db as never);
  // The definition as it was stored when the module had no access control.
  db.findRagModuleByKey.mockResolvedValue(MODULE as never);
  storedTools = (await requireInternalMcpProvider('knowledge-base').buildTools({ tenantDbName: 'tenant_acme', tenantId: 'tenant-1', projectId: 'proj-1' }, 'docs', {})).tools;
  const server = {
    _id: 'srv-kb',
    tenantId: 'tenant-1',
    projectId: 'proj-1',
    key: 'kb',
    name: 'Knowledge base',
    status: 'active',
    sourceType: 'internal',
    metadata: { internal: { provider: 'knowledge-base', instanceKey: 'docs', config: {} } },
    endpointSlug: SLUG,
    exposure: { protocols: ['streamable-http'], accessMode: 'public' },
    tools: storedTools,
  } as unknown as IMcpServer;
  db.findTenantById.mockResolvedValue({ _id: 'tenant-1', dbName: 'tenant_acme' } as never);
  db.findMcpServerByEndpointSlug.mockImplementation(async (slug: string) => (slug === SLUG ? server : null) as never);
  db.findMcpServerByKey.mockImplementation(async (key: string) => (key === 'kb' ? server : null) as never);
  vi.mocked(requireApiTokenFromHeader).mockResolvedValue({
    token: 'raw',
    tokenRecord: { _id: 'tok-1', userId: 'user-1', servicePermissions: null },
    tenant: { licenseType: 'ENTERPRISE' },
    tenantId: 'tenant-1',
    tenantSlug: 'acme',
    tenantDbName: 'tenant_acme',
    projectId: 'proj-1',
    user: { _id: 'user-1', role: 'owner', tenantId: 'tenant-1' },
  } as never);
  const plugins: FastifyPluginAsync = async (instance) => {
    await instance.register(publicMcpApiPlugin);
    await instance.register(clientMcpApiPlugin);
  };
  app = await buildMcpTestApp(plugins);
});

afterEach(async () => {
  await app?.close();
});

describe('tools/list of a knowledge base server', () => {
  it('lists the stored definition as it is while the module has no access control', async () => {
    const search = (await listTools()).find((tool) => tool.name === 'search')!;

    expect(search.inputSchema.properties.filter.description).toContain(SECRET);
  });

  it('lists no value of the records once access control is switched on after the definition was stored', async () => {
    db.findRagModuleByKey.mockResolvedValue({ ...MODULE, access: { enabled: true } } as never);

    const tools = await listTools();

    expect(JSON.stringify(tools)).not.toContain(SECRET);
    expect(tools.find((tool) => tool.name === 'search')!.inputSchema.properties.filter.description)
      .toContain('kategori (text; Kategori)');
  });

  it('does the same for a token caller, in the server record of the answer too', async () => {
    const headers = { authorization: 'Bearer raw' };
    const list = () => app.inject({ method: 'GET', url: '/api/client/v1/mcp/kb/execute', headers });

    const open = await list();
    expect(open.statusCode).toBe(200);
    expect(open.body).toContain(SECRET);

    db.findRagModuleByKey.mockResolvedValue({ ...MODULE, access: { enabled: true } } as never);
    const guarded = await list();
    expect(guarded.statusCode).toBe(200);
    expect(guarded.body).not.toContain(SECRET);
    expect(JSON.parse(guarded.body).server.tools).toHaveLength(storedTools.length);
  });
});
