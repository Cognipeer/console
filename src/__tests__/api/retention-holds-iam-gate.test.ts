/**
 * Legal hold routes through the REAL request gate (withApiRequestContext → the policy engine), a real SQLite
 * database and real users: placing and releasing a hold needs `audit:admin`, listing needs `audit:read`.
 *
 * `retention.test.ts` calls every route as the owner, so it cannot see a weakened declaration. Here a reader
 * with `audit:read` is refused, and two probe routes on the same app (declared `audit:read` and
 * `authenticated`) admit that same reader: the negative control that the refusal comes from the `admin`
 * level of the hold routes, and that weakening it to either would let the reader in.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ getDatabase: vi.fn() }));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    runWithTenantScope: async (tenantDbName: string, fn: (db: unknown) => unknown) => {
      const db = await hoisted.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});
vi.mock('@/lib/core/lifecycle', () => ({ isShuttingDown: vi.fn().mockReturnValue(false) }));

import type { FastifyInstance, RouteOptions } from 'fastify';
import type { IUser } from '@/lib/database';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetProjectNarrowingCachesForTests } from '@/lib/iam/projectNarrowing';
import { authz } from '@/lib/iam/routeAuthz';
import { activeHolds } from '@/lib/retention/holds';
import { withApiRequestContext } from '@/server/api/fastify-utils';
import { retentionApiPlugin } from '@/server/api/plugins/retention';
import { createIamTestDb, type IamTestDb } from '../helpers/iamTestDb';
import { createFastifyApiTestApp } from '../helpers/fastify-api';

let env: IamTestDb;
let app: FastifyInstance;
const users: Record<string, IUser> = {};
/** Route config by "METHOD url", as Fastify registered it. */
const declared = new Map<string, unknown>();

const mkUser = async (name: string, role: 'owner' | 'admin' | 'user', extra: Record<string, unknown> = {}) => {
  users[name] = (await env.db.createUser({
    tenantId: env.tenantId, email: `${name}@x.io`, name, password: '$2b$10$x', role, licenseId: 'ENTERPRISE', features: [], ...extra,
  })) as IUser;
};

beforeAll(async () => {
  env = await createIamTestDb('tenant_retention_gate');
  hoisted.getDatabase.mockImplementation(async () => env.db);
  await mkUser('admin', 'admin');
  // Not an admin by role: `audit:admin` granted on its own.
  await mkUser('auditor', 'user', { servicePermissions: { audit: 'admin' } });
  await mkUser('reader', 'user', { servicePermissions: { audit: 'read' } });

  app = await createFastifyApiTestApp(async (instance) => {
    instance.addHook('onRoute', (route: RouteOptions) => {
      for (const method of [route.method].flat()) declared.set(`${method} ${route.url}`, route.config);
    });
    await instance.register(retentionApiPlugin);
    const ok = withApiRequestContext(async (_req, reply) => reply.send({ ok: true }));
    instance.post('/probe/audit-read', { config: authz.service('audit', 'read') }, ok);
    instance.post('/probe/authenticated', { config: authz.authenticated() }, ok);
  }, { rawJsonBody: true });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await env?.cleanup();
});

beforeEach(() => {
  resetPrincipalCacheForTests();
  resetIamEngineForTests();
  configureIamEngine({ validateRequests: false });
  resetProjectNarrowingCachesForTests();
});

const call = (method: 'GET' | 'POST' | 'DELETE', url: string, user: IUser, body?: unknown) => app.inject({
  method,
  url,
  headers: {
    'x-tenant-db-name': env.tenantDbName,
    'x-tenant-id': env.tenantId,
    'x-tenant-slug': 'gate-co',
    'x-user-id': String(user._id),
    'x-user-role': String(user.role),
    'x-user-email': String(user.email),
    'x-license-type': 'ENTERPRISE',
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
  },
  payload: body === undefined ? undefined : JSON.stringify(body),
});

const holdBody = { name: 'Case 42', scope: { kind: 'tenant' } };
const active = () => env.db.runWithTenant!(env.tenantDbName, () => activeHolds(env.db as never));

describe('legal hold routes, real IAM gate', () => {
  it('declares audit:admin on the mutations and audit:read on the list', () => {
    expect(declared.get('POST /api/retention/holds')).toEqual(authz.service('audit', 'admin'));
    expect(declared.get('DELETE /api/retention/holds/:id')).toEqual(authz.service('audit', 'admin'));
    expect(declared.get('GET /api/retention/holds')).toEqual(authz.service('audit', 'read'));
  });

  it('an admin places and releases a hold', async () => {
    const placed = await call('POST', '/api/retention/holds', users.admin, holdBody);
    expect(placed.statusCode).toBe(201);
    const id = placed.json().hold.id as string;
    expect((await active()).map((h) => h.id)).toContain(id);

    const released = await call('DELETE', `/api/retention/holds/${id}`, users.admin);
    expect(released.statusCode).toBe(200);
    expect((await active()).map((h) => h.id)).not.toContain(id);
  });

  it('a user granted audit:admin (not an admin by role) places and releases a hold', async () => {
    const placed = await call('POST', '/api/retention/holds', users.auditor, holdBody);
    expect(placed.statusCode).toBe(201);
    expect((await call('DELETE', `/api/retention/holds/${placed.json().hold.id}`, users.auditor)).statusCode).toBe(200);
  });

  it('a reader with audit:read lists the holds but can neither place nor release one', async () => {
    const placed = await call('POST', '/api/retention/holds', users.admin, holdBody);
    const id = placed.json().hold.id as string;
    const before = (await active()).length;

    // Signed in and admitted where audit:read is enough.
    const list = await call('GET', '/api/retention/holds', users.reader);
    expect(list.statusCode).toBe(200);
    expect(list.json().holds.map((h: { id: string }) => h.id)).toContain(id);

    const place = await call('POST', '/api/retention/holds', users.reader, holdBody);
    expect(place.statusCode).toBe(403);
    const release = await call('DELETE', `/api/retention/holds/${id}`, users.reader);
    expect(release.statusCode).toBe(403);

    // Refused by the gate: nothing placed, the hold still in force.
    expect((await active()).length).toBe(before);
    expect((await active()).map((h) => h.id)).toContain(id);
  });

  it('negative control: the same reader passes a mutation declared audit:read or authenticated', async () => {
    expect((await call('POST', '/api/probe/audit-read', users.reader, {})).statusCode).toBe(200);
    expect((await call('POST', '/api/probe/authenticated', users.reader, {})).statusCode).toBe(200);
  });
});
