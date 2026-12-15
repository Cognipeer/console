/**
 * Cross-tenant isolation of the knowledge and file domains (see isolation.helper.ts): RAG modules, documents, chunks,
 * folders, ACL, identity directories, re-index runs, vector indexes and migrations, rerankers, web search, memory,
 * query logs, files and buckets, crawlers, OCR / batch jobs and browsers. Every probe writes twin data in tenants A and
 * B (same keys, project ids, names and natural keys) and attacks A from B.
 */

import { expect } from 'vitest';
import { attempt, describeIsolation, exposesNothing, idOf, type IsolationTenant } from './isolation.helper';

const PROJECT = 'proj-1';
const ids = (rows: Array<{ _id?: unknown; id?: unknown }>) => rows.map((row) => idOf(row)).sort();
const staleBefore = () => new Date(Date.now() - 60_000);
const future = () => new Date(Date.now() + 3_600_000);

const moduleOf = (t: IsolationTenant, over: Record<string, unknown> = {}) => ({
  tenantId: t.tenantId, projectId: PROJECT, key: 'km', name: `KM of ${t.slug}`, embeddingModelKey: 'emb', vectorProviderKey: 'vec', vectorIndexKey: 'idx',
  chunkConfig: { strategy: 'recursive_character' as const, chunkSize: 1000, chunkOverlap: 200 }, status: 'active' as const, createdBy: 'u1', ...over,
});
const docOf = (t: IsolationTenant, over: Record<string, unknown> = {}) => ({
  tenantId: t.tenantId, projectId: PROJECT, ragModuleKey: 'km', fileName: 'same.pdf', status: 'indexed' as const, createdBy: 'u1', ...over,
});

describeIsolation('Knowledge: modules, documents and chunks', (probe) => {
  probe('modules: twin key; B cannot find, update, bump totals or delete A\'s module', async ({ db, b, inA, inB, twins }) => {
    const created = await twins((t) => db.createRagModule(moduleOf(t) as never));
    const modA = idOf(created.a);
    const modB = idOf(created.b);
    expect(modA).not.toBe(modB);

    await inB(async () => {
      expect(await attempt(() => db.findRagModuleById(modA))).toSatisfy(exposesNothing);
      expect(idOf(await db.findRagModuleByKey('km', PROJECT))).toBe(modB);
      expect(ids(await db.listRagModules())).toEqual([modB]);
      expect(ids(await db.listRagModules({ search: 'KM of' }))).toEqual([modB]);
      expect(await db.countRagModulesByVectorIndexKey('idx')).toBe(1);
      expect(await attempt(() => db.updateRagModule(modA, { name: 'hijacked' }))).toSatisfy(exposesNothing);
      await attempt(() => db.incrementRagModuleTotals(modA, { documents: 5, chunks: 50 }));
      expect(await attempt(() => db.deleteRagModule(modA))).toSatisfy(exposesNothing);
      await attempt(() => db.bumpRagModuleAclRevision('km', PROJECT));
    });

    await inA(async () => {
      const stored = await db.findRagModuleById(modA);
      expect(stored?.name).toMatch(/^KM of iso-a-/);
      expect(stored?.totalDocuments ?? 0).toBe(0);
      expect(stored?.totalChunks ?? 0).toBe(0);
      expect(((stored as { aclRevision?: number } | null)?.aclRevision) ?? 0).toBe(0);
    });
    await inB(async () => expect((await db.findRagModuleById(modB))?.name).toMatch(/^KM of iso-b-/));
    void b;
  });

  probe('documents and chunks: same file name and vector ids; B reaches only its own, and teardown by module key stays in B', async ({ db, a, b, inA, inB }) => {
    const seed = async (t: IsolationTenant, text: string) => {
      const doc = await db.createRagDocument(docOf(t, { sourceText: text }) as never);
      await db.bulkInsertRagChunks([{ tenantId: t.tenantId, projectId: PROJECT, ragModuleKey: 'km', documentId: idOf(doc), chunkIndex: 0, vectorId: 'v1', content: `${text} chunk` }] as never);
      return idOf(doc);
    };
    const docA = await inA(() => seed(a, 'alpha needle'));
    const docB = await inB(() => seed(b, 'beta text'));

    await inB(async () => {
      expect(await attempt(() => db.findRagDocumentById(docA))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findRagDocumentsByIds([docA]))).toSatisfy(exposesNothing);
      expect(idOf(await db.findRagDocumentByFileName('km', 'same.pdf', PROJECT))).toBe(docB);
      expect(ids(await db.listRagDocumentsByFileName('km', 'same.pdf', PROJECT))).toEqual([docB]);
      expect(ids(await db.listRagDocuments('km', { projectId: PROJECT }))).toEqual([docB]);
      expect(await db.listRagDocuments('km', { search: 'same', ids: [docA, docB] }).then(ids)).toEqual([docB]);
      expect(await db.countRagDocuments('km', PROJECT)).toBe(1);
      expect(await db.listRagDocumentIds('km', { projectId: PROJECT, limit: 50 })).toEqual([docB]);
      expect(await attempt(() => db.updateRagDocument(docA, { status: 'failed', errorMessage: 'hijacked' }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateRagDocumentReturningPrevious(docA, { status: 'failed' }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteRagDocumentReturningPrevious(docA))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteRagDocument(docA))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findRagChunksByDocumentId(docA))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteRagChunksByDocumentId(docA))).toSatisfy(exposesNothing);
      // The same vector id lives in both tenants: B's lookup answers B's chunk only.
      const byVector = await db.findRagChunksByVectorIds(['v1']);
      expect(byVector).toHaveLength(1);
      expect(byVector[0].content).toBe('beta text chunk');
    });

    await inA(async () => {
      expect((await db.findRagDocumentById(docA))?.status).toBe('indexed');
      expect(await db.findRagChunksByDocumentId(docA)).toHaveLength(1);
    });

    // Teardown by module key from B removes B's rows only.
    await inB(async () => {
      expect(await db.deleteRagChunksByModuleKey('km')).toBe(1);
      expect(await db.deleteRagDocumentsByModuleKey('km')).toBe(1);
    });
    await inA(async () => {
      expect(await db.countRagDocuments('km', PROJECT)).toBe(1);
      expect(await db.findRagChunksByDocumentId(docA)).toHaveLength(1);
      expect((await db.findRagChunksByVectorIds(['v1']))[0].content).toBe('alpha needle chunk');
    });
  });

  probe('query logs: B reads, counts, aggregates and prunes only its own', async ({ db, a, b, inA, inB }) => {
    const log = (t: IsolationTenant, query: string) => db.createRagQueryLog({ tenantId: t.tenantId, projectId: PROJECT, ragModuleKey: 'km', query, topK: 5, matchCount: 0, topScore: 0.9, latencyMs: 10, userId: 'u1' } as never);
    await inA(async () => { await log(a, 'secret-a'); await log(a, 'shared'); });
    await inB(() => log(b, 'shared'));

    await inB(async () => {
      expect((await db.listRagQueryLogs('km', { projectId: PROJECT })).map((l) => l.query)).toEqual(['shared']);
      expect((await db.listRagQueryLogs('km', { zeroOnly: true, userId: 'u1' })).map((l) => l.query)).toEqual(['shared']);
      expect((await db.countRagQueryLogs('km', { projectId: PROJECT })).total).toBe(1);
      expect((await db.aggregateRagQueryScoreDistribution('km', { projectId: PROJECT })).reduce((n, row) => n + row.count, 0)).toBe(1);
      expect(await db.deleteRagQueryLogsOlderThan(future(), 'km')).toBe(1);
      expect(await db.deleteRagQueryLogsOlderThan(future())).toBe(0);
    });
    await inA(async () => {
      expect((await db.countRagQueryLogs('km', { projectId: PROJECT })).total).toBe(2);
      expect((await db.listRagQueryLogs('km')).map((l) => l.query).sort()).toEqual(['secret-a', 'shared']);
    });
  });

  probe('re-index runs: the same run key; B cannot claim, update, list or delete A\'s run', async ({ db, a, b, inA, inB }) => {
    const run = (t: IsolationTenant) => db.createRagReindexRun({
      tenantId: t.tenantId, projectId: PROJECT, key: 'run-1', ragModuleKey: 'km', status: 'queued', reason: 'manual', attempt: 1, totalDocuments: 10, processedDocuments: 0, failedDocuments: 0, batchSize: 5, createdBy: 'u1',
    } as never);
    await inA(() => run(a));
    await inB(() => run(b));

    // B claims: only B's own run is reachable under the shared key.
    const claimedB = await inB(() => db.claimRagReindexRun('run-1', 'worker-b', staleBefore()));
    expect(claimedB?.claimedBy).toBe('worker-b');
    await inA(async () => {
      expect((await db.findRagReindexRunByKey('run-1'))?.claimedBy ?? null).toBeNull();
      expect(await db.touchRagReindexRunClaim('run-1', 'worker-b')).toBe(false);
    });

    await inB(async () => {
      await attempt(() => db.updateRagReindexRun('run-1', { status: 'completed', processedDocuments: 10 }));
      expect(await db.listRagReindexRuns({ ragModuleKey: 'km' })).toHaveLength(1);
      await db.releaseRagReindexRunClaim('run-1', 'worker-b');
      expect(await db.deleteRagReindexRun('run-1')).toBe(true);
    });
    await inA(async () => {
      const stored = await db.findRagReindexRunByKey('run-1');
      expect(stored?.status).toBe('queued');
      expect(stored?.processedDocuments).toBe(0);
      expect(stored?.claimedBy ?? null).toBeNull();
      const claimedA = await db.claimRagReindexRun('run-1', 'worker-a', staleBefore());
      expect(claimedA?.claimedBy).toBe('worker-a');
    });
  });
});

describeIsolation('Knowledge: folders, ACL and identity directories', (probe) => {
  probe('folders: twin names and external ids; B cannot read, update or delete A\'s folder', async ({ db, inA, inB, twins }) => {
    const created = await twins((t) => db.createRagFolder({ tenantId: t.tenantId, projectId: PROJECT, ragModuleKey: 'km', name: `Root of ${t.slug}`, source: { kind: 'connector', connectorId: 'c1', sourceId: 's1', externalId: 'ext-1' }, createdBy: 'u1' } as never));
    const folderA = idOf(created.a);
    const folderB = idOf(created.b);

    await inB(async () => {
      expect(await attempt(() => db.findRagFolderById(folderA))).toSatisfy(exposesNothing);
      expect(ids(await db.listRagFolders('km'))).toEqual([folderB]);
      expect(idOf(await db.findRagFolderBySource('km', 's1', 'ext-1', PROJECT))).toBe(folderB);
      expect(await attempt(() => db.updateRagFolder(folderA, { name: 'hijacked' }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteRagFolder(folderA))).toSatisfy(exposesNothing);
      expect(await db.deleteRagFoldersByModuleKey('km', PROJECT)).toBe(1);
    });
    await inA(async () => {
      expect((await db.findRagFolderById(folderA))?.name).toMatch(/^Root of iso-a-/);
      expect(await db.listRagFolders('km')).toHaveLength(1);
    });
  });

  probe('ACL: the same node ids and principals; B reads, counts, replaces and deletes only its own entries', async ({ db, a, b, inA, inB }) => {
    const put = (t: IsolationTenant, principal: string) => db.replaceRagAclEntries('km', { type: 'document', id: 'doc-1' }, [{ tenantId: t.tenantId, principal, label: `label ${principal}`, managed: 'console' } as never], PROJECT);
    await inA(async () => { await put(a, 'user:alice@a.com'); await put(a, 'user:alice@a.com'); });
    await inB(() => put(b, 'user:bob@b.com'));

    await inB(async () => {
      expect((await db.listRagAclEntries('km', { projectId: PROJECT })).map((e) => e.principal)).toEqual(['user:bob@b.com']);
      expect(await db.listRagAclEntries('km', { principals: ['user:alice@a.com'] })).toEqual([]);
      expect(await db.listRagAclNodesForPrincipals('km', ['user:alice@a.com'], PROJECT)).toEqual([]);
      expect(await db.listRagAclNodesForPrincipals('km', ['user:bob@b.com'], PROJECT)).toEqual([{ nodeType: 'document', nodeId: 'doc-1' }]);
      expect(await db.hasRagAclEntries('km', 'document', 'doc-1', PROJECT)).toBe(true);
      expect(await db.countRagAclEntriesByNode('km', { projectId: PROJECT, nodeType: 'document', nodeIds: ['doc-1'] })).toEqual({ 'doc-1': 1 });
      expect(await db.countRagAclNodes('km', { projectId: PROJECT, nodeType: 'document' })).toBe(1);
      expect(await db.countRagAclNodes('km', { projectId: PROJECT, nodeType: 'document', principalPrefix: 'user:alice' })).toBe(0);
      expect((await db.listRagAclPrincipalLabels('user:')).map((l) => l.principal)).toEqual(['user:bob@b.com']);
      expect(await db.deleteRagAclEntriesByPrincipalPrefix('user:alice')).toBe(0);
      expect(await db.deleteRagAclEntriesByPrincipalPrefix('user:')).toBe(1);
    });
    await inA(async () => {
      expect((await db.listRagAclEntries('km')).map((e) => e.principal)).toEqual(['user:alice@a.com']);
      expect((await db.listRagAclPrincipalLabels('user:')).map((l) => l.principal)).toEqual(['user:alice@a.com']);
    });
    // Replacing the same node from B must not touch A's entries, and deleting the module's entries stays in B.
    await inB(async () => {
      await put(b, 'user:bob2@b.com');
      expect(await db.deleteRagAclEntriesByModuleKey('km', PROJECT)).toBe(1);
    });
    await inA(async () => expect(await db.listRagAclEntries('km')).toHaveLength(1));
  });

  probe('identity directories: the same domain key and external ids per tenant; prune, delete and links stay inside', async ({ db, a, b, inA, inB }) => {
    const seed = async (t: IsolationTenant, email: string) => {
      await db.upsertRagIdentityDomain({ tenantId: t.tenantId, key: 'dir', kind: 'generic', label: `Dir of ${t.slug}`, userMatch: [{ console: 'email', external: 'email' }] } as never);
      await db.upsertRagIdentityUsers('dir', [{ tenantId: t.tenantId, extId: 'x1', email, syncRunId: 'run-1', groups: ['g1'] }] as never);
      return db.createRagIdentityLink({ tenantId: t.tenantId, domain: 'dir', externalKind: 'user', externalId: 'x1', consoleKind: 'user', consoleId: 'c1', createdBy: 'u1' } as never);
    };
    const linkA = await inA(() => seed(a, 'alice@a.com'));
    await inB(() => seed(b, 'bob@b.com'));

    await inB(async () => {
      expect((await db.listRagIdentityDomains()).map((d) => d.label)).toEqual([expect.stringMatching(/^Dir of iso-b-/)]);
      expect((await db.findRagIdentityDomain('dir'))?.label).toMatch(/^Dir of iso-b-/);
      expect((await db.findRagIdentityUsers('dir', 'extId', ['x1'])).map((u) => u.email)).toEqual(['bob@b.com']);
      expect(await db.findRagIdentityUsers('dir', 'email', ['alice@a.com'])).toEqual([]);
      const listed = await db.listRagIdentityUsers('dir', { search: 'alice' });
      expect(listed.users).toEqual([]);
      expect(listed.total).toBe(0);
      expect((await db.listRagIdentityUsers('dir')).total).toBe(1);
      expect(await db.listRagIdentityGroupCounts('dir')).toEqual([{ id: 'g1', users: 1 }]);
      expect((await db.listRagIdentityLinks({ domain: 'dir' })).map((l) => l.consoleId)).toEqual(['c1']);
      expect(await db.deleteRagIdentityLink(idOf(linkA))).toSatisfy((v: unknown) => v === false || v === 'threw');
      expect(await db.pruneRagIdentityUsers('dir', 'run-2')).toBe(1);
      expect(await db.deleteRagIdentityDomain('dir')).toBe(true);
    });
    await inA(async () => {
      expect((await db.findRagIdentityUsers('dir', 'email', ['alice@a.com'])).map((u) => u.email)).toEqual(['alice@a.com']);
      expect((await db.listRagIdentityLinks({ domain: 'dir' })).map((l) => idOf(l))).toEqual([idOf(linkA)]);
      expect((await db.findRagIdentityDomain('dir'))?.label).toMatch(/^Dir of iso-a-/);
    });
  });
});

describeIsolation('Knowledge: vector indexes, rerankers, web search and memory', (probe) => {
  probe('vector indexes, query logs and migrations: same keys and external ids; B cannot read, adjust or delete A\'s', async ({ db, a, b, inA, inB, twins }) => {
    const created = await twins((t) => db.createVectorIndex({ tenantId: t.tenantId, projectId: PROJECT, providerKey: 'pgv', key: 'idx-1', name: `Index of ${t.slug}`, externalId: 'ext-1', dimension: 8, metric: 'cosine', createdBy: 'u1' } as never));
    const idxA = idOf(created.a);
    const idxB = idOf(created.b);
    const mig = (t: IsolationTenant) => db.createVectorMigration({
      tenantId: t.tenantId, projectId: PROJECT, key: 'mig-1', name: 'mig', sourceProviderKey: 'src', sourceIndexKey: 'si', sourceIndexName: 'Source', destinationProviderKey: 'dst', destinationIndexKey: 'di', destinationIndexName: 'Dest',
      status: 'pending', attempt: 0, totalVectors: 0, migratedVectors: 0, failedVectors: 0, batchSize: 100, createdBy: 'u1',
    } as never);
    const batch = (t: IsolationTenant) => db.createVectorMigrationLog({ tenantId: t.tenantId, projectId: PROJECT, migrationKey: 'mig-1', attempt: 1, batchIndex: 0, vectorIds: ['v1'], status: 'success', migratedCount: 1, failedCount: 0 } as never);
    const qlog = (t: IsolationTenant) => db.createVectorQueryLog({ tenantId: t.tenantId, projectId: PROJECT, providerKey: 'pgv', indexKey: 'idx-1', topK: 5, matchCount: 3, latencyMs: 10, filterApplied: false, timestamp: new Date() } as never);
    await inA(async () => { await mig(a); await batch(a); await batch(a); await qlog(a); await qlog(a); await db.adjustVectorIndexStorage(idxA, 1000, 2); });
    await inB(async () => { await mig(b); await batch(b); await qlog(b); });

    await inB(async () => {
      expect(await attempt(() => db.findVectorIndexById(idxA))).toSatisfy(exposesNothing);
      expect(idOf(await db.findVectorIndexByKey('pgv', 'idx-1', PROJECT))).toBe(idxB);
      expect(idOf(await db.findVectorIndexByExternalId('pgv', 'ext-1', PROJECT))).toBe(idxB);
      expect(ids(await db.listVectorIndexes())).toEqual([idxB]);
      expect(ids(await db.listVectorIndexes({ search: 'Index of' }))).toEqual([idxB]);
      expect(await attempt(() => db.updateVectorIndex(idxA, { name: 'hijacked' }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.adjustVectorIndexStorage(idxA, 5000, 9))).toSatisfy(exposesNothing);
      expect(await db.sumVectorIndexStoredBytes()).toBe(0);
      const stats = await db.aggregateVectorQueryStats({ indexKey: 'idx-1', from: new Date(Date.now() - 3_600_000), to: future() });
      expect(JSON.stringify(stats)).toContain('1');
      expect((stats as { totalQueries?: number }).totalQueries ?? 1).toBe(1);
      expect(await attempt(() => db.deleteVectorIndex(idxA))).toSatisfy(exposesNothing);

      expect((await db.listVectorMigrations()).length).toBe(1);
      expect(await db.countVectorMigrationLogs('mig-1')).toBe(1);
      expect((await db.listVectorMigrationLogs('mig-1')).length).toBe(1);
      expect((await db.listVectorMigrationRuns('mig-1')).length).toBe(1);
      await attempt(() => db.updateVectorMigration('mig-1', { status: 'completed' }));
      expect(await db.deleteVectorMigration('mig-1')).toBe(true);
    });
    await inA(async () => {
      const stored = await db.findVectorIndexById(idxA);
      expect(stored?.name).toMatch(/^Index of iso-a-/);
      expect(stored?.storedBytes).toBe(1000);
      expect(await db.sumVectorIndexStoredBytes()).toBe(1000);
      expect(await db.countVectorMigrationLogs('mig-1')).toBe(2);
      expect((await db.findVectorMigrationByKey('mig-1'))?.status).toBe('pending');
      expect((await db.aggregateVectorQueryStats({ indexKey: 'idx-1', from: new Date(Date.now() - 3_600_000), to: future() }) as { totalQueries?: number }).totalQueries ?? 2).toBe(2);
    });
  });

  probe('rerankers and web search: same keys; B reads only its own instances and run logs', async ({ db, a, b, inA, inB }) => {
    const rr = (t: IsolationTenant) => db.createReranker({ tenantId: t.tenantId, projectId: PROJECT, key: 'rr', name: `Reranker of ${t.slug}`, strategy: 'heuristic', config: { topN: 5 }, status: 'active', createdBy: 'u1' } as never);
    const ws = (t: IsolationTenant) => db.createWebSearchInstance({ tenantId: t.tenantId, projectId: PROJECT, key: 'web', name: `Search of ${t.slug}`, providerKey: 'serp', status: 'active', settings: { region: 'tr' }, createdBy: 'u1' } as never);
    const rrA = await inA(() => rr(a));
    const wsA = await inA(() => ws(a));
    await inB(async () => { await rr(b); await ws(b); });
    await inA(async () => {
      await db.createRerankerRunLog({ tenantId: a.tenantId, projectId: PROJECT, rerankerKey: 'rr', strategy: 'heuristic', query: 'secret-a', inputCount: 10, outputCount: 5, latencyMs: 12, status: 'success' } as never);
      await db.createWebSearchRunLog({ tenantId: a.tenantId, projectId: PROJECT, searchKey: 'web', driver: 'serp', query: 'secret-a', resultCount: 2, latencyMs: 40, status: 'success' } as never);
    });

    await inB(async () => {
      expect(await attempt(() => db.findRerankerById(idOf(rrA)))).toSatisfy(exposesNothing);
      expect((await db.findRerankerByKey('rr', PROJECT))?.name).toMatch(/^Reranker of iso-b-/);
      expect((await db.listRerankers()).map((r) => r.name)).toEqual([expect.stringMatching(/^Reranker of iso-b-/)]);
      expect(await attempt(() => db.updateReranker(idOf(rrA), { name: 'hijacked' }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteReranker(idOf(rrA)))).toSatisfy(exposesNothing);
      expect(await db.listRerankerRunLogs('rr')).toEqual([]);
      expect(await db.listRerankerRunLogs('rr', { projectId: PROJECT })).toEqual([]);

      // A confused deputy: B is bound, the call names A.
      expect((await db.findWebSearchInstanceByKey(a.tenantId, 'web'))?.name ?? '').not.toMatch(/iso-a-/);
      expect((await db.listWebSearchInstances(a.tenantId)).map((s) => s.name).filter((n) => /iso-a-/.test(n))).toEqual([]);
      expect((await db.listWebSearchInstances(b.tenantId)).map((s) => s.name)).toEqual([expect.stringMatching(/^Search of iso-b-/)]);
      expect(await attempt(() => db.updateWebSearchInstance(idOf(wsA), { name: 'hijacked' }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteWebSearchInstance(idOf(wsA)))).toSatisfy(exposesNothing);
      expect(await db.listWebSearchRunLogs('web')).toEqual([]);
    });
    await inA(async () => {
      expect((await db.findRerankerById(idOf(rrA)))?.name).toMatch(/^Reranker of iso-a-/);
      expect(await db.listRerankerRunLogs('rr')).toHaveLength(1);
      expect(await db.listWebSearchRunLogs('web')).toHaveLength(1);
      expect((await db.findWebSearchInstanceByKey(a.tenantId, 'web'))?.name).toMatch(/^Search of iso-a-/);
    });
  });

  probe('memory: same store key and scope; bulk delete by scope, tags and project from B never deletes A\'s items', async ({ db, a, b, inA, inB }) => {
    const store = (t: IsolationTenant) => db.createMemoryStore({
      tenantId: t.tenantId, projectId: PROJECT, key: 'mem', name: `Memory of ${t.slug}`, vectorProviderKey: 'v', vectorIndexKey: 'ix', embeddingModelKey: 'emb',
      config: { embeddingDimension: 8, metric: 'cosine', defaultScope: 'user', deduplication: true, autoSummarize: false, ttlDays: 30 }, status: 'active', memoryCount: 0, createdBy: 'u1',
    } as never);
    const item = (t: IsolationTenant, content: string, over: Record<string, unknown> = {}) => db.createMemoryItem({
      tenantId: t.tenantId, projectId: PROJECT, storeKey: 'mem', content, contentHash: `h-${content}`, scope: 'user', scopeId: 'u1', metadata: {}, tags: ['work'], importance: 0.5, accessCount: 0, embeddingVersion: 'e1', vectorId: `vec-${content}`, status: 'active', ...over,
    } as never);
    const storeA = await inA(() => store(a));
    await inB(() => store(b));
    const itemA = await inA(async () => { await item(a, 'only-a'); return item(a, 'shared'); });
    await inB(async () => { await item(b, 'shared'); });

    await inB(async () => {
      expect(await attempt(() => db.findMemoryStoreById(idOf(storeA)))).toSatisfy(exposesNothing);
      expect((await db.listMemoryStores()).map((s) => s.name)).toEqual([expect.stringMatching(/^Memory of iso-b-/)]);
      expect(await attempt(() => db.updateMemoryStore(idOf(storeA), { name: 'hijacked' }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findMemoryItemById(idOf(itemA)))).toSatisfy(exposesNothing);
      expect((await db.findMemoryItemByHash('mem', 'h-shared', PROJECT))?.content).toBe('shared');
      expect(await db.findMemoryItemByHash('mem', 'h-only-a', PROJECT)).toSatisfy(exposesNothing);
      expect(await db.findMemoryItemsByVectorIds('mem', ['vec-only-a', 'vec-shared'], PROJECT).then((rows) => rows.map((r) => r.content))).toEqual(['shared']);
      expect((await db.listMemoryItems('mem', { search: 'only-a' })).total).toBe(0);
      expect((await db.listMemoryItems('mem', { projectId: PROJECT, scope: 'user', scopeId: 'u1' })).total).toBe(1);
      expect(await db.countMemoryItems('mem', PROJECT)).toBe(1);
      await attempt(() => db.incrementMemoryAccess(idOf(itemA)));
      expect(await attempt(() => db.updateMemoryItem(idOf(itemA), { content: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteMemoryItem(idOf(itemA)))).toSatisfy(exposesNothing);
      // Bulk deletes by every selector remove B's rows (one 'shared') and nothing of A's.
      expect(await db.deleteMemoryItems('mem', { projectId: PROJECT, tags: ['work'] })).toBe(1);
    });
    await inA(async () => {
      expect((await db.listMemoryItems('mem')).items.map((i) => i.content).sort()).toEqual(['only-a', 'shared']);
      const stored = await db.findMemoryItemById(idOf(itemA));
      expect(stored?.content).toBe('shared');
      expect(stored?.accessCount ?? 0).toBe(0);
      expect(await db.deleteMemoryItems('mem', { scope: 'user', scopeId: 'u1', before: future() })).toBe(2);
    });
    void b;
  });
});

describeIsolation('Files, crawlers, OCR, batch and browsers', (probe) => {
  probe('files and buckets: same provider, bucket and object key; B reaches only its own objects and totals', async ({ db, a, b, inA, inB }) => {
    const file = (t: IsolationTenant, size: number) => db.createFileRecord({ tenantId: t.tenantId, projectId: PROJECT, providerKey: 'disk', bucketKey: 'docs', key: 'dir/a.pdf', name: 'a.pdf', size, contentType: 'application/pdf', markdownStatus: 'skipped', createdBy: 'u1' } as never);
    const bucket = (t: IsolationTenant) => db.createFileBucket({ tenantId: t.tenantId, projectId: PROJECT, key: 'docs', name: `Docs of ${t.slug}`, providerKey: 'disk', status: 'active', createdBy: 'u1' } as never);
    const fileA = await inA(() => file(a, 100));
    const bucketA = await inA(() => bucket(a));
    const fileB = await inB(() => file(b, 7));
    await inB(() => bucket(b));

    await inB(async () => {
      expect(await attempt(() => db.findFileRecordById(idOf(fileA)))).toSatisfy(exposesNothing);
      expect(idOf(await db.findFileRecordByKey('disk', 'docs', 'dir/a.pdf', PROJECT))).toBe(idOf(fileB));
      expect((await db.listFileRecords({ providerKey: 'disk', bucketKey: 'docs', projectId: PROJECT, limit: 50 } as never)).items.map(idOf)).toEqual([idOf(fileB)]);
      expect(ids(await db.listFileRecordsByKeys({ providerKey: 'disk', bucketKey: 'docs', projectId: PROJECT, keys: ['dir/a.pdf'] }))).toEqual([idOf(fileB)]);
      expect(await db.countFileRecords()).toBe(1);
      expect(await db.sumFileRecordBytes()).toBe(7);
      expect(await db.listFileBucketStats()).toEqual([expect.objectContaining({ fileCount: 1, totalBytes: 7 })]);
      expect(await attempt(() => db.updateFileRecord(idOf(fileA), { name: 'hijacked.pdf', size: 1 } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteFileRecord(idOf(fileA)))).toSatisfy(exposesNothing);
      expect(await db.listExpiredConversationFiles(future(), 100)).toEqual([]);

      expect(await attempt(() => db.findFileBucketById(idOf(bucketA)))).toSatisfy(exposesNothing);
      expect((await db.listFileBuckets(a.tenantId, PROJECT)).filter((x) => /iso-a-/.test(x.name))).toEqual([]);
      expect((await db.listFileBuckets(b.tenantId, PROJECT)).map((x) => x.name)).toEqual([expect.stringMatching(/^Docs of iso-b-/)]);
      expect((await db.findFileBucketByKey(a.tenantId, 'docs', PROJECT))?.name ?? '').not.toMatch(/iso-a-/);
      expect(await attempt(() => db.updateFileBucket(idOf(bucketA), { name: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteFileBucket(idOf(bucketA)))).toSatisfy(exposesNothing);
      expect(await db.getProjectVectorCountApprox(PROJECT)).toBe(0);
      await db.incrementProjectVectorCountApprox(PROJECT, 5);
    });
    await inA(async () => {
      const stored = await db.findFileRecordById(idOf(fileA));
      expect(stored?.name).toBe('a.pdf');
      expect(stored?.size).toBe(100);
      expect(await db.sumFileRecordBytes()).toBe(100);
      expect((await db.findFileBucketById(idOf(bucketA)))?.name).toMatch(/^Docs of iso-a-/);
      expect(await db.getProjectVectorCountApprox(PROJECT)).toBe(0);
    });
  });

  probe('crawlers: same key; B cannot claim, cancel, finalize or read A\'s job, results and counters', async ({ db, a, b, inA, inB }) => {
    const crawler = (t: IsolationTenant) => db.createCrawler({
      tenantId: t.tenantId, projectId: PROJECT, key: 'c1', name: `Crawler of ${t.slug}`, status: 'active', seeds: ['https://example.com'], engine: 'axios', maxDepth: 2, maxPages: 50, autoCrawl: false,
      scope: { sameDomainOnly: true, includeSubdomains: false }, http: { timeoutMs: 5000 }, createdBy: 'u1',
    } as never);
    const job = (t: IsolationTenant) => db.createCrawlJob({
      tenantId: t.tenantId, projectId: PROJECT, crawlerKey: 'c1', trigger: 'manual', triggerActor: 'u1', status: 'queued', pagesDiscovered: 0, pagesProcessed: 0, filesProcessed: 0, errorsCount: 0, createdBy: 'u1',
      planSnapshot: { seeds: ['https://example.com'], engine: 'axios', maxDepth: 2, maxPages: 50, autoCrawl: false, scope: { sameDomainOnly: true, includeSubdomains: false }, http: {} },
    } as never);
    const crawlerA = await inA(() => crawler(a));
    await inB(() => crawler(b));
    const jobA = await inA(() => job(a));
    const jobB = await inB(() => job(b));
    // A crawl result keyed by a job id that is the same literal in both tenants.
    const result = (t: IsolationTenant, title: string) => db.createCrawlResult({ tenantId: t.tenantId, projectId: PROJECT, jobId: 'job-1', crawlerKey: 'c1', url: 'https://e.com/', depth: 0, type: 'html', title, bodyMarkdown: title } as never);
    const resultA = await inA(() => result(a, 'secret-a'));
    await inB(() => result(b, 'beta'));

    await inB(async () => {
      expect(await attempt(() => db.findCrawlerById(idOf(crawlerA)))).toSatisfy(exposesNothing);
      expect((await db.findCrawlerByKey(b.tenantId, 'c1', PROJECT))?.name).toMatch(/^Crawler of iso-b-/);
      expect((await db.listCrawlers(a.tenantId)).filter((c) => /iso-a-/.test(c.name))).toEqual([]);
      expect(await attempt(() => db.updateCrawler(idOf(crawlerA), { name: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteCrawler(idOf(crawlerA)))).toSatisfy(exposesNothing);

      expect(await attempt(() => db.findCrawlJobById(idOf(jobA)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.claimCrawlJob(idOf(jobA), a.tenantId, new Date()))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.claimCrawlJob(idOf(jobA), b.tenantId, new Date()))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.requestCrawlJobCancel(idOf(jobA), a.tenantId))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.finalizeCrawlJob(idOf(jobA), a.tenantId, { status: 'succeeded' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateCrawlJob(idOf(jobA), { status: 'failed' } as never))).toSatisfy(exposesNothing);
      expect((await db.listCrawlJobs(a.tenantId)).filter((j) => idOf(j) === idOf(jobA))).toEqual([]);
      expect(ids(await db.listCrawlJobs(b.tenantId))).toEqual([idOf(jobB)]);

      expect((await db.listCrawlResults('job-1')).map((r) => r.title)).toEqual(['beta']);
      expect(await db.countCrawlResults('job-1')).toBe(1);
      expect(await attempt(() => db.findCrawlResultById(idOf(resultA)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateCrawlResult(idOf(resultA), { ragStatus: 'indexed' } as never))).toSatisfy(exposesNothing);
      expect(await db.deleteCrawlResultsByJob('job-1')).toBe(1);
    });
    await inA(async () => {
      expect((await db.findCrawlJobById(idOf(jobA)))?.status).toBe('queued');
      expect((await db.findCrawlerById(idOf(crawlerA)))?.name).toMatch(/^Crawler of iso-a-/);
      expect((await db.listCrawlResults('job-1')).map((r) => r.title)).toEqual(['secret-a']);
      expect((await db.findCrawlResultById(idOf(resultA)))?.ragStatus ?? null).not.toBe('indexed');
      // A can still claim its own job exactly once.
      expect((await db.claimCrawlJob(idOf(jobA), a.tenantId, new Date()))?.status).toBe('running');
      expect(await db.claimCrawlJob(idOf(jobA), a.tenantId, new Date())).toBeNull();
    });
  });

  probe('OCR jobs: B cannot read, bump aggregates of, or list the items of A\'s job', async ({ db, a, b, inA, inB }) => {
    const job = (t: IsolationTenant) => db.createOcrJob({ tenantId: t.tenantId, projectId: PROJECT, name: `OCR of ${t.slug}`, status: 'active', bucketKey: 'docs', ocrModelKey: 'ocr-1', outputs: ['full_text'], itemsTotal: 4, itemsProcessed: 0, itemsFailed: 0, createdBy: 'u1' } as never);
    const item = (t: IsolationTenant, jobId: string, text: string) => db.createOcrJobItem({ tenantId: t.tenantId, jobId, index: 0, source: { kind: 'bucket', bucketKey: 'docs', objectKey: 'f0.pdf' }, fileName: `${text}.pdf`, status: 'pending' } as never);
    const jobA = await inA(() => job(a));
    const jobB = await inB(() => job(b));
    const itemA = await inA(() => item(a, idOf(jobA), 'secret-a'));
    await inB(() => item(b, idOf(jobB), 'beta'));

    await inB(async () => {
      expect(await attempt(() => db.findOcrJobById(idOf(jobA)))).toSatisfy(exposesNothing);
      expect(ids(await db.listOcrJobs(a.tenantId))).not.toContain(idOf(jobA));
      expect(ids(await db.listOcrJobs(b.tenantId))).toEqual([idOf(jobB)]);
      expect(await attempt(() => db.updateOcrJob(idOf(jobA), { status: 'failed' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.incrementOcrJobAggregates(idOf(jobA), { itemsProcessed: 4 }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.listOcrJobItems(idOf(jobA)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findOcrJobItemById(idOf(itemA)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateOcrJobItem(idOf(itemA), { status: 'failed' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteOcrJob(idOf(jobA)))).toSatisfy(exposesNothing);
    });
    await inA(async () => {
      const stored = await db.findOcrJobById(idOf(jobA));
      expect(stored?.itemsProcessed).toBe(0);
      expect(stored?.status).toBe('active');
      expect((await db.listOcrJobItems(idOf(jobA))).map((i) => i.fileName)).toEqual(['secret-a.pdf']);
      expect((await db.findOcrJobItemById(idOf(itemA)))?.status).toBe('pending');
    });
  });

  probe('batch jobs: B cannot read, bump or list the items of A\'s batch', async ({ db, a, b, inA, inB }) => {
    const batch = (t: IsolationTenant) => db.createBatchJob({ tenantId: t.tenantId, projectId: PROJECT, endpoint: '/v1/chat/completions', status: 'in_progress', itemsTotal: 3, itemsSucceeded: 0, itemsFailed: 0, itemsCancelled: 0, usageInputTokens: 0, usageOutputTokens: 0, usageTotalTokens: 0, createdBy: 'u1' } as never);
    const items = (t: IsolationTenant, batchId: string) => db.createBatchJobItems([{ tenantId: t.tenantId, batchId, index: 0, customId: 'c-0', requestBody: { model: 'm', messages: [{ role: 'user', content: 'hi' }] }, status: 'pending' }] as never);
    const batchA = await inA(() => batch(a));
    const batchB = await inB(() => batch(b));
    const itemsA = await inA(() => items(a, idOf(batchA)));
    await inB(() => items(b, idOf(batchB)));

    await inB(async () => {
      expect(await attempt(() => db.findBatchJobById(idOf(batchA)))).toSatisfy(exposesNothing);
      expect(ids(await db.listBatchJobs(a.tenantId))).not.toContain(idOf(batchA));
      expect(ids(await db.listBatchJobs(b.tenantId))).toEqual([idOf(batchB)]);
      expect(await attempt(() => db.updateBatchJob(idOf(batchA), { status: 'cancelled' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.incrementBatchJobAggregates(idOf(batchA), { itemsSucceeded: 3, usageTotalTokens: 99 }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.listBatchJobItems(idOf(batchA)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findBatchJobItemById(idOf(itemsA[0])))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateBatchJobItem(idOf(itemsA[0]), { status: 'failed' } as never))).toSatisfy(exposesNothing);
    });
    await inA(async () => {
      const stored = await db.findBatchJobById(idOf(batchA));
      expect(stored?.itemsSucceeded).toBe(0);
      expect(stored?.usageTotalTokens).toBe(0);
      expect(stored?.status).toBe('in_progress');
      expect((await db.listBatchJobItems(idOf(batchA))).map((i) => i.status)).toEqual(['pending']);
    });
  });

  probe('browsers: same keys and session keys; B cannot read A\'s sessions, events or flows', async ({ db, a, b, inA, inB }) => {
    const seed = async (t: IsolationTenant) => {
      const browser = await db.createBrowser({ tenantId: t.tenantId, projectId: PROJECT, key: 'b1', name: `Browser of ${t.slug}`, status: 'active', createdBy: 'u1' } as never);
      const session = await db.createBrowserSession({ tenantId: t.tenantId, projectId: PROJECT, browserId: idOf(browser), sessionKey: 's1', name: `Session of ${t.slug}`, status: 'running', config: { headless: true }, createdBy: 'u1' } as never);
      await db.createBrowserSessionEvent({ tenantId: t.tenantId, projectId: PROJECT, sessionId: idOf(session), sequence: 0, type: 'create', status: 'success' } as never);
      const flow = await db.createBrowserFlow({ tenantId: t.tenantId, projectId: PROJECT, key: 'f1', name: `Flow of ${t.slug}`, status: 'draft', browserId: idOf(browser), version: 1, steps: [], inputs: [], createdBy: 'u1' } as never);
      const run = await db.createBrowserFlowRun({ tenantId: t.tenantId, projectId: PROJECT, flowId: idOf(flow), flowKey: 'f1', flowVersion: 1, trigger: 'manual', status: 'queued', createdBy: 'u1' } as never);
      return { browser, session, flow, run };
    };
    const rowsA = await inA(() => seed(a));
    const rowsB = await inB(() => seed(b));

    await inB(async () => {
      expect(await attempt(() => db.findBrowserById(idOf(rowsA.browser)))).toSatisfy(exposesNothing);
      expect(idOf(await db.findBrowserByKey(b.tenantId, 'b1', PROJECT))).toBe(idOf(rowsB.browser));
      expect((await db.findBrowserByKey(a.tenantId, 'b1', PROJECT))?.name ?? '').not.toMatch(/iso-a-/);
      expect((await db.listBrowsers(a.tenantId)).filter((x) => /iso-a-/.test(x.name))).toEqual([]);
      expect(await attempt(() => db.updateBrowser(idOf(rowsA.browser), { name: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteBrowser(idOf(rowsA.browser)))).toSatisfy(exposesNothing);

      expect(await attempt(() => db.findBrowserSessionById(idOf(rowsA.session)))).toSatisfy(exposesNothing);
      expect(ids(await db.listBrowserSessions(b.tenantId))).toEqual([idOf(rowsB.session)]);
      expect((await db.listBrowserSessions(a.tenantId, { browserId: idOf(rowsA.browser) }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateBrowserSession(idOf(rowsA.session), { status: 'closed' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.listBrowserSessionEvents(idOf(rowsA.session)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.countBrowserSessionEvents(idOf(rowsA.session)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteBrowserSession(idOf(rowsA.session)))).toSatisfy(exposesNothing);

      expect(await attempt(() => db.findBrowserFlowById(idOf(rowsA.flow)))).toSatisfy(exposesNothing);
      expect(ids(await db.listBrowserFlows(b.tenantId))).toEqual([idOf(rowsB.flow)]);
      expect(await attempt(() => db.updateBrowserFlow(idOf(rowsA.flow), { version: 9 } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteBrowserFlow(idOf(rowsA.flow)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findBrowserFlowRunById(idOf(rowsA.run)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.listBrowserFlowRuns(a.tenantId, { flowId: idOf(rowsA.flow) }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateBrowserFlowRun(idOf(rowsA.run), { status: 'failed' } as never))).toSatisfy(exposesNothing);
    });
    await inA(async () => {
      expect((await db.findBrowserById(idOf(rowsA.browser)))?.name).toMatch(/^Browser of iso-a-/);
      expect((await db.findBrowserSessionById(idOf(rowsA.session)))?.status).toBe('running');
      expect(await db.countBrowserSessionEvents(idOf(rowsA.session))).toBe(1);
      expect((await db.findBrowserFlowById(idOf(rowsA.flow)))?.version).toBe(1);
      expect((await db.findBrowserFlowRunById(idOf(rowsA.run)))?.status).toBe('queued');
    });
  });
});
