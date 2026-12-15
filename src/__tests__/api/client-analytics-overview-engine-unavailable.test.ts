/**
 * The client analytics overview, with the real gates and the real policy engine, on SQLite and MongoDB: a section
 * decision (tracing, vector) the engine cannot make is answered as the route gate answers it - 503, the code
 * `authorization_unavailable`, a decision id and Retry-After - not as a generic 500.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  tokens: new Map<string, unknown>(),
  engineDown: { value: false },
}));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runWithTenantScope: async (tenantDbName: string, fn: (db: any) => unknown) => {
      const db = await hoisted.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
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

// The engine is real; `engineDown` makes it fail to decide the tracing and vector questions only.
vi.mock('@/lib/iam/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/iam/engine')>();
  return {
    ...actual,
    // The service questions of the handler go through `authorizeGate`.
    authorizeGate: (input: Parameters<typeof actual.authorizeGate>[0]) => (
      hoisted.engineDown.value && (input.service === 'tracing' || input.service === 'vector')
        ? Promise.resolve({ allowed: false, reasons: [], errors: ['the engine is down'], obligations: {}, durationUs: 0, failed: true } as unknown as Awaited<ReturnType<typeof actual.authorizeGate>>)
        : actual.authorizeGate(input)
    ),
  };
});

import type { FastifyInstance } from 'fastify';
import type { DatabaseProvider, IUser } from '@/lib/database';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { compileSpec } from '@/lib/iam/policySpec';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetProjectNarrowingCachesForTests } from '@/lib/iam/projectNarrowing';
import { createPolicy } from '@/lib/iam/store';
import { clientAnalyticsApiPlugin } from '@/server/api/plugins/client-analytics';
import { createFastifyApiTestApp } from '../helpers/fastify-api';
import { describeForEachProvider } from '../integration/db-parity.helper';

describeForEachProvider('client analytics overview when the engine cannot decide a section', (getDb) => {
  let db: DatabaseProvider;
  let app: FastifyInstance;
  let seq = 0;

  async function build() {
    const slug = `cao-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: 'Analytics', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    const id = String(row._id);
    return db.runWithTenant!(dbName, async () => {
      const projectId = String((await db.createProject({ tenantId: id, key: 'pj1', name: 'Project One', createdBy: 'x' }))._id);
      const owner = await db.createUser({
        tenantId: id, email: `owner@${slug}.example`, name: 'owner', password: '$2b$10$x', role: 'owner', licenseId: 'FREE', features: [],
      } as never);
      const other = await db.createUser({
        tenantId: id, email: `other@${slug}.example`, name: 'other', password: '$2b$10$x', role: 'user', licenseId: 'FREE', features: [],
      } as never);
      return { dbName, id, projectId, owner, other: other as IUser };
    });
  }

  beforeAll(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    app = await createFastifyApiTestApp(clientAnalyticsApiPlugin);
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    hoisted.engineDown.value = false;
    resetPrincipalCacheForTests();
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    resetProjectNarrowingCachesForTests();
  });

  it('answers 503 with the code, a decision id and Retry-After; and 200 once the engine decides', async () => {
    const t = await build();
    // A custom rule in force, so the engine is asked (it names somebody else).
    const compiled = await compileSpec({
      effect: 'forbid',
      principals: { users: [String(t.other._id)] },
      actions: ['webhooks.admin'],
      resources: { services: ['webhooks'] },
    });
    expect(compiled.errors, JSON.stringify(compiled.errors)).toEqual([]);
    await createPolicy(t.dbName, { policyId: 'deny-other', name: 'other may not', cedar: compiled.cedar, spec: compiled.spec }, 'tester');
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    resetPrincipalCacheForTests();

    const tokenId = `tok-${t.dbName}`;
    hoisted.tokens.set(tokenId, {
      token: tokenId,
      tokenRecord: { _id: tokenId, userId: String(t.owner._id), servicePermissions: null, projectId: t.projectId },
      tenant: { licenseType: 'FREE' },
      tenantId: t.id,
      tenantSlug: 'cao',
      tenantDbName: t.dbName,
      projectId: t.projectId,
      user: t.owner,
    });
    const get = () => app.inject({ method: 'GET', url: '/api/client/v1/analytics/overview', headers: { authorization: `Bearer ${tokenId}` } });

    hoisted.engineDown.value = true;
    const down = await get();
    expect(down.statusCode, down.body).toBe(503);
    const body = down.json();
    expect(body.code ?? body.error?.code, down.body).toBe('authorization_unavailable');
    expect(down.body).toMatch(/decision/i);
    expect(down.headers['retry-after']).toBeDefined();

    hoisted.engineDown.value = false;
    const up = await get();
    expect(up.statusCode, up.body).toBe(200);
  });
});
