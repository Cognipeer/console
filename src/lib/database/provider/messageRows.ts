/**
 * The row of the message store (`agent_conversation_messages`) as the SQL providers (SQLite, Postgres) write and
 * read it: place, stable id, role, text and time in columns, every other field of the message in `data` (JSON), and
 * what a summary counts in `tally` (JSON), so a list never parses a message body to count it.
 */
import type { IAgentConversationMessage, IAgentConversationStoredMessage } from './types.domain';
import { messageIdOf, messageTallyOf } from './messageIds';

export const MESSAGE_COLUMNS = 'id, tenantId, projectId, conversationId, seq, messageId, role, content, timestamp, tally, data, createdAt';
export const MESSAGE_VALUES = '@id, @tenantId, @projectId, @conversationId, @seq, @messageId, @role, @content, @timestamp, @tally, @data, @createdAt';

/** A message's time as an ISO string (a message read back from JSON carries a string); `fallback` when it has none. */
export function messageIso(value: unknown, fallback: string): string {
  const date = value instanceof Date ? value : typeof value === 'string' || typeof value === 'number' ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString() : fallback;
}

/** `message` as stored at `seq`: its place, its id (its own, else derived) and a Date timestamp. */
export function storedMessage(conversationId: string, seq: number, message: IAgentConversationMessage, now: string): IAgentConversationStoredMessage {
  const { seq: _seq, ...body } = message as IAgentConversationMessage & { seq?: unknown };
  void _seq;
  return { ...body, id: messageIdOf(conversationId, seq, message), seq, timestamp: new Date(messageIso(message.timestamp, now)) };
}

/** The column values of a stored message (all but the row `id`). */
export function messageRow(
  conversationId: string,
  tenantId: unknown,
  projectId: unknown,
  message: IAgentConversationStoredMessage,
  createdAt: string,
  toJson: (value: unknown) => string,
): Record<string, unknown> {
  const { id, seq, role, content, timestamp, ...rest } = message;
  return {
    tenantId,
    projectId: projectId ?? null,
    conversationId,
    seq,
    messageId: id,
    role,
    // Text in its column (searched there); content that is not text stays whole in `data`.
    content: typeof content === 'string' ? content : '',
    timestamp: new Date(timestamp).toISOString(),
    tally: toJson(messageTallyOf(message)),
    data: toJson(typeof content === 'string' ? rest : { ...rest, content }),
    createdAt,
  };
}

/**
 * `prependAgentConversationMessages` on a MongoDB server without transactions (a standalone mongod): nothing was
 * written. Matched by `code`.
 */
export class MessageStoreTransactionsRequiredError extends Error {
  readonly code = 'message_store_transactions_required';
  constructor() {
    super('Moving messages to the start of a transcript needs MongoDB transactions (a replica set or mongos); nothing was written.');
    this.name = 'MessageStoreTransactionsRequiredError';
  }
}

/**
 * `prependAgentConversationMessages` while an append to the conversation is between taking its places and writing
 * its rows (or one left a gap): nothing was written. Matched by `code`.
 */
export class MessageStoreBusyError extends Error {
  readonly code = 'message_store_busy';
  constructor(conversationId: string) {
    super(`Conversation ${conversationId} is being written to (its rows do not match its message count yet); nothing was moved.`);
    this.name = 'MessageStoreBusyError';
  }
}

/**
 * `prependAgentConversationMessages` when the conversation holds the first or the last of the messages already:
 * another run moved them (two runs of the room merge at once). Nothing was written. Matched by `code`.
 */
export class MessageStoreAlreadyPresentError extends Error {
  readonly code = 'message_store_already_present';
  constructor(conversationId: string) {
    super(`Conversation ${conversationId} holds the messages to move already (another run moved them); nothing was written.`);
    this.name = 'MessageStoreAlreadyPresentError';
  }
}

/**
 * The ids a prepend looks for before it writes: those of the first and the last message, when they have one. A prepend
 * writes all of its messages or none, so a run that moved them left both.
 */
export function prependedMessageIds(messages: Array<{ id?: unknown }>): string[] {
  const ends = [messages[0]?.id, messages[messages.length - 1]?.id];
  return [...new Set(ends.filter((id): id is string => typeof id === 'string' && id.length > 0))];
}

/**
 * A message-store write to a conversation that the room merge has fenced (`fenceAgentConversationForMerge`): its
 * messages are being moved into another room, which takes the writes from now on. Nothing was written. Matched by
 * `code`.
 */
export class ConversationMergingError extends Error {
  readonly code = 'conversation_merging';
  constructor(conversationId: string) {
    super(`Conversation ${conversationId} is being merged into another room; nothing was written.`);
    this.name = 'ConversationMergingError';
  }
}

/**
 * What the answers of an inline transcript (kept on the conversation before the message store) cost: the sum of the
 * positive `usage.costUsd` of its assistant messages. The floor a session's spend is raised to until the migration
 * has dropped the inline copy (`addAgentConversationSpend`, `placeAgentConversationTranscriptHead`); the MongoDB
 * provider computes the same sum on the server.
 */
export function inlineTranscriptCost(messages: unknown): number {
  if (!Array.isArray(messages)) return 0;
  let sum = 0;
  for (const message of messages as Array<{ role?: unknown; usage?: { costUsd?: unknown } }>) {
    const cost = message?.usage?.costUsd;
    if (message?.role === 'assistant' && typeof cost === 'number' && Number.isFinite(cost) && cost > 0) sum += cost;
  }
  return sum;
}

/** Whether every place of `expected` (its index) holds the message meant for it, from the rows read back there. */
export function transcriptHeadComplete(expected: Array<{ id: string }>, rows: Array<Record<string, unknown>>): boolean {
  const atPlace = new Map(rows.map((row) => [Number(row.seq), String(row.messageId)]));
  return expected.every((message, seq) => atPlace.get(seq) === message.id);
}

/** Whether one of the rows read at the places of `expected` holds another message than the one meant for its place. */
export function transcriptHeadTaken(expected: Array<{ id: string }>, rows: Array<Record<string, unknown>>): boolean {
  return rows.some((row) => expected[Number(row.seq)]?.id !== String(row.messageId));
}

/** A stored message from its row (`data` already parsed). */
export function messageFromRow(row: Record<string, unknown>, data: Record<string, unknown>): IAgentConversationStoredMessage {
  return {
    content: row.content === null || row.content === undefined ? '' : String(row.content),
    ...data,
    id: String(row.messageId),
    seq: Number(row.seq),
    role: String(row.role),
    timestamp: new Date(row.timestamp as string),
  } as IAgentConversationStoredMessage;
}
