/**
 * Session rooms: who wrote a message in a shared session, and which room messages a turn answers. Split out of the
 * chat, playground and resume runs, which all need the same few helpers.
 */

import type { IAgentConversation, IAgentConversationMessage } from '@/lib/database';
import { roomInputRef, type RoomInputRef } from '@/enterprise/agent-rooms';

/**
 * Who wrote a user message in a shared session (`metadata.authorUserId`): kept for a room only, and only for a
 * person (a trigger or system turn has no author to show).
 */
export function roomAuthorMetadata(
    conversation: Pick<IAgentConversation, 'scopeKind'> | null | undefined,
    userId: string | null | undefined,
): { authorUserId: string } | undefined {
    if (!conversation?.scopeKind || !userId || userId.startsWith('system:')) return undefined;
    return { authorUserId: userId };
}

/** The id of one message a room turn took in (the module's own item: `_id` or `id`). */
export function roomInputId(item: unknown): string | undefined {
    const record = item as { _id?: unknown; id?: unknown } | null | undefined;
    const id = record?._id ?? record?.id;
    return id === undefined || id === null ? undefined : String(id);
}

/**
 * The room messages the turn that is now ending answers, named by id: the ones its first message was made from
 * (`roomInputIds`) and the ones taken in while it worked (`inputId`), read back from the stored messages after the
 * turn's own user message. A continuation after an approval has only the stored messages to know them by.
 */
export function roomInputRefsOfTurn(messages: IAgentConversationMessage[] | undefined): RoomInputRef[] {
    const ids: string[] = [];
    for (let i = (messages?.length ?? 0) - 1; i >= 0; i -= 1) {
        const message = messages![i];
        if (message.role !== 'user') continue;
        const meta = message.metadata as { injected?: unknown; inputId?: unknown; roomInputIds?: unknown } | undefined;
        if (meta?.injected === true) {
            if (typeof meta.inputId === 'string') ids.unshift(meta.inputId);
            continue;
        }
        if (Array.isArray(meta?.roomInputIds)) ids.unshift(...(meta.roomInputIds as unknown[]).filter((id): id is string => typeof id === 'string'));
        break;
    }
    return ids.map(roomInputRef);
}

/** Who wrote one message a room turn took in: the module's item `from` (channel kind, display name, console user). */
export type RoomInputSender = { kind: string; display?: string; userId?: string };

/** The sender of one message a room turn took in. */
export function roomInputFrom(item: unknown): RoomInputSender | undefined {
    const from = (item as { from?: unknown } | null | undefined)?.from as { kind?: unknown; display?: unknown; userId?: unknown } | null | undefined;
    if (!from || typeof from.kind !== 'string') return undefined;
    return {
        kind: from.kind,
        ...(typeof from.display === 'string' && from.display ? { display: from.display } : {}),
        ...(typeof from.userId === 'string' && from.userId ? { userId: from.userId } : {}),
    };
}

/**
 * Who wrote a room turn's own message, as the stored message and the log's `user.message` say it. A run that answers
 * what waited in the room's inbox runs as the room's owner, but the message is its sender's: with one message taken,
 * that sender (`from`, and `authorUserId` for a console user); with several, no single author but each sender in the
 * order the text names them (`roomSenders`), so the room can show each part under its name.
 * Any other turn: the person who sent it (`roomAuthorMetadata`).
 */
export function roomTurnAuthor(
    conversation: Pick<IAgentConversation, 'scopeKind'> | null | undefined,
    request: { userId?: string | null; roomInputs?: ReadonlyArray<unknown> },
): { authorUserId?: string; from?: RoomInputSender; roomSenders?: RoomInputSender[] } | undefined {
    const inputs = request.roomInputs ?? [];
    if (inputs.length === 0) return roomAuthorMetadata(conversation, request.userId);
    if (!conversation?.scopeKind) return undefined;
    const senders = inputs.map(roomInputFrom);
    if (!senders.every((from): from is RoomInputSender => from !== undefined)) return undefined;
    if (senders.length > 1) return { roomSenders: senders };
    const [from] = senders;
    return { ...(from.userId ? { authorUserId: from.userId } : {}), from };
}

/** Merges the metadata a user message carries; undefined when there is none, so the key is left off. */
export function mergeMessageMetadata(
    ...parts: Array<NonNullable<IAgentConversationMessage['metadata']> | undefined>
): IAgentConversationMessage['metadata'] | undefined {
    const present = parts.filter((part): part is NonNullable<typeof part> => part !== undefined);
    return present.length > 0 ? Object.assign({}, ...present) : undefined;
}
