/**
 * Unit tests - the per-user memory scope belongs to a person: a caller that is not one has none.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getMemoryStore: vi.fn(),
  listMemoryItems: vi.fn(),
  addMemory: vi.fn(),
  updateMemoryItem: vi.fn(),
  searchMemories: vi.fn(),
}));

vi.mock('@/lib/services/memory/memoryService', () => mocks);

import { buildAgentMemoryOption } from '@/lib/services/agents/agentMemoryAdapter';

const base = { tenantDbName: 'd', tenantId: 't', projectId: 'p', agentKey: 'ag' };
const memory = { enabled: true, memoryStoreKey: 'store', scope: 'user' } as never;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getMemoryStore.mockResolvedValue({ status: 'active' });
  mocks.listMemoryItems.mockResolvedValue({ items: [] });
  mocks.searchMemories.mockResolvedValue({ memories: [] });
});

describe('user memory scope and non-person callers', () => {
  it.each(['a2a-public', 'system:scheduler', 'agent:helper'])('%s neither reads nor writes user memory', async (userId) => {
    const store = buildAgentMemoryOption(memory, { ...base, userId })!.store!;
    expect(await store.get('user')).toEqual([]);
    expect(await store.semanticSearch!('user', 'q')).toEqual([]);
    await store.upsert('user', [{ key: 'k', value: 'v', confidence: 1, tags: [], sourceTurn: 1 } as never]);
    await store.markObsolete('user', ['k']);
    expect(mocks.listMemoryItems).not.toHaveBeenCalled();
    expect(mocks.searchMemories).not.toHaveBeenCalled();
    expect(mocks.addMemory).not.toHaveBeenCalled();
  });

  it('keeps the other scopes for a non-person caller', async () => {
    const store = buildAgentMemoryOption(memory, { ...base, userId: 'a2a-public' })!.store!;
    await store.get('workspace');
    expect(mocks.listMemoryItems).toHaveBeenCalledTimes(1);
  });

  it('still gives a person their own user memory', async () => {
    const store = buildAgentMemoryOption(memory, { ...base, userId: 'user-1' })!.store!;
    await store.get('user');
    expect(mocks.listMemoryItems.mock.calls[0][4]).toMatchObject({ scope: 'user', scopeId: 'user-1' });
  });
});
