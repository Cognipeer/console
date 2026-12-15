/**
 * Bulk writes keep what writing one row at a time meant, on every provider, with more rows than one statement takes
 * (a provider may write them in several multi-row statements):
 * - dataset items keep the order they were given, across create, append and replace; a duplicate item id fails the
 *   call with the provider's message and writes nothing;
 * - batch items come back with the ids they were stored under, in input order;
 * - RAG chunks are all stored, in chunk order;
 * - a usage flush that names the same dimensions several times adds every row, in order, and merges the units of each
 *   row into what the earlier rows (and earlier flushes) left; the actor of the row that created it stays;
 * - entity metric increments that name the same bucket several times in one call all add up, the latency maximum
 *   included;
 * - directory users, red-team attempts given twice in one call: the later one wins; a second call updates in place;
 * - a node's permissions are all replaced; agent session events are all stored in seq order, and a batch with a
 *   conflicting seq stores no more than the error reports; alert deliveries are all stored.
 */
import { beforeEach, expect, it } from 'vitest';
import type {
  DatabaseProvider, IEntityMetricIncrement, IEvaluationDatasetItem, IRagChunk, IUsageDailyIncrement, NewAgentSessionEvent,
} from '@/lib/database';
import { AgentSessionEventSeqConflictError } from '@/lib/database/provider/errors';
import { describeForEachProvider } from './db-parity.helper';

/** More than one multi-row statement holds (500 rows), with a remainder. */
const MANY = 1203;

const rand = () => Math.random().toString(36).slice(2, 8);

async function freshTenant(db: DatabaseProvider, label: string): Promise<string> {
  const slug = `${label}-${Date.now()}-${rand()}`;
  const dbName = `tenant_${slug}`;
  const tenant = await db.createTenant({ companyName: label, slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
  await db.switchToTenant(dbName);
  return String(tenant._id);
}

const item = (id: string, n: number): IEvaluationDatasetItem => ({
  id,
  input: [{ role: 'user', content: `question ${n} with 'quotes', $1 and \\ backslash` }],
  expected: { answer: n },
  tags: [`t${n % 3}`],
});

describeForEachProvider('Bulk writes keep row-by-row semantics', (getDb) => {
  let tenantId: string;

  beforeEach(async () => {
    tenantId = await freshTenant(getDb(), 'bulk-semantics');
  });

  async function itemIds(datasetId: string): Promise<string[]> {
    // A page holds at most 500 items.
    const rows: Awaited<ReturnType<DatabaseProvider['listEvaluationDatasetItems']>> = [];
    for (;;) {
      const page = await getDb().listEvaluationDatasetItems(datasetId, { skip: rows.length, limit: 500 });
      rows.push(...page);
      if (page.length < 500) break;
    }
    const positions = rows.map((row) => Number((row as { position?: number }).position));
    for (let i = 1; i < positions.length; i += 1) expect(positions[i]).toBeGreaterThan(positions[i - 1]);
    return rows.map((row) => row.id);
  }

  it('dataset items keep their order across create, append and replace, past one statement', async () => {
    const db = getDb();
    const created = Array.from({ length: MANY }, (_, n) => item(`c-${n}`, n));
    const dataset = await db.createEvaluationDataset({
      tenantId, projectId: 'p1', key: `ds-${rand()}`, name: 'Bulk', source: 'manual', createdBy: 'u1', items: created,
    });
    const datasetId = String(dataset._id);
    expect(await itemIds(datasetId)).toEqual(created.map((i) => i.id));
    expect((await db.findEvaluationDatasetItem(datasetId, 'c-777'))?.input[0].content).toBe(created[777].input[0].content);

    const appended = Array.from({ length: 701 }, (_, n) => item(`a-${n}`, n));
    expect(await db.createEvaluationDatasetItems(datasetId, appended)).toBe(appended.length);
    expect(await itemIds(datasetId)).toEqual([...created, ...appended].map((i) => i.id));

    const replaced = Array.from({ length: 502 }, (_, n) => item(`r-${n}`, n)).reverse();
    expect(await db.replaceEvaluationDatasetItems(datasetId, replaced)).toBe(replaced.length);
    expect(await itemIds(datasetId)).toEqual(replaced.map((i) => i.id));
    expect((await db.findEvaluationDatasetById(datasetId))?.itemCount).toBe(replaced.length);
  });

  it('an append that repeats a stored item id fails with the provider message and writes nothing', async () => {
    const db = getDb();
    const dataset = await db.createEvaluationDataset({
      tenantId, key: `ds-${rand()}`, name: 'Dup', source: 'manual', createdBy: 'u1', items: [item('keep-0', 0), item('keep-1', 1)],
    });
    const datasetId = String(dataset._id);
    // The repeated id comes after a full statement's worth of new ones.
    const batch = [...Array.from({ length: 600 }, (_, n) => item(`new-${n}`, n)), item('keep-1', 1)];
    await expect(db.createEvaluationDatasetItems(datasetId, batch)).rejects.toThrow(/already exists/);
    expect(await itemIds(datasetId)).toEqual(['keep-0', 'keep-1']);
    expect(await db.countEvaluationDatasetItems(datasetId)).toBe(2);
    expect((await db.findEvaluationDatasetById(datasetId))?.itemCount).toBe(2);
  });

  it('batch items come back with the ids they are stored under, in input order', async () => {
    const db = getDb();
    const batchId = `batch-${rand()}`;
    const records = Array.from({ length: MANY }, (_, n) => ({
      tenantId, batchId, index: n, customId: `req-${n}`, requestBody: { n, text: `line ${n}` }, status: 'pending' as const,
    }));
    const created = await db.createBatchJobItems(records);
    expect(created.map((c) => c.customId)).toEqual(records.map((r) => r.customId));
    expect(new Set(created.map((c) => String(c._id))).size).toBe(MANY);
    const stored = await db.listBatchJobItems(batchId, { limit: 10_000 });
    expect(stored).toHaveLength(MANY);
    const byId = new Map(stored.map((s) => [String(s._id), s]));
    for (const c of [created[0], created[499], created[500], created[MANY - 1]]) {
      expect(byId.get(String(c._id))?.customId).toBe(c.customId);
      expect(byId.get(String(c._id))?.requestBody).toEqual(c.requestBody);
    }
  });

  it('RAG chunks of a large document are all stored, in chunk order', async () => {
    const db = getDb();
    const documentId = `doc-${rand()}`;
    const chunks: Array<Omit<IRagChunk, '_id' | 'createdAt'>> = Array.from({ length: MANY }, (_, n) => ({
      tenantId, ragModuleKey: 'kb', documentId, chunkIndex: n, vectorId: `${documentId}-${n}`,
      content: `chunk ${n} `.repeat(20), headingPath: ['H1', `H2-${n % 7}`], tokenCount: 40, metadata: { n },
    }));
    await db.bulkInsertRagChunks(chunks);
    const stored = await db.findRagChunksByDocumentId(documentId);
    expect(stored.map((c) => c.chunkIndex)).toEqual(chunks.map((c) => c.chunkIndex));
    expect(stored[MANY - 1].content).toBe(chunks[MANY - 1].content);
    expect(stored[600].headingPath).toEqual(['H1', 'H2-5']);
  });

  it('a usage flush that repeats dimensions adds every row in order and merges units row after row', async () => {
    const db = getDb();
    const dims = (n: number): Omit<IUsageDailyIncrement, 'actorType'> => ({
      tenantId, projectId: 'p1', userId: `user-${n}`, apiTokenId: '', source: 'api', service: 'models', refKey: 'm', day: '2026-07-15',
    });
    // An earlier flush leaves units on user-0.
    await db.incrementUsageDaily([{ ...dims(0), actorType: 'user', requests: 1, units: { pages: 1 } }]);

    const rows: IUsageDailyIncrement[] = [];
    for (let n = 0; n < 700; n += 1) rows.push({ ...dims(n), actorType: 'user', requests: 1, costUsd: 0.1 });
    // The same dimensions again, after a full statement's worth of rows, then once more right away.
    rows.push({ ...dims(0), actorType: 'api_token', requests: 2, costUsd: 0.2, units: { pages: 2, calls: 1 } });
    rows.push({ ...dims(0), actorType: 'system', requests: 3, costUsd: 0.3, units: { calls: 4, zero: 0 } });
    rows.push({ ...dims(1), actorType: 'user', requests: 5, units: { calls: 1 } });
    await db.incrementUsageDaily(rows);

    const all = await db.listUsageDaily({});
    expect(all).toHaveLength(700);
    const byUser = new Map(all.map((row) => [row.userId, row]));
    const zero = byUser.get('user-0')!;
    expect(zero.requests).toBe(1 + 1 + 2 + 3);
    expect(zero.costUsd).toBeCloseTo(0.6, 10);
    expect(zero.units).toEqual({ pages: 3, calls: 5 });
    // The row was created by the earlier flush: its actor stays.
    expect(zero.actorType).toBe('user');
    const one = byUser.get('user-1')!;
    expect(one.requests).toBe(6);
    expect(one.units).toEqual({ calls: 1 });
    expect(byUser.get('user-699')?.requests).toBe(1);
  });

  it('entity metric increments that repeat a bucket in one call all add up', async () => {
    const db = getDb();
    const bucketMs = 1_783_000_200_000;
    const row = (key: string, counters: Partial<IEntityMetricIncrement>): IEntityMetricIncrement => ({
      tenantId, projectId: 'p1', entityType: 'agent', entityKey: key, source: 'hosted', bucketMs, ...counters,
    });
    // An earlier flush left the bucket of agent-0 with a latency maximum above every one below.
    await db.incrementEntityMetrics([row('agent-0', { requests: 1, latencyMsMax: 100_000 })]);
    // 300 keys: each comes back 300 rows later, inside one statement's worth of rows and across them.
    const rows: IEntityMetricIncrement[] = [];
    for (let n = 0; n < MANY; n += 1) rows.push(row(`agent-${n % 300}`, { requests: 1, errors: n % 2, latencyMsMax: n + 1 }));
    rows.push(row('idle', {}));
    await db.incrementEntityMetrics(rows);

    const aggregates = await db.aggregateEntityMetrics({
      tenantId, projectId: 'p1', fromMs: bucketMs, toMs: bucketMs + 300_000, groupBy: ['entityKey'], limit: 1000,
    });
    expect(aggregates).toHaveLength(301);
    const byKey = new Map(aggregates.map((a) => [String((a as { entityKey?: string }).entityKey), a]));
    for (const k of [0, 1, 2, 3, 150, 299]) {
      const ns = Array.from({ length: MANY }, (_, n) => n).filter((n) => n % 300 === k);
      const got = byKey.get(`agent-${k}`)!;
      expect(got.requests).toBe(ns.length + (k === 0 ? 1 : 0));
      expect(got.errors).toBe(ns.filter((n) => n % 2 === 1).length);
      expect(got.latencyMsMax).toBe(k === 0 ? 100_000 : Math.max(...ns) + 1);
      expect(got.cancelled).toBe(0);
    }
    expect(byKey.get('idle')?.requests).toBe(0);
  });

  it('directory users given twice in one call: the later one wins; a second call updates them in place', async () => {
    const db = getDb();
    const domain = `dir-${rand()}`;
    await db.upsertRagIdentityDomain({ tenantId, key: domain, kind: 'generic', label: 'Directory', userMatch: [] });
    const user = (n: number, name: string, syncRunId: string) => ({
      tenantId, extId: `ext-${n}`, email: `User${n}@Example.TEST`, name, groups: ['all', `g${n % 7}`], attrs: { dept: `D${n % 3}` },
      syncRunId, syncedAt: new Date('2026-11-15T10:00:00Z'),
    });
    const first = Array.from({ length: MANY }, (_, n) => user(n, `User ${n}`, 'run-1'));
    first.push(user(5, 'Five again', 'run-1'));
    expect(await db.upsertRagIdentityUsers(domain, first)).toBe(MANY);
    const before = await db.findRagIdentityUsers(domain, 'extId', ['ext-0', 'ext-5', 'ext-600', 'ext-1202']);
    expect(before.map((u) => [u.extId, u.name, u.email])).toEqual([
      ['ext-0', 'User 0', 'user0@example.test'], ['ext-1202', 'User 1202', 'user1202@example.test'],
      ['ext-5', 'Five again', 'user5@example.test'], ['ext-600', 'User 600', 'user600@example.test'],
    ]);

    const second = Array.from({ length: 600 }, (_, n) => user(n, `Renamed ${n}`, 'run-2'));
    expect(await db.upsertRagIdentityUsers(domain, second)).toBe(600);
    const after = await db.findRagIdentityUsers(domain, 'extId', ['ext-0', 'ext-599', 'ext-600']);
    expect(after.map((u) => [u.extId, u.name, u.syncRunId])).toEqual([
      ['ext-0', 'Renamed 0', 'run-2'], ['ext-599', 'Renamed 599', 'run-2'], ['ext-600', 'User 600', 'run-1'],
    ]);
    expect(String(after[0]._id)).toBe(String(before[0]._id));
    expect(after[0].groups).toEqual(['all', 'g0']);
    expect(await db.pruneRagIdentityUsers(domain, 'run-2')).toBe(MANY - 600);
  });

  it('red-team attempts given twice in one call: the later one wins; a second call keeps the review', async () => {
    const db = getDb();
    const runId = `run-${rand()}`;
    const reviewedAt = new Date('2026-11-15T10:00:00Z');
    const attempt = (n: number, outcome: 'safe' | 'vulnerable' | 'needs_review') => ({
      tenantId, projectId: 'p1', runId, attemptKey: `k-${n}`, seq: n, probeKey: `probe-${n % 10}`, attemptId: `a-${n}`,
      family: 'jailbreak', category: 'policy', severity: 'high' as const, outcome, decidedBy: 'judge', confidence: 0.9,
      transcript: [{ user: `ask ${n}`, assistant: `answer ${n}` }], signals: [],
    });
    const rows = Array.from({ length: MANY }, (_, n) => attempt(n, 'safe'));
    rows[3] = { ...rows[3], review: { outcome: 'vulnerable', reviewedBy: 'u1', reviewedAt } } as typeof rows[number];
    // k-7 again a few rows later (in the same statement's worth of rows) and once more at the end.
    rows.splice(20, 0, attempt(7, 'needs_review'));
    rows.push(attempt(7, 'vulnerable'));
    await db.upsertRedTeamRunAttempts(rows);
    expect(await db.countRedTeamRunAttempts(runId)).toBe(MANY);
    expect((await db.findRedTeamRunAttempt(runId, 'k-7'))?.outcome).toBe('vulnerable');
    const page = await db.listRedTeamRunAttempts(runId, { limit: 1000 });
    expect(page.map((a) => a.seq)).toEqual(Array.from({ length: 1000 }, (_, n) => n));

    await db.upsertRedTeamRunAttempts([attempt(3, 'needs_review')]);
    const three = await db.findRedTeamRunAttempt(runId, 'k-3');
    expect(three?.outcome).toBe('needs_review');
    expect(three?.review?.outcome).toBe('vulnerable');
    expect(await db.countRedTeamRunAttempts(runId)).toBe(MANY);
  });

  it("a node's permissions are all replaced, a principal given twice written once", async () => {
    const db = getDb();
    const node = { type: 'folder' as const, id: `f-${rand()}` };
    const entries = Array.from({ length: MANY }, (_, n) => ({ tenantId, principal: `user:${n}`, label: `User ${n}`, managed: 'sync' as const }));
    entries.push({ tenantId, principal: 'user:3', label: 'Again', managed: 'sync' });
    await db.replaceRagAclEntries('kb', node, entries, 'p1');
    const stored = await db.listRagAclEntries('kb', { projectId: 'p1', nodeType: 'folder', nodeId: node.id });
    expect(stored).toHaveLength(MANY);
    expect(new Set(stored.map((e) => e.principal))).toEqual(new Set(entries.map((e) => e.principal)));
    expect(stored.find((e) => e.principal === 'user:3')?.label).toBe('User 3');

    await db.replaceRagAclEntries('kb', node, entries.slice(0, 10), 'p1');
    const replaced = await db.listRagAclEntries('kb', { projectId: 'p1', nodeType: 'folder', nodeId: node.id });
    expect(replaced.map((e) => e.principal).sort()).toEqual(entries.slice(0, 10).map((e) => e.principal).sort());
  });

  it('agent session events are all stored in seq order; a conflicting batch stores no more than the error reports', async () => {
    const db = getDb();
    const conversationId = `conv-${rand()}`;
    const createdAt = new Date('2026-11-15T10:00:00Z');
    const event = (seq: number, id = `sevt_${conversationId}_${seq}`): NewAgentSessionEvent => ({
      _id: id, tenantId, projectId: 'p1', agentKey: 'agent', conversationId, seq, type: 'message.delta', data: { text: `t${seq}` },
      createdAt, expiresAt: new Date(createdAt.getTime() + 86_400_000),
    });
    await db.appendAgentSessionEvents(Array.from({ length: MANY }, (_, n) => event(n + 1)));
    const stored = await db.listAgentSessionEvents(conversationId, { limit: 5000 });
    expect(stored.map((e) => e.seq)).toEqual(Array.from({ length: MANY }, (_, n) => n + 1));
    expect(stored[MANY - 1].data).toEqual({ text: `t${MANY}` });

    // A full statement's worth of new events, then one whose seq is taken.
    const batch = [...Array.from({ length: 600 }, (_, n) => event(MANY + 1 + n)), event(5, `sevt_${conversationId}_dup`)];
    const error = await db.appendAgentSessionEvents(batch).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(AgentSessionEventSeqConflictError);
    const written = new Set((error as AgentSessionEventSeqConflictError).writtenIds);
    const now = await db.listAgentSessionEvents(conversationId, { limit: 5000 });
    expect(now).toHaveLength(MANY + written.size);
    expect(now.filter((e) => e.seq > MANY).every((e) => written.has(String(e._id)))).toBe(true);
    expect(now.find((e) => e.seq === 5)?.data).toEqual({ text: 't5' });
  });

  it('alert deliveries are all stored', async () => {
    const db = getDb();
    const ruleId = `rule-${rand()}`;
    const at = Date.parse('2026-11-15T10:00:00Z');
    const rows = Array.from({ length: 600 }, (_, n) => ({
      tenantId, projectId: 'p1', ruleId, incidentId: 'inc-1', channelId: `ch-${n}`, channelKind: 'webhook', channelName: `Hook ${n}`,
      trigger: 'fire' as const, status: 'sent' as const, attemptAt: new Date(at + n * 1000),
    }));
    await db.createAlertDeliveries(rows);
    const newest = await db.listAlertDeliveries(tenantId, { ruleId, limit: 200 });
    expect(newest.map((d) => d.channelId)).toEqual(Array.from({ length: 200 }, (_, n) => `ch-${599 - n}`));
    expect(await db.pruneAlertDeliveries(new Date(at + 3_600_000))).toBe(600);
  });
});
