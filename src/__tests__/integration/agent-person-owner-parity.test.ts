/**
 * Agents and MCP servers a person made for themselves (`IAgentPersonOwner`, `IPersonResourceOwner`): the same list,
 * count and lookup answers on every provider. A person's record is left out of every list that does not ask for it
 * (like a flow's hidden agent), one person's list never has another person's records, and a plain update never wipes
 * the owner (Mongo `$set` of an undefined value stores null; the SQL providers keep a derived owner key). A write by
 * revision (`updateAgentIfRevision`) goes through only while the agent holds the revision its writer read.
 */
import { beforeEach, expect, it } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import { describeForEachProvider } from './db-parity.helper';

describeForEachProvider('Person-owned agents and MCP servers', (getDb) => {
  let db: DatabaseProvider;
  let tenantId: string;
  const PROJECT = 'proj-a';

  type Owner = { kind: 'flow'; flowId: string; nodeId: string } | { kind: 'person'; userId: string; portalId: string };

  const agent = (key: string, owner?: Owner) => ({
    tenantId,
    projectId: PROJECT,
    key,
    name: `Agent ${key}`,
    config: { modelKey: 'm' },
    status: 'active' as const,
    createdBy: 'u1',
    ...(owner ? { owner } : {}),
  });

  const server = (key: string, owner?: { kind: 'person'; userId: string } | { kind: 'agent'; agentId: string }) =>
    db.createMcpServer({
      tenantId,
      projectId: PROJECT,
      key,
      name: `Server ${key}`,
      sourceType: 'remote',
      remoteConfig: { url: `https://${key}.example.com/mcp`, transport: 'streamable-http' },
      tools: [],
      upstreamAuth: { type: 'none' },
      status: 'active',
      endpointSlug: `${key}-${Math.random().toString(36).slice(2, 9)}`,
      createdBy: 'u1',
      ...(owner ? { owner } : {}),
    } as never);

  beforeEach(async () => {
    db = getDb();
    const slug = `person-owner-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'Acme', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    await db.switchToTenant(dbName);
    await db.createAgent(agent('plain'));
    await db.createAgent(agent('flow-a', { kind: 'flow', flowId: 'f1', nodeId: 'n1' }));
    await db.createAgent(agent('u1-portal-a', { kind: 'person', userId: 'u1', portalId: 'pa' }));
    await db.createAgent(agent('u1-portal-b', { kind: 'person', userId: 'u1', portalId: 'pb' }));
    await db.createAgent(agent('u2-portal-a', { kind: 'person', userId: 'u2', portalId: 'pa' }));
  });

  const keys = (rows: Array<{ key: string }>) => rows.map((row) => row.key).sort();

  it('lists only ordinary agents unless asked', async () => {
    expect(keys(await db.listAgents({ projectId: PROJECT }))).toEqual(['plain']);
    expect(keys(await db.listAgents({ projectId: PROJECT, search: 'u1' }))).toEqual([]);
    expect(keys(await db.listAgents())).toEqual(['plain']);
    expect(await db.countAgents(PROJECT)).toBe(1);
    expect(await db.countAgents(PROJECT, { owned: 'include' })).toBe(5);
  });

  it("lists one person's own agents, never another person's or a flow's", async () => {
    expect(keys(await db.listAgents({ ownerUserId: 'u1' }))).toEqual(['u1-portal-a', 'u1-portal-b']);
    expect(keys(await db.listAgents({ projectId: PROJECT, ownerUserId: 'u2' }))).toEqual(['u2-portal-a']);
    expect(keys(await db.listAgents({ ownerUserId: 'u1', search: 'portal-b' }))).toEqual(['u1-portal-b']);
    expect(await db.listAgents({ ownerUserId: 'nobody' })).toEqual([]);
    expect(await db.listAgents({ projectId: 'another-project', ownerUserId: 'u1' })).toEqual([]);
    // A flow's agents are not a person's, and the other way round.
    expect(keys(await db.listAgents({ ownerFlowId: 'f1' }))).toEqual(['flow-a']);
    expect(keys(await db.listAgents({ owned: 'only' }))).toEqual(['flow-a', 'u1-portal-a', 'u1-portal-b', 'u2-portal-a']);
    expect(keys(await db.listAgents({ owned: 'include' }))).toEqual(['flow-a', 'plain', 'u1-portal-a', 'u1-portal-b', 'u2-portal-a']);
  });

  it('names every hidden agent (a flow\'s and a person\'s) for the session and run lists', async () => {
    expect((await db.listOwnedAgentKeys(PROJECT)).sort()).toEqual(['flow-a', 'u1-portal-a', 'u1-portal-b', 'u2-portal-a']);
    expect(await db.listOwnedAgentKeys('another-project')).toEqual([]);
  });

  it('a lookup returns the owner as it was written, and an update never wipes it', async () => {
    const mine = await db.findAgentByKey('u1-portal-b', PROJECT);
    expect(mine?.owner).toEqual({ kind: 'person', userId: 'u1', portalId: 'pb' });
    await db.updateAgent(String(mine!._id), { name: 'Renamed', status: 'inactive' });
    const after = await db.findAgentById(String(mine!._id));
    expect(after).toMatchObject({ name: 'Renamed', status: 'inactive', owner: { kind: 'person', userId: 'u1', portalId: 'pb' } });
    expect(keys(await db.listAgents({ projectId: PROJECT }))).toEqual(['plain']);
    expect(keys(await db.listAgents({ ownerUserId: 'u1' }))).toEqual(['u1-portal-a', 'u1-portal-b']);
  });

  it('writes an agent only while it holds the revision the writer read: of two writers of one revision, one wins', async () => {
    const mine = await db.findAgentByKey('u1-portal-a', PROJECT);
    const id = String(mine!._id);
    // An agent never written this way has no revision: the first write expects none.
    expect(await db.updateAgentIfRevision(id, null, { name: 'First', metadata: { personal: { portalId: 'pa' }, revision: 'r1' } })).toBe(true);
    // A revision that is no longer the stored one (or none, once there is one) is refused and changes nothing.
    expect(await db.updateAgentIfRevision(id, null, { name: 'Stale', metadata: { revision: 'r-stale' } })).toBe(false);
    expect(await db.updateAgentIfRevision(id, 'r0', { name: 'Stale', metadata: { revision: 'r-stale' } })).toBe(false);
    expect(await db.findAgentById(id)).toMatchObject({ name: 'First', metadata: { personal: { portalId: 'pa' }, revision: 'r1' } });

    const results = await Promise.all([
      db.updateAgentIfRevision(id, 'r1', { name: 'A', metadata: { revision: 'ra' } }),
      db.updateAgentIfRevision(id, 'r1', { name: 'B', metadata: { revision: 'rb' } }),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const after = await db.findAgentById(id);
    expect(after).toMatchObject({ name: results[0] ? 'A' : 'B', metadata: { revision: results[0] ? 'ra' : 'rb' } });
    // The owner survives every write, and the agent stays out of the ordinary lists.
    expect(after?.owner).toEqual({ kind: 'person', userId: 'u1', portalId: 'pa' });
    expect(keys(await db.listAgents({ projectId: PROJECT }))).toEqual(['plain']);
    expect(await db.updateAgentIfRevision('0123456789abcdef01234567', null, { metadata: { revision: 'x' } })).toBe(false);
  });

  it("keeps a person's MCP servers out of the shared lists and lists them for that person only", async () => {
    await server('shared');
    await server('agent-own', { kind: 'agent', agentId: 'agent-1' });
    await server('u1-crm', { kind: 'person', userId: 'u1' });
    await server('u1-wiki', { kind: 'person', userId: 'u1' });
    await server('u2-crm', { kind: 'person', userId: 'u2' });

    expect(keys(await db.listMcpServers({ projectId: PROJECT }))).toEqual(['shared']);
    expect(keys(await db.listMcpServers({ projectId: PROJECT, ownerUserId: 'u1' }))).toEqual(['u1-crm', 'u1-wiki']);
    expect(keys(await db.listMcpServers({ projectId: PROJECT, ownerUserId: 'u1', owned: 'include' }))).toEqual(['shared', 'u1-crm', 'u1-wiki']);
    expect(keys(await db.listMcpServers({ projectId: PROJECT, ownerUserId: 'u2', owned: 'only' }))).toEqual(['u2-crm']);
    expect(await db.listMcpServers({ projectId: PROJECT, ownerUserId: 'nobody' })).toEqual([]);
    // An agent's own records stay that agent's: a person filter never lists them.
    expect(keys(await db.listMcpServers({ projectId: PROJECT, ownerAgentId: 'agent-1' }))).toEqual(['agent-own']);
    expect(keys(await db.listMcpServers({ projectId: PROJECT, owned: 'only' }))).toEqual(['agent-own', 'u1-crm', 'u1-wiki', 'u2-crm']);
  });

  it("never lists a person's records for their owner key given as an agent or flow id", async () => {
    await server('shared');
    await server('u1-crm', { kind: 'person', userId: 'u1' });

    expect(await db.listMcpServers({ projectId: PROJECT, ownerAgentId: 'person:u1', owned: 'only' })).toEqual([]);
    expect(keys(await db.listMcpServers({ projectId: PROJECT, ownerAgentId: 'person:u1', owned: 'include' }))).toEqual(['shared']);
    expect(await db.listAgents({ projectId: PROJECT, ownerFlowId: 'person:u1' })).toEqual([]);
  });

  it("reads a person's MCP server back with its owner, and an update never wipes it", async () => {
    const created = await server('u1-crm', { kind: 'person', userId: 'u1' });
    const found = await db.findMcpServerById(String(created._id));
    expect(found?.owner).toEqual({ kind: 'person', userId: 'u1' });
    await db.updateMcpServer(String(created._id), { name: 'CRM (renamed)', status: 'disabled' });
    const after = await db.findMcpServerById(String(created._id));
    expect(after).toMatchObject({ name: 'CRM (renamed)', owner: { kind: 'person', userId: 'u1' } });
    expect(keys(await db.listMcpServers({ projectId: PROJECT }))).toEqual([]);
    expect(keys(await db.listMcpServers({ projectId: PROJECT, ownerUserId: 'u1' }))).toEqual(['u1-crm']);
  });
});
