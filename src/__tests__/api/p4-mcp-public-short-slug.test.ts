/**
 * The public MCP route keeps the earlier floor of 8 characters for a path that is already stored (OWASP MCP01/MCP09):
 * a custom path now needs 12 characters to be set or changed (`keys.ts`), but a server saved under the earlier rule
 * must not start answering 404. Through the real route plugin; the store is a mock that holds the stored paths.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

vi.mock('@/lib/database', async (importActual) => {
  const getDatabase = vi.fn();
  return {
    ...(await importActual<typeof import('@/lib/database')>()),
    getDatabase,
    runWithTenantScope: async (_tenantDbName: string, fn: (db: unknown) => unknown) => fn(await getDatabase()),
  };
});

import { getDatabase, type IMcpServer } from '@/lib/database';
import { resetRateLimitStore } from '@/lib/services/auth/rateLimiter';
import { publicMcpApiPlugin } from '@/server/api/plugins/public-mcp';
import { createMockDb, type MockDb } from '../helpers/db.mock';
import { buildMcpTestApp } from '../helpers/mcp-http';

function server(endpointSlug: string): IMcpServer {
  return {
    _id: `srv-${endpointSlug}`,
    tenantId: 'tenant-1',
    projectId: 'proj-1',
    key: `server-${endpointSlug}`,
    name: 'Public server',
    status: 'active',
    sourceType: 'openapi',
    endpointSlug,
    exposure: { protocols: ['streamable-http', 'sse'], accessMode: 'public' },
    tools: [],
  } as unknown as IMcpServer;
}

describe('public MCP route and stored paths shorter than the current floor', () => {
  let app: FastifyInstance;
  let db: MockDb;
  const stored = ['abcd1234', 'abcdefghijk', 'abcdefghijkl', 'abcd123'];

  const ping = (slug: string) => app.inject({
    method: 'POST',
    url: `/api/public/mcp/tenant-1/${slug}/message`,
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });

  beforeEach(async () => {
    vi.resetAllMocks();
    resetRateLimitStore();
    db = createMockDb();
    db.findTenantById.mockResolvedValue({ _id: 'tenant-1', dbName: 'tenant_acme' } as never);
    db.findMcpServerByEndpointSlug.mockImplementation(async (slug: string) => (stored.includes(slug) ? server(slug) : null) as never);
    vi.mocked(getDatabase).mockResolvedValue(db as never);
    app = await buildMcpTestApp(publicMcpApiPlugin);
  });

  afterEach(async () => {
    await app.close();
  });

  it.each(['abcd1234', 'abcdefghijk', 'abcdefghijkl'])('still answers the stored path %s', async (slug) => {
    const response = await ping(slug);
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).result).toEqual({});
  });

  it('refuses a path under 8 characters before it looks anything up, even if one were stored', async () => {
    const response = await ping('abcd123');
    expect(response.statusCode).toBe(404);
    expect(db.findMcpServerByEndpointSlug).not.toHaveBeenCalled();
  });

  it('answers 404 for a path nothing holds (negative control)', async () => {
    const response = await ping('nothingheldhere');
    expect(response.statusCode).toBe(404);
    expect(db.findMcpServerByEndpointSlug).toHaveBeenCalledWith('nothingheldhere');
  });
});
