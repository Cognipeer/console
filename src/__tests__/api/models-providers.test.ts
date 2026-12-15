import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/database', () => {
  const getDatabase = vi.fn();
  return {
    getDatabase,
    // The gate reads the caller (and the engine its policies) through the tenant scope.
    runWithTenantScope: async (_tenantDbName: string, fn: (db: unknown) => unknown) => fn(await getDatabase()),
  };
});

vi.mock('@/lib/services/models/modelService', () => ({
  listModelProviders: vi.fn(),
  createModelProvider: vi.fn(),
}));

vi.mock('@/lib/services/projects/projectContext', () => {
  class ProjectContextError extends Error {
    status: number;
    constructor(msg: string, status: number) {
      super(msg);
      this.status = status;
    }
  }
  return { resolveProjectContext: vi.fn(), ProjectContextError };
});

import { listModelProviders, createModelProvider } from '@/lib/services/models/modelService';
import { resolveProjectContext, ProjectContextError } from '@/lib/services/projects/projectContext';
import { modelsApiPlugin } from '@/server/api/plugins/models';
import { getDatabase } from '@/lib/database';
import { createMockDb } from '../helpers/db.mock';
import {
  createFastifyApiTestApp,
  parseJsonBody,
} from '../helpers/fastify-api';
import {
  __resetProviderSettingsResolverForTests,
  registerProviderSettingsResolver,
} from '@/enterprise/provider-settings';

const mockContext = {
  projectId: 'project-1',
  project: { _id: 'project-1', name: 'Default' },
  user: { _id: 'user-1', role: 'owner', projectIds: ['project-1'] },
};

const mockProvider = {
  _id: 'prov-1',
  key: 'openai-1',
  label: 'OpenAI Main',
  driver: 'openai',
  status: 'active',
};

const HEADERS = {
  'content-type': 'application/json',
  'x-license-type': 'FREE',
  'x-tenant-db-name': 'tenant_acme',
  'x-tenant-id': 'tenant-1',
  'x-tenant-slug': 'acme',
  'x-user-id': 'user-1',
  'x-user-role': 'owner',
};

describe('/api/models/providers', () => {
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    (resolveProjectContext as ReturnType<typeof vi.fn>).mockResolvedValue(mockContext);
    // Models routes are wrapped in withApiRequestContext, which loads the
    // RBAC user from the DB and binds the tenant per request. Provide a mock
    // DB so the owner passes RBAC and runWithTenant passes through.
    const rbacDb = createMockDb();
    rbacDb.findUserById.mockResolvedValue({ _id: 'user-1', role: 'owner', tenantId: 'tenant-1' } as never);
    (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(rbacDb);
    app = await createFastifyApiTestApp(modelsApiPlugin);
  });

  afterEach(async () => {
    await app.close();
  });

  it('returns providers list', async () => {
    (listModelProviders as ReturnType<typeof vi.fn>).mockResolvedValue([mockProvider]);
    const res = await app.inject({ method: 'GET', url: '/api/models/providers', headers: HEADERS });
    expect(res.statusCode).toBe(200);
    const body = parseJsonBody<{ providers: Array<{ key: string }> }>(res.body);
    expect(body.providers[0].key).toBe('openai-1');
  });

  it('a provider whose server type is derived at call time lists it as derived, the stored settings untouched', async () => {
    const poolProvider = {
      ...mockProvider, key: 'gpu-pool-qwen', driver: 'openai-compatible',
      settings: { baseUrl: 'http://pool/v1' }, metadata: { source: 'gpu-fleet', poolKey: 'qwen' },
    };
    (listModelProviders as ReturnType<typeof vi.fn>).mockResolvedValue([mockProvider, poolProvider]);
    const resolver = vi.fn(async ({ record }: { record: { key: string } }) =>
      record.key === 'gpu-pool-qwen' ? { settings: { serverType: 'mlx' }, source: 'device-center' } : undefined);
    registerProviderSettingsResolver(resolver);
    try {
      const res = await app.inject({ method: 'GET', url: '/api/models/providers', headers: HEADERS });
      expect(res.statusCode).toBe(200);
      const body = parseJsonBody<{ providers: Array<Record<string, unknown>> }>(res.body);
      expect(body.providers[0]).not.toHaveProperty('derivedSettings');
      expect(body.providers[1]).toMatchObject({
        settings: { baseUrl: 'http://pool/v1' },
        derivedSettings: { settings: { serverType: 'mlx' }, source: 'device-center' },
      });
      expect(resolver).toHaveBeenCalledWith(expect.objectContaining({ tenantDbName: 'tenant_acme', tenantId: 'tenant-1' }));
    } finally {
      __resetProviderSettingsResolverForTests();
    }
  });

  it('passes status and driver filters', async () => {
    (listModelProviders as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    await app.inject({
      method: 'GET',
      url: '/api/models/providers?status=active&driver=openai',
      headers: HEADERS,
    });
    expect(listModelProviders).toHaveBeenCalledWith(
      'tenant_acme',
      'tenant-1',
      'project-1',
      expect.objectContaining({ status: 'active', driver: 'openai' }),
    );
  });

  it('returns 401 when headers missing', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/models/providers' });
    expect(res.statusCode).toBe(401);
  });

  it('returns ProjectContextError status', async () => {
    const ProjectError = ProjectContextError as unknown as new (message: string, status: number) => Error;
    (resolveProjectContext as ReturnType<typeof vi.fn>).mockRejectedValue(
      new ProjectError('No project', 400),
    );
    const res = await app.inject({ method: 'GET', url: '/api/models/providers', headers: HEADERS });
    expect(res.statusCode).toBe(400);
  });

  it('creates a provider and returns 201', async () => {
    (createModelProvider as ReturnType<typeof vi.fn>).mockResolvedValue(mockProvider);
    const res = await app.inject({
      method: 'POST',
      url: '/api/models/providers',
      headers: HEADERS,
      payload: JSON.stringify({
        key: 'openai-1',
        label: 'OpenAI Main',
        driver: 'openai',
        credentials: {},
      }),
    });
    expect(res.statusCode).toBe(201);
    const body = parseJsonBody<{ provider: { key: string } }>(res.body);
    expect(body.provider.key).toBe('openai-1');
  });

  it('returns 400 when required fields missing', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/models/providers',
      headers: HEADERS,
      payload: JSON.stringify({ key: 'openai-1' }),
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 409 (not 500) when the provider key already exists', async () => {
    (createModelProvider as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('Provider with key "openai-1" already exists.'),
    );
    const res = await app.inject({
      method: 'POST',
      url: '/api/models/providers',
      headers: HEADERS,
      payload: JSON.stringify({
        key: 'openai-1',
        label: 'OpenAI Main',
        driver: 'openai',
        credentials: {},
      }),
    });
    expect(res.statusCode).toBe(409);
    const body = parseJsonBody<{ error: string }>(res.body);
    expect(body.error).toMatch(/already exists/i);
  });
});
