/**
 * What the `conversations` retention targets ask of every database provider (SQLite, MongoDB, PostgreSQL):
 * - `retentionSelectValues(..., '_id')` returns ids the provider's own lookups accept (the engine hands them to the
 *   conversation and memory services);
 * - the running-turn guard (`runtimeStatus` not in ['running']) keeps conversations that never had a status;
 * - a memory item is selected by its own `expiresAt`, never one without an expiry;
 * - the analysis results about one conversation are deleted by source, whatever their age.
 */
import { beforeEach, expect, it } from 'vitest';

import type { IAgentConversation, IMemoryItem } from '@/lib/database';
import { describeForEachProvider } from './db-parity.helper';

const PROJECT = 'p1';
const DAY = 86_400_000;
const END_OF_TIME = new Date('9999-12-31T23:59:59.999Z');

describeForEachProvider('Retention: conversations and memory', (getDb) => {
  let tenantId: string;

  beforeEach(async () => {
    const slug = `rconv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const db = getDb();
    const tenant = await db.createTenant({ companyName: 'Acme', slug, dbName: `tenant_${slug}`, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    await db.switchToTenant(`tenant_${slug}`);
  });

  const conversation = async (overrides: Partial<IAgentConversation> = {}) => String((await getDb().createAgentConversation({
    tenantId, projectId: PROJECT, agentKey: 'bot', messages: [], createdBy: 'u1', ...overrides,
  } as Omit<IAgentConversation, '_id' | 'createdAt' | 'updatedAt'>))._id);

  const memory = async (fields: Partial<IMemoryItem>) => String((await getDb().createMemoryItem({
    tenantId, projectId: PROJECT, storeKey: 'mem-notes', content: 'fact', contentHash: `h-${Math.random()}`, scope: 'user',
    metadata: {}, tags: [], importance: 0.5, accessCount: 0, embeddingVersion: 'v1', vectorId: `vec-${Math.random()}`,
    status: 'active', source: 'agent', ...fields,
  } as Omit<IMemoryItem, '_id' | 'createdAt' | 'updatedAt'>))._id);

  it('selects conversation ids the provider finds again, skipping a running turn but not a missing status', async () => {
    const db = getDb();
    const plain = await conversation();
    const idle = await conversation({ runtimeStatus: 'idle' });
    const running = await conversation({ runtimeStatus: 'running' });
    await conversation({ projectId: 'p2' });

    const ids = await db.retentionSelectValues('agent_conversations', {
      timeField: 'updatedAt', before: new Date(Date.now() + DAY), projectField: 'projectId', projectIn: [PROJECT],
      where: [{ field: 'runtimeStatus', notIn: ['running'] }],
    }, '_id', 10);

    expect([...ids].sort()).toEqual([plain, idle].sort());
    expect(ids).not.toContain(running);
    for (const id of ids) expect(String((await db.findAgentConversationById(id))?._id)).toBe(id);
    expect(await db.retentionSelectValues('agent_conversations', { timeField: 'updatedAt', before: new Date(Date.now() - DAY) }, '_id', 10)).toEqual([]);
  });

  it('selects a memory item by its own expiry, never one without', async () => {
    const db = getDb();
    const expired = await memory({ expiresAt: new Date(Date.now() - DAY) });
    await memory({ expiresAt: new Date(Date.now() + DAY) });
    await memory({});

    const ids = await db.retentionSelectValues('memory_items', { timeField: 'expiresAt', before: new Date(), projectField: 'projectId' }, '_id', 10);
    expect(ids).toEqual([expired]);
    expect(String((await db.findMemoryItemById(ids[0]))?._id)).toBe(expired);
    expect(await db.retentionCount('memory_items', { timeField: 'expiresAt', before: new Date() })).toBe(1);
  });

  it('deletes the analysis results about one conversation, whatever their age', async () => {
    const db = getDb();
    const result = (sourceKind: string, sourceId: string) => db.upsertAnalysisResult({
      tenantId, projectId: PROJECT, definitionKey: 'csat', sourceKind, sourceId, runId: 'r1',
      decisions: {}, extractedFields: {}, needsReview: false, minConfidence: 1, analyzedAt: new Date(),
    } as never);
    await result('agent_session', 'conv-a');
    await result('agent_session', 'conv-b');
    await result('trace_session', 'conv-a');

    const deleted = await db.retentionDeleteBatch('analysis_results', {
      timeField: 'createdAt', before: END_OF_TIME,
      where: [{ field: 'sourceKind', in: ['agent_session'] }, { field: 'sourceId', in: ['conv-a'] }],
    }, 500);
    expect(deleted).toBe(1);
    const left = await db.listAnalysisResults({ projectId: PROJECT });
    expect(left.map((r) => `${r.sourceKind}:${r.sourceId}`).sort()).toEqual(['agent_session:conv-b', 'trace_session:conv-a']);
  });
});
