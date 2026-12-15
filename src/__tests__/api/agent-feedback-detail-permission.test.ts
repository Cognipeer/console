/**
 * Who sees the words and the authors of feedback: the people the engine lets change agents in the project the request
 * runs in. Real gate, real authorization engine, real SQLite.
 *
 *   writer     agents write in the workspace, no project setting
 *   narrowed   agents write in the workspace, the project sets agents to read for them
 *   forbidden  agents write in the workspace, a custom policy forbids agents write for their group
 *   reader     agents read in the workspace
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'cognipeer-feedback-detail-'));
process.env.DB_PROVIDER = 'sqlite';
process.env.SQLITE_DATA_DIR = tmpRoot;
process.env.MAIN_DB_NAME = 'feedback_detail_main';

import type { FastifyPluginAsync } from 'fastify';
import { reloadConfig } from '@/lib/core/config';
import { disconnectDatabase, getDatabase, type IUser } from '@/lib/database';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { createPolicy } from '@/lib/iam/store';
import { authz } from '@/lib/iam/routeAuthz';
import { withApiRequestContext } from '@/server/api/fastify-utils';
import { agentsApiPlugin } from '@/server/api/plugins/agents';
import { requestCanChangeAgents } from '@/server/api/plugins/agents-permission';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';

const TENANT_DB_NAME = 'feedback_detail_tenant';

let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
let tenantId = 'pending';
let projectId = 'pending';
let agentId = 'pending';
const users = {} as Record<'writer' | 'narrowed' | 'forbidden' | 'reader', IUser>;

type Who = keyof typeof users;

const probe: FastifyPluginAsync = async (instance) => {
  instance.get('/probe', { config: authz.service('agents', 'read') }, withApiRequestContext(async (request, reply) => {
    return reply.code(200).send({ can: await requestCanChangeAgents(request, projectId) });
  }));
};

const get = (who: Who, url: string) => app.inject({
    method: 'GET',
    url,
    headers: {
      'x-tenant-db-name': TENANT_DB_NAME,
      'x-tenant-id': tenantId,
      'x-tenant-slug': 'feedback-detail',
      'x-user-id': String(users[who]._id),
      'x-user-role': String(users[who].role),
      'x-user-email': String(users[who].email),
      'x-license-type': 'FREE',
      cookie: `active_project_id=${projectId}`,
    },
  });

const canChange = async (who: Who): Promise<{ status: number; can?: boolean }> => {
  const res = await get(who, '/api/probe');
  return { status: res.statusCode, ...(res.statusCode === 200 ? { can: parseJsonBody<{ can: boolean }>(res.body).can } : {}) };
};

beforeAll(async () => {
  reloadConfig();
  configureIamEngine({ validateRequests: true, versionCheckMs: 5_000 });
  const db = await getDatabase();
  const tenant = await db.createTenant({
    companyName: 'Feedback Detail Test',
    slug: 'feedback-detail-test',
    dbName: TENANT_DB_NAME,
    licenseType: 'FREE',
    ownerId: 'pending',
  });
  tenantId = String(tenant._id);
  await db.switchToTenant(TENANT_DB_NAME);
  projectId = String((await db.createProject({ tenantId, key: 'main', name: 'Main', createdBy: 'seed' } as never))._id);

  const make = async (who: Who, agents: 'read' | 'write', projectSettings?: Record<string, string>) => {
    users[who] = await db.createUser({
      tenantId,
      email: `${who}@example.com`,
      name: who,
      password: '$2b$10$x',
      role: 'user',
      licenseId: 'FREE',
      features: [],
      servicePermissions: { agents },
    } as never);
    await db.upsertUserProject({ tenantId, userId: String(users[who]._id), projectId, role: 'member', ...(projectSettings ? { servicePermissions: projectSettings } : {}) } as never);
  };
  await make('writer', 'write');
  await make('narrowed', 'write', { agents: 'read' });
  await make('forbidden', 'write');
  await make('reader', 'read');

  const group = await db.createGroup({ tenantId, name: 'No agent changes', tenantRole: 'user', createdBy: 'seed', source: 'local' } as never);
  const groupId = String((group as { _id: unknown })._id);
  await db.addGroupMember({ groupId, userId: String(users.forbidden._id), tenantId, role: 'member' } as never);
  await createPolicy(TENANT_DB_NAME, {
    policyId: 'no-agent-changes',
    name: 'No agent changes',
    cedar: `forbid (principal in Group::"${groupId}", action == Action::"agents.write", resource is Service);`,
  }, 'seed');
  resetIamEngineForTests();
  configureIamEngine({ validateRequests: true, versionCheckMs: 5_000 });
  resetPrincipalCacheForTests();

  const agent = await db.createAgent({ tenantId, projectId, key: 'field-ops', name: 'Field Ops', config: { modelKey: 'm1' }, status: 'draft', createdBy: 'seed' } as never);
  agentId = String(agent._id);
  await db.upsertAgentMessageFeedback({
    tenantId, projectId, agentKey: 'field-ops', agentVersion: null, conversationId: 'conv-1', messageId: 'msg-1', messageIndex: 1,
    userId: 'rater-7', channel: 'portal', rating: 'down', reasons: ['inaccurate'], comment: 'the date is wrong',
  } as never);

  app = await createFastifyApiTestApp(async (instance) => {
    await instance.register(probe);
    await instance.register(agentsApiPlugin);
  });
}, 30_000);

afterAll(async () => {
  await app.close();
  await disconnectDatabase();
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('who may read the words and authors of feedback', () => {
  it('a writer may', async () => {
    expect(await canChange('writer')).toEqual({ status: 200, can: true });
  });

  it('a writer whose project sets agents to read may not, and is not refused', async () => {
    expect(await canChange('narrowed')).toEqual({ status: 200, can: false });
  });

  it('a writer whom a custom policy forbids agents write may not, and is not refused', async () => {
    expect(await canChange('forbidden')).toEqual({ status: 200, can: false });
  });

  it('a reader may not', async () => {
    expect(await canChange('reader')).toEqual({ status: 200, can: false });
  });

  it('the feedback list shows comments and authors to a writer, and counts only to the others', async () => {
    const shown = await get('writer', `/api/agents/${agentId}/feedback`);
    expect(shown.statusCode, shown.body).toBe(200);
    expect(parseJsonBody<{ canReadComments: boolean }>(shown.body).canReadComments).toBe(true);
    expect(shown.body).toContain('the date is wrong');
    expect(shown.body).toContain('rater-7');

    for (const who of ['narrowed', 'forbidden', 'reader'] as const) {
      const res = await get(who, `/api/agents/${agentId}/feedback`);
      expect(res.statusCode, `${who}: ${res.body}`).toBe(200);
      const body = parseJsonBody<{ canReadComments: boolean; total: number; items: Array<{ rating: string }> }>(res.body);
      expect(body.canReadComments, who).toBe(false);
      expect(body.total).toBe(1);
      expect(body.items[0].rating).toBe('down');
      expect(res.body, who).not.toContain('the date is wrong');
      expect(res.body, who).not.toContain('rater-7');
    }
  });
});
