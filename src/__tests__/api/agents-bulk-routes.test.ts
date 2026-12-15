/**
 * POST /agents/bulk: one action for several agents of the list, over the real gate, the real config validation and a
 * real SQLite provider. Each agent is judged on its own by the rules of the single-agent routes, a dry run writes
 * nothing, and a model change touches the model settings only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ getDatabase: vi.fn() }));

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

import type { FastifyInstance } from 'fastify';
import type { IAgent, IAgentConfig, IUser } from '@/lib/database';
import { drainPendingTasks } from '@/lib/core/asyncTask';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetProjectNarrowingCachesForTests } from '@/lib/iam/projectNarrowing';
import { createAgentRecord, publishAgent } from '@/lib/services/agents';
import { enqueueAuditLog } from '@/server/api/plugin';
import { agentsApiPlugin } from '@/server/api/plugins/agents';
import { MAX_AGENT_BULK_IDS } from '@/server/api/plugins/agents/agentsBulkRoutes';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import { createIamTestDb, type IamTestDb } from '../helpers/iamTestDb';

vi.setConfig({ testTimeout: 40_000, hookTimeout: 60_000 });

let env: IamTestDb;
let app: FastifyInstance;
let project: string;
let otherProject: string;
const users = {} as Record<'writer' | 'reader', IUser>;

async function makeAgent(key: string, extra: Partial<IAgent> = {}, config: Partial<IAgentConfig> = {}): Promise<string> {
  const agent = await env.db.createAgent({
    tenantId: env.tenantId, projectId: project, key, name: key, status: 'active', createdBy: 'x',
    ...extra, config: { modelKey: 'old', ...config },
  } as never);
  return String(agent._id);
}
const stored = async (id: string) => (await env.db.findAgentById(id)) as IAgent;

async function bulk(payload: unknown, who: keyof typeof users = 'writer') {
  const res = await app.inject({
    method: 'POST',
    url: '/api/agents/bulk',
    headers: {
      'content-type': 'application/json',
      'x-tenant-db-name': env.tenantDbName,
      'x-tenant-id': env.tenantId,
      'x-tenant-slug': 'agents-bulk',
      'x-user-id': String(users[who]._id),
      'x-user-role': String(users[who].role),
      'x-user-email': String(users[who].email),
      'x-license-type': 'FREE',
      cookie: `active_project_id=${project}`,
    },
    payload: JSON.stringify(payload),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.statusCode, body: parseJsonBody<any>(res.body) };
}

beforeEach(async () => {
  env = await createIamTestDb('tenant_agents_bulk');
  hoisted.getDatabase.mockImplementation(async () => env.db);
  resetPrincipalCacheForTests();
  resetIamEngineForTests();
  resetProjectNarrowingCachesForTests();
  configureIamEngine({ validateRequests: false });

  const { db, tenantId } = env;
  project = String((await db.createProject({ tenantId, key: 'main', name: 'Main', createdBy: 'x' }))._id);
  otherProject = String((await db.createProject({ tenantId, key: 'other', name: 'Other', createdBy: 'x' }))._id);
  for (const [name, level] of [['writer', 'write'], ['reader', 'read']] as const) {
    users[name] = (await db.createUser({
      tenantId, email: `${name}@bulk.io`, name, password: '$2b$10$x', role: 'user', licenseId: 'FREE', features: [], servicePermissions: { agents: level },
    } as never)) as IUser;
    await db.upsertUserProject({ tenantId, userId: String(users[name]._id), projectId: project, role: 'member' } as never);
  }
  for (const key of ['old', 'new', 'extra']) {
    await db.createModel({
      tenantId, projectId: project, key, name: key, providerKey: 'llm', providerDriver: 'openai', category: 'llm', modelId: key,
      isMultimodal: false, supportsToolCalls: true, settings: {}, metadata: {}, createdBy: 'x',
      pricing: { currency: 'USD', inputTokenPer1M: 0, outputTokenPer1M: 0, cachedTokenPer1M: 0 },
    } as never);
  }
  app = await createFastifyApiTestApp(async (instance) => {
    instance.addHook('onResponse', async (request, reply) => { enqueueAuditLog(request, reply); });
    await instance.register(agentsApiPlugin);
  });
  await app.ready();
});

afterEach(async () => {
  await drainPendingTasks();
  await app?.close();
  await env?.cleanup();
});

describe('POST /agents/bulk: the request', () => {
  it.each([
    ['an unknown action', { action: 'publish', ids: ['a'] }, 'invalid_action'],
    ['no ids', { action: 'delete', ids: [] }, 'invalid_body'],
    ['ids that are not text', { action: 'delete', ids: [1] }, 'invalid_body'],
    ['too many ids', { action: 'delete', ids: Array.from({ length: MAX_AGENT_BULK_IDS + 1 }, (_, i) => `a${i}`) }, 'too_many_ids'],
    ['a dryRun that is not a boolean', { action: 'delete', ids: ['a'], dryRun: 'yes' }, 'invalid_body'],
    ['a model change without a model', { action: 'set-model', ids: ['a'], modelKey: ' ' }, 'invalid_body'],
    ['a publish that is not a boolean', { action: 'set-model', ids: ['a'], modelKey: 'new', publish: 'yes' }, 'invalid_body'],
    ['publishing with another action', { action: 'activate', ids: ['a'], publish: true }, 'invalid_body'],
    ['a list as the body', [], 'invalid_body'],
  ])('refuses %s', async (_label, payload, code) => {
    const res = await bulk(payload);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe(code);
  });

  it('needs write access to agents', async () => {
    const id = await makeAgent('a');
    expect((await bulk({ action: 'delete', ids: [id] }, 'reader')).status).toBe(403);
    expect((await bulk({ action: 'delete', ids: [id], dryRun: true }, 'reader')).status).toBe(403);
    expect(await stored(id)).toBeTruthy();
  });
});

describe('POST /agents/bulk: who is changed', () => {
  it('never reaches an agent of another project, of a flow or of a person, and does not stop for them', async () => {
    const mine = await makeAgent('mine');
    const foreign = await makeAgent('foreign', { projectId: otherProject });
    const inFlow = await makeAgent('in-flow', { owner: { kind: 'flow', flowId: 'f1', nodeId: 'n1' } } as never);
    const personal = await makeAgent('personal', { owner: { kind: 'person', userId: 'u9' } } as never);
    for (const payload of [{ action: 'deactivate' }, { action: 'set-model', modelKey: 'new' }, { action: 'delete' }]) {
      const res = await bulk({ ...payload, ids: [foreign, inFlow, personal, mine, mine] });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ requested: 4, ok: 1, skipped: 3, failed: 0 });
      expect(res.body.results).toEqual([
        { id: foreign, outcome: 'skipped', code: 'agent_not_found' },
        { id: inFlow, outcome: 'skipped', code: 'owned_by_flow' },
        { id: personal, outcome: 'skipped', code: 'agent_not_found' },
        { id: mine, outcome: 'ok' },
      ]);
    }
    expect(await stored(mine)).toBeNull();
    for (const id of [foreign, inFlow, personal]) {
      expect(await stored(id)).toMatchObject({ status: 'active', config: { modelKey: 'old' } });
    }
  });

  it('a dry run answers the same and writes nothing', async () => {
    const id = await makeAgent('a');
    for (const payload of [{ action: 'deactivate' }, { action: 'set-model', modelKey: 'new' }, { action: 'delete' }]) {
      const res = await bulk({ ...payload, ids: [id], dryRun: true });
      expect(res.body).toMatchObject({ dryRun: true, ok: 1, results: [{ id, outcome: 'ok' }] });
    }
    expect(await stored(id)).toMatchObject({ status: 'active', config: { modelKey: 'old' } });
    await drainPendingTasks();
    expect(await env.db.listAuditLogs({})).toEqual([]);
  });
});

describe('POST /agents/bulk: status', () => {
  it('deactivates and activates again; a draft is left to publishing', async () => {
    const active = await makeAgent('active');
    const paused = await makeAgent('paused', { status: 'inactive' });
    const draft = await makeAgent('draft', { status: 'draft' });
    const ids = [active, paused, draft];
    expect((await bulk({ action: 'deactivate', ids })).body.results).toEqual([
      { id: active, outcome: 'ok' },
      { id: paused, outcome: 'skipped', code: 'already_in_state' },
      { id: draft, outcome: 'skipped', code: 'is_draft' },
    ]);
    expect((await stored(active)).status).toBe('inactive');
    expect((await bulk({ action: 'activate', ids })).body).toMatchObject({ ok: 2, skipped: 1 });
    expect((await Promise.all(ids.map(stored))).map((a) => a.status)).toEqual(['active', 'active', 'draft']);
    // Only the status was written.
    expect((await stored(active)).config.modelKey).toBe('old');
  });
});

describe('POST /agents/bulk: model', () => {
  it('changes the main model and what depends on it, and keeps the rest', async () => {
    const agent = await createAgentRecord(env.tenantDbName, env.tenantId, project, 'x', {
      name: 'Full',
      config: {
        modelKey: 'old',
        systemPrompt: 'Help.',
        reasoningEffort: 'high',
        reasoningBudgetTokens: 2000,
        additionalModels: [{ modelKey: 'new' }, { modelKey: 'extra' }],
        callback: { url: 'https://example.com/hook', secret: 'callback-secret-value' },
      } as IAgentConfig,
    });
    const id = String(agent._id);
    const before = await stored(id);
    const res = await bulk({ action: 'set-model', modelKey: 'new', ids: [id] });
    expect(res.body.results).toEqual([{ id, outcome: 'ok' }]);

    const { config } = await stored(id);
    expect(config).toMatchObject({ modelKey: 'new', systemPrompt: 'Help.', additionalModels: [{ modelKey: 'extra' }] });
    expect(config.reasoningEffort ?? null).toBeNull();
    expect(config.reasoningBudgetTokens ?? null).toBeNull();
    // The sealed secret is the one that was stored, not its mask.
    expect(config.callback).toEqual(before.config.callback);
    expect(JSON.stringify(config.callback)).not.toContain('•');
  });

  it('does not carry the old reasoning settings of an older agent over to the new model', async () => {
    const id = await makeAgent('legacy', {}, { runtime: { reasoning: { enabled: true, level: 'high' } } } as never);
    expect((await bulk({ action: 'set-model', modelKey: 'new', ids: [id] })).body.ok).toBe(1);
    const { config } = await stored(id);
    expect(config.modelKey).toBe('new');
    expect(config.reasoningEffort ?? null).toBeNull();
  });

  it('skips agents without a model of their own, and the ones already on it', async () => {
    const external = await makeAgent('ext', { }, { kind: 'external', modelKey: undefined, connection: { protocol: 'a2a', url: 'https://a.example.com' } } as never);
    const same = await makeAgent('same', {}, { modelKey: 'new' });
    expect((await bulk({ action: 'set-model', modelKey: 'new', ids: [external, same] })).body.results).toEqual([
      { id: external, outcome: 'skipped', code: 'no_model' },
      { id: same, outcome: 'skipped', code: 'already_in_state' },
    ]);
    expect((await stored(external)).config.kind).toBe('external');
  });

  it('does not save a model that does not exist, and says so per agent', async () => {
    const id = await makeAgent('a');
    for (const dryRun of [true, false]) {
      const [result] = (await bulk({ action: 'set-model', modelKey: 'ghost', ids: [id], dryRun })).body.results;
      expect(result).toMatchObject({ id, outcome: 'skipped', code: 'invalid_config' });
      expect(result.message).toContain('ghost');
    }
    expect((await stored(id)).config.modelKey).toBe('old');
  });
});

describe('POST /agents/bulk: model, published right away', () => {
  const live = async (id: string) => {
    const { publishedVersion } = await stored(id);
    return publishedVersion ? (await env.db.findAgentVersion(id, publishedVersion))?.snapshot.config : undefined;
  };
  const publishing = (ids: string[], dryRun = false) => bulk({ action: 'set-model', modelKey: 'new', publish: true, ids, ...(dryRun ? { dryRun } : {}) });

  it('publishes every changed agent, with a dry run that says so and writes nothing', async () => {
    const published = await makeAgent('published', {}, { systemPrompt: 'Help.' });
    const paused = await makeAgent('paused', { status: 'inactive' });
    const never = await makeAgent('never');
    const draft = await makeAgent('draft', { status: 'draft' });
    // Never published, and its draft has the model already.
    const ready = await makeAgent('ready', {}, { modelKey: 'new' });
    for (const id of [published, paused]) await publishAgent(env.tenantDbName, id, 'x');
    const ids = [published, paused, never, draft, ready];
    const expected = ids.map((id) => ({ id, outcome: 'ok', published: true }));
    expect((await publishing(ids, true)).body.results).toEqual(expected);
    expect(await stored(published)).toMatchObject({ publishedVersion: 1, config: { modelKey: 'old' } });

    expect((await publishing(ids)).body.results).toEqual(expected);
    expect((await stored(published)).publishedVersion).toBe(2);
    expect(await live(published)).toMatchObject({ modelKey: 'new', systemPrompt: 'Help.' });
    // As in the studio: publishing does not switch a paused agent on, and does activate a draft.
    expect(await stored(paused)).toMatchObject({ status: 'inactive', publishedVersion: 2 });
    for (const id of [never, draft, ready]) {
      expect(await stored(id)).toMatchObject({ status: 'active', publishedVersion: 1 });
      expect((await live(id))?.modelKey).toBe('new');
    }

    await drainPendingTasks();
    const rows = await env.db.listAuditLogs({});
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ agentIds: ids, publishedAgentIds: ids });
  });

  it('without `publish` the published version keeps its model', async () => {
    const id = await makeAgent('a');
    await publishAgent(env.tenantDbName, id, 'x');
    expect((await bulk({ action: 'set-model', modelKey: 'new', ids: [id] })).body.results).toEqual([{ id, outcome: 'ok' }]);
    expect((await stored(id)).publishedVersion).toBe(1);
    expect((await live(id))?.modelKey).toBe('old');
  });

  it('says when other unpublished changes go live with the model; model settings are none', async () => {
    const edited = await makeAgent('edited', {}, { systemPrompt: 'Old text.' });
    const otherModel = await makeAgent('other-model', {}, { systemPrompt: 'Same.' });
    for (const id of [edited, otherModel]) await publishAgent(env.tenantDbName, id, 'x');
    await env.db.updateAgent(edited, { config: { modelKey: 'old', systemPrompt: 'New text.' } } as never);
    await env.db.updateAgent(otherModel, { config: { modelKey: 'extra', reasoningEffort: 'high', systemPrompt: 'Same.' } } as never);
    expect((await publishing([edited, otherModel], true)).body.results).toEqual([
      { id: edited, outcome: 'ok', published: true, otherChanges: true },
      { id: otherModel, outcome: 'ok', published: true },
    ]);
  });

  it('publishes an agent whose draft got the model earlier, and leaves one alone that runs it already', async () => {
    const id = await makeAgent('a');
    await publishAgent(env.tenantDbName, id, 'x');
    await bulk({ action: 'set-model', modelKey: 'new', ids: [id] });
    expect((await publishing([id])).body.results).toEqual([{ id, outcome: 'ok', published: true }]);
    expect((await live(id))?.modelKey).toBe('new');
    expect((await publishing([id])).body.results).toEqual([{ id, outcome: 'skipped', code: 'already_in_state' }]);
    expect((await stored(id)).publishedVersion).toBe(2);
  });

  it('a failed publish is reported as such, the model stays changed, and a second run publishes it', async () => {
    const id = await makeAgent('a');
    await publishAgent(env.tenantDbName, id, 'x');
    const failing = vi.spyOn(env.db, 'createAgentVersion').mockRejectedValueOnce(new Error('disk full'));
    expect((await publishing([id])).body.results).toEqual([{ id, outcome: 'failed', code: 'not_published' }]);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(await stored(id)).toMatchObject({ publishedVersion: 1, config: { modelKey: 'new' } });
    expect((await publishing([id])).body.results).toEqual([{ id, outcome: 'ok', published: true }]);
    expect((await live(id))?.modelKey).toBe('new');
    await drainPendingTasks();
    const audited = (await env.db.listAuditLogs({})).map((row) => row.metadata);
    // The first run did change the agent.
    expect(audited).toContainEqual(expect.objectContaining({ failed: 1, agentIds: [id], publishedAgentIds: [] }));
  });
});

describe('POST /agents/bulk: audit', () => {
  it('writes one row that names the agents that changed', async () => {
    const a = await makeAgent('a');
    const b = await makeAgent('b', {}, { modelKey: 'new' });
    await bulk({ action: 'set-model', modelKey: 'new', ids: [a, b] });
    await drainPendingTasks();
    const rows = await env.db.listAuditLogs({});
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event: 'agent.bulk', service: 'agents', outcome: 'success', actorUserId: String(users.writer._id),
      metadata: { action: 'set-model', modelKey: 'new', requested: 2, ok: 1, skipped: 1, failed: 0, agentIds: [a] },
    });
  });
});
