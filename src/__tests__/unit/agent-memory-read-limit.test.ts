/**
 * Memory reads when every turn is kept (`lastTurnsToKeep` empty = `ALL_TURNS`): the SDK derives the number of facts it
 * reads from that window, so the window part is read as `MEMORY_READ_LIMIT`, and what the SDK adds on top (the facts a
 * summary just wrote) is still read back.
 */
import { describe, expect, it } from 'vitest';
import { ALL_TURNS, MEMORY_READ_LIMIT, memoryReadLimit } from '@/lib/services/agents/agentRuntimeConfig';

describe('memoryReadLimit', () => {
  it('keeps a limit an agent set itself', () => {
    expect(memoryReadLimit(undefined)).toBeUndefined();
    expect(memoryReadLimit(6)).toBe(6);
    expect(memoryReadLimit(10 + 12)).toBe(22);
  });

  it('reads MEMORY_READ_LIMIT facts for the whole window, half of it per source of a hybrid read', () => {
    expect(memoryReadLimit(ALL_TURNS)).toBe(MEMORY_READ_LIMIT);
    expect(memoryReadLimit(ALL_TURNS / 2)).toBe(Math.ceil(MEMORY_READ_LIMIT / 2));
  });

  it('reads back the facts a summary just wrote on top of the window (lastTurnsToKeep + stable facts)', () => {
    expect(memoryReadLimit(ALL_TURNS + 12)).toBe(MEMORY_READ_LIMIT + 12);
    expect(memoryReadLimit(ALL_TURNS / 2 + 3)).toBe(Math.ceil(MEMORY_READ_LIMIT / 2) + 3);
  });
});
