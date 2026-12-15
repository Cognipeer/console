/**
 * A person's own agent (made in a portal) does not exist for the dashboard, and the agent import is no way around that:
 * the real `POST /agents/import` handler and manifest service, on every provider, called by a console user of the same
 * project who knows the agent's key, neither update it, nor report it, nor read anything of it into an answer, whatever
 * the mode - and its draft and the revision it is written by stay as they are. Its key stays taken, so nothing is made
 * under it either. An ordinary agent of the project is imported over as before.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const h = vi.hoisted(() => ({ getDatabase: vi.fn() }));
vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: h.getDatabase,
    runWithTenantScope: async (tenantDbName: string, fn: (db: DatabaseProvider) => unknown) => {
      const db = await h.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});
// The signed-in console user and their project (the session, licence and access checks are their own tests).
vi.mock('@/server/api/fastify-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/api/fastify-utils')>();
  return { ...actual, requireProjectContextForRequest: vi.fn() };
});

import { requireProjectContextForRequest } from '@/server/api/fastify-utils';
import { agentsApiPlugin } from '@/server/api/plugins/agents';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';
import { describeForEachProvider } from './db-parity.helper';

const PROJECT = 'proj-import';

describeForEachProvider("Importing an agent over a person's own agent", (getDb) => {
  let db: DatabaseProvider;
  let tenantId: string;
  let tenantDbName: string;
  const run = <T,>(fn: () => Promise<T>): Promise<T> => db.runWithTenant!(tenantDbName, fn);
  const suffix = () => Math.random().toString(36).slice(2, 10);

  beforeAll(async () => {
    h.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    const slug = `import-person-${Date.now()}-${suffix()}`;
    tenantDbName = `tenant_${slug}`;
    tenantId = String((await db.createTenant({ companyName: 'Acme', slug, dbName: tenantDbName, licenseType: 'FREE', ownerId: 'pending' }))._id);
  });

  afterAll(() => {
    h.getDatabase.mockReset();
  });

  beforeEach(() => {
    // A console user of the same project, who is not the person.
    vi.mocked(requireProjectContextForRequest).mockResolvedValue({
      projectId: PROJECT,
      user: { _id: 'admin-1', role: 'user' },
      session: { tenantDbName, tenantId, userId: 'admin-1' },
    } as never);
  });

  const manifestFor = (key: string) => ({
    apiVersion: 'cognipeer.console/v1',
    kind: 'Agent',
    metadata: { key, name: 'Imported', exportedAt: '2026-11-21T00:00:00Z' },
    spec: { modelKey: 'm', systemPrompt: 'Imported prompt' },
    dependencies: [],
  });

  it('never updates, reports or reads a person\'s agent, in any mode; its key stays taken', async () => {
    const key = `own-${suffix()}`;
    const person = await run(() => db.createAgent({
      tenantId,
      projectId: PROJECT,
      key,
      name: 'Private name',
      status: 'active',
      createdBy: 'person-1',
      config: { modelKey: 'm', systemPrompt: 'Private prompt' },
      metadata: { personal: { portalId: 'portal-1', input: { instructions: 'Private instructions' } }, revision: 'r1', draftVersion: 1 },
      owner: { kind: 'person', userId: 'person-1', portalId: 'portal-1' },
    }));
    const id = String(person._id);
    const app = await createFastifyApiTestApp(agentsApiPlugin);
    try {
      const post = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/agents/import', payload });
      const update = await post({ manifest: manifestFor(key), mode: 'update' });
      const upsert = await post({ manifest: manifestFor(key), mode: 'upsert' });
      const create = await post({ manifest: manifestFor(key), mode: 'create' });
      const preview = await post({ manifest: manifestFor(key), dryRun: true });

      // As for a key no agent has (update), or one that is taken (made under it).
      expect(update.statusCode).toBe(404);
      expect(parseJsonBody<{ code?: string }>(update.body).code).toBe('agent_not_found');
      expect([upsert.statusCode, create.statusCode]).toEqual([409, 409]);
      expect(parseJsonBody<{ code?: string }>(upsert.body).code).toBe('agent_key_conflict');
      expect(preview.statusCode).toBe(200);
      expect(parseJsonBody<{ exists: boolean }>(preview.body).exists).toBe(false);
      for (const res of [update, upsert, create, preview]) {
        expect(res.body).not.toContain('Private');
        expect(res.body).not.toContain(id);
      }

      // The person's draft and the revision it is written by are as they were, and nothing was made under the key.
      expect(await run(() => db.findAgentById(id))).toMatchObject({
        name: 'Private name',
        status: 'active',
        config: { systemPrompt: 'Private prompt' },
        metadata: { revision: 'r1', draftVersion: 1, personal: { input: { instructions: 'Private instructions' } } },
        owner: { kind: 'person', userId: 'person-1', portalId: 'portal-1' },
      });
      expect(String((await run(() => db.findAgentByKey(key, PROJECT)))?._id)).toBe(id);
      expect((await run(() => db.listAgents({ projectId: PROJECT }))).filter((agent) => agent.key === key)).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('imports over an ordinary agent of the project as before', async () => {
    const key = `team-${suffix()}`;
    const team = await run(() => db.createAgent({
      tenantId,
      projectId: PROJECT,
      key,
      name: 'Team',
      status: 'active',
      createdBy: 'admin-1',
      config: { modelKey: 'm', systemPrompt: 'Old prompt' },
    }));
    const app = await createFastifyApiTestApp(agentsApiPlugin);
    try {
      const preview = await app.inject({ method: 'POST', url: '/api/agents/import', payload: { manifest: manifestFor(key), dryRun: true } });
      expect(parseJsonBody<{ exists: boolean }>(preview.body).exists).toBe(true);
      const res = await app.inject({ method: 'POST', url: '/api/agents/import', payload: { manifest: manifestFor(key), mode: 'update' } });
      expect(res.statusCode).toBe(200);
      expect(parseJsonBody<{ action: string }>(res.body).action).toBe('updated');
      expect((await run(() => db.findAgentById(String(team._id))))?.config.systemPrompt).toBe('Imported prompt');
    } finally {
      await app.close();
    }
  });
});
