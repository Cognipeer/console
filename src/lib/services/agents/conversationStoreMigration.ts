/**
 * The message store migration (scripts/migrate-conversation-messages.ts): one run per tenant, after the release that
 * keeps a conversation's messages in the message store (`agent_conversation_messages`).
 *
 * 1. Every transcript still kept inline on its conversation (`messages`) moves to the message store, into the places it
 *    had (`seq` 0..n-1), each message under the id it had (`messageIdOf` of its place in the old transcript), so ratings
 *    and links keep finding it. A message a turn wrote since the release is already after those places (an append
 *    counts the inline messages as taken), so live traffic and the migration never write the same place. The inline
 *    copy goes only once every place holds the message meant for it, in the same write that raises the session's spend
 *    to what the transcript's answers cost when the stored total is below it (a session that last ran before the total
 *    was kept counted it from its transcript). Until then a turn's spend counts that cost as its floor, so a turn that
 *    settles before or after the migration's write is counted once.
 * 2. Rooms that rotated (Enterprise: one conversation per period) are merged into the latest room of their scope, which
 *    stays open (`mergeScopedRooms`, the agent-rooms seam).
 * 3. The rotation fields go: `rotatedFrom`, `closedAt` and `metadata.roomCarry` of conversations, `config.session.rotate`
 *    of agents and their versions.
 *
 * Steps 2 and 3 wait while step 1 left a transcript where it was (its places hold other messages), and step 3 waits
 * while step 2 left a scope's rooms for a later run (an append still writing, a MongoDB server without transactions):
 * `held` says why. Without `apply` nothing is written: the report says what would change. Running it again is safe and
 * finishes what a run that stopped left: a place that holds its message is not written twice, a merged room is gone,
 * and the fields are gone.
 */
import { mergeScopedRooms, type RoomMergeReport } from '@/enterprise/agent-rooms';
import type { DatabaseProvider, IAgentConversationMessage } from '@/lib/database';
import { inlineTranscriptCost } from '@/lib/database/provider/messageRows';
import { messageIdOf } from './messageIds';

export interface ConversationStoreMigrationReport {
  transcripts: {
    /** Conversations whose inline transcript was (or would be) moved. */
    conversations: number;
    /** Messages moved. */
    messages: number;
    /** Conversations whose messages were in the store already (a run that stopped): only the inline copy was dropped. */
    alreadyMoved: number;
    /** Sessions whose spend was raised to what their answers cost. */
    spendRaised: number;
    /**
     * Conversations whose transcript places hold other messages (or that were being written to): their inline
     * transcript stays where it is.
     */
    conflicts: number;
  };
  rooms: RoomMergeReport;
  rotation: { conversations: number; agents: number; versions: number };
  /** Why steps 2 or 3 did not run (they run on the next run), when they did not. For a person. */
  held?: string;
  /** What kind of hold `held` is, for a caller that decides by it (set whenever `held` is). */
  heldReason?: ConversationStoreHeldReason;
}

/**
 * `transactions_required`: the database cannot merge rooms (a MongoDB server without transactions); the messages are
 * migrated and the rooms stay separate conversations until it can. `scopes_busy`: a room runs a turn or has input
 * waiting; a later run merges it. `transcript_conflicts`: a transcript was left inline; a later run moves it.
 */
export type ConversationStoreHeldReason = 'transactions_required' | 'scopes_busy' | 'transcript_conflicts';

type MigrationDb = Pick<DatabaseProvider,
  | 'listInlineAgentConversationTranscripts'
  | 'placeAgentConversationTranscriptHead'
  | 'clearAgentRoomRotationFields'
>;

const PAGE = 100;

/**
 * The `code` of the message store's errors (provider/messageRows) that leave a transcript inline for a later run: a
 * room an earlier run's merge fenced, a conversation another writer held for longer than a write waits.
 */
const LATER = new Set(['conversation_merging', 'message_store_busy']);

/**
 * Moves one inline transcript into the message store (see the module comment, step 1). False when its places hold
 * other messages: nothing is dropped.
 */
async function moveTranscript(
  db: MigrationDb,
  conversationId: string,
  messages: IAgentConversationMessage[],
  report: ConversationStoreMigrationReport['transcripts'],
): Promise<boolean> {
  const withIds = messages.map((message, index) => ({ ...message, id: messageIdOf(conversationId, index, message) }));
  let placed: { written: number; complete: boolean; spendRaised: boolean };
  try {
    // One message-store write places the transcript, checks every place and drops the inline copy, with the spend
    // floor the transcript's answers set (a turn settled since counted it already, `addAgentConversationSpend`), so no
    // edit comes in between and either order counts each answer once.
    placed = await db.placeAgentConversationTranscriptHead(conversationId, withIds, {
      dropInline: { spentAtLeastUsd: inlineTranscriptCost(messages) },
    });
  } catch (error) {
    if (!LATER.has(String((error as { code?: unknown } | null)?.code))) throw error;
    placed = { written: 0, complete: false, spendRaised: false };
  }
  // Every place must hold its message before the inline copy goes: a first message in place says nothing of the rest.
  if (!placed.complete) {
    report.conflicts += 1;
    return false;
  }
  if (placed.written === 0) report.alreadyMoved += 1;
  report.messages += placed.written;
  report.conversations += 1;
  if (placed.spendRaised) report.spendRaised += 1;
  return true;
}

/** One tenant's migration (the database is switched to it). */
export async function migrateConversationStore(
  db: MigrationDb & Parameters<typeof mergeScopedRooms>[0],
  options: {
    apply: boolean;
    onProgress?: (line: string) => void;
    /** How long the room merge waits for a room in use before it leaves the scope for a later run (absent: the merge's 10 s). */
    fenceWaitMs?: number;
  },
): Promise<ConversationStoreMigrationReport> {
  const report: ConversationStoreMigrationReport = {
    transcripts: { conversations: 0, messages: 0, alreadyMoved: 0, spendRaised: 0, conflicts: 0 },
    rooms: { scopes: 0, rooms: 0, messages: 0, references: 0, skipped: 0 },
    rotation: { conversations: 0, agents: 0, versions: 0 },
  };

  let afterId: string | undefined;
  for (;;) {
    const page = await db.listInlineAgentConversationTranscripts({ afterId, limit: PAGE });
    for (const { conversationId, messages } of page) {
      afterId = conversationId;
      if (messages.length === 0) continue;
      if (!options.apply) {
        report.transcripts.conversations += 1;
        report.transcripts.messages += messages.length;
        continue;
      }
      if (!(await moveTranscript(db, conversationId, messages, report.transcripts))) {
        options.onProgress?.(`transcript of conversation ${conversationId} left inline: its places in the message store hold other messages, or it is being written to`);
      }
    }
    if (page.length > 0) options.onProgress?.(`transcripts: ${report.transcripts.conversations} conversation(s), ${report.transcripts.messages} message(s)`);
    if (page.length < PAGE) break;
  }

  // A transcript left inline may belong to a room: the merge would move it without its earlier messages.
  if (report.transcripts.conflicts > 0) {
    report.held = `${report.transcripts.conflicts} transcript(s) left inline: rooms not merged, rotation fields kept`;
    report.heldReason = 'transcript_conflicts';
    return report;
  }
  // The rooms' messages are all in the store now: the merge moves them as stored.
  report.rooms = await mergeScopedRooms(db, {
    apply: options.apply,
    onProgress: options.onProgress,
    ...(options.fenceWaitMs !== undefined ? { fenceWaitMs: options.fenceWaitMs } : {}),
  });
  if (!options.apply) return report;
  // The rotation fields order a scope's rooms for the merge: they stay until every scope is merged.
  if (report.rooms.skipped > 0) {
    report.held = `${report.rooms.skipped} scope(s) not merged${report.rooms.skippedReason ? ` (${report.rooms.skippedReason})` : ''}: rotation fields kept`;
    report.heldReason = report.rooms.skippedCode === 'transactions_required' ? 'transactions_required' : 'scopes_busy';
    return report;
  }
  report.rotation = await db.clearAgentRoomRotationFields();
  return report;
}
