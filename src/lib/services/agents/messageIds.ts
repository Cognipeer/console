/**
 * The id of a message in an agent session: what a client names when it rates an answer.
 * Pure (a hash), so the response of a turn and the feedback route agree on it without a lookup. Lives with the
 * message store (`database/provider/messageIds.ts`), which writes it on every stored message.
 */

export { messageIdOf } from '@/lib/database/provider/messageIds';
