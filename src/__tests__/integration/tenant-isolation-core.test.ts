/**
 * Cross-tenant isolation of the core data (see isolation.helper.ts): projects, agents, conversations, audit logs and
 * users. Every probe writes twin data in tenants A and B (same keys, same project id, same email) and attacks A from B.
 */

import { expect } from 'vitest';
import { attempt, describeIsolation, exposesNothing, idOf, type IsolationTenant } from './isolation.helper';
import { createConversationWithMessages, readConversation } from '../helpers/conversationMessages';

const PROJECT = 'proj-1';

const agentRecord = (tenant: IsolationTenant, extra: Record<string, unknown> = {}) => ({
  tenantId: tenant.tenantId, projectId: PROJECT, key: 'bot', name: 'Bot', config: { modelKey: 'm' }, status: 'active' as const, createdBy: 'u1', ...extra,
});

const conversationRecord = (tenant: IsolationTenant, extra: Record<string, unknown> = {}) => ({
  tenantId: tenant.tenantId, projectId: PROJECT, agentKey: 'bot', title: 'Untitled', createdBy: 'u1', ...extra,
});

const userRecord = (tenant: IsolationTenant, extra: Record<string, unknown> = {}) => ({
  email: 'same.person@example.com', password: 'hash', name: 'Same Person', tenantId: tenant.tenantId, role: 'user', licenseId: 'lic', ...extra,
});

const keysOf = (rows: Array<{ _id?: unknown }>) => rows.map((row) => idOf(row)).sort();

describeIsolation('Core data', (probe) => {
  probe('projects: a twin project key stays per tenant; B cannot find, list, update or delete A\'s project', async ({ db, a, b, inA, inB, twins }) => {
    const created = await twins((tenant) => db.createProject({ tenantId: tenant.tenantId, key: 'default', name: `Project of ${tenant.slug}`, createdBy: 'u1' }));
    const projectA = idOf(created.a);
    const projectB = idOf(created.b);
    expect(projectA).not.toBe(projectB);

    await inB(async () => {
      expect(await attempt(() => db.findProjectById(projectA))).toSatisfy(exposesNothing);
      // A confused deputy: B is bound, the call names A.
      expect(await attempt(() => db.findProjectByKey(a.tenantId, 'default'))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.listProjects(a.tenantId))).toSatisfy(exposesNothing);
      expect(keysOf(await db.listProjects(b.tenantId))).toEqual([projectB]);
      expect(idOf(await db.findProjectByKey(b.tenantId, 'default'))).toBe(projectB);
      expect(await attempt(() => db.updateProject(projectA, { name: 'hijacked' }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteProject(projectA))).toSatisfy(exposesNothing);
    });

    await inA(async () => {
      expect((await db.findProjectById(projectA))?.name).toBe(`Project of ${a.slug}`);
      expect(keysOf(await db.listProjects(a.tenantId))).toEqual([projectA]);
    });
  });

  probe('agents: twins with one key in one project id; B sees only its own agent', async ({ db, inA, inB, twins }) => {
    const created = await twins((tenant) => db.createAgent(agentRecord(tenant, { name: `Bot of ${tenant.slug}` }) as never));
    const agentA = idOf(created.a);
    const agentB = idOf(created.b);

    await inB(async () => {
      expect(await attempt(() => db.findAgentById(agentA))).toSatisfy(exposesNothing);
      expect(idOf(await db.findAgentByKey('bot', PROJECT))).toBe(agentB);
      expect(keysOf(await db.listAgents({ projectId: PROJECT }))).toEqual([agentB]);
      expect(keysOf(await db.listAgents({ search: 'Bot' }))).toEqual([agentB]);
      expect(await db.countAgents(PROJECT)).toBe(1);
      expect(await attempt(() => db.updateAgent(agentA, { name: 'hijacked' }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteAgent(agentA))).toSatisfy(exposesNothing);
    });

    await inA(async () => {
      expect((await db.findAgentById(agentA))?.name).toMatch(/^Bot of iso-a-/);
      expect(await db.countAgents(PROJECT)).toBe(1);
    });
  });

  probe('agent versions: B cannot read or list the versions of A\'s agent', async ({ db, inA, inB, twins }) => {
    const created = await twins((tenant) => db.createAgent(agentRecord(tenant) as never));
    const agentA = idOf(created.a);
    await inA(() => db.createAgentVersion({ tenantId: created.a.tenantId, projectId: PROJECT, agentId: agentA, agentKey: 'bot', version: 1, snapshot: { name: 'Bot', config: { modelKey: 'secret-a' }, status: 'active' }, publishedBy: 'u1', changelog: '' } as never));

    await inB(async () => {
      expect(await attempt(() => db.findAgentVersion(agentA, 1))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findLatestAgentVersion(agentA))).toSatisfy(exposesNothing);
      const listed = await attempt(() => db.listAgentVersions(agentA));
      expect(listed === 'threw' || listed.versions.length === 0).toBe(true);
    });
    await inA(async () => expect((await db.findAgentVersion(agentA, 1))?.version).toBe(1));
  });
});

describeIsolation('Core data: conversations and audit', (probe) => {
  probe('conversations: twins on one agent key and project id; B reads only its own sessions', async ({ db, a, b, inA, inB }) => {
    const convA = await inA(() => createConversationWithMessages(db, conversationRecord(a, {
      title: 'alpha secret plan', messages: [{ role: 'user', content: 'alpha needle only in A', timestamp: new Date() }],
    }) as never));
    const convB = await inB(() => createConversationWithMessages(db, conversationRecord(b, {
      title: 'beta plan', messages: [{ role: 'user', content: 'beta text', timestamp: new Date() }],
    }) as never));
    const idA = idOf(convA);
    const idB = idOf(convB);

    await inB(async () => {
      expect(await attempt(() => db.findAgentConversationById(idA))).toSatisfy(exposesNothing);
      expect(keysOf(await db.listAgentConversations('bot', { projectId: PROJECT }))).toEqual([idB]);
      expect(await db.searchAgentConversations({ projectId: PROJECT, search: 'alpha' })).toEqual([]);
      expect(await db.searchAgentConversations({ projectId: PROJECT, search: 'needle' })).toEqual([]);
      expect((await db.searchAgentConversations({ projectId: PROJECT, search: 'plan' })).map((hit) => idOf(hit as never))).toEqual([idB]);
      expect(await attempt(() => db.updateAgentConversation(idA, { title: 'hijacked' }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteAgentConversation(idA))).toSatisfy(exposesNothing);
    });

    await inA(async () => {
      const stored = await readConversation(db, idA);
      expect(stored.title).toBe('alpha secret plan');
      expect(stored.messages).toHaveLength(1);
    });
  });

  probe('audit log: B lists, counts and searches only its own events', async ({ db, a, b, inA, inB }) => {
    const audit = (tenant: IsolationTenant, event: string) => db.createAuditLog({
      tenantId: tenant.tenantId, actorType: 'system', service: 'agents', action: 'read', event, outcome: 'success',
    });
    await inA(async () => {
      await audit(a, 'a-secret-export');
      await audit(a, 'shared-name');
    });
    await inB(() => audit(b, 'shared-name'));

    await inB(async () => {
      expect((await db.listAuditLogs({ limit: 100 })).map((row) => row.event).sort()).toEqual(['shared-name']);
      expect(await db.countAuditLogs()).toBe(1);
      expect(await db.listAuditLogs({ q: 'secret' })).toEqual([]);
      expect(await db.countAuditLogs({ q: 'secret' })).toBe(0);
      expect(await db.countAuditLogs({ service: 'agents' })).toBe(1);
    });
    await inA(async () => expect(await db.countAuditLogs()).toBe(2));
  });

  probe('users: the same email in two tenants stays two people; B cannot read, change or delete A\'s', async ({ db, a, b, inA, inB }) => {
    const userA = await inA(() => db.createUser(userRecord(a, { name: 'Person in A' }) as never));
    const userB = await inB(() => db.createUser(userRecord(b, { name: 'Person in B' }) as never));
    const idA = idOf(userA);
    const idB = idOf(userB);
    expect(idA).not.toBe(idB);

    await inB(async () => {
      expect(await attempt(() => db.findUserById(idA))).toSatisfy(exposesNothing);
      expect(idOf(await db.findUserByEmail('same.person@example.com'))).toBe(idB);
      expect(keysOf(await db.listUsers())).toEqual([idB]);
      expect(await attempt(() => db.updateUser(idA, { name: 'hijacked', role: 'admin' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteUser(idA))).toSatisfy(exposesNothing);
    });

    await inA(async () => {
      const stored = await db.findUserById(idA);
      expect(stored?.name).toBe('Person in A');
      expect(stored?.role).toBe('user');
      expect(idOf(await db.findUserByEmail('same.person@example.com'))).toBe(idA);
    });
  });
});
