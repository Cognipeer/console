/**
 * The message store migration's report says what kind of hold it ended in (`heldReason`), next to the text for a
 * person (`held`): the boot logs and the script's accounting decide by it. The room merge is faked here (its own
 * behaviour is tested in agent-rooms-merge-parity); a fake database stands in for the transcripts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  inline: [] as Array<{ conversationId: string; messages: unknown[] }>,
  /** What the faked room merge reports. */
  merge: { scopes: 0, rooms: 0, messages: 0, references: 0, skipped: 0 } as Record<string, unknown>,
  /** What placing a transcript answers. */
  placed: { written: 1, complete: true, spendRaised: false },
  cleared: 0,
  /** The options the room merge was called with. */
  mergeOptions: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/enterprise/agent-rooms', () => ({
  mergeScopedRooms: async (_db: unknown, options: Record<string, unknown>) => {
    h.mergeOptions.push(options);
    return h.merge;
  },
}));

const { migrateConversationStore } = await import('@/lib/services/agents/conversationStoreMigration');

const fakeDb = () => ({
  listInlineAgentConversationTranscripts: async ({ afterId }: { afterId?: string }) => (afterId ? [] : h.inline),
  placeAgentConversationTranscriptHead: async () => h.placed,
  clearAgentRoomRotationFields: async () => {
    h.cleared += 1;
    return { conversations: 1, agents: 0, versions: 0 };
  },
}) as unknown as Parameters<typeof migrateConversationStore>[0];

beforeEach(() => {
  h.inline = [];
  h.merge = { scopes: 0, rooms: 0, messages: 0, references: 0, skipped: 0 };
  h.placed = { written: 1, complete: true, spendRaised: false };
  h.cleared = 0;
  h.mergeOptions = [];
});

describe('migrateConversationStore: how long the room merge waits for a room in use', () => {
  it('passes the wait it is given (the boot asks for none)', async () => {
    await migrateConversationStore(fakeDb(), { apply: true, fenceWaitMs: 0 });
    expect(h.mergeOptions).toHaveLength(1);
    expect(h.mergeOptions[0]).toMatchObject({ apply: true, fenceWaitMs: 0 });
  });

  it('leaves it to the merge when it is given none (the script: the merge waits its 10 s)', async () => {
    await migrateConversationStore(fakeDb(), { apply: true });
    expect(h.mergeOptions).toHaveLength(1);
    expect('fenceWaitMs' in h.mergeOptions[0]).toBe(false);
  });
});

describe('migrateConversationStore: heldReason', () => {
  it('is absent when nothing is held, and the rotation fields go', async () => {
    h.merge = { scopes: 1, rooms: 1, messages: 2, references: 0, skipped: 0 };
    const report = await migrateConversationStore(fakeDb(), { apply: true });
    expect(report.held).toBeUndefined();
    expect(report.heldReason).toBeUndefined();
    expect(h.cleared).toBe(1);
  });

  it('is transactions_required when the database cannot merge rooms, and the rotation fields stay', async () => {
    h.merge = { scopes: 2, rooms: 0, messages: 0, references: 0, skipped: 2, skippedReason: 'no transactions', skippedCode: 'transactions_required' };
    const report = await migrateConversationStore(fakeDb(), { apply: true });
    expect(report.heldReason).toBe('transactions_required');
    expect(report.held).toBe('2 scope(s) not merged (no transactions): rotation fields kept');
    expect(h.cleared).toBe(0);
  });

  it('is scopes_busy when a room was in use', async () => {
    h.merge = { scopes: 2, rooms: 1, messages: 3, references: 0, skipped: 1, skippedCode: 'scopes_busy' };
    const report = await migrateConversationStore(fakeDb(), { apply: true });
    expect(report.heldReason).toBe('scopes_busy');
    expect(report.held).toBe('1 scope(s) not merged: rotation fields kept');
    expect(h.cleared).toBe(0);
  });

  it('is scopes_busy for a skip that names no code (a merge that does not say)', async () => {
    h.merge = { scopes: 1, rooms: 0, messages: 0, references: 0, skipped: 1 };
    expect((await migrateConversationStore(fakeDb(), { apply: true })).heldReason).toBe('scopes_busy');
  });

  it('is transcript_conflicts when a transcript was left inline, and the rooms are not merged', async () => {
    h.inline = [{ conversationId: 'c1', messages: [{ role: 'user', content: 'hi' }] }];
    h.placed = { written: 0, complete: false, spendRaised: false };
    h.merge = { scopes: 5, rooms: 5, messages: 5, references: 0, skipped: 0 };
    const report = await migrateConversationStore(fakeDb(), { apply: true });
    expect(report.heldReason).toBe('transcript_conflicts');
    expect(report.transcripts.conflicts).toBe(1);
    expect(report.rooms.scopes).toBe(0);
    expect(h.cleared).toBe(0);
  });

  it('is absent in a dry run, which holds nothing', async () => {
    h.merge = { scopes: 2, rooms: 3, messages: 4, references: 0, skipped: 0 };
    const report = await migrateConversationStore(fakeDb(), { apply: false });
    expect(report.heldReason).toBeUndefined();
    expect(report.rooms).toMatchObject({ scopes: 2, rooms: 3 });
    expect(h.cleared).toBe(0);
  });
});
