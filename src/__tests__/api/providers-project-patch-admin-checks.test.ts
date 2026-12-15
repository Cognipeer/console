/**
 * PATCH /api/providers/:id in project scope: connection settings and project assignment edits require an owner or
 * admin (the same rules as the token API); other edits stay open to project members.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  session: { tenantDbName: 'tenant_acme', tenantId: 'tenant-1', userId: 'user-1', userRole: 'user' } as Record<string, string>,
  getProviderConfigById: vi.fn(),
  updateProviderConfig: vi.fn(),
  resolveTenantProjectIds: vi.fn(),
}));

vi.mock('@/lib/core/lifecycle', () => ({ isShuttingDown: vi.fn().mockReturnValue(false) }));
vi.mock('@/server/api/fastify-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/api/fastify-utils')>();
  return {
    ...actual,
    withApiRequestContext: (handler: unknown) => handler,
    requireSessionContext: () => hoisted.session,
    requireProjectContextForRequest: vi.fn(async () => ({ projectId: 'proj-ctx', session: hoisted.session })),
    sendProjectContextError: () => null,
  };
});
vi.mock('@/lib/services/providers/providerService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/providers/providerService')>();
  return {
    ...actual,
    getProviderConfigById: hoisted.getProviderConfigById,
    updateProviderConfig: hoisted.updateProviderConfig,
    resolveTenantProjectIds: hoisted.resolveTenantProjectIds,
  };
});

import { providersApiPlugin } from '@/server/api/plugins/providers';
import { changesConnectionTarget } from '@/server/api/providerRoutes';
import { createFastifyApiTestApp } from '../helpers/fastify-api';

let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
const patch = (payload: unknown) =>
  app.inject({ method: 'PATCH', url: '/api/providers/prov-1', payload: payload as never });

beforeEach(async () => {
  vi.clearAllMocks();
  hoisted.session.userRole = 'user';
  hoisted.getProviderConfigById.mockResolvedValue({
    _id: 'prov-1', tenantId: 'tenant-1', key: 'p', projectIds: ['proj-ctx', 'other'],
    settings: { baseUrl: 'https://api.example.test/v1' },
  });
  hoisted.updateProviderConfig.mockResolvedValue({ _id: 'prov-1' });
  hoisted.resolveTenantProjectIds.mockImplementation(async (_d: string, _t: string, ids: string[]) => ({ projectIds: ids, unknown: [] }));
  app = await createFastifyApiTestApp(async (instance) => {
    await instance.register(providersApiPlugin);
  });
});

afterEach(async () => {
  await app.close();
});

describe('PATCH /api/providers/:id in project scope', () => {
  it('refuses a non-admin who changes the connection target', async () => {
    const res = await patch({ settings: { baseUrl: 'https://other.example.test/v1' } });
    expect(res.statusCode).toBe(403);
    expect(hoisted.updateProviderConfig).not.toHaveBeenCalled();
  });

  it('allows a non-admin an ordinary edit, and ignores projectIds', async () => {
    const res = await patch({ label: 'Renamed', projectIds: ['proj-ctx'] });
    expect(res.statusCode).toBe(200);
    const payload = hoisted.updateProviderConfig.mock.calls[0][2] as Record<string, unknown>;
    expect(payload.label).toBe('Renamed');
    expect(payload.projectIds).toBeUndefined();
    expect(hoisted.resolveTenantProjectIds).not.toHaveBeenCalled();
  });

  it('refuses a non-admin port, database or bucket change and keeps ordinary setting edits open', async () => {
    hoisted.getProviderConfigById.mockResolvedValue({
      _id: 'prov-1', tenantId: 'tenant-1', key: 'p', projectIds: ['proj-ctx'], driver: 'postgres',
      settings: { host: 'db.example.test', port: 5432, database: 'vectors', dimensions: 1536 },
    });
    for (const payload of [
      { settings: { host: 'db.example.test', port: 6543, database: 'vectors', dimensions: 1536 } },
      { settings: { host: 'db.example.test', port: '6543', database: 'vectors', dimensions: 1536 } },
      { settings: { host: 'db.example.test', port: 5432, database: 'other', dimensions: 1536 } },
      { settings: { host: 'db.example.test', port: 5432, dimensions: 1536 } },
      { credentials: { port: 6543 } },
      { credentials: { user: 'someone-else' } },
    ]) {
      const res = await patch(payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(403);
    }
    expect(hoisted.updateProviderConfig).not.toHaveBeenCalled();

    const ok = await patch({
      settings: { host: 'db.example.test', port: 5432, database: 'vectors', dimensions: 3072 },
      credentials: { password: 'rotated' },
    });
    expect(ok.statusCode).toBe(200);
  });

  it('lets an owner change the target and the assignment', async () => {
    hoisted.session.userRole = 'owner';
    const res = await patch({ settings: { baseUrl: 'https://other.example.test/v1' }, projectIds: ['proj-ctx'] });
    expect(res.statusCode).toBe(200);
    expect(hoisted.updateProviderConfig.mock.calls[0][2]).toMatchObject({ projectIds: ['proj-ctx'] });
  });
});

describe('changesConnectionTarget', () => {
  it('reads nested and list values under a connection field, of any scalar type', () => {
    const existing = { driver: 'unknown-driver', settings: { nodes: ['es-1.example.test:9200'], tls: { port: 9300 } } };
    expect(changesConnectionTarget(existing, { settings: { nodes: ['es-2.example.test:9200'], tls: { port: 9300 } } })).toBe(true);
    expect(changesConnectionTarget(existing, { settings: { nodes: ['es-1.example.test:9200'], tls: { port: 9301 } } })).toBe(true);
    expect(changesConnectionTarget(existing, { settings: { nodes: ['es-1.example.test:9200'], tls: { port: 9300 } } })).toBe(false);
  });

  it('counts an account or bucket name, not a secret named after it', () => {
    const existing = { driver: 'unknown-driver', settings: {} };
    expect(changesConnectionTarget(existing, { credentials: { accountName: 'other' } })).toBe(true);
    expect(changesConnectionTarget(existing, { credentials: { bucket: 'other' } })).toBe(true);
    expect(changesConnectionTarget(existing, { credentials: { accountKey: 'rotated' } })).toBe(false);
    expect(changesConnectionTarget(existing, { credentials: { apiKey: 'rotated' } })).toBe(false);
  });
});
