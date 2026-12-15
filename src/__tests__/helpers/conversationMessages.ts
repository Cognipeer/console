/**
 * Test helpers for the message store (`agent_conversation_messages`): a conversation's transcript is one row per
 * message, never a field of the conversation. Seeding writes the conversation, then its messages; reading returns the
 * conversation with its transcript, the shape the services work on.
 */
import type { DatabaseProvider, IAgentConversationMessage } from '@/lib/database';
import type { IAgentConversationWithMessages } from '@/lib/database/provider/types.domain';

type SeedDb = Pick<DatabaseProvider, 'createAgentConversation' | 'appendAgentConversationMessages' | 'findAgentConversationById'>;
type ReadDb = Pick<DatabaseProvider, 'findAgentConversationById' | 'listAgentConversationMessages'>;

export type SeedConversationInput = Parameters<DatabaseProvider['createAgentConversation']>[0] & {
  messages?: IAgentConversationMessage[];
};

/** Creates a conversation and writes `messages` (if any) to its transcript; returns it with the stored messages. */
export async function createConversationWithMessages(db: SeedDb, input: SeedConversationInput): Promise<IAgentConversationWithMessages> {
  const { messages = [], ...conversation } = input;
  const created = await db.createAgentConversation(conversation);
  const id = String(created._id);
  const stored = messages.length > 0 ? await db.appendAgentConversationMessages(id, messages) : [];
  const current = await db.findAgentConversationById(id);
  return { ...(current ?? created), messages: stored };
}

/** The conversation with its whole transcript; throws when there is none (a test reads what it wrote). */
export async function readConversation(db: ReadDb, conversationId: string): Promise<IAgentConversationWithMessages> {
  const conversation = await db.findAgentConversationById(conversationId);
  if (!conversation) throw new Error(`No conversation ${conversationId}`);
  return { ...conversation, messages: await db.listAgentConversationMessages(conversationId) };
}

/**
 * Every message a mocked database was asked to append (`appendAgentConversationMessages`), in call order: what the
 * runs under test wrote to the transcript. A turn appends only its own messages, never the history it read.
 */
export function appendedMessages(db: { appendAgentConversationMessages: { mock: { calls: unknown[][] } } }): IAgentConversationMessage[] {
  return db.appendAgentConversationMessages.mock.calls.flatMap((call) => (call[1] ?? []) as IAgentConversationMessage[]);
}

/** What the runs under test wrote through a mocked database: the messages appended and the last title set (if any). */
export function persistedTurn(db: {
  appendAgentConversationMessages: { mock: { calls: unknown[][] } };
  setAgentConversationTitleIf: { mock: { calls: unknown[][] } };
}): { messages: IAgentConversationMessage[]; title?: string } {
  const titled = db.setAgentConversationTitleIf.mock.calls.at(-1);
  return { messages: appendedMessages(db), ...(titled ? { title: titled[1] as string } : {}) };
}

/** The conversation with its whole transcript, or null. */
export async function readConversationOrNull(db: ReadDb, conversationId: string): Promise<IAgentConversationWithMessages | null> {
  const conversation = await db.findAgentConversationById(conversationId);
  return conversation ? { ...conversation, messages: await db.listAgentConversationMessages(conversationId) } : null;
}
