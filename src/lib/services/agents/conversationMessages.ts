/**
 * A conversation's transcript is one row per message in the message store (`agent_conversation_messages`), never part
 * of the conversation record. These helpers read a conversation together with its messages for the callers that need
 * every message (a turn builds its history from them, an export returns them).
 */
import type { DatabaseProvider } from '@/lib/database';
import type { IAgentConversation, IAgentConversationWithMessages } from '@/lib/database/provider/types.domain';

/** The conversation and its whole transcript, in order; null when there is no such conversation. */
export async function findConversationWithMessages(
    db: Pick<DatabaseProvider, 'findAgentConversationById' | 'listAgentConversationMessages'>,
    conversationId: string,
): Promise<IAgentConversationWithMessages | null> {
    const conversation = await db.findAgentConversationById(conversationId);
    return conversation ? withConversationMessages(db, conversation) : null;
}

/** `conversation` with its whole transcript read from the message store. */
export async function withConversationMessages(
    db: Pick<DatabaseProvider, 'listAgentConversationMessages'>,
    conversation: IAgentConversation,
): Promise<IAgentConversationWithMessages> {
    return { ...conversation, messages: await db.listAgentConversationMessages(String(conversation._id)) };
}
