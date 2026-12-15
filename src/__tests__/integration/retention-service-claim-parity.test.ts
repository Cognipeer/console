/**
 * Deletion through a service claims each row first, on every provider (SQLite, MongoDB, PostgreSQL):
 * - `retentionDeleteIfMatches` deletes one row by id, only while it still matches the filter;
 * - a conversation whose turn started after the sweep selected it stays, with its state, its session memory and the
 *   analysis results about it;
 * - a memory item whose expiry was renewed after the sweep selected it stays, and its vector is not deleted;
 * - rows that still qualify go as before, with everything that belongs to them.
 *
 * The races are made deterministic by changing the row between the engine's selection (`retentionSelectValues`)
 * and the remover, with the real engine, services and providers.
 */
import { beforeEach, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const h = vi.hoisted(() => ({
  db: null as unknown,
  deleteVectors: vi.fn(async () => undefined),
}));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: async () => h.db,
    runWithTenantScope: async (tenantDbName: string, fn: (db: DatabaseProvider) => unknown) => {
      const db = h.db as DatabaseProvider;
      return db.runWithTenant ? db.runWithTenant(tenantDbName, () => fn(db)) : fn(db);
    },
  };
});
vi.mock('@/lib/services/vector/vectorService', () => ({
  deleteVectors: h.deleteVectors,
  upsertVectors: vi.fn(),
  queryVectorIndex: vi.fn(),
  createVectorIndex: vi.fn(),
}));

import type { DatabaseProvider, IAgentConversation, IMemoryItem } from '@/lib/database';
import { reloadConfig } from '@/lib/core/config';
import { planWork, runWork } from '@/lib/retention/engine';
import { parsePolicyInput } from '@/lib/retention/policy';
import { describeForEachProvider } from './db-parity.helper';

const PROJECT = 'p1';
const DAY = 86_400_000;

describeForEachProvider('Retention: deletion through a service claims the row first', (getDb) => {
  let tenantId: string;
  let tenantDbName: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    reloadConfig();
    const slug = `rclaim-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const db = getDb();
    h.db = db;
    tenantDbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'Acme', slug, dbName: tenantDbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    await db.switchToTenant(tenantDbName);
    await db.createMemoryStore({
      tenantId, projectId: PROJECT, key: 'mem-notes', name: 'Notes', vectorProviderKey: 'vp', vectorIndexKey: 'vi',
      embeddingModelKey: 'emb', config: {}, status: 'active', memoryCount: 0, createdBy: 'u1',
    } as never);
  });

  const conversation = async (overrides: Partial<IAgentConversation> = {}) => String((await getDb().createAgentConversation({
    tenantId, projectId: PROJECT, agentKey: 'bot', messages: [], createdBy: 'u1', ...overrides,
  } as Omit<IAgentConversation, '_id' | 'createdAt' | 'updatedAt'>))._id);

  const memory = async (fields: Partial<IMemoryItem>) => String((await getDb().createMemoryItem({
    tenantId, projectId: PROJECT, storeKey: 'mem-notes', content: 'fact', contentHash: `h-${Math.random()}`, scope: 'user',
    metadata: {}, tags: [], importance: 0.5, accessCount: 0, embeddingVersion: 'v1', vectorId: `vec-${Math.random()}`,
    status: 'active', source: 'agent', ...fields,
  } as Omit<IMemoryItem, '_id' | 'createdAt' | 'updatedAt'>))._id);

  const analysisResult = (sourceId: string) => getDb().upsertAnalysisResult({
    tenantId, projectId: PROJECT, definitionKey: 'csat', sourceKind: 'agent_session', sourceId, runId: 'r1',
    decisions: {}, extractedFields: {}, needsReview: false, minConfidence: 1, analyzedAt: new Date(),
  } as never);

  /**
   * One sweep of the `conversations` class, as of `now`. `afterSelect` runs once, right after the engine has read the
   * ids of `collection` and before they reach the remover: the change a concurrent request makes in between.
   */
  async function sweep(now: Date, collection: string, afterSelect?: (ids: string[]) => Promise<void>, batchSize = 100) {
    const db = getDb();
    const select = db.retentionSelectValues.bind(db);
    let pending = afterSelect;
    const spy = vi.spyOn(db, 'retentionSelectValues').mockImplementation(async (coll, filter, field, limit) => {
      const ids = await select(coll, filter, field, limit);
      if (coll === collection && pending && ids.length > 0) {
        const change = pending;
        pending = undefined;
        await change(ids);
      }
      return ids;
    });
    try {
      const items = planWork(parsePolicyInput({ classes: { conversations: 30 } }), { mode: { kind: 'policy' }, now, classes: ['conversations'] });
      // In the tenant's scope, as the scheduler runs it.
      return await inTenant(() => runWork(db, items, { dryRun: false, batchSize, deadline: Date.now() + 60_000, tenant: { tenantDbName, tenantId } }));
    } finally {
      spy.mockRestore();
    }
  }

  it('retentionDeleteIfMatches deletes one row by id, only while it matches the filter', async () => {
    const db = getDb();
    const idle = await conversation();
    const running = await conversation({ runtimeStatus: 'running' });
    const other = await conversation();
    const filter = {
      timeField: 'updatedAt', before: new Date(Date.now() + DAY), projectField: 'projectId', projectIn: [PROJECT],
      where: [{ field: 'runtimeStatus', notIn: ['running'] }],
    };

    expect(await db.retentionDeleteIfMatches('agent_conversations', filter, running)).toBe(false);
    expect(await db.retentionDeleteIfMatches('agent_conversations', { ...filter, before: new Date(Date.now() - DAY) }, idle)).toBe(false);
    expect(await db.retentionDeleteIfMatches('agent_conversations', { ...filter, projectIn: ['p2'] }, idle)).toBe(false);
    expect(await db.retentionDeleteIfMatches('agent_conversations', filter, idle)).toBe(true);
    expect(await db.retentionDeleteIfMatches('agent_conversations', filter, idle)).toBe(false);
    expect(await db.retentionDeleteIfMatches('agent_conversations', filter, 'no-such-id')).toBe(false);
    expect(await db.retentionDeleteIfMatches('never_created_logs', filter, other)).toBe(false);

    expect(await db.findAgentConversationById(idle)).toBeNull();
    expect(await db.findAgentConversationById(running)).not.toBeNull();
    expect(await db.findAgentConversationById(other)).not.toBeNull();
  });

  it('keeps a conversation whose turn started after the sweep selected it, and everything that belongs to it', async () => {
    const db = getDb();
    const resumed = await conversation();
    const idle = await conversation();
    for (const id of [resumed, idle]) {
      await db.saveAgentConversationState({ conversationId: id, tenantId, projectId: PROJECT, agentKey: 'bot', snapshot: '{}', messageCount: 0, sizeBytes: 2 } as never);
      await analysisResult(id);
    }
    const resumedMemory = await memory({ scope: 'session', scopeId: resumed, vectorId: 'vec-resumed' });
    const idleMemory = await memory({ scope: 'session', scopeId: idle, vectorId: 'vec-idle' });

    // 40 days on with 30-day chat history: both are past the cut-off when the sweep reads them.
    const result = await sweep(new Date(Date.now() + 40 * DAY), 'agent_conversations', async (ids) => {
      expect([...ids].sort()).toEqual([resumed, idle].sort());
      await db.updateAgentConversationRuntime(resumed, { runtimeStatus: 'running', runtimeTurnId: 'turn-1' });
    });

    expect(result.items.find((i) => i.targetId === 'agent_conversations')).toMatchObject({ affected: 1 });
    expect(await db.findAgentConversationById(resumed)).not.toBeNull();
    expect(await db.findAgentConversationState(resumed)).not.toBeNull();
    expect(await db.findMemoryItemById(resumedMemory)).not.toBeNull();
    expect(h.deleteVectors).not.toHaveBeenCalledWith(tenantDbName, tenantId, PROJECT, expect.objectContaining({ ids: ['vec-resumed'] }));

    // The one that stayed idle goes, with its state, session memory (vector included) and analysis results.
    expect(await db.findAgentConversationById(idle)).toBeNull();
    expect(await db.findAgentConversationState(idle)).toBeNull();
    expect(await db.findMemoryItemById(idleMemory)).toBeNull();
    expect(h.deleteVectors).toHaveBeenCalledWith(tenantDbName, tenantId, PROJECT, expect.objectContaining({ ids: ['vec-idle'] }));
    const left = await db.listAnalysisResults({ projectId: PROJECT, sourceKind: 'agent_session' });
    expect(left.map((r) => r.sourceId)).toEqual([resumed]);
  });

  it('keeps a memory item whose expiry was renewed after the sweep selected it, with its vector', async () => {
    const db = getDb();
    const renewed = await memory({ expiresAt: new Date(Date.now() - DAY), vectorId: 'vec-renewed' });
    const expired = await memory({ expiresAt: new Date(Date.now() - DAY), vectorId: 'vec-expired' });

    const result = await sweep(new Date(), 'memory_items', async (ids) => {
      expect([...ids].sort()).toEqual([renewed, expired].sort());
      await db.updateMemoryItem(renewed, { expiresAt: new Date(Date.now() + 30 * DAY) });
    });

    expect(result.items.find((i) => i.targetId === 'memory_items')).toMatchObject({ affected: 1 });
    expect(await db.findMemoryItemById(renewed)).not.toBeNull();
    expect(await db.findMemoryItemById(expired)).toBeNull();
    expect(h.deleteVectors).toHaveBeenCalledTimes(1);
    expect(h.deleteVectors).toHaveBeenCalledWith(tenantDbName, tenantId, PROJECT, expect.objectContaining({ ids: ['vec-expired'] }));
  });

  // ── a cleanup that fails after the claim is finished by the next sweep ──

  /** In the tenant's scope, as the sweep runs (MongoDB keys the retention documents by it). */
  const inTenant = <T>(fn: () => Promise<T>) => {
    const db = getDb();
    return db.runWithTenant ? db.runWithTenant(tenantDbName, fn) : fn();
  };
  const pendingCleanups = async () => (await inTenant(() => getDb().iamDocList('retention_policies', { idPrefix: 'pending-cleanup:' })))
    .map((doc) => doc.id).sort();
  const LATER = () => new Date(Date.now() + 40 * DAY);

  it('a conversation whose cleanup failed after its row was claimed is cleaned up by the next sweep', async () => {
    const db = getDb();
    const id = await conversation({ metadata: { sandbox: { instanceId: 'sbx-1' } } } as Partial<IAgentConversation>);
    await db.saveAgentConversationState({ conversationId: id, tenantId, projectId: PROJECT, agentKey: 'bot', snapshot: '{}', messageCount: 0, sizeBytes: 2 } as never);
    await analysisResult(id);
    const sessionMemory = await memory({ scope: 'session', scopeId: id, vectorId: 'vec-session' });

    // The child rows' delete fails once, after the row was claimed.
    const fail = vi.spyOn(db, 'deleteAgentConversation').mockRejectedValueOnce(new Error('connection reset'));
    const first = await sweep(LATER(), 'agent_conversations');
    fail.mockRestore();
    expect(first.items.find((i) => i.targetId === 'agent_conversations')?.error).toBeTruthy();
    expect(await db.findAgentConversationById(id)).toBeNull();
    expect(await db.findAgentConversationState(id)).not.toBeNull();
    expect(await pendingCleanups()).toEqual([`pending-cleanup:agent_conversations:${id}`]);

    // The row is gone, so the next sweep selects nothing; it finishes the cleanup from the record.
    const second = await sweep(LATER(), 'agent_conversations');
    expect(second.items.find((i) => i.targetId === 'agent_conversations')).toMatchObject({ affected: 0 });
    expect(second.resumed).toEqual([{ targetId: 'agent_conversations', finished: 1, failed: 0 }]);
    expect(second.errors).toBe(0);
    expect(await db.findAgentConversationState(id)).toBeNull();
    expect(await db.findMemoryItemById(sessionMemory)).toBeNull();
    expect(h.deleteVectors).toHaveBeenCalledWith(tenantDbName, tenantId, PROJECT, expect.objectContaining({ ids: ['vec-session'] }));
    expect(await db.listAnalysisResults({ projectId: PROJECT, sourceKind: 'agent_session' })).toEqual([]);
    expect(await pendingCleanups()).toEqual([]);
  });

  it('a cleanup record whose row is still there (never claimed) is dropped, and nothing is deleted', async () => {
    const db = getDb();
    // Recent: no sweep selects it. Its record is what a stop between the record and the claim leaves.
    const id = await conversation();
    await db.saveAgentConversationState({ conversationId: id, tenantId, projectId: PROJECT, agentKey: 'bot', snapshot: '{}', messageCount: 0, sizeBytes: 2 } as never);
    const { recordPendingCleanup } = await import('@/lib/retention/pendingCleanup');
    await inTenant(() => recordPendingCleanup(db, 'agent_conversations', id, { tenantId, projectId: PROJECT, agentKey: 'bot', sandboxInstanceId: null }));

    await sweep(new Date(), 'agent_conversations');
    expect(await db.findAgentConversationById(id)).not.toBeNull();
    expect(await db.findAgentConversationState(id)).not.toBeNull();
    expect(await pendingCleanups()).toEqual([]);
  });

  it('a memory store lookup that fails deletes nothing; the next sweep deletes the item with its vector', async () => {
    const db = getDb();
    const expired = await memory({ expiresAt: new Date(Date.now() - DAY), vectorId: 'vec-lookup' });

    const fail = vi.spyOn(db, 'findMemoryStoreByKey').mockRejectedValueOnce(new Error('connection reset'));
    const first = await sweep(new Date(), 'memory_items');
    fail.mockRestore();
    expect(first.items.find((i) => i.targetId === 'memory_items')?.error).toBeTruthy();
    expect(await db.findMemoryItemById(expired)).not.toBeNull();
    expect(h.deleteVectors).not.toHaveBeenCalled();
    expect(await pendingCleanups()).toEqual([]);

    await sweep(new Date(), 'memory_items');
    expect(await db.findMemoryItemById(expired)).toBeNull();
    expect(h.deleteVectors).toHaveBeenCalledWith(tenantDbName, tenantId, PROJECT, expect.objectContaining({ ids: ['vec-lookup'] }));
    expect(await pendingCleanups()).toEqual([]);
  });

  it('a vector removal that fails after the item was deleted is done again by the next sweep', async () => {
    const db = getDb();
    const expired = await memory({ expiresAt: new Date(Date.now() - DAY), vectorId: 'vec-retry' });

    h.deleteVectors.mockRejectedValueOnce(new Error('vector store down'));
    await sweep(new Date(), 'memory_items');
    expect(await db.findMemoryItemById(expired)).toBeNull();
    expect(await pendingCleanups()).toEqual([`pending-cleanup:memory_items:${expired}`]);

    const second = await sweep(new Date(), 'memory_items');
    expect(second.items.find((i) => i.targetId === 'memory_items')).toMatchObject({ affected: 0 });
    expect(second.resumed).toEqual([{ targetId: 'memory_items', finished: 1, failed: 0 }]);
    expect(h.deleteVectors).toHaveBeenCalledTimes(2);
    expect(h.deleteVectors).toHaveBeenLastCalledWith(tenantDbName, tenantId, PROJECT, expect.objectContaining({ ids: ['vec-retry'] }));
    expect(await pendingCleanups()).toEqual([]);
  });

  // ── recovery runs whatever the run plans, and one failing record stops nothing ──

  const owed = (target: string, id: string) => `pending-cleanup:${target}:${id}`;
  /** The vector store refuses the vectors named (all of them with no names), until restored. */
  const refuseVectors = (...refused: string[]) => h.deleteVectors.mockImplementation(async (...args: unknown[]) => {
    const ids = (args[3] as { ids?: string[] } | undefined)?.ids ?? [];
    if (refused.length === 0 || ids.some((id) => refused.includes(id))) throw new Error('vector store refuses');
  });
  const restoreVectors = () => h.deleteVectors.mockImplementation(async () => undefined);

  it('a conversation an explicit purge claimed is cleaned up by the next policy sweep, though the policy keeps chats until deleted', async () => {
    const db = getDb();
    const id = await conversation();
    await db.saveAgentConversationState({ conversationId: id, tenantId, projectId: PROJECT, agentKey: 'bot', snapshot: '{}', messageCount: 0, sizeBytes: 2 } as never);
    const run = (items: ReturnType<typeof planWork>) =>
      inTenant(() => runWork(db, items, { dryRun: false, batchSize: 100, deadline: Date.now() + 60_000, tenant: { tenantDbName, tenantId } }));
    // The default policy keeps chat history until the user deletes it; a purge that names the class deletes it anyway.
    const policy = parsePolicyInput({});
    const fail = vi.spyOn(db, 'deleteAgentConversation').mockRejectedValueOnce(new Error('connection reset'));
    await run(planWork(policy, { mode: { kind: 'olderThan', days: 1 }, now: LATER(), classes: ['conversations'] }));
    fail.mockRestore();
    expect(await db.findAgentConversationById(id)).toBeNull();
    expect(await db.findAgentConversationState(id)).not.toBeNull();
    expect(await pendingCleanups()).toEqual([owed('agent_conversations', id)]);

    // A policy sweep plans no item of agent conversations: it finishes the cleanup all the same.
    const items = planWork(policy, { mode: { kind: 'policy' }, now: LATER(), classes: ['conversations'] });
    expect(items.map((i) => i.targetId)).not.toContain('agent_conversations');
    const sweepResult = await run(items);
    expect(await db.findAgentConversationState(id)).toBeNull();
    expect(await pendingCleanups()).toEqual([]);
    expect(sweepResult.resumed).toEqual([{ targetId: 'agent_conversations', finished: 1, failed: 0 }]);
    expect(sweepResult.errors).toBe(0);
  });

  it('a vector removal that keeps failing stays owed; the other owed removals and newly expired items do not wait for it', async () => {
    const db = getDb();
    const vectors = new Map<string, string>();
    for (const vectorId of ['vec-1', 'vec-2']) vectors.set(await memory({ expiresAt: new Date(Date.now() - DAY), vectorId }), vectorId);
    // Records are read in id order: the one read first is the one that keeps failing.
    const [stuck, other] = [...vectors.keys()].sort();
    try {
      // The vector store is down for the first sweep: both items go, both removals stay owed.
      refuseVectors();
      await sweep(new Date(), 'memory_items');
      expect(await pendingCleanups()).toEqual([owed('memory_items', stuck), owed('memory_items', other)]);

      // It is back, except for the first record's vector; meanwhile another item expires.
      refuseVectors(vectors.get(stuck) as string);
      const fresh = await memory({ expiresAt: new Date(Date.now() - DAY), vectorId: 'vec-fresh' });
      // One record a page: the page after the failing record still comes.
      const second = await sweep(new Date(), 'memory_items', undefined, 1);
      expect(await db.findMemoryItemById(fresh)).toBeNull();
      expect(h.deleteVectors).toHaveBeenCalledWith(tenantDbName, tenantId, PROJECT, expect.objectContaining({ ids: ['vec-fresh'] }));
      expect(h.deleteVectors).toHaveBeenCalledWith(tenantDbName, tenantId, PROJECT, expect.objectContaining({ ids: [vectors.get(other)] }));
      expect(await pendingCleanups()).toEqual([owed('memory_items', stuck)]);
      expect(second.items.find((i) => i.targetId === 'memory_items')).toMatchObject({ affected: 1 });
      expect(second.resumed).toEqual([{ targetId: 'memory_items', finished: 1, failed: 1 }]);
      expect(second.errors).toBe(1);

      // Once the store takes it, the next sweep clears the last one.
      restoreVectors();
      const third = await sweep(new Date(), 'memory_items');
      expect(third.resumed).toEqual([{ targetId: 'memory_items', finished: 1, failed: 0 }]);
      expect(await pendingCleanups()).toEqual([]);
    } finally {
      restoreVectors();
    }
  });

  it('a conversation whose session memory keeps its vector keeps its record and the memory, until the vector goes', async () => {
    const db = getDb();
    const id = await conversation();
    const sessionMemory = await memory({ scope: 'session', scopeId: id, vectorId: 'vec-held' });
    try {
      refuseVectors('vec-held');
      const first = await sweep(LATER(), 'agent_conversations');
      expect(first.items.find((i) => i.targetId === 'agent_conversations')?.error).toBeTruthy();
      expect(await db.findAgentConversationById(id)).toBeNull();
      // The memory stays with its vector, and so does the record that says it is owed.
      expect(await db.findMemoryItemById(sessionMemory)).not.toBeNull();
      expect(await pendingCleanups()).toEqual([owed('agent_conversations', id)]);

      const second = await sweep(LATER(), 'agent_conversations');
      expect(second.resumed).toEqual([{ targetId: 'agent_conversations', finished: 0, failed: 1 }]);
      expect(await pendingCleanups()).toEqual([owed('agent_conversations', id)]);

      restoreVectors();
      const third = await sweep(LATER(), 'agent_conversations');
      expect(third.resumed).toEqual([{ targetId: 'agent_conversations', finished: 1, failed: 0 }]);
      expect(await db.findMemoryItemById(sessionMemory)).toBeNull();
      expect(h.deleteVectors).toHaveBeenLastCalledWith(tenantDbName, tenantId, PROJECT, expect.objectContaining({ ids: ['vec-held'] }));
      expect(await pendingCleanups()).toEqual([]);
    } finally {
      restoreVectors();
    }
  });

  it('a cleanup run again after its record could not be cleared deletes nothing else', async () => {
    const db = getDb();
    const id = await conversation();
    // Running: no sweep selects it.
    const bystander = await conversation({ runtimeStatus: 'running' });
    await db.saveAgentConversationState({ conversationId: bystander, tenantId, projectId: PROJECT, agentKey: 'bot', snapshot: '{}', messageCount: 0, sizeBytes: 2 } as never);
    const bystanderMemory = await memory({ scope: 'session', scopeId: bystander, vectorId: 'vec-bystander' });
    // The cleanup succeeds; clearing its record fails once.
    const clear = vi.spyOn(db, 'iamDocDelete').mockRejectedValueOnce(new Error('connection reset'));
    await sweep(LATER(), 'agent_conversations');
    clear.mockRestore();
    expect(await db.findAgentConversationById(id)).toBeNull();
    expect(await pendingCleanups()).toEqual([owed('agent_conversations', id)]);

    const again = await sweep(new Date(), 'agent_conversations');
    expect(again.resumed).toEqual([{ targetId: 'agent_conversations', finished: 1, failed: 0 }]);
    expect(await pendingCleanups()).toEqual([]);
    expect(await db.findAgentConversationById(bystander)).not.toBeNull();
    expect(await db.findAgentConversationState(bystander)).not.toBeNull();
    expect(await db.findMemoryItemById(bystanderMemory)).not.toBeNull();
    expect(h.deleteVectors).not.toHaveBeenCalledWith(tenantDbName, tenantId, PROJECT, expect.objectContaining({ ids: ['vec-bystander'] }));
  });
});
