/**
 * Who approves a guardrail webhook policy's stored credentials for its URL, decided at the live guardrail write routes
 * (dashboard create and PATCH, client API create and PATCH) with the real gates and the real policy engine, on SQLite
 * and MongoDB:
 * - a Providers admin's write stores a seal for the policy's URL; a refused write (403) stores nothing;
 * - custom rules, project levels, a token's scope and its owner's account role all count;
 * - a guardrail of every project (workspace) is never approved by a token;
 * - an engine that cannot decide answers 503 and stores nothing.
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

// The engine is real; `engineDown` makes it fail to decide the Providers questions only.
vi.mock('@/lib/iam/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/iam/engine')>();
  return {
    ...actual,
    authorize: (input: Parameters<typeof actual.authorize>[0]) => (hoisted.engineDown.value && String(input.action).startsWith('providers.')
      ? Promise.resolve({ allowed: false, reasons: [], errors: ['the engine is down'], obligations: {}, durationUs: 0, failed: true } as unknown as Awaited<ReturnType<typeof actual.authorize>>)
      : actual.authorize(input)),
  };
});

import type { FastifyInstance } from 'fastify';
import type { DatabaseProvider, IUser } from '@/lib/database';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { compileSpec } from '@/lib/iam/policySpec';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetProjectNarrowingCachesForTests } from '@/lib/iam/projectNarrowing';
import { createPolicy } from '@/lib/iam/store';
import { isWebhookCredentialBindingSealed } from '@/lib/services/guardrail/families/webhook';
import { getGuardrailByKey, listGuardrails } from '@/lib/services/guardrail/guardrailService';
import { GUARDRAIL_CONTRACT_VERSION } from '@/lib/services/guardrail/hooks/contract';
import { getApiTokenContextForRequest, withApiRequestContext, withClientApiRequestContext } from '@/server/api/fastify-utils';
import { clientGuardrailsApiPlugin } from '@/server/api/plugins/client-guardrails';
import { requestCanApproveWebhookCredentials } from '@/server/api/plugins/guardrail-webhook-credentials';
import { guardrailsApiPlugin } from '@/server/api/plugins/guardrails';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import { describeForEachProvider } from '../integration/db-parity.helper';

type Who = 'owner' | 'approver' | 'writer' | 'narrowed';

interface Tenant {
  dbName: string;
  id: string;
  pj1: string;
  users: Record<Who, IUser>;
}

let urlSeq = 0;
const freshUrl = () => `https://hook-${++urlSeq}.example.test/verdict`;
const webhook = (fields: Record<string, unknown>) => ({
  id: 'wh',
  family: 'webhook',
  enabled: true,
  hooks: ['input.pre'],
  send: 'text',
  ...fields,
});
const hooksOf = (...policies: Array<Record<string, unknown>>) => ({
  contractVersion: GUARDRAIL_CONTRACT_VERSION,
  bindings: { 'input.pre': { enabled: true, schedule: { timing: 'sync', onFail: 'block' } } },
  policies,
});
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (res: { body: string }) => parseJsonBody<any>(res.body);
/** Refused by the approval check itself, not by a route gate. */
const expectApprovalRefused = (res: { statusCode: number; body: string }) => {
  expect(res.statusCode, res.body).toBe(403);
  expect(json(res).code, res.body).toBe('providers_admin_required');
};

describeForEachProvider('guardrail webhook credential approval at the write routes', (getDb) => {
  let db: DatabaseProvider;
  let app: FastifyInstance;
  let seq = 0;

  const inTenant = <T>(dbName: string, fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  async function build(label: string): Promise<Tenant> {
    const slug = `gwc-${label}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: `Webhook ${label}`, slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    const id = String(row._id);
    return inTenant(dbName, async () => {
      const mk = (name: string, role: 'owner' | 'user', servicePermissions?: Record<string, string>) => db.createUser({
        tenantId: id, email: `${name}@${slug}.example`, name, password: '$2b$10$x', role, licenseId: 'FREE', features: [],
        ...(servicePermissions ? { servicePermissions } : {}),
      } as never);
      const pj1 = String((await db.createProject({ tenantId: id, key: 'pj1', name: 'Project One', createdBy: 'x' }))._id);
      const users: Record<Who, IUser> = {
        owner: await mk('owner', 'owner'),
        approver: await mk('approver', 'user', { guardrails: 'write', providers: 'admin' }),
        writer: await mk('writer', 'user', { guardrails: 'write', providers: 'write' }),
        narrowed: await mk('narrowed', 'user', { guardrails: 'write', providers: 'admin' }),
      };
      for (const [who, user] of Object.entries(users)) {
        await db.upsertUserProject({
          tenantId: id, userId: String(user._id), projectId: pj1, role: 'member',
          // Providers is limited to read in this project for this member.
          ...(who === 'narrowed' ? { servicePermissions: { providers: 'read' } } : {}),
        } as never);
      }
      return { dbName, id, pj1, users };
    });
  }

  const sessionHeaders = (t: Tenant, who: Who) => ({
    'x-tenant-db-name': t.dbName,
    'x-tenant-id': t.id,
    'x-tenant-slug': 'gwc',
    'x-user-id': String(t.users[who]._id),
    'x-user-role': String(t.users[who].role),
    'x-user-email': String(t.users[who].email),
    'x-license-type': 'FREE',
    cookie: `active_project_id=${t.pj1}`,
  });

  const asUser = (t: Tenant, who: Who, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: Record<string, unknown>) =>
    app.inject({ method, url: `/api${url}`, headers: sessionHeaders(t, who), ...(payload ? { payload } : {}) });

  function token(t: Tenant, who: Who, scope: Record<string, string> | null = null): string {
    const tokenId = `tok-${t.dbName}-${who}-${seq++}`;
    hoisted.tokens.set(tokenId, {
      token: tokenId,
      tokenRecord: { _id: tokenId, userId: String(t.users[who]._id), servicePermissions: scope, projectId: t.pj1 },
      tenant: { licenseType: 'FREE' },
      tenantId: t.id,
      tenantSlug: 'gwc',
      tenantDbName: t.dbName,
      projectId: t.pj1,
      user: t.users[who],
    });
    return tokenId;
  }

  const viaToken = (tokenId: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: Record<string, unknown>) =>
    app.inject({ method, url: `/api${url}`, headers: { authorization: `Bearer ${tokenId}` }, ...(payload ? { payload } : {}) });

  const stored = (t: Tenant) => listGuardrails(t.dbName, { projectId: t.pj1 });
  const storedPolicy = async (t: Tenant, key: string) => {
    const guardrail = await getGuardrailByKey(t.dbName, key, t.pj1);
    return (guardrail?.hooks?.policies as unknown as Array<Record<string, unknown>> | undefined)?.find((p) => p.id === 'wh');
  };

  async function deny(t: Tenant, who: Who, action: string, service: string) {
    const compiled = await compileSpec({
      effect: 'forbid',
      principals: { users: [String(t.users[who]._id)] },
      actions: [action],
      resources: { services: [service] },
    });
    expect(compiled.errors, JSON.stringify(compiled.errors)).toEqual([]);
    await createPolicy(t.dbName, { policyId: `deny-${who}-${action}`, name: `${who} may not ${action}`, cedar: compiled.cedar, spec: compiled.spec }, 'tester');
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    resetPrincipalCacheForTests();
  }

  beforeAll(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    app = await createFastifyApiTestApp(async (instance) => {
      await instance.register(guardrailsApiPlugin);
      await instance.register(clientGuardrailsApiPlugin);
      // The same question for a guardrail of every project, which no write route of a token can reach.
      instance.get('/guardrails/probe-workspace-approval', withApiRequestContext(async (request, reply) => (
        reply.send({ allowed: await requestCanApproveWebhookCredentials(request, 'unused')({ workspace: true }) })
      )));
      instance.get('/client/v1/guardrails/probe-workspace-approval', withClientApiRequestContext(async (request, reply) => {
        const ctx = await getApiTokenContextForRequest(request);
        return reply.send({ allowed: await requestCanApproveWebhookCredentials(request, ctx.projectId, ctx)({ workspace: true }) });
      }));
    });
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

  it('dashboard create: a Providers admin stores an approved policy; a guardrail writer without it is refused and nothing is stored', async () => {
    const t = await build('create');

    const refused = await asUser(t, 'writer', 'POST', '/guardrails', { name: 'By writer', hooks: hooksOf(webhook({ url: freshUrl(), credentialProviderKey: 'openai' })) });
    expectApprovalRefused(refused);
    expect(json(refused).field).toBe('credentialProviderKey');
    const signingOnly = await asUser(t, 'writer', 'POST', '/guardrails', { name: 'Signed by writer', hooks: hooksOf(webhook({ url: freshUrl(), signingSecretRef: 'signing' })) });
    expectApprovalRefused(signingOnly);
    expect(await stored(t)).toEqual([]);

    // A policy without a stored credential needs no approval.
    const plain = await asUser(t, 'writer', 'POST', '/guardrails', { name: 'Plain', hooks: hooksOf(webhook({ url: freshUrl() })) });
    expect(plain.statusCode, plain.body).toBe(201);

    for (const who of ['approver', 'owner'] as const) {
      const res = await asUser(t, who, 'POST', '/guardrails', {
        name: `By ${who}`,
        hooks: hooksOf(webhook({ url: freshUrl(), credentialProviderKey: 'openai', credentialSeal: 'f'.repeat(64), approveCredential: true })),
      });
      expect(res.statusCode, res.body).toBe(201);
      const policy = await storedPolicy(t, json(res).guardrail.key);
      expect(policy?.credentialSeal).not.toBe('f'.repeat(64));
      expect(isWebhookCredentialBindingSealed(policy ?? {}, t.id)).toBe(true);
      expect(policy && 'approveCredential' in policy).toBe(false);
    }
  });

  it('dashboard create: a custom rule denying Providers admin, or a lower Providers level in the project, refuses the approval', async () => {
    const t = await build('rules');
    expectApprovalRefused(await asUser(t, 'narrowed', 'POST', '/guardrails', { name: 'Narrowed', hooks: hooksOf(webhook({ url: freshUrl(), credentialProviderKey: 'openai' })) }));

    await deny(t, 'approver', 'providers.admin', 'providers');
    expectApprovalRefused(await asUser(t, 'approver', 'POST', '/guardrails', { name: 'Denied', hooks: hooksOf(webhook({ url: freshUrl(), credentialProviderKey: 'openai' })) }));
    expect(await stored(t)).toEqual([]);

    // Somebody the rule does not name is unaffected.
    expect((await asUser(t, 'owner', 'POST', '/guardrails', { name: 'Owner', hooks: hooksOf(webhook({ url: freshUrl(), credentialProviderKey: 'openai' })) })).statusCode).toBe(201);
  });

  it('dashboard PATCH: a guardrail writer keeps an approved policy as it is, but cannot move or approve one', async () => {
    const t = await build('patch');
    const url = freshUrl();
    const created = await asUser(t, 'owner', 'POST', '/guardrails', { name: 'Approved', hooks: hooksOf(webhook({ url, credentialProviderKey: 'openai' })) });
    expect(created.statusCode, created.body).toBe(201);
    const { id, key } = json(created).guardrail as { id: string; key: string };
    const seal = (await storedPolicy(t, key))?.credentialSeal;

    const kept = await asUser(t, 'writer', 'PATCH', `/guardrails/${id}`, { hooks: hooksOf(webhook({ url, credentialProviderKey: 'openai', budgetMs: 900 })) });
    expect(kept.statusCode, kept.body).toBe(200);
    expect((await storedPolicy(t, key))?.credentialSeal).toBe(seal);

    const moved = await asUser(t, 'writer', 'PATCH', `/guardrails/${id}`, { hooks: hooksOf(webhook({ url: freshUrl(), credentialProviderKey: 'openai' })) });
    expectApprovalRefused(moved);
    const approve = await asUser(t, 'writer', 'PATCH', `/guardrails/${id}`, { hooks: hooksOf(webhook({ url, credentialProviderKey: 'openai', approveCredential: true })) });
    expectApprovalRefused(approve);
    expect(json(approve).field).toBe('approveCredential');

    const after = await storedPolicy(t, key);
    expect(after?.url).toBe(url);
    expect(after?.credentialSeal).toBe(seal);
  });

  it('client API: a token approves only within its own scope, for an owner or admin account', async () => {
    const t = await build('client');
    const create = (tokenId: string, name: string) => viaToken(tokenId, 'POST', '/client/v1/guardrails', {
      name, hooks: hooksOf(webhook({ url: freshUrl(), credentialProviderKey: 'openai' })),
    });

    // The token's scope caps its owner: Providers is not in it.
    expectApprovalRefused(await create(token(t, 'owner', { guardrails: 'write' }), 'Capped'));
    // A token of an account that is neither owner nor admin, even one with Providers admin.
    expectApprovalRefused(await create(token(t, 'approver'), 'Member account'));
    expect(await stored(t)).toEqual([]);

    const ok = await create(token(t, 'owner'), 'Owner token');
    expect(ok.statusCode, ok.body).toBe(201);
    const key = json(ok).guardrail.key as string;
    expect(isWebhookCredentialBindingSealed((await storedPolicy(t, key)) ?? {}, t.id)).toBe(true);

    // PATCH: a token that may not approve cannot move the approved policy either.
    const moved = await viaToken(token(t, 'owner', { guardrails: 'write' }), 'PATCH', `/client/v1/guardrails/${key}`, {
      hooks: hooksOf(webhook({ url: freshUrl(), credentialProviderKey: 'openai' })),
    });
    expectApprovalRefused(moved);
    expect(isWebhookCredentialBindingSealed((await storedPolicy(t, key)) ?? {}, t.id)).toBe(true);
  });

  it('a guardrail of every project: approved by a Providers admin of the workspace, never by a token', async () => {
    const t = await build('workspace');
    expect(json(await asUser(t, 'owner', 'GET', '/guardrails/probe-workspace-approval')).allowed).toBe(true);
    expect(json(await asUser(t, 'writer', 'GET', '/guardrails/probe-workspace-approval')).allowed).toBe(false);
    expect(json(await viaToken(token(t, 'owner'), 'GET', '/client/v1/guardrails/probe-workspace-approval')).allowed).toBe(false);
  });

  it('an engine that cannot decide answers 503 and stores nothing', async () => {
    const t = await build('down');
    // A custom rule in force, so the engine is asked (it names somebody else).
    await deny(t, 'writer', 'webhooks.admin', 'webhooks');
    hoisted.engineDown.value = true;

    const session = await asUser(t, 'approver', 'POST', '/guardrails', { name: 'Session', hooks: hooksOf(webhook({ url: freshUrl(), credentialProviderKey: 'openai' })) });
    expect(session.statusCode, session.body).toBe(503);
    const client = await viaToken(token(t, 'owner'), 'POST', '/client/v1/guardrails', { name: 'Client', hooks: hooksOf(webhook({ url: freshUrl(), credentialProviderKey: 'openai' })) });
    expect(client.statusCode, client.body).toBe(503);
    expect(await stored(t)).toEqual([]);
  });
});
