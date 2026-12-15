/**
 * Conversations and memory under the retention engine (R8), end to end on a real SQLite tenant:
 * - chat history is kept until the user deletes it unless the policy sets `conversations` days;
 * - an expired conversation goes the way a user's delete takes it: state, feedback, its session memory (vectors
 *   included) and the analysis results about it, never a conversation whose turn is running;
 * - a memory item past its store's TTL is deleted with its vector, whatever the policy says;
 * - a manual "older than" purge leaves chat history alone unless it names the class.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const hoisted = vi.hoisted(() => ({
  db: { current: null as unknown },
  deleteVectors: vi.fn(async () => undefined),
}));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: async () => hoisted.db.current,
    runWithTenantScope: async (_tenantDbName: string, fn: (db: unknown) => unknown) => fn(hoisted.db.current),
  };
});
vi.mock('@/lib/services/vector/vectorService', () => ({
  deleteVectors: hoisted.deleteVectors,
  upsertVectors: vi.fn(),
  queryVectorIndex: vi.fn(),
  createVectorIndex: vi.fn(),
}));

import type { IAgentConversation, IMemoryItem } from '@/lib/database';
import { SQLiteProvider } from '@/lib/database/sqlite.provider';
import { reloadConfig } from '@/lib/core/config';
import { planWork, runWork } from '@/lib/retention/engine';
import { emptyPolicy, parsePolicyInput } from '@/lib/retention/policy';

const DB_NAME = 'tenant_retention_conv';
const PROJECT = 'p1';
const DAY = 86_400_000;
const NOW = new Date();

let tmpDir: string;
let db: SQLiteProvider;
let tenantId: string;

const raw = () => (db as unknown as { getTenantDb(): { prepare(sql: string): { run(p: Record<string, unknown>): unknown } } }).getTenantDb();

async function conversation(daysAgo: number, overrides: Partial<IAgentConversation> = {}): Promise<string> {
  const created = await db.createAgentConversation({
    tenantId, projectId: PROJECT, agentKey: 'bot', messages: [], createdBy: 'u1', ...overrides,
  } as Omit<IAgentConversation, '_id' | 'createdAt' | 'updatedAt'>);
  const id = String(created._id);
  raw().prepare('UPDATE agent_conversations SET updatedAt = @at WHERE id = @id').run({ at: new Date(NOW.getTime() - daysAgo * DAY).toISOString(), id });
  return id;
}

async function memory(fields: Partial<IMemoryItem>): Promise<string> {
  const item = await db.createMemoryItem({
    tenantId, projectId: PROJECT, storeKey: 'mem-notes', content: 'fact', contentHash: `h-${Math.random()}`,
    scope: 'user', metadata: {}, tags: [], importance: 0.5, accessCount: 0, embeddingVersion: 'v1',
    vectorId: `vec-${Math.random()}`, status: 'active', source: 'agent', ...fields,
  } as Omit<IMemoryItem, '_id' | 'createdAt' | 'updatedAt'>);
  return String(item._id);
}

async function sweep(policyBody: unknown, mode: Parameters<typeof planWork>[1]['mode'] = { kind: 'policy' }, classes?: string[]) {
  const policy = policyBody === null ? emptyPolicy() : parsePolicyInput(policyBody);
  const items = planWork(policy, { mode, now: NOW, ...(classes ? { classes: classes as never } : {}) });
  return runWork(db as never, items, {
    dryRun: false, batchSize: 100, deadline: Date.now() + 60_000, tenant: { tenantDbName: DB_NAME, tenantId },
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  reloadConfig();
  tmpDir = mkdtempSync(path.join(tmpdir(), 'retention-conv-'));
  db = new SQLiteProvider(tmpDir, 'test_main');
  await db.connect();
  hoisted.db.current = db;
  const tenant = await db.createTenant({ companyName: 'Acme', slug: 'acme-conv', dbName: DB_NAME, licenseType: 'FREE', ownerId: 'owner-1' });
  tenantId = String(tenant._id);
  await db.switchToTenant(DB_NAME);
  await db.createMemoryStore({
    tenantId, projectId: PROJECT, key: 'mem-notes', name: 'Notes', vectorProviderKey: 'vp', vectorIndexKey: 'vi',
    embeddingModelKey: 'emb', config: {}, status: 'active', memoryCount: 0, createdBy: 'u1',
  } as never);
});

afterEach(async () => {
  await db.disconnect?.();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('conversations class', () => {
  it('keeps chat history until the user deletes it by default', async () => {
    const old = await conversation(800);
    await sweep(null);
    expect(await db.findAgentConversationById(old)).not.toBeNull();
  });

  it('deletes an expired conversation with its state, feedback, session memory and analysis results; never a running one', async () => {
    const old = await conversation(40);
    const recent = await conversation(5);
    const running = await conversation(40, { runtimeStatus: 'running' });
    await db.saveAgentConversationState({ conversationId: old, tenantId, projectId: PROJECT, agentKey: 'bot', snapshot: '{}', messageCount: 0, sizeBytes: 2 } as never);
    await db.upsertAgentMessageFeedback({ conversationId: old, tenantId, projectId: PROJECT, agentKey: 'bot', messageId: 'm1', messageIndex: 1, userId: 'u1', channel: 'api', rating: 'up', reasons: [] } as never);
    const sessionMemory = await memory({ scope: 'session', scopeId: old, vectorId: 'vec-session' });
    const userMemory = await memory({ scope: 'user', scopeId: 'u1' });
    const otherSession = await memory({ scope: 'session', scopeId: recent });
    await db.upsertAnalysisResult({
      tenantId, projectId: PROJECT, definitionKey: 'csat', sourceKind: 'agent_session', sourceId: old, runId: 'r1',
      decisions: {}, extractedFields: {}, needsReview: false, minConfidence: 1, analyzedAt: new Date(),
    } as never);
    await db.upsertAnalysisResult({
      tenantId, projectId: PROJECT, definitionKey: 'csat', sourceKind: 'agent_session', sourceId: recent, runId: 'r1',
      decisions: {}, extractedFields: {}, needsReview: false, minConfidence: 1, analyzedAt: new Date(),
    } as never);

    const result = await sweep({ classes: { conversations: 30 } });
    expect(result.items.find((i) => i.targetId === 'agent_conversations')).toMatchObject({ affected: 1 });

    expect(await db.findAgentConversationById(old)).toBeNull();
    expect(await db.findAgentConversationState(old)).toBeNull();
    expect(await db.findAgentMessageFeedback(old, 'm1', 'u1')).toBeNull();
    expect(await db.findMemoryItemById(sessionMemory)).toBeNull();
    expect(hoisted.deleteVectors).toHaveBeenCalledWith(DB_NAME, tenantId, PROJECT, expect.objectContaining({ ids: ['vec-session'] }));
    expect((await db.listAnalysisResults({ projectId: PROJECT, sourceKind: 'agent_session' })).map((r) => r.sourceId)).toEqual([recent]);

    // Not tied to the deleted conversation, not expired, or running: kept.
    expect(await db.findMemoryItemById(userMemory)).not.toBeNull();
    expect(await db.findMemoryItemById(otherSession)).not.toBeNull();
    expect(await db.findAgentConversationById(recent)).not.toBeNull();
    expect(await db.findAgentConversationById(running)).not.toBeNull();
  });

  it('a manual "older than" purge leaves chat history alone unless it names the class', async () => {
    const old = await conversation(40);
    await sweep(null, { kind: 'olderThan', days: 30 });
    expect(await db.findAgentConversationById(old)).not.toBeNull();
    await sweep(null, { kind: 'olderThan', days: 30 }, ['conversations']);
    expect(await db.findAgentConversationById(old)).toBeNull();
  });
});

describe('memory past its store\'s TTL', () => {
  it('is deleted with its vector, whatever the policy; a live or unexpiring item stays', async () => {
    const expired = await memory({ expiresAt: new Date(NOW.getTime() - DAY), vectorId: 'vec-expired' });
    const live = await memory({ expiresAt: new Date(NOW.getTime() + DAY) });
    const forever = await memory({});

    const result = await sweep(null);
    expect(result.items.find((i) => i.targetId === 'memory_items')).toMatchObject({ affected: 1 });
    expect(await db.findMemoryItemById(expired)).toBeNull();
    expect(hoisted.deleteVectors).toHaveBeenCalledWith(DB_NAME, tenantId, PROJECT, expect.objectContaining({ ids: ['vec-expired'] }));
    expect(await db.findMemoryItemById(live)).not.toBeNull();
    expect(await db.findMemoryItemById(forever)).not.toBeNull();
  });
});
