/**
 * The id of a message in an agent session: what a client names when it rates an answer, and what the message
 * store keeps on every row (`agent_conversation_messages.messageId`). Pure (a hash), so the store, the night
 * migration that moved the old embedded transcripts and every earlier reader agree on it without a lookup.
 */

import { createHash } from 'node:crypto';
import type { IAgentConversationMessage } from './types.domain';

/**
 * The stable id of the message at `index`. An explicit `id` on the message wins;
 * otherwise it is derived from where and when the message was written — the same
 * for every reader, and different for a message that replaces it after a
 * regenerate (new timestamp).
 */
export function messageIdOf(conversationId: string, index: number, message: Pick<IAgentConversationMessage, 'id' | 'timestamp'> | undefined): string {
  if (message?.id) return message.id;
  const ms = message?.timestamp ? new Date(message.timestamp as unknown as string | Date).getTime() : 0;
  const digest = createHash('sha256').update(`${conversationId}|${index}|${Number.isFinite(ms) ? ms : 0}`).digest('hex').slice(0, 20);
  return `msg_${digest}`;
}

/** What a summary counts of a message (`IAgentConversationMessageTally`): never its body or step payloads. */
export function messageTallyOf(message: IAgentConversationMessage): Record<string, unknown> {
  const tally: Record<string, unknown> = { role: message.role };
  if (message.usage !== undefined) tally.usage = message.usage;
  if (message.latencyMs !== undefined) tally.latencyMs = message.latencyMs;
  if (message.stopReason !== undefined) tally.stopReason = message.stopReason;
  if (message.outputError !== undefined) tally.outputError = message.outputError;
  if (Array.isArray(message.steps)) {
    tally.steps = message.steps.map((step) => ({
      status: step.status,
      ...(step.error !== undefined ? { error: step.error } : {}),
    }));
  }
  return tally;
}
