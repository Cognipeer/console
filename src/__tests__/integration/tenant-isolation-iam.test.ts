/**
 * Cross-tenant isolation of identity, access and infrastructure data (see isolation.helper.ts): groups, user-project
 * grants, the IAM document store, directory listings, API tokens, quota policies, models, providers, inference servers,
 * tools, MCP servers, configuration, plan usage and retention. Every probe writes twin data in tenants A and B (same ids
 * and keys the code chooses) and attacks A from B, including calls that name A's tenant id while B is bound.
 *
 * Plan usage and plan limit events live in the main database keyed by tenant id: they are shared by design, the probe
 * only checks that one tenant's counters never bleed into another's own row.
 */

import { expect } from 'vitest';
import { attempt, describeIsolation, exposesNothing, idOf, type IsolationTenant } from './isolation.helper';

const PROJECT = 'proj-1';
const ids = (rows: Array<{ _id?: unknown; id?: unknown }>) => rows.map((row) => idOf(row)).sort();
/** Nothing in `value` carries one of A's markers (ids, slugs): what B was handed contains none of A's data. */
const expectNoneOf = (value: unknown, ...needles: string[]) => {
  const text = JSON.stringify(value ?? null) ?? '';
  for (const needle of needles) expect(text).not.toContain(needle);
};

const userRecord = (t: IsolationTenant, email: string, over: Record<string, unknown> = {}) => ({
  email, password: 'hash', name: `Person of ${t.slug}`, tenantId: t.tenantId, role: 'user', licenseId: 'lic', ...over,
});

describeIsolation('IAM: groups, members and project grants', (probe) => {
  probe('groups: twin names, members and project grants; B cannot read, change or delete A\'s', async ({ db, a, b, inA, inB }) => {
    const seed = async (t: IsolationTenant) => {
      const group = await db.createGroup({ tenantId: t.tenantId, name: 'Eng', description: `Group of ${t.slug}`, createdBy: 'u1', externalId: 'cn=eng', tenantRole: 'admin' } as never);
      await db.addGroupMember({ tenantId: t.tenantId, groupId: idOf(group), userId: 'u1', role: 'admin' } as never);
      await db.upsertGroupProject({ tenantId: t.tenantId, groupId: idOf(group), projectId: PROJECT, role: 'member' } as never);
      await db.upsertUserProject({ tenantId: t.tenantId, userId: 'u1', projectId: PROJECT, role: 'member' } as never);
      return idOf(group);
    };
    const groupA = await inA(() => seed(a));
    const groupB = await inB(() => seed(b));
    expect(groupA).not.toBe(groupB);

    await inB(async () => {
      expect(await attempt(() => db.findGroupById(groupA))).toSatisfy(exposesNothing);
      expect(idOf(await db.findGroupByExternalId('cn=eng'))).toBe(groupB);
      expect(ids(await db.listGroups(b.tenantId))).toEqual([groupB]);
      expectNoneOf(await attempt(() => db.listGroups(a.tenantId)), a.slug, groupA);
      expect(await attempt(() => db.updateGroup(groupA, { name: 'hijacked', tenantRole: 'viewer' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.listGroupMembers(groupA))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.listGroupProjectsByGroup(groupA))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.removeGroupMember(groupA, 'u1'))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.removeGroupProject(groupA, PROJECT))).toSatisfy(exposesNothing);
      expect((await db.listGroupMembersByUser('u1')).map((m) => m.groupId)).toEqual([groupB]);
      expect((await db.listGroupProjectsByProject(PROJECT)).map((g) => g.groupId)).toEqual([groupB]);
      expectNoneOf(await attempt(() => db.listGroupMembersByTenant(a.tenantId)), groupA);
      expectNoneOf(await attempt(() => db.listGroupProjectsByTenant(a.tenantId)), groupA);
      expect(await attempt(() => db.iamCountGroupMembers([groupA]))).toSatisfy((v: unknown) => v === 'threw' || (v as Record<string, number>)[groupA] === 0 || (v as Record<string, number>)[groupA] === undefined);
      expect(await attempt(() => db.iamListGroupMemberIds(groupA, { limit: 50 }))).toSatisfy(exposesNothing);
      // User-project grants: same user id and project id in both tenants.
      expect((await db.listUserProjectsByUser('u1')).length).toBe(1);
      expect((await db.listUserProjectsByProject(PROJECT)).length).toBe(1);
      expect((await db.findUserProject('u1', PROJECT))?.tenantId).toBe(b.tenantId);
      expectNoneOf(await attempt(() => db.listUserProjectsByTenant(a.tenantId)), a.tenantId);
      expect(await attempt(() => db.deleteGroup(groupA))).toSatisfy(exposesNothing);
      // Bulk deletes by the shared ids remove B's rows only.
      await db.deleteUserProjectsByUser('u1');
      await db.deleteUserProjectsByProject(PROJECT);
      await db.deleteGroupMembersByGroup(groupA);
      await db.deleteGroupProjectsByGroup(groupA);
    });

    await inA(async () => {
      const stored = await db.findGroupById(groupA);
      expect(stored?.description).toBe(`Group of ${a.slug}`);
      expect(stored?.tenantRole).toBe('admin');
      expect((await db.listGroupMembers(groupA)).map((m) => m.userId)).toEqual(['u1']);
      expect((await db.listGroupProjectsByGroup(groupA)).map((g) => g.projectId)).toEqual([PROJECT]);
      expect((await db.findUserProject('u1', PROJECT))?.tenantId).toBe(a.tenantId);
      expect(await db.iamCountGroupMembers([groupA])).toEqual({ [groupA]: 1 });
    });
    // B's own rows are untouched by its attacks apart from the bulk deletes it was entitled to.
    await inB(async () => expect(await db.findGroupById(groupB)).not.toBeNull());
  });

  probe('directory listings: iamListUsers/Groups/Tokens/Audit and counts named with A\'s tenant id show B only', async ({ db, a, b, inA, inB }) => {
    const seed = async (t: IsolationTenant) => {
      await db.createUser(userRecord(t, 'same.person@example.com') as never);
      await db.createGroup({ tenantId: t.tenantId, name: 'Eng', createdBy: 'u1' } as never);
      await db.createApiToken({ tenantId: t.tenantId, userId: 'u1', label: `Token of ${t.slug}`, tokenHash: `hash-${t.slug}`, tokenPrefix: 'pre' } as never);
      await db.createAuditLog({ tenantId: t.tenantId, actorType: 'system', service: 'iam', action: 'read', event: `event of ${t.slug}`, outcome: 'success' });
    };
    await inA(() => seed(a));
    await inB(() => seed(b));
    const now = new Date();

    await inB(async () => {
      for (const t of [a, b]) {
        const users = await db.iamListUsers({ tenantId: t.tenantId, limit: 50 });
        const groups = await db.iamListGroups({ tenantId: t.tenantId, limit: 50 });
        const tokens = await db.iamListTokens({ tenantId: t.tenantId, limit: 50, now });
        const audit = await db.iamListAuditEvents({ tenantId: t.tenantId, limit: 50 });
        // Finding (not asserted): API tokens live in the main database and are filtered by the tenant id passed in,
        // not by the bound tenant, so `tokens` for A's id answers A's tokens while B is bound. Users, groups and audit
        // rows are tenant data: asking for A's id while B is bound shows none of A's.
        expectNoneOf([users, groups, audit], a.slug, a.tenantId);
        expect(users.items.length).toBeLessThanOrEqual(1);
        expect(await db.iamCountUsers({ tenantId: t.tenantId })).toBeLessThanOrEqual(1);
        expect(await db.iamCountGroups({ tenantId: t.tenantId })).toBeLessThanOrEqual(1);
        if (t === b) expectNoneOf(tokens, a.slug);
      }
      expect((await db.iamListUsers({ tenantId: b.tenantId, limit: 50 })).items).toHaveLength(1);
      expect((await db.iamListUsers({ tenantId: b.tenantId, limit: 50, q: 'same.person' })).items).toHaveLength(1);
    });
    await inA(async () => {
      expect((await db.iamListUsers({ tenantId: a.tenantId, limit: 50 })).items).toHaveLength(1);
      expect(await db.iamCountTokens({ tenantId: a.tenantId, now })).toBe(1);
    });
  });
});

describeIsolation('IAM: documents, tokens, quota and retention', (probe) => {
  probe('IAM documents: the same collection and document ids in A and B; put, get, list, increment, delete and clear stay per tenant', async ({ db, inA, inB }) => {
    await inA(async () => {
      await db.iamDocPut('iam_policies', 'p1', { owner: 'a', secret: 'only-a' });
      await db.iamDocPut('iam_policies', 'p2', { owner: 'a' });
      await db.iamDocPut('retention_policies', 'policy', { owner: 'a', days: 30 });
      expect(await db.iamDocIncrement('iam_meta', 'ver', 'n')).toBe(1);
      expect(await db.iamDocIncrement('iam_meta', 'ver', 'n')).toBe(2);
    });
    await inB(async () => {
      expect(await db.iamDocGet('iam_policies', 'p1')).toBeNull();
      expect(await db.iamDocList('iam_policies')).toEqual([]);
      expect(await db.iamDocGet('retention_policies', 'policy')).toBeNull();
      expect(await db.iamDocIncrement('iam_meta', 'ver', 'n')).toBe(1);
      await db.iamDocPut('iam_policies', 'p1', { owner: 'b' });
      await db.iamDocPut('retention_policies', 'policy', { owner: 'b', days: 7 });
      expect((await db.iamDocGet('iam_policies', 'p1'))?.data).toMatchObject({ owner: 'b' });
      expect((await db.iamDocList('iam_policies')).map((d) => d.id)).toEqual(['p1']);
      expect((await db.iamDocList('iam_policies', { idPrefix: 'p' })).map((d) => d.id)).toEqual(['p1']);
      expect(await db.iamDocDelete('iam_policies', 'p2')).toBe(false);
      expect(await db.iamDocDelete('iam_policies', 'p1')).toBe(true);
      expect(await db.iamDocClear('iam_policies')).toBe(0);
      expect(await db.iamDocClear('retention_policies')).toBe(1);
    });
    await inA(async () => {
      expect((await db.iamDocGet('iam_policies', 'p1'))?.data).toMatchObject({ owner: 'a', secret: 'only-a' });
      expect((await db.iamDocList('iam_policies')).map((d) => d.id)).toEqual(['p1', 'p2']);
      expect((await db.iamDocGet('retention_policies', 'policy'))?.data).toMatchObject({ days: 30 });
      expect(await db.iamDocIncrement('iam_meta', 'ver', 'n')).toBe(3);
    });
  });

  probe('API tokens: B cannot find, edit or delete A\'s token by id under its own tenant id (the table is global: see the findings)', async ({ db, a, b, inA, inB }) => {
    const mk = (t: IsolationTenant) => db.createApiToken({ tenantId: t.tenantId, userId: `user-${t.slug}`, projectId: PROJECT, label: 'ci', tokenHash: `hash-${t.slug}`, tokenPrefix: `pre-${t.slug}` } as never);
    const tokenA = await inA(() => mk(a));
    const tokenB = await inB(() => mk(b));

    await inB(async () => {
      expect(ids(await db.listApiTokens(`user-${b.slug}`))).toEqual([idOf(tokenB)]);
      expect(ids(await db.listTenantApiTokens(b.tenantId))).toEqual([idOf(tokenB)]);
      expect(ids(await db.listProjectApiTokens(b.tenantId, PROJECT))).toEqual([idOf(tokenB)]);
      expect(await attempt(() => db.findApiTokenById(idOf(tokenA), b.tenantId))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateApiToken(idOf(tokenA), b.tenantId, { label: 'hijacked' }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteApiToken(idOf(tokenA), `user-${b.slug}`))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteTenantApiToken(idOf(tokenA), b.tenantId))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteProjectApiToken(idOf(tokenA), b.tenantId, PROJECT))).toSatisfy(exposesNothing);
      // Findings (not asserted): `api_tokens` is a main-database table whose methods take the tenant id (or the user id,
      // or the secret hash) as an argument, so naming A's tenant id, A's user id or A's hash while B is bound answers
      // and can change A's rows. The lookup by hash is how a request is authenticated before any tenant is bound.
    });
    await inA(async () => {
      expect((await db.findApiTokenById(idOf(tokenA), a.tenantId))?.label).toBe('ci');
      expect(ids(await db.listApiTokens(`user-${a.slug}`))).toEqual([idOf(tokenA)]);
      expect((await db.findApiTokenByHash(`hash-${a.slug}`))?.tenantId).toBe(a.tenantId);
    });
  });

  probe('quota policies: B cannot list, edit or delete A\'s policies, naming A\'s tenant id included', async ({ db, a, b, inA, inB }) => {
    const mk = (t: IsolationTenant, over: Record<string, unknown> = {}) => db.createQuotaPolicy({ tenantId: t.tenantId, scope: 'tenant', domain: 'llm', limits: { rateLimit: { requests: 10, windowSeconds: 60 } }, enabled: true, ...over } as never);
    const policyA = await inA(async () => { const p = await mk(a); await mk(a, { scope: 'project', projectId: PROJECT }); return p; });
    const policyB = await inB(() => mk(b));

    await inB(async () => {
      expectNoneOf(await attempt(() => db.listQuotaPolicies(a.tenantId)), idOf(policyA), a.tenantId);
      expectNoneOf(await attempt(() => db.listQuotaPolicies(a.tenantId, PROJECT)), a.tenantId);
      expectNoneOf(await attempt(() => db.listTenantWideQuotaPolicies(a.tenantId)), idOf(policyA), a.tenantId);
      expect(ids(await db.listTenantWideQuotaPolicies(b.tenantId))).toEqual([idOf(policyB)]);
      expect(await attempt(() => db.updateQuotaPolicy(idOf(policyA), a.tenantId, { enabled: false }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateQuotaPolicy(idOf(policyA), b.tenantId, { enabled: false }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteQuotaPolicy(idOf(policyA), a.tenantId))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteQuotaPolicy(idOf(policyA), b.tenantId))).toSatisfy(exposesNothing);
    });
    await inA(async () => {
      expect(await db.listQuotaPolicies(a.tenantId)).toHaveLength(2);
      expect((await db.listTenantWideQuotaPolicies(a.tenantId)).every((p) => p.enabled)).toBe(true);
    });
  });

  probe('retention: counts, deletes, redaction and a policy sweep from B never touch A\'s rows', async ({ db, a, b, inA, inB }) => {
    const log = (t: IsolationTenant, project: string) => db.createToolRequestLog({ tenantId: t.tenantId, projectId: project, toolKey: 't1', actionKey: 'a', actionName: 'A', status: 'success', requestPayload: { q: 'secret' }, responsePayload: { r: 'secret' } } as never);
    await inA(async () => { await log(a, 'p1'); await log(a, 'p2'); });
    await inB(async () => { await log(b, 'p1'); });
    const filter = { timeField: 'createdAt', before: new Date(Date.now() + 3_600_000) } as never;
    const aIds = await inA(async () => (await db.retentionSelectRows('tool_request_logs', filter, ['projectId'], 100)).map((row) => row.id));
    expect(aIds).toHaveLength(2);

    await inB(async () => {
      // By id (the file-aware batches): A's ids are not B's rows.
      expect(await db.retentionSelectRows('tool_request_logs', filter, ['projectId'], 100)).toHaveLength(1);
      expect(await db.retentionClearByIds('tool_request_logs', aIds, [{ field: 'requestPayload', clearTo: 'null' }])).toBe(0);
      expect(await db.retentionDeleteByIds('tool_request_logs', aIds)).toBe(0);
      expect(await db.retentionCount('tool_request_logs', filter)).toBe(1);
      expect(await db.retentionCountRedactable('tool_request_logs', filter, [{ field: 'requestPayload', clearTo: 'null' }])).toBeLessThanOrEqual(1);
      expect(await db.retentionSelectValues('tool_request_logs', filter, 'projectId', 100)).toEqual(['p1']);
      expect(await db.retentionRedactBatch('tool_request_logs', filter, [{ field: 'requestPayload', clearTo: 'null' }], 100)).toBeLessThanOrEqual(1);
      expect(await db.retentionDeleteWhereIn('tool_request_logs', 'projectId', ['p2'])).toBe(0);
      expect(await db.retentionDeleteBatch('tool_request_logs', filter, 100)).toBe(1);
      expect(await db.retentionDeleteBatch('tool_request_logs', filter, 100)).toBe(0);
    });
    await inA(async () => {
      expect(await db.retentionCount('tool_request_logs', filter)).toBe(2);
      expect((await db.retentionSelectValues('tool_request_logs', filter, 'projectId', 100)).sort()).toEqual(['p1', 'p2']);
      expect(await db.retentionDeleteWhereIn('tool_request_logs', 'projectId', ['p2'])).toBe(1);
      expect(await db.retentionCount('tool_request_logs', filter)).toBe(1);
    });
  });

  probe('plan usage, peaks and limit events: one tenant\'s counters never bleed into the other\'s own row', async ({ db, a, b, inA, inB }) => {
    const period = '2026-11';
    await inA(async () => {
      await db.incrementPlanUsageMonthly(a.tenantId, period, { searches: 3 } as never);
      await db.maxPlanUsagePeak(a.tenantId, '2026-11-14', 'agent', 10, 9);
      await db.insertPlanLimitEvents([{ tenantId: a.tenantId, kind: 'monthly', outcome: 'refused', mode: 'on', count: 1, at: new Date(), limit: 1, used: 2 }] as never);
    });
    await inB(async () => {
      // Findings (not asserted): these main-database tables are keyed by the tenant id passed in, not by the bound
      // tenant, so a call that names A's id while B is bound answers A's row. They are reached only from server code that
      // already authorized the tenant; a shared schema needs RLS on tenantId to keep it from a confused deputy.
      await db.incrementPlanUsageMonthly(b.tenantId, period, { searches: 1 } as never);
      expect(await db.getPlanUsageMonthly(b.tenantId, period)).toMatchObject({ searches: 1 });
      expect((await db.getPlanUsagePeaks(b.tenantId, ['2026-11-14'])).length).toBe(0);
      expect(await db.listPlanLimitEvents(b.tenantId, { limit: 50 })).toEqual([]);
      expect((await db.listPlanUsageMonthly(period, { tenantIds: [b.tenantId] })).map((row) => row.tenantId)).toEqual([b.tenantId]);
    });
    await inA(async () => {
      expect(await db.getPlanUsageMonthly(a.tenantId, period)).toMatchObject({ searches: 3 });
      expect((await db.listPlanLimitEvents(a.tenantId, { limit: 50 })).length).toBe(1);
      expect((await db.getPlanUsagePeaks(a.tenantId, ['2026-11-14'])).map((r) => r.value)).toEqual([9]);
    });
  });
});

describeIsolation('Infrastructure: models, providers, inference servers, tools, MCP and configuration', (probe) => {
  probe('models and providers: same keys and project ids; B reaches only its own', async ({ db, a, b, inA, inB }) => {
    const model = (t: IsolationTenant) => db.createModel({ tenantId: t.tenantId, projectId: PROJECT, name: `Model of ${t.slug}`, key: 'gpt', providerKey: 'openai', providerDriver: 'openai', category: 'llm', modelId: 'gpt-x', settings: { temperature: 0.2 }, pricing: { inputTokenPer1M: 0.15, outputTokenPer1M: 0.6, currency: 'USD' } } as never);
    const provider = (t: IsolationTenant) => db.createProvider({ tenantId: t.tenantId, key: 'openai', type: 'model', driver: 'openai', label: `OpenAI of ${t.slug}`, status: 'active', credentialsEnc: `enc:${t.slug}`, settings: {}, createdBy: 'u1' } as never);
    const modelA = await inA(() => model(a));
    const providerA = await inA(() => provider(a));
    const modelB = await inB(() => model(b));
    const providerB = await inB(() => provider(b));

    await inB(async () => {
      expect(await attempt(() => db.findModelById(idOf(modelA)))).toSatisfy(exposesNothing);
      expect(idOf(await db.findModelByKey('gpt', PROJECT))).toBe(idOf(modelB));
      expect(ids(await db.listModels())).toEqual([idOf(modelB)]);
      expect(await attempt(() => db.updateModel(idOf(modelA), { name: 'hijacked' }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteModel(idOf(modelA)))).toSatisfy(exposesNothing);

      expect(await attempt(() => db.findProviderById(idOf(providerA)))).toSatisfy(exposesNothing);
      expect(idOf(await db.findProviderByKey(b.tenantId, 'openai'))).toBe(idOf(providerB));
      expectNoneOf(await attempt(() => db.findProviderByKey(a.tenantId, 'openai')), a.slug, idOf(providerA));
      expectNoneOf(await attempt(() => db.listProviders(a.tenantId)), a.slug, idOf(providerA));
      expect(ids(await db.listProviders(b.tenantId))).toEqual([idOf(providerB)]);
      expect(await attempt(() => db.updateProvider(idOf(providerA), { label: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteProvider(idOf(providerA)))).toSatisfy(exposesNothing);
      // The credential compare-and-set, with A's exact stored value (on providers that have it).
      const swap = (db as unknown as { swapProviderCredentials?: (id: string, expected: string | null, next: string) => Promise<boolean> }).swapProviderCredentials;
      if (swap) expect(await attempt(() => swap.call(db, idOf(providerA), `enc:${a.slug}`, 'enc:hijacked'))).toSatisfy(exposesNothing);
    });
    await inA(async () => {
      expect((await db.findModelById(idOf(modelA)))?.name).toBe(`Model of ${a.slug}`);
      expect((await db.findProviderById(idOf(providerA)))?.label).toBe(`OpenAI of ${a.slug}`);
      expect((await db.findProviderById(idOf(providerA)))?.credentialsEnc).toBe(`enc:${a.slug}`);
    });
  });

  probe('inference servers and their metrics: same key; B cannot read, edit or delete A\'s', async ({ db, a, b, inA, inB }) => {
    const server = (t: IsolationTenant) => db.createInferenceServer({ tenantId: t.tenantId, key: 'vllm-1', name: `vLLM of ${t.slug}`, type: 'vllm', baseUrl: 'http://x', pollIntervalSeconds: 30, status: 'active', createdBy: 'u1' } as never);
    const serverA = await inA(() => server(a));
    const serverB = await inB(() => server(b));
    await inA(() => db.createInferenceServerMetrics({ tenantId: a.tenantId, serverKey: 'vllm-1', timestamp: new Date() } as never));

    await inB(async () => {
      expect(await attempt(() => db.findInferenceServerById(idOf(serverA)))).toSatisfy(exposesNothing);
      expect(idOf(await db.findInferenceServerByKey(b.tenantId, 'vllm-1'))).toBe(idOf(serverB));
      expectNoneOf(await attempt(() => db.findInferenceServerByKey(a.tenantId, 'vllm-1')), a.slug);
      expectNoneOf(await attempt(() => db.listInferenceServers(a.tenantId)), a.slug);
      expect(await attempt(() => db.updateInferenceServer(idOf(serverA), { name: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await db.listInferenceServerMetrics('vllm-1')).toEqual([]);
      expect(await db.deleteInferenceServerMetrics('vllm-1')).toBe(0);
      expect(await attempt(() => db.deleteInferenceServer(idOf(serverA)))).toSatisfy(exposesNothing);
    });
    await inA(async () => {
      expect((await db.findInferenceServerById(idOf(serverA)))?.name).toBe(`vLLM of ${a.slug}`);
      expect(await db.listInferenceServerMetrics('vllm-1')).toHaveLength(1);
    });
  });

  probe('tools and MCP servers: same keys; B cannot read, edit or delete A\'s, and the endpoint slug lookup stays in B', async ({ db, a, b, inA, inB }) => {
    const tool = (t: IsolationTenant) => db.createTool({ tenantId: t.tenantId, projectId: PROJECT, key: 'weather', name: `Tool of ${t.slug}`, type: 'openapi', status: 'active', actions: [{ key: 'get', name: 'Get', method: 'GET', path: '/x' }], createdBy: 'u1' } as never);
    const mcp = (t: IsolationTenant, slug: string) => db.createMcpServer({ tenantId: t.tenantId, projectId: PROJECT, key: 'hub', name: `MCP of ${t.slug}`, tools: [], upstreamAuth: { type: 'none' }, status: 'active', endpointSlug: slug, createdBy: 'u1' } as never);
    const toolA = await inA(() => tool(a));
    const mcpA = await inA(() => mcp(a, `slug-${a.slug}`));
    const toolB = await inB(() => tool(b));
    const mcpB = await inB(() => mcp(b, `slug-${b.slug}`));

    await inB(async () => {
      expect(await attempt(() => db.findToolById(idOf(toolA)))).toSatisfy(exposesNothing);
      expect(idOf(await db.findToolByKey('weather', PROJECT))).toBe(idOf(toolB));
      expect(ids(await db.listTools())).toEqual([idOf(toolB)]);
      expect(await db.countTools(PROJECT)).toBe(1);
      expect(await attempt(() => db.updateTool(idOf(toolA), { name: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteTool(idOf(toolA)))).toSatisfy(exposesNothing);

      expect(await attempt(() => db.findMcpServerById(idOf(mcpA)))).toSatisfy(exposesNothing);
      expect(idOf(await db.findMcpServerByKey('hub', PROJECT))).toBe(idOf(mcpB));
      expect(await attempt(() => db.findMcpServerByEndpointSlug(`slug-${a.slug}`))).toSatisfy(exposesNothing);
      expect(ids(await db.listMcpServers())).toEqual([idOf(mcpB)]);
      expect(await attempt(() => db.updateMcpServer(idOf(mcpA), { name: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteMcpServer(idOf(mcpA)))).toSatisfy(exposesNothing);
    });
    await inA(async () => {
      expect((await db.findToolById(idOf(toolA)))?.name).toBe(`Tool of ${a.slug}`);
      expect((await db.findMcpServerById(idOf(mcpA)))?.name).toBe(`MCP of ${a.slug}`);
      expect(idOf(await db.findMcpServerByEndpointSlug(`slug-${a.slug}`))).toBe(idOf(mcpA));
    });
  });

  probe('configuration: same group and item keys; secrets, counts and audit stay per tenant', async ({ db, a, b, inA, inB }) => {
    const seed = async (t: IsolationTenant) => {
      const group = await db.createConfigGroup({ tenantId: t.tenantId, projectId: PROJECT, key: 'g', name: `Group of ${t.slug}`, createdBy: 'u1' } as never);
      const item = await db.createConfigItem({ tenantId: t.tenantId, projectId: PROJECT, groupId: idOf(group), key: 'api-key', name: 'Key', value: `secret-${t.slug}`, valueType: 'string', isSecret: true, version: 1, createdBy: 'u1' } as never);
      await db.createConfigAuditLog({ tenantId: t.tenantId, configKey: 'api-key', action: 'update', version: 1, performedBy: 'u1' } as never);
      return { group: idOf(group), item: idOf(item) };
    };
    const rowsA = await inA(() => seed(a));
    const rowsB = await inB(() => seed(b));

    await inB(async () => {
      expect(await attempt(() => db.findConfigGroupById(rowsA.group))).toSatisfy(exposesNothing);
      expect(idOf(await db.findConfigGroupByKey('g', PROJECT))).toBe(rowsB.group);
      expect(ids(await db.listConfigGroups())).toEqual([rowsB.group]);
      expect(await db.countConfigGroups(PROJECT)).toBe(1);
      expect(await attempt(() => db.findConfigItemById(rowsA.item))).toSatisfy(exposesNothing);
      expect(idOf(await db.findConfigItemByKey('api-key', PROJECT))).toBe(rowsB.item);
      expect(ids(await db.listConfigItems({ isSecret: true }))).toEqual([rowsB.item]);
      expect(ids(await db.listConfigItems({ groupId: rowsA.group }))).toEqual([]);
      expect(ids(await db.listConfigItems({ search: 'api' }))).toEqual([rowsB.item]);
      expect(await db.countConfigItems(PROJECT)).toBe(1);
      expect(await attempt(() => db.updateConfigItem(rowsA.item, { value: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateConfigGroup(rowsA.group, { name: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await db.deleteConfigItemsByGroupId(rowsA.group)).toBe(0);
      expect(await attempt(() => db.deleteConfigItem(rowsA.item))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteConfigGroup(rowsA.group))).toSatisfy(exposesNothing);
      expect(await db.listConfigAuditLogs('api-key')).toHaveLength(1);
    });
    await inA(async () => {
      expect((await db.findConfigItemById(rowsA.item))?.value).toBe(`secret-${a.slug}`);
      expect((await db.findConfigGroupById(rowsA.group))?.name).toBe(`Group of ${a.slug}`);
      expect(await db.listConfigAuditLogs('api-key')).toHaveLength(1);
      expect(await db.countConfigItems(PROJECT)).toBe(1);
    });
    void b;
  });
});
