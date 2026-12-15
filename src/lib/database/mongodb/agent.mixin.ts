/**
 * MongoDB Provider – Agent operations mixin
 *
 * Includes agent CRUD and conversation management.
 */

import { randomUUID } from 'node:crypto';
import { ObjectId, type ClientSession, type Document } from 'mongodb';
import type {
  IAgent,
  AgentStatus,
  AgentSessionRuntimeStatus,
  IAgentConversation,
  IAgentConversationActivityRow,
  IAgentConversationListItem,
  IAgentConversationSearchHit,
  IAgentConversationMessageHit,
  IAgentConversationState,
  IAgentConversationMessage,
  IAgentConversationMessageTally,
  IAgentConversationStoredMessage,
  IAgentConversationWithMessages,
  IAgentPendingAction,
  IAgentMessageFeedback,
  AgentMessageFeedbackFilter,
  AgentMessageFeedbackTotals,
  AgentFeedbackReason,
  IAgentSessionEvent,
  IAgentVersion,
  NewAgentSessionEvent,
} from '../provider.interface';
import { AgentSessionEventSeqConflictError } from '../provider/errors';
import { boundMessageSearch, escapeRegex, findConversationSearchMatch, normalizeConversationSearch } from '../provider/conversationSearch';
import { messageIdOf } from '../provider/messageIds';
import {
  ConversationMergingError, MessageStoreAlreadyPresentError, MessageStoreBusyError, MessageStoreTransactionsRequiredError, prependedMessageIds,
  transcriptHeadComplete, transcriptHeadTaken,
} from '../provider/messageRows';
import type { Constructor } from './types';
import { MongoDBProviderBase, COLLECTIONS } from './base';
// An agent / conversation id from a caller goes through idMatch: a malformed one finds nothing (404), as on SQLite.
import { idMatch } from './docIds';
import { ensureTenantCollectionIndexes } from './indexManifest';
import { definedFields } from './definedFields';
import { isDuplicateKeyError } from './errors';

/**
 * The message-store writer hold on a conversation (`messageWriter`): how long it lasts when its writer never lets go
 * (a process that died holding it), how long another writer waits for it, and how often it looks.
 */
const WRITER_LEASE_MS = 5 * 60_000;
const WRITER_WAIT_MS = 5_000;
const WRITER_POLL_MS = 20;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const timeOf = (value: unknown) => (value instanceof Date ? value.getTime() : value ? new Date(value as string).getTime() || 0 : 0);

/** A conversation's spend total as a number (a missing or odd one counts as 0), in a pipeline update. */
const SPENT_USD = { $convert: { input: '$spentUsd', to: 'double', onError: 0, onNull: 0 } };

/** `inlineTranscriptCost` on the server: what the answers of the conversation's inline transcript cost. */
const INLINE_TRANSCRIPT_COST = {
  $reduce: {
    input: { $cond: [{ $isArray: '$messages' }, '$messages', []] },
    initialValue: 0,
    in: {
      $add: ['$$value', {
        $cond: [
          { $and: [{ $eq: ['$$this.role', 'assistant'] }, { $isNumber: '$$this.usage.costUsd' }, { $gt: ['$$this.usage.costUsd', 0] }] },
          '$$this.usage.costUsd',
          0,
        ],
      }],
    },
  },
};

/** No message-store writer holds the conversation, or the one that did died (its lease ran out). */
const writerFree = (now: Date) => ({ $or: [{ messageWriter: null }, { 'messageWriter.until': { $lt: now } }] });

/** How many messages the conversation's inline transcript holds (0 without one), in a pipeline or a projection. */
const INLINE_LENGTH = { $cond: [{ $isArray: '$messages' }, { $size: '$messages' }, 0] };

const whole = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0);

/**
 * Where a conversation's transcript ends (see "Agent conversation messages" below): its `messageCount`, or the places
 * of its inline transcript when that is longer. `inline` is INLINE_LENGTH, read with the conversation.
 */
function transcriptEnd(doc: Record<string, unknown>): number {
  return Math.max(whole(doc.messageCount), whole(doc.inline));
}

/** A writer's hold on a conversation's message rows, as `underMessageWriter` hands it to the write. */
interface MessageWriterHold {
  readonly token: string;
  /**
   * The write's commit: applies `change` (an update document or a pipeline) and lets go of the hold in one write.
   * MessageStoreBusyError when the hold was taken over: nothing is applied. Inside a transaction (`session`), the
   * write calls `committed()` once the transaction has committed.
   */
  commit(change?: Record<string, unknown> | Array<Record<string, unknown>>, session?: ClientSession): Promise<void>;
  committed(): void;
}

/**
 * How many rows an unordered insert refused because their place was taken (a duplicate key), when that is all it
 * refused; null for any other failure.
 */
function refusedDuplicates(error: unknown): number | null {
  const writeErrors = (error as { writeErrors?: unknown } | null)?.writeErrors;
  const list = Array.isArray(writeErrors) ? writeErrors : writeErrors ? [writeErrors] : [];
  if (list.length === 0) return isDuplicateKeyError(error) ? 1 : null;
  return list.every((entry) => isDuplicateKeyError(entry)) ? list.length : null;
}

/** A message's time as a Date (a message read back from JSON carries a string); `fallback` when it has none. */
function messageDate(value: unknown, fallback: Date): Date {
  const date = value instanceof Date ? value : typeof value === 'string' || typeof value === 'number' ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date : fallback;
}

/** `message` as stored at `seq`: its place, its id (its own, else derived) and a Date timestamp. */
function storedMessage(conversationId: string, seq: number, message: IAgentConversationMessage, now: Date): IAgentConversationStoredMessage {
  const { seq: _seq, ...body } = message as IAgentConversationMessage & { seq?: unknown };
  void _seq;
  return { ...body, id: messageIdOf(conversationId, seq, message), seq, timestamp: messageDate(message.timestamp, now) };
}

/** The row of a stored message: the message's fields, its id as `messageId`, and where it belongs. */
function messageDoc(conversationId: string, tenantId: unknown, projectId: unknown, message: IAgentConversationStoredMessage, createdAt: Date): Record<string, unknown> {
  const { id, ...body } = message;
  return definedFields({ ...body, tenantId, projectId, conversationId, messageId: id, createdAt });
}

function messageFromDoc(doc: Record<string, unknown>): IAgentConversationStoredMessage {
  const {
    _id: _row, tenantId: _tenant, projectId: _project, conversationId: _conversation, createdAt: _created, rev: _rev, messageId, ...body
  } = doc;
  void _row; void _tenant; void _project; void _conversation; void _created; void _rev;
  return { ...body, id: String(messageId) } as unknown as IAgentConversationStoredMessage;
}

/**
 * A conversation as the rest of the app sees it: without the internal turn-owner marker, and without what a record
 * written before the message store may still hold until the migration has run (an inline `messages` transcript, a
 * rotated room's `rotatedFrom` / `closedAt`).
 */
function withoutTurnOwner<T extends object>(conversation: T): Omit<T, 'runtimeTurnId'> {
  const {
    runtimeTurnId: _owner, messages: _inline, rotatedFrom: _from, closedAt: _closed, messageWriter: _writer, mergingInto: _merging, ...rest
  } = conversation as T & {
    runtimeTurnId?: unknown; messages?: unknown; rotatedFrom?: unknown; closedAt?: unknown; messageWriter?: unknown; mergingInto?: unknown;
  };
  void _owner; void _inline; void _from; void _closed; void _writer; void _merging;
  return rest as Omit<T, 'runtimeTurnId'>;
}

/**
 * What a conversation read leaves on the server: the turn-owner marker, the message-store writer hold, the merge
 * barrier and the fields `withoutTurnOwner` drops.
 */
const CONVERSATION_PROJECTION = { runtimeTurnId: 0, messages: 0, rotatedFrom: 0, closedAt: 0, messageWriter: 0, mergingInto: 0 } as const;

/** The records that still carry a room rotation field, per collection (`clearAgentRoomRotationFields`). */
const ROTATION_FIELD_FILTERS: Record<'conversations' | 'agents' | 'versions', Document> = {
  conversations: { $or: [{ rotatedFrom: { $exists: true } }, { closedAt: { $exists: true } }, { 'metadata.roomCarry': { $exists: true } }] },
  agents: { 'config.session.rotate': { $exists: true } },
  versions: { 'snapshot.config.session.rotate': { $exists: true } },
};

export function AgentMixin<TBase extends Constructor<MongoDBProviderBase>>(Base: TBase) {
  return class AgentOps extends Base {
    // ── Agent CRUD ───────────────────────────────────────────────

    async createAgent(
      agent: Omit<IAgent, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<IAgent> {
      const db = this.getTenantDb();
      const now = new Date();
      // `owner: undefined` would be stored as null; an ordinary agent simply has no `owner` field.
      const { owner, ...rest } = agent;
      const doc = { ...rest, ...(owner ? { owner } : {}), createdAt: now, updatedAt: now };
      const result = await db
        .collection(COLLECTIONS.agents)
        .insertOne(doc);
      return { ...doc, _id: result.insertedId.toString() };
    }

    async updateAgent(
      id: string,
      data: Partial<Omit<IAgent, 'tenantId' | 'key' | 'createdBy'>>,
    ): Promise<IAgent | null> {
      const db = this.getTenantDb();
      const updateData: Record<string, unknown> = { ...definedFields(data), updatedAt: new Date() };
      const result = await db
        .collection<IAgent>(COLLECTIONS.agents)
        .findOneAndUpdate(
          { _id: idMatch(id) },
          { $set: updateData },
          { returnDocument: 'after' },
        );
      if (!result) return null;
      return { ...result, _id: result._id?.toString() } as IAgent;
    }

    async updateAgentIfRevision(
      id: string,
      expectedRevision: string | null,
      data: Partial<Omit<IAgent, 'tenantId' | 'key' | 'createdBy'>>,
    ): Promise<boolean> {
      const db = this.getTenantDb();
      // One conditional update. `null` matches an agent without a revision (no field, or no metadata at all).
      const filter: Record<string, unknown> = { _id: idMatch(id), 'metadata.revision': expectedRevision };
      const result = await db
        .collection(COLLECTIONS.agents)
        .updateOne(filter, { $set: { ...definedFields(data), updatedAt: new Date() } });
      return result.matchedCount === 1;
    }

    async deleteAgent(id: string): Promise<boolean> {
      const db = this.getTenantDb();
      const result = await db
        .collection(COLLECTIONS.agents)
        .deleteOne({ _id: idMatch(id) });
      return result.deletedCount === 1;
    }

    async findAgentById(id: string): Promise<IAgent | null> {
      const db = this.getTenantDb();
      const doc = await db
        .collection(COLLECTIONS.agents)
        .findOne({ _id: idMatch(id) });
      if (!doc) return null;
      return { ...doc, _id: doc._id?.toString() } as unknown as IAgent;
    }

    async findAgentByKey(key: string, projectId?: string): Promise<IAgent | null> {
      const db = this.getTenantDb();
      const filter: Record<string, unknown> = { key };
      if (projectId !== undefined) filter.projectId = projectId;
      const doc = await db
        .collection(COLLECTIONS.agents)
        .findOne(filter);
      if (!doc) return null;
      return { ...doc, _id: doc._id?.toString() } as unknown as IAgent;
    }

    async listAgents(filters?: {
      projectId?: string;
      status?: AgentStatus;
      search?: string;
      owned?: 'include' | 'only';
      ownerFlowId?: string;
      ownerUserId?: string;
    }): Promise<IAgent[]> {
      const db = this.getTenantDb();
      const filter: Record<string, unknown> = {};
      // Hidden agents owned by a flow node or a person are not part of the agents users manage unless asked for.
      if (filters?.ownerFlowId !== undefined) filter['owner.flowId'] = filters.ownerFlowId;
      else if (filters?.ownerUserId !== undefined) {
        filter['owner.kind'] = 'person';
        filter['owner.userId'] = filters.ownerUserId;
      } else if (filters?.owned === 'only') filter.owner = { $ne: null };
      else if (filters?.owned !== 'include') filter.owner = null;
      if (filters?.projectId !== undefined) filter.projectId = filters.projectId;
      if (filters?.status) filter.status = filters.status;
      if (filters?.search) {
        const escaped = this.escapeRegex(filters.search);
        filter.$or = [
          { name: { $regex: escaped, $options: 'i' } },
          { key: { $regex: escaped, $options: 'i' } },
          { description: { $regex: escaped, $options: 'i' } },
        ];
      }
      const docs = await db
        .collection(COLLECTIONS.agents)
        .find(filter)
        .sort({ createdAt: -1 })
        .toArray();
      return docs.map((d) => ({ ...d, _id: d._id?.toString() })) as unknown as IAgent[];
    }

    async countAgents(projectId?: string, options?: { owned?: 'include' }): Promise<number> {
      const db = this.getTenantDb();
      const filter: Record<string, unknown> = {};
      if (projectId !== undefined) filter.projectId = projectId;
      if (options?.owned !== 'include') filter.owner = null;
      return db.collection(COLLECTIONS.agents).countDocuments(filter);
    }

    async listOwnedAgentKeys(projectId?: string): Promise<string[]> {
      const db = this.getTenantDb();
      // Every owned agent (a flow node's or a person's), as the SQL providers' `ownerFlowId IS NOT NULL`.
      const filter: Record<string, unknown> = { owner: { $ne: null } };
      if (projectId !== undefined) filter.projectId = projectId;
      const docs = await db.collection(COLLECTIONS.agents).find(filter, { projection: { key: 1 } }).toArray();
      return docs.map((doc) => String(doc.key));
    }

    // ── Agent Version operations ───────────────────────────────

    async createAgentVersion(
      version: Omit<IAgentVersion, '_id' | 'createdAt'>,
    ): Promise<IAgentVersion> {
      const db = this.getTenantDb();
      const now = new Date();
      const doc = { ...version, createdAt: now };
      const result = await db
        .collection(COLLECTIONS.agentVersions)
        .insertOne(doc);
      return { ...doc, _id: result.insertedId.toString() };
    }

    async findAgentVersion(
      agentId: string,
      version: number,
    ): Promise<IAgentVersion | null> {
      const db = this.getTenantDb();
      const doc = await db
        .collection(COLLECTIONS.agentVersions)
        .findOne({ agentId, version });
      if (!doc) return null;
      return { ...doc, _id: doc._id?.toString() } as unknown as IAgentVersion;
    }

    async findLatestAgentVersion(
      agentId: string,
    ): Promise<IAgentVersion | null> {
      const db = this.getTenantDb();
      const docs = await db
        .collection(COLLECTIONS.agentVersions)
        .find({ agentId })
        .sort({ version: -1 })
        .limit(1)
        .toArray();
      if (docs.length === 0) return null;
      const doc = docs[0];
      return { ...doc, _id: doc._id?.toString() } as unknown as IAgentVersion;
    }

    async listAgentVersions(
      agentId: string,
      options?: { limit?: number; skip?: number },
    ): Promise<{ versions: IAgentVersion[]; total: number }> {
      const db = this.getTenantDb();
      const filter = { agentId };
      const total = await db
        .collection(COLLECTIONS.agentVersions)
        .countDocuments(filter);
      let cursor = db
        .collection(COLLECTIONS.agentVersions)
        .find(filter)
        .sort({ version: -1 });
      if (options?.skip) cursor = cursor.skip(options.skip);
      if (options?.limit) cursor = cursor.limit(options.limit);
      const docs = await cursor.toArray();
      const versions = docs.map((d) => ({
        ...d,
        _id: d._id?.toString(),
      })) as unknown as IAgentVersion[];
      return { versions, total };
    }

    // ── Agent Conversation operations ────────────────────────────

    async createAgentConversation(
      conversation: Omit<IAgentConversation, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<IAgentConversation> {
      const db = this.getTenantDb();
      await ensureTenantCollectionIndexes(db, COLLECTIONS.agentConversations);
      const now = new Date();
      // The transcript starts empty: messages are appended to the message store, which keeps the count.
      const { messageCount: _count, lastMessageAt: _last, ...fields } = conversation;
      void _count; void _last;
      const doc = { ...fields, messageCount: 0, createdAt: now, updatedAt: now };
      const result = await db
        .collection(COLLECTIONS.agentConversations)
        .insertOne(doc);
      return { ...doc, _id: result.insertedId.toString() };
    }

    async updateAgentConversation(
      id: string,
      data: Partial<Omit<IAgentConversation, 'tenantId' | 'agentKey' | 'createdBy'>>,
    ): Promise<IAgentConversation | null> {
      const db = this.getTenantDb();
      const updateData: Record<string, unknown> = { ...data, updatedAt: new Date() };
      delete updateData._id;
      // Only grows, through addAgentConversationRestriction: a caller writing back a copy it read earlier must not
      // shrink it.
      delete updateData.kbRestricted;
      // The message store's own: a copy read before a message was appended must not move them back.
      delete updateData.messageCount;
      delete updateData.lastMessageAt;
      const result = await db
        .collection<IAgentConversation>(COLLECTIONS.agentConversations)
        .findOneAndUpdate(
          { _id: idMatch(id) },
          { $set: updateData },
          { returnDocument: 'after', projection: CONVERSATION_PROJECTION },
        );
      if (!result) return null;
      return withoutTurnOwner({ ...result, _id: result._id?.toString() }) as IAgentConversation;
    }

    async setAgentConversationTitleIf(id: string, title: string, expected: string | null): Promise<boolean> {
      // The condition is part of the filter, so the check and the write are one atomic step (`null` also matches a missing title).
      const result = await this.getTenantDb()
        .collection(COLLECTIONS.agentConversations)
        .updateOne({ _id: idMatch(id), title: expected }, { $set: { title, updatedAt: new Date() } });
      return result.matchedCount > 0;
    }

    async findAgentConversationTurnOwner(id: string): Promise<string | null> {
      const doc = await this.getTenantDb()
        .collection(COLLECTIONS.agentConversations)
        .findOne({ _id: idMatch(id) }, { projection: { runtimeTurnId: 1 } });
      const owner = (doc as { runtimeTurnId?: unknown } | null)?.runtimeTurnId;
      return typeof owner === 'string' && owner ? owner : null;
    }

    async updateAgentConversationRuntime(
      id: string,
      patch: Partial<Pick<IAgentConversation, 'runtimeStatus' | 'stopReason' | 'pendingActionIds' | 'lastEventSeq' | 'budget' | 'spentUsd' | 'runtimeTurnId' | 'transcriptHash'>>,
      options?: { onlyIfTurn?: string },
    ): Promise<boolean> {
      const set: Record<string, unknown> = {};
      for (const key of ['runtimeStatus', 'stopReason', 'pendingActionIds', 'lastEventSeq', 'budget', 'spentUsd', 'runtimeTurnId', 'transcriptHash'] as const) {
        if (patch[key] !== undefined) set[key] = patch[key];
      }
      if (Object.keys(set).length === 0) return true;
      // The lookup by this field is served by an index; it is created on the write path, like the list indexes.
      if (set.transcriptHash !== undefined) await ensureTenantCollectionIndexes(this.getTenantDb(), COLLECTIONS.agentConversations);
      // The condition is part of the filter, so "is it still my turn?" and the write are one atomic step. A room the
      // merge has fenced takes no runtime write: no turn starts or settles there (`false`).
      const filter: Record<string, unknown> = { _id: idMatch(id), mergingInto: null };
      if (options?.onlyIfTurn !== undefined) {
        filter.$or = [{ runtimeTurnId: options.onlyIfTurn }, { runtimeTurnId: null }];
      }
      const result = await this.getTenantDb()
        .collection(COLLECTIONS.agentConversations)
        .updateOne(filter, { $set: set });
      return result.matchedCount > 0;
    }

    async addAgentConversationSpend(id: string, change: { addUsd?: number; atLeastUsd?: number }): Promise<void> {
      const addUsd = typeof change.addUsd === 'number' && Number.isFinite(change.addUsd) ? Math.max(0, change.addUsd) : 0;
      const atLeastUsd = typeof change.atLeastUsd === 'number' && Number.isFinite(change.atLeastUsd) ? Math.max(0, change.atLeastUsd) : 0;
      if (addUsd === 0 && atLeastUsd === 0) return;
      // An aggregation-pipeline update, so the server does the arithmetic in one
      // atomic step. Plain `$inc` would reject a total that is not a number, and
      // could not raise to a floor and add in the same write. An inline transcript
      // (until the migration has run) is part of the floor.
      await this.getTenantDb()
        .collection(COLLECTIONS.agentConversations)
        .updateOne({ _id: idMatch(id) }, [{
          $set: {
            spentUsd: {
              $add: [
                { $max: [SPENT_USD, atLeastUsd, INLINE_TRANSCRIPT_COST] },
                addUsd,
              ],
            },
          },
        }]);
    }

    async addAgentConversationRestriction(id: string, tags: string[]): Promise<void> {
      const clean = [...new Set(tags.filter((tag) => typeof tag === 'string' && tag.length > 0))];
      if (clean.length === 0 || !/^[0-9a-fA-F]{24}$/.test(id)) return;
      await this.getTenantDb()
        .collection(COLLECTIONS.agentConversations)
        .updateOne({ _id: idMatch(id) }, { $addToSet: { kbRestricted: { $each: clean } } });
    }

    async findRestrictedAgentConversations(ids: string[]): Promise<Array<Pick<IAgentConversation, '_id' | 'createdBy' | 'kbRestricted'>>> {
      const objectIds = [...new Set(ids)].filter((id) => typeof id === 'string' && /^[0-9a-fA-F]{24}$/.test(id)).map((id) => new ObjectId(id));
      if (objectIds.length === 0) return [];
      const docs = await this.getTenantDb()
        .collection(COLLECTIONS.agentConversations)
        .find({ _id: { $in: objectIds }, 'kbRestricted.0': { $exists: true } }, { projection: { createdBy: 1, kbRestricted: 1 } })
        .toArray();
      return docs.map((doc) => ({ _id: String(doc._id), createdBy: doc.createdBy, kbRestricted: doc.kbRestricted as string[] }));
    }

    async deleteAgentConversation(id: string): Promise<boolean> {
      const db = this.getTenantDb();
      await db.collection(COLLECTIONS.agentConversationStates).deleteOne({ conversationId: id });
      // The session's event log and pending approvals die with it.
      await db.collection(COLLECTIONS.agentSessionEvents).deleteMany({ conversationId: id });
      await db.collection(COLLECTIONS.agentPendingActions).deleteMany({ conversationId: id });
      await db.collection(COLLECTIONS.agentMessageFeedback).deleteMany({ conversationId: id });
      await db.collection(COLLECTIONS.agentConversationMessages).deleteMany({ conversationId: id });
      const result = await db
        .collection(COLLECTIONS.agentConversations)
        .deleteOne({ _id: idMatch(id) });
      return result.deletedCount === 1;
    }

    // ── Agent conversation messages ──────────────────────────────
    //
    // Every write of a conversation's message rows runs under the conversation's writer hold (`messageWriter`): one
    // writer at a time. A standalone mongod has no transactions, so the hold has a lease (WRITER_LEASE_MS): a writer
    // that died holding it, or stalled past it, is taken over. A writer that resumes after that may still send writes;
    // none of them may change what the transcript holds. Without transactions:
    //
    // - The end. A transcript ends at `transcriptEnd`: `messageCount`, or an inline transcript's places when longer
    //   (until the migration moves it). A row at or past the end is not part of the transcript: every read leaves it
    //   out.
    // - A commit. Only the writer that holds the hold moves the end, and the write that moves it also lets go of the
    //   hold, with the hold's token in its filter (`commitMessageWrite`). A writer whose hold was taken over commits
    //   nothing and says so (MessageStoreBusyError), so success means committed. An append writes its rows past the end
    //   and moves the end over them in its commit: rows a writer wrote before it lost its hold are never shown.
    // - Removing rows. Rows go by their ids, and only rows no commit can count any more: rows a truncation cut off
    //   (removed after its commit), and rows past the end that a writer read while it held the hold (a later write
    //   under its token proves it held it then). Such a row stays past the end for good: a commit moves the end only
    //   over rows its own writer wrote, and a place holds one row. So a writer that lost its hold removes nothing the
    //   transcript holds. A write that fails before its commit just lets go of the hold: what it wrote is past the end,
    //   and the next append removes it.
    // - Editing a row. A replace names the version of the row it read (`rev`): a writer that lost its hold cannot
    //   write over a newer edit.
    //
    // A room the merge has fenced (`mergingInto`) takes no hold: its writes throw ConversationMergingError. Moving
    // messages to the start (the room merge) runs in a transaction, on a replica set.

    /** Where the conversation's transcript ends (`transcriptEnd`); 0 for an unknown conversation. */
    private async messageEnd(conversationId: string): Promise<number> {
      return (await this.messageEnds([conversationId])).get(conversationId) ?? 0;
    }

    /** `messageEnd` of each listed conversation that exists, by id. */
    private async messageEnds(conversationIds: string[]): Promise<Map<string, number>> {
      const ids = [...new Set(conversationIds)].filter((id) => typeof id === 'string' && /^[0-9a-fA-F]{24}$/.test(id));
      const ends = new Map<string, number>();
      if (ids.length === 0) return ends;
      const docs = await this.getTenantDb()
        .collection(COLLECTIONS.agentConversations)
        .find({ _id: { $in: ids.map((id) => new ObjectId(id)) } }, { projection: { messageCount: 1, inline: INLINE_LENGTH } })
        .toArray();
      for (const doc of docs) ends.set(String(doc._id), transcriptEnd(doc));
      return ends;
    }

    /**
     * Takes the writer hold of the conversation and returns its token; null for an unknown conversation. Waits while
     * another writer holds it (MessageStoreBusyError after WRITER_WAIT_MS).
     */
    private async takeMessageWriter(conversationId: string): Promise<string | null> {
      const conversations = this.getTenantDb().collection(COLLECTIONS.agentConversations);
      const token = new ObjectId().toHexString();
      const deadline = Date.now() + WRITER_WAIT_MS;
      for (;;) {
        const now = new Date();
        const taken = await conversations.updateOne(
          { _id: idMatch(conversationId), mergingInto: null, ...writerFree(now) },
          { $set: { messageWriter: { token, until: new Date(now.getTime() + WRITER_LEASE_MS) } } },
        );
        if (taken.matchedCount > 0) return token;
        const current = await conversations.findOne({ _id: idMatch(conversationId) }, { projection: { mergingInto: 1 } });
        if (!current) return null;
        if (current.mergingInto) throw new ConversationMergingError(conversationId);
        if (Date.now() >= deadline) throw new MessageStoreBusyError(conversationId);
        await sleep(WRITER_POLL_MS);
      }
    }

    /**
     * A write's commit: applies `change` (an update document, or a pipeline) and lets go of the hold, in one write
     * filtered by the hold's token. False when another writer took the hold over: nothing was applied.
     */
    private async commitMessageWrite(
      conversationId: string,
      token: string,
      change: Record<string, unknown> | Array<Record<string, unknown>> = {},
      session?: ClientSession,
    ): Promise<boolean> {
      const update = Array.isArray(change) ? [...change, { $unset: 'messageWriter' }] : { ...change, $unset: { messageWriter: '' } };
      const result = await this.getTenantDb().collection(COLLECTIONS.agentConversations).updateOne(
        { _id: idMatch(conversationId), 'messageWriter.token': token },
        update,
        session ? { session } : {},
      );
      return result.matchedCount > 0;
    }

    /**
     * Runs `body` under the conversation's writer hold; `missing` for an unknown conversation. A body that does not
     * commit itself is committed with no change when it returns (that lets go of the hold); either commit throws
     * MessageStoreBusyError when the hold was taken over meanwhile. A body that fails before its commit lets go of the
     * hold: the rows it may have written are past the end.
     */
    private async underMessageWriter<T>(conversationId: string, missing: T, body: (hold: MessageWriterHold) => Promise<T>): Promise<T> {
      const token = await this.takeMessageWriter(conversationId);
      if (!token) return missing;
      let committed = false;
      const hold: MessageWriterHold = {
        token,
        commit: async (change = {}, session) => {
          if (!(await this.commitMessageWrite(conversationId, token, change, session))) throw new MessageStoreBusyError(conversationId);
          if (!session) committed = true;
        },
        committed: () => { committed = true; },
      };
      try {
        const result = await body(hold);
        if (!committed) await hold.commit();
        return result;
      } catch (error) {
        // (if this fails too, the hold runs out after its lease)
        if (!committed) await this.commitMessageWrite(conversationId, token).catch(() => false);
        throw error;
      }
    }

    async appendAgentConversationMessages(
      conversationId: string,
      messages: IAgentConversationMessage[],
    ): Promise<IAgentConversationStoredMessage[]> {
      if (messages.length === 0 || !/^[0-9a-fA-F]{24}$/.test(conversationId)) return [];
      const db = this.getTenantDb();
      await ensureTenantCollectionIndexes(db, COLLECTIONS.agentConversationMessages);
      const conversations = db.collection(COLLECTIONS.agentConversations);
      const rows = db.collection(COLLECTIONS.agentConversationMessages);
      const now = new Date();
      const count = messages.length;
      return this.underMessageWriter(conversationId, [], async (hold) => {
        // The new messages go at the end. An inline transcript (until the migration has run) holds the first places:
        // the migration writes it there.
        const parent = await conversations.findOne(
          { _id: idMatch(conversationId) },
          { projection: { tenantId: 1, projectId: 1, messageCount: 1, inline: INLINE_LENGTH } },
        );
        if (!parent) return [];
        const start = transcriptEnd(parent);
        // Rows past the end (left by a write that failed, or by a writer that lost its hold) go first.
        const leftover = await rows.find({ conversationId, seq: { $gte: start } }, { projection: { _id: 1 } }).toArray();
        if (leftover.length > 0) {
          // Under this writer's token: the reads above ran while it held the hold, so `start` is the end and the rows
          // past it are no one's.
          const held = await conversations.updateOne(
            { _id: idMatch(conversationId), 'messageWriter.token': hold.token },
            { $set: { 'messageWriter.until': new Date(Date.now() + WRITER_LEASE_MS) } },
          );
          if (held.matchedCount === 0) throw new MessageStoreBusyError(conversationId);
          await rows.deleteMany({ _id: { $in: leftover.map((row) => row._id) }, conversationId });
        }
        const stored = messages.map((message, index) => storedMessage(conversationId, start + index, message, now));
        const docs = stored.map((message) => messageDoc(conversationId, parent.tenantId, parent.projectId, message, now));
        try {
          // Past the end: not part of the transcript until the commit below.
          await rows.insertMany(docs, { ordered: true });
        } catch (error) {
          // A writer that lost its hold wrote a row into one of these places meanwhile.
          if (refusedDuplicates(error) !== null) throw new MessageStoreBusyError(conversationId);
          throw error;
        }
        await hold.commit({ $set: { messageCount: start + count, lastMessageAt: messageDate(messages[count - 1].timestamp, now), updatedAt: now } });
        return stored;
      });
    }

    async listAgentConversationMessages(
      conversationId: string,
      options: { fromSeq?: number; toSeq?: number; limit?: number; latest?: boolean } = {},
    ): Promise<IAgentConversationStoredMessage[]> {
      // Only the transcript: no row at or past its end.
      const end = await this.messageEnd(conversationId);
      const range: Record<string, number> = { $lt: end };
      if (options.fromSeq !== undefined) range.$gte = Math.max(0, Math.trunc(options.fromSeq));
      if (options.toSeq !== undefined) range.$lt = Math.min(end, Math.trunc(options.toSeq));
      if (range.$lt <= (range.$gte ?? 0)) return [];
      let cursor = this.getTenantDb()
        .collection(COLLECTIONS.agentConversationMessages)
        .find({ conversationId, seq: range })
        .sort({ seq: options.latest ? -1 : 1 });
      if (options.limit !== undefined) cursor = cursor.limit(Math.max(1, Math.trunc(options.limit)));
      const docs = await cursor.toArray();
      if (options.latest) docs.reverse();
      return docs.map(messageFromDoc);
    }

    async findAgentConversationMessage(
      conversationId: string,
      ref: { seq: number } | { id: string },
    ): Promise<IAgentConversationStoredMessage | null> {
      const end = await this.messageEnd(conversationId);
      if ('seq' in ref && !(ref.seq >= 0 && ref.seq < end)) return null;
      const filter = 'seq' in ref ? { conversationId, seq: ref.seq } : { conversationId, messageId: ref.id, seq: { $lt: end } };
      const doc = await this.getTenantDb().collection(COLLECTIONS.agentConversationMessages).findOne(filter);
      return doc ? messageFromDoc(doc) : null;
    }

    async replaceAgentConversationMessage(
      conversationId: string,
      seq: number,
      message: IAgentConversationMessage,
    ): Promise<boolean> {
      const db = this.getTenantDb();
      const collection = db.collection(COLLECTIONS.agentConversationMessages);
      return this.underMessageWriter(conversationId, false, async (hold) => {
        const end = await this.messageEnd(conversationId);
        if (!(seq >= 0 && seq < end)) return false;
        const current = await collection.findOne({ conversationId, seq }, { projection: { tenantId: 1, projectId: 1, createdAt: 1, messageId: 1, rev: 1 } });
        if (!current) return false;
        // The message moved since it was read (a room merge put earlier messages before it): the one in its old place
        // is another message, which must not be overwritten.
        const ownId = (message as { id?: unknown }).id;
        if (typeof ownId === 'string' && ownId && ownId !== current.messageId
          && await collection.findOne({ conversationId, messageId: ownId, seq: { $lt: end } }, { projection: { _id: 1 } })) return false;
        const now = new Date();
        const doc = {
          ...messageDoc(conversationId, current.tenantId, current.projectId, storedMessage(conversationId, seq, message, now), current.createdAt ?? now),
          rev: new ObjectId(),
        };
        // Over the version read only: a writer that lost its hold and wrote it since is not overwritten (nor does it
        // overwrite this edit later: its version is gone).
        const result = await collection.replaceOne({ _id: current._id, rev: current.rev ?? null }, doc);
        if (result.matchedCount === 0) throw new MessageStoreBusyError(conversationId);
        await hold.commit({ $set: { updatedAt: now } });
        return true;
      });
    }

    async truncateAgentConversationMessages(conversationId: string, fromSeq: number): Promise<number> {
      const db = this.getTenantDb();
      const rows = db.collection(COLLECTIONS.agentConversationMessages);
      const from = Math.max(0, Math.trunc(fromSeq));
      return this.underMessageWriter(conversationId, 0, async (hold) => {
        const parent = await db.collection(COLLECTIONS.agentConversations).findOne(
          { _id: idMatch(conversationId) },
          { projection: { messageCount: 1, inline: INLINE_LENGTH } },
        );
        if (!parent) return 0;
        const end = transcriptEnd(parent);
        // The new end (an inline transcript keeps its places until the migration moves it) and the rows past it.
        const kept = Math.max(Math.min(whole(parent.messageCount), from), whole(parent.inline));
        const cut = await rows.find({ conversationId, seq: { $gte: kept } }, { projection: { _id: 1, seq: 1 } }).toArray();
        const last = from > 0 ? await rows.findOne({ conversationId, seq: from - 1 }, { projection: { timestamp: 1 } }) : null;
        await hold.commit([{
          $set: {
            messageCount: { $min: [{ $ifNull: ['$messageCount', 0] }, from] },
            lastMessageAt: last?.timestamp ?? null,
            updatedAt: new Date(),
          },
        }]);
        // Committed: no end reaches these rows again, so they go by their ids, even if another writer holds the hold
        // by now. A removal that fails leaves them past the end, where no read sees them and the next append removes
        // them.
        if (cut.length > 0) {
          await rows.deleteMany({ _id: { $in: cut.map((row) => row._id) }, conversationId }).catch(() => undefined);
        }
        return cut.filter((row) => Number(row.seq) < end).length;
      });
    }

    async listAgentConversationMessageTallies(conversationIds: string[]): Promise<Record<string, IAgentConversationMessageTally[]>> {
      const ids = [...new Set(conversationIds.filter((id) => typeof id === 'string' && id.length > 0))];
      const out: Record<string, IAgentConversationMessageTally[]> = Object.fromEntries(ids.map((id) => [id, []]));
      if (ids.length === 0) return out;
      const ends = await this.messageEnds(ids);
      const docs = await this.getTenantDb()
        .collection(COLLECTIONS.agentConversationMessages)
        .find(
          { conversationId: { $in: ids } },
          { projection: { _id: 0, conversationId: 1, seq: 1, role: 1, usage: 1, latencyMs: 1, stopReason: 1, outputError: 1, 'steps.status': 1, 'steps.error': 1 } },
        )
        .sort({ conversationId: 1, seq: 1 })
        .toArray();
      for (const doc of docs) {
        const { conversationId, seq, ...tally } = doc as Record<string, unknown>;
        if (!(Number(seq) < (ends.get(String(conversationId)) ?? 0))) continue;
        out[String(conversationId)]?.push(tally as unknown as IAgentConversationMessageTally);
      }
      return out;
    }

    async prependAgentConversationMessages(
      conversationId: string,
      messages: Array<IAgentConversationMessage & { id?: string }>,
    ): Promise<number> {
      if (messages.length === 0 || !/^[0-9a-fA-F]{24}$/.test(conversationId)) return 0;
      const db = this.getTenantDb();
      await ensureTenantCollectionIndexes(db, COLLECTIONS.agentConversationMessages);
      const count = messages.length;
      const write = async (session: ClientSession, hold: MessageWriterHold): Promise<number> => {
        const now = new Date();
        // First in the transaction, under the hold's token: from here until the commit, a writer that takes the hold
        // over waits for the transaction.
        const parent = await db.collection(COLLECTIONS.agentConversations).findOneAndUpdate(
          { _id: idMatch(conversationId), 'messageWriter.token': hold.token },
          { $set: { updatedAt: now } },
          { session, returnDocument: 'before', projection: { tenantId: 1, projectId: 1, lastMessageAt: 1, updatedAt: 1, messageCount: 1, inline: INLINE_LENGTH } },
        );
        if (!parent) throw new MessageStoreBusyError(conversationId);
        const end = transcriptEnd(parent);
        const rows = db.collection(COLLECTIONS.agentConversationMessages);
        // Another run moved these messages already (two room merges at once, the other one first): none is written twice.
        const ids = prependedMessageIds(messages);
        if (ids.length > 0
          && await rows.findOne({ conversationId, messageId: { $in: ids }, seq: { $lt: end } }, { session, projection: { _id: 1 } })) {
          throw new MessageStoreAlreadyPresentError(conversationId);
        }
        // Rows past the end are no one's: they go with the move.
        await rows.deleteMany({ conversationId, seq: { $gte: end } }, { session });
        const held = await rows.countDocuments({ conversationId }, { session });
        // Every place up to the end holds its message, or the transcript has a gap it cannot be moved past (an inline
        // transcript not moved yet).
        if (held !== end) throw new MessageStoreBusyError(conversationId);
        // Up by `count` in two steps (to negative places, then to their new ones), so no step meets a place in use.
        await rows.updateMany({ conversationId, seq: { $gte: 0 } }, [{ $set: { seq: { $subtract: [{ $multiply: ['$seq', -1] }, 1] } } }], { session });
        await rows.updateMany({ conversationId, seq: { $lt: 0 } }, [{ $set: { seq: { $add: [{ $multiply: ['$seq', -1] }, -1, count] } } }], { session });
        await rows.insertMany(
          messages.map((message, seq) => messageDoc(conversationId, parent.tenantId, parent.projectId, storedMessage(conversationId, seq, message, now), now)),
          { ordered: true, session },
        );
        const lastMessageAt = held > 0 && parent.lastMessageAt ? parent.lastMessageAt : messageDate(messages[count - 1].timestamp, now);
        // The commit, in the transaction (the `updatedAt` it had: moving old messages is no activity).
        await hold.commit({ $set: { messageCount: held + count, lastMessageAt, updatedAt: parent.updatedAt ?? now } }, session);
        return count;
      };
      // All or nothing: without a transaction a stop half way would leave the transcript out of order, so a server
      // without transactions (a standalone mongod, IllegalOperation) writes nothing. Under the writer hold, so no
      // other write of the conversation is under way.
      const client = this.client;
      if (!client) throw new MessageStoreTransactionsRequiredError();
      return this.underMessageWriter(conversationId, 0, async (hold) => {
        const session = client.startSession();
        try {
          let written = 0;
          await session.withTransaction(async () => { written = await write(session, hold); });
          hold.committed();
          return written;
        } catch (error) {
          if ((error as { code?: unknown } | null)?.code === 20) throw new MessageStoreTransactionsRequiredError();
          throw error;
        } finally {
          await session.endSession();
        }
      });
    }

    async placeAgentConversationTranscriptHead(
      conversationId: string,
      messages: Array<IAgentConversationMessage & { id: string }>,
      options: { dropInline?: { spentAtLeastUsd: number } } = {},
    ): Promise<{ written: number; complete: boolean; spendRaised: boolean }> {
      const none = { written: 0, complete: false, spendRaised: false };
      if (!/^[0-9a-fA-F]{24}$/.test(conversationId)) return none;
      const db = this.getTenantDb();
      const parent = await db.collection(COLLECTIONS.agentConversations)
        .findOne({ _id: idMatch(conversationId) }, { projection: { tenantId: 1, projectId: 1 } });
      if (!parent) return none;
      if (messages.length === 0) return { ...none, complete: true };
      await ensureTenantCollectionIndexes(db, COLLECTIONS.agentConversationMessages);
      const rows = db.collection(COLLECTIONS.agentConversationMessages);
      const readPlaces = () => rows
        .find({ conversationId, seq: { $gte: 0, $lt: messages.length } }, { projection: { _id: 0, seq: 1, messageId: 1 } })
        .toArray();
      return this.underMessageWriter(conversationId, none, async (hold) => {
        // A place that holds another message: the transcript is not this conversation's head; nothing is written.
        const before = await readPlaces();
        if (transcriptHeadTaken(messages, before)) return none;
        const now = new Date();
        const held = new Set(before.map((row) => Number(row.seq)));
        const docs = messages
          .map((message, seq) => ({ message, seq }))
          .filter(({ seq }) => !held.has(seq))
          .map(({ message, seq }) => messageDoc(conversationId, parent.tenantId, parent.projectId, storedMessage(conversationId, seq, message, now), now));
        let written = docs.length;
        if (docs.length > 0) {
          try {
            // Unordered: a place that holds a row already refuses it (the read back below sees whose it is).
            await rows.insertMany(docs, { ordered: false });
          } catch (error) {
            const refused = refusedDuplicates(error);
            if (refused === null) throw error;
            written -= refused;
          }
        }
        const complete = transcriptHeadComplete(messages, await readPlaces());
        if (!complete || !options.dropInline) return { written, complete, spendRaised: false };
        // The inline copy goes under the same hold: no edit or truncation of the transcript comes in between. An append
        // reads the places the inline transcript held either from it or from `messageCount`, and a turn's spend reads
        // its floor from it or from the total raised here. This write is the commit (it lets go of the hold).
        const floor = Number.isFinite(options.dropInline.spentAtLeastUsd) ? Math.max(0, options.dropInline.spentAtLeastUsd) : 0;
        const prior = await db.collection(COLLECTIONS.agentConversations).findOneAndUpdate(
          { _id: idMatch(conversationId), 'messageWriter.token': hold.token },
          [
            {
              $set: {
                messageCount: { $max: [{ $ifNull: ['$messageCount', 0] }, messages.length] },
                lastMessageAt: { $ifNull: ['$lastMessageAt', messageDate(messages[messages.length - 1].timestamp, now)] },
                ...(floor > 0 ? { spentUsd: { $max: [SPENT_USD, floor] } } : {}),
              },
            },
            { $unset: ['messages', 'messageWriter'] },
          ],
          { returnDocument: 'before', projection: { spentUsd: 1 } },
        );
        // (the hold was taken over: the inline copy stays for the next run)
        if (!prior) throw new MessageStoreBusyError(conversationId);
        hold.committed();
        const spent = typeof prior.spentUsd === 'number' && Number.isFinite(prior.spentUsd) ? prior.spentUsd : 0;
        return { written, complete, spendRaised: floor > spent + 1e-9 };
      });
    }

    async listInlineAgentConversationTranscripts(options: { afterId?: string; limit: number }): Promise<Array<{
      conversationId: string;
      messages: IAgentConversationMessage[];
    }>> {
      const filter: Record<string, unknown> = { 'messages.0': { $exists: true } };
      if (options.afterId && /^[0-9a-fA-F]{24}$/.test(options.afterId)) filter._id = { $gt: new ObjectId(options.afterId) };
      const docs = await this.getTenantDb()
        .collection(COLLECTIONS.agentConversations)
        .find(filter, { projection: { messages: 1 } })
        .sort({ _id: 1 })
        .limit(Math.max(1, Math.trunc(options.limit)))
        .toArray();
      return docs.map((doc) => ({
        conversationId: String(doc._id),
        messages: (Array.isArray(doc.messages) ? doc.messages : []) as IAgentConversationMessage[],
      }));
    }


    async listScopedAgentRoomConversations(): Promise<Array<IAgentConversation & { rotatedFrom?: string | null; closedAt?: Date | null }>> {
      const docs = await this.getTenantDb()
        .collection(COLLECTIONS.agentConversations)
        .find({ scopeKind: { $nin: [null, 'adhoc'] } }, { projection: { runtimeTurnId: 0, messages: 0, messageWriter: 0 } })
        .sort({ createdAt: 1, _id: 1 })
        .toArray();
      return docs.map((doc) => ({
        ...(withoutTurnOwner({ ...doc, _id: doc._id?.toString() }) as unknown as IAgentConversation),
        rotatedFrom: typeof doc.rotatedFrom === 'string' && doc.rotatedFrom ? doc.rotatedFrom : null,
        closedAt: doc.closedAt ? new Date(doc.closedAt as string | Date) : null,
      }));
    }

    async moveAgentConversationBelongings(fromId: string, toId: string): Promise<number> {
      const db = this.getTenantDb();
      let changed = 0;
      for (const name of [COLLECTIONS.agentMessageFeedback, COLLECTIONS.files, COLLECTIONS.agentRuns, COLLECTIONS.agentPendingActions]) {
        changed += (await db.collection(name).updateMany({ conversationId: fromId }, { $set: { conversationId: toId } })).modifiedCount;
      }
      return changed;
    }

    async fenceAgentConversationForMerge(
      conversationId: string,
      targetId: string,
      options: { turnQuietSince: Date },
    ): Promise<'fenced' | 'busy' | 'missing'> {
      const db = this.getTenantDb();
      const conversations = db.collection(COLLECTIONS.agentConversations);
      const room = await conversations.findOne(
        { _id: idMatch(conversationId) },
        { projection: { mergingInto: 1, runtimeStatus: 1, runtimeTurnId: 1, updatedAt: 1 } },
      );
      if (!room) return 'missing';
      if (room.mergingInto) return room.mergingInto === targetId ? 'fenced' : 'busy';
      if (room.runtimeStatus === 'running') {
        const [event] = await db.collection(COLLECTIONS.agentSessionEvents)
          .find({ conversationId }, { projection: { _id: 0, createdAt: 1 } })
          .sort({ seq: -1 })
          .limit(1)
          .toArray();
        const active = Math.max(timeOf(room.updatedAt), timeOf(event?.createdAt));
        if (active >= options.turnQuietSince.getTime()) return 'busy';
      }
      // One write: no write of the room's messages is under way (a hold whose lease ran out goes with it: its writer
      // can commit nothing) and the turn read above still owns it.
      const fenced = await conversations.updateOne(
        { _id: idMatch(conversationId), mergingInto: null, runtimeTurnId: room.runtimeTurnId ?? null, ...writerFree(new Date()) },
        { $set: { mergingInto: targetId }, $unset: { messageWriter: '' } },
      );
      return fenced.matchedCount > 0 ? 'fenced' : 'busy';
    }

    async unfenceAgentConversationForMerge(conversationId: string, targetId: string): Promise<void> {
      await this.getTenantDb().collection(COLLECTIONS.agentConversations)
        .updateOne({ _id: idMatch(conversationId), mergingInto: targetId }, { $unset: { mergingInto: '' } });
    }

    async removeMergedAgentConversation(conversationId: string): Promise<boolean> {
      const db = this.getTenantDb();
      const fenced = await db.collection(COLLECTIONS.agentConversations)
        .findOne({ _id: idMatch(conversationId), mergingInto: { $ne: null } }, { projection: { _id: 1 } });
      if (!fenced) return false;
      // The conversation first: from then on nothing finds it.
      const result = await db.collection(COLLECTIONS.agentConversations).deleteOne({ _id: idMatch(conversationId), mergingInto: { $ne: null } });
      await db.collection(COLLECTIONS.agentConversationStates).deleteOne({ conversationId });
      await db.collection(COLLECTIONS.agentSessionEvents).deleteMany({ conversationId });
      await db.collection(COLLECTIONS.agentConversationMessages).deleteMany({ conversationId });
      return result.deletedCount === 1;
    }

    async clearAgentRoomRotationFields(): Promise<{ conversations: number; agents: number; versions: number }> {
      const db = this.getTenantDb();
      const conversations = await db.collection(COLLECTIONS.agentConversations).updateMany(
        ROTATION_FIELD_FILTERS.conversations,
        { $unset: { rotatedFrom: '', closedAt: '', 'metadata.roomCarry': '' } },
      );
      const agents = await db.collection(COLLECTIONS.agents).updateMany(
        ROTATION_FIELD_FILTERS.agents,
        { $unset: { 'config.session.rotate': '' } },
      );
      const versions = await db.collection(COLLECTIONS.agentVersions).updateMany(
        ROTATION_FIELD_FILTERS.versions,
        { $unset: { 'snapshot.config.session.rotate': '' } },
      );
      return { conversations: conversations.modifiedCount, agents: agents.modifiedCount, versions: versions.modifiedCount };
    }

    async hasAgentRoomRotationFields(): Promise<boolean> {
      const db = this.getTenantDb();
      const any = async (collection: string, filter: Document) =>
        Boolean(await db.collection(collection).findOne(filter, { projection: { _id: 1 } }));
      return (await any(COLLECTIONS.agentConversations, ROTATION_FIELD_FILTERS.conversations))
        || (await any(COLLECTIONS.agents, ROTATION_FIELD_FILTERS.agents))
        || (await any(COLLECTIONS.agentVersions, ROTATION_FIELD_FILTERS.versions));
    }

    /** The transcripts of `conversations` attached to them: whole, or (`meta`) each message as role and time only. */
    async withConversationMessages(
      conversations: IAgentConversation[],
      fields: 'meta' | 'full',
    ): Promise<IAgentConversationWithMessages[]> {
      const ids = conversations.map((conversation) => String(conversation._id));
      const byConversation = new Map<string, IAgentConversationStoredMessage[]>(ids.map((id) => [id, []]));
      if (ids.length > 0) {
        const ends = await this.messageEnds(ids);
        const docs = await this.getTenantDb()
          .collection(COLLECTIONS.agentConversationMessages)
          .find(
            { conversationId: { $in: ids } },
            fields === 'meta' ? { projection: { conversationId: 1, seq: 1, messageId: 1, role: 1, timestamp: 1 } } : {},
          )
          .sort({ conversationId: 1, seq: 1 })
          .toArray();
        for (const doc of docs) {
          // (only the transcript: no row at or past its end)
          if (!(Number(doc.seq) < (ends.get(String(doc.conversationId)) ?? 0))) continue;
          const message = messageFromDoc(doc);
          byConversation.get(String(doc.conversationId))?.push(fields === 'meta' ? { ...message, content: '' } : message);
        }
      }
      return conversations.map((conversation) => ({ ...conversation, messages: byConversation.get(String(conversation._id)) ?? [] }));
    }

    async findAgentConversationState(conversationId: string): Promise<IAgentConversationState | null> {
      const db = this.getTenantDb();
      const doc = await db
        .collection(COLLECTIONS.agentConversationStates)
        .findOne({ conversationId });
      if (!doc) return null;
      return { ...doc, _id: doc._id?.toString() } as unknown as IAgentConversationState;
    }

    async saveAgentConversationState(
      state: Omit<IAgentConversationState, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<void> {
      const db = this.getTenantDb();
      const now = new Date();
      // A save without `pausedSnapshot` clears one left by an earlier pause.
      const { pausedSnapshot, ...rest } = state;
      await db.collection(COLLECTIONS.agentConversationStates).updateOne(
        { conversationId: state.conversationId },
        {
          $set: { ...rest, ...(pausedSnapshot !== undefined ? { pausedSnapshot } : {}), updatedAt: now },
          ...(pausedSnapshot === undefined ? { $unset: { pausedSnapshot: '' } } : {}),
          $setOnInsert: { createdAt: now },
        },
        { upsert: true },
      );
    }

    async deleteAgentConversationState(conversationId: string): Promise<boolean> {
      const db = this.getTenantDb();
      const result = await db
        .collection(COLLECTIONS.agentConversationStates)
        .deleteOne({ conversationId });
      return result.deletedCount === 1;
    }

    async findAgentConversationById(id: string): Promise<IAgentConversation | null> {
      // An id that cannot be one of ours (another producer's thread id, a typo) names no conversation: not found,
      // not an error - so a caller can tell "no such session" from a store that failed.
      if (typeof id !== 'string' || !/^[0-9a-fA-F]{24}$/.test(id)) return null;
      const db = this.getTenantDb();
      // A room the merge has fenced is not found: nothing starts or writes there any more.
      const doc = await db
        .collection(COLLECTIONS.agentConversations)
        .findOne({ _id: idMatch(id), mergingInto: null }, { projection: CONVERSATION_PROJECTION });
      if (!doc) return null;
      return withoutTurnOwner({ ...doc, _id: doc._id?.toString() }) as unknown as IAgentConversation;
    }

    async findAgentConversationsByTranscriptHash(filter: {
      projectId: string;
      agentKey: string;
      createdBy: string;
      transcriptHash: string;
    }, limit: number): Promise<IAgentConversation[]> {
      const docs = await this.getTenantDb()
        .collection(COLLECTIONS.agentConversations)
        .find({ projectId: filter.projectId, agentKey: filter.agentKey, createdBy: filter.createdBy, transcriptHash: filter.transcriptHash }, { projection: CONVERSATION_PROJECTION })
        .sort({ updatedAt: -1 })
        .limit(Math.max(1, Math.floor(limit)))
        .toArray();
      return docs.map((doc) => withoutTurnOwner({ ...doc, _id: doc._id?.toString() }) as unknown as IAgentConversation);
    }

    async listAgentConversations(
      agentKey: string,
      filters?: { projectId?: string; limit?: number; skip?: number; createdBy?: string },
    ): Promise<IAgentConversation[]> {
      const db = this.getTenantDb();
      const filter: Record<string, unknown> = { agentKey };
      if (filters?.projectId !== undefined) filter.projectId = filters.projectId;
      if (filters?.createdBy !== undefined) filter.createdBy = filters.createdBy;
      let cursor = db
        .collection(COLLECTIONS.agentConversations)
        .find(filter, { projection: CONVERSATION_PROJECTION })
        .sort({ updatedAt: -1 });
      if (filters?.skip) cursor = cursor.skip(filters.skip);
      if (filters?.limit) cursor = cursor.limit(filters.limit);
      const docs = await cursor.toArray();
      return docs.map((d) => withoutTurnOwner({ ...d, _id: d._id?.toString() })) as unknown as IAgentConversation[];
    }

    async listAgentConversationPage(filters: {
      projectId: string;
      agentKey?: string;
      runtimeStatus?: AgentSessionRuntimeStatus;
      limit: number;
      after?: { createdAt: Date; id: string };
      excludeAgentKeys?: string[];
      ownOnly?: { userId: string; viewableAgentKeys?: string[] };
    }): Promise<IAgentConversationListItem[]> {
      const db = this.getTenantDb();
      const match: Record<string, unknown> = { projectId: filters.projectId };
      if (filters.agentKey) match.agentKey = filters.agentKey;
      if (filters.excludeAgentKeys?.length) {
        // With a named agent too: `agentKey` is one condition on one field.
        match.agentKey = filters.agentKey
          ? { $eq: filters.agentKey, $nin: filters.excludeAgentKeys }
          : { $nin: filters.excludeAgentKeys };
      }
      if (filters.ownOnly) {
        // The caller's own sessions, and every session of the agents they may view; nothing else - an agent that
        // is not named (including one that no longer exists) shows only what the caller started.
        const keys = filters.ownOnly.viewableAgentKeys ?? [];
        if (keys.length === 0) match.createdBy = filters.ownOnly.userId;
        else match.$and = [{ $or: [{ createdBy: filters.ownOnly.userId }, { agentKey: { $in: keys } }] }];
      }
      // A conversation that never ran has no status: "idle" covers it.
      if (filters.runtimeStatus === 'idle') match.runtimeStatus = { $in: [null, 'idle'] };
      else if (filters.runtimeStatus) match.runtimeStatus = filters.runtimeStatus;
      if (filters.after) {
        // Keyset on (createdAt, _id), newest first.
        match.$or = ObjectId.isValid(filters.after.id)
          ? [
            { createdAt: { $lt: filters.after.createdAt } },
            { createdAt: filters.after.createdAt, _id: { $lt: new ObjectId(filters.after.id) } },
          ]
          : [{ createdAt: { $lt: filters.after.createdAt } }];
      }
      const docs = await db
        .collection(COLLECTIONS.agentConversations)
        .find(match, { projection: CONVERSATION_PROJECTION })
        .sort({ createdAt: -1, _id: -1 })
        .limit(filters.limit)
        .toArray();
      return docs.map((doc) => ({ ...doc, _id: doc._id?.toString(), messageCount: Number(doc.messageCount ?? 0) })) as unknown as IAgentConversationListItem[];
    }

    async listProjectAgentConversations(filters: {
      projectId: string;
      runtimeStatuses?: AgentSessionRuntimeStatus[];
      ids?: string[];
      excludeAgentKeys?: string[];
      ownOnly?: { userId: string; viewableAgentKeys?: string[] };
      before?: { updatedAt: Date; id: string };
      limit: number;
    }): Promise<IAgentConversationActivityRow[]> {
      const match: Record<string, unknown> = { projectId: filters.projectId };
      if (filters.excludeAgentKeys?.length) match.agentKey = { $nin: filters.excludeAgentKeys };
      // Narrowing lists that cannot match anything need no query.
      if (filters.runtimeStatuses?.length === 0 || filters.ids?.length === 0) return [];
      if (filters.ids) {
        const objectIds = filters.ids.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
        if (objectIds.length === 0) return [];
        match._id = { $in: objectIds };
      }
      // Conditions that are themselves a $or, so they are combined with $and rather than overwriting each other.
      const all: Record<string, unknown>[] = [];
      if (filters.runtimeStatuses) {
        // A conversation that never ran has no status: "idle" covers it.
        const statuses: (string | null)[] = [...filters.runtimeStatuses];
        if (statuses.includes('idle')) statuses.push(null);
        all.push({ runtimeStatus: { $in: statuses } });
      }
      if (filters.ownOnly) {
        // The caller's own sessions, and every session of the agents they may view; nothing else.
        const keys = filters.ownOnly.viewableAgentKeys ?? [];
        if (keys.length === 0) match.createdBy = filters.ownOnly.userId;
        else all.push({ $or: [{ createdBy: filters.ownOnly.userId }, { agentKey: { $in: keys } }] });
      }
      if (filters.before) {
        // Keyset on (updatedAt, _id), newest first.
        all.push({
          $or: ObjectId.isValid(filters.before.id)
            ? [
              { updatedAt: { $lt: filters.before.updatedAt } },
              { updatedAt: filters.before.updatedAt, _id: { $lt: new ObjectId(filters.before.id) } },
            ]
            : [{ updatedAt: { $lt: filters.before.updatedAt } }],
        });
      }
      if (all.length > 0) match.$and = all;
      // The page first; then what a summary counts of its messages, never their bodies.
      const docs = await this.getTenantDb()
        .collection(COLLECTIONS.agentConversations)
        .find(match, { projection: CONVERSATION_PROJECTION })
        .sort({ updatedAt: -1, _id: -1 })
        .limit(filters.limit)
        .toArray();
      const tallies = await this.listAgentConversationMessageTallies(docs.map((doc) => String(doc._id)));
      return docs.map((doc) => ({
        ...withoutTurnOwner({ ...doc, _id: doc._id?.toString() }),
        messages: tallies[String(doc._id)] ?? [],
      })) as unknown as IAgentConversationActivityRow[];
    }

    async listAgentConversationsForAnalysis(filters: {
      projectId: string;
      agentKeys?: string[];
      ids?: string[];
      updatedFrom?: Date;
      updatedTo?: Date;
      ownOnly?: { userId: string; viewableAgentKeys?: string[] };
      before?: { updatedAt: Date; id: string };
      limit: number;
      fields: 'meta' | 'full';
    }): Promise<IAgentConversationWithMessages[]> {
      // Narrowing lists that cannot match anything need no query.
      if (filters.agentKeys?.length === 0 || filters.ids?.length === 0) return [];
      const match: Record<string, unknown> = { projectId: filters.projectId };
      if (filters.agentKeys) match.agentKey = { $in: filters.agentKeys };
      if (filters.ids) {
        const objectIds = filters.ids.filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
        if (objectIds.length === 0) return [];
        match._id = { $in: objectIds };
      }
      if (filters.updatedFrom || filters.updatedTo) {
        match.updatedAt = {
          ...(filters.updatedFrom ? { $gte: filters.updatedFrom } : {}),
          ...(filters.updatedTo ? { $lt: filters.updatedTo } : {}),
        };
      }
      // Conditions that are themselves a $or, so they are combined with $and rather than overwriting each other.
      const all: Record<string, unknown>[] = [];
      if (filters.ownOnly) {
        // Same rule as listProjectAgentConversations: the caller's own sessions plus every session of viewable agents.
        const keys = filters.ownOnly.viewableAgentKeys ?? [];
        if (keys.length === 0) match.createdBy = filters.ownOnly.userId;
        else all.push({ $or: [{ createdBy: filters.ownOnly.userId }, { agentKey: { $in: keys } }] });
      }
      if (filters.before) {
        // Keyset on (updatedAt, _id), newest first.
        all.push({
          $or: ObjectId.isValid(filters.before.id)
            ? [
              { updatedAt: { $lt: filters.before.updatedAt } },
              { updatedAt: filters.before.updatedAt, _id: { $lt: new ObjectId(filters.before.id) } },
            ]
            : [{ updatedAt: { $lt: filters.before.updatedAt } }],
        });
      }
      if (all.length > 0) match.$and = all;
      const limit = Math.min(Math.max(Math.trunc(filters.limit), 1), 500);
      // The page first, then its transcripts. 'meta' reads each message's role and time only, so steps and content
      // never leave the database.
      const docs = await this.getTenantDb()
        .collection(COLLECTIONS.agentConversations)
        .find(match, { projection: CONVERSATION_PROJECTION })
        .sort({ updatedAt: -1, _id: -1 })
        .limit(limit)
        .toArray();
      const conversations = docs.map((doc) => withoutTurnOwner({ ...doc, _id: doc._id?.toString() }) as unknown as IAgentConversation);
      return this.withConversationMessages(conversations, filters.fields);
    }

    async searchAgentConversations(filters: {
      projectId: string;
      search: string;
      agentKeys?: string[];
      createdBy?: string;
      limit?: number;
      skip?: number;
    }): Promise<IAgentConversationSearchHit[]> {
      const needle = normalizeConversationSearch(filters.search);
      if (!needle || filters.agentKeys?.length === 0) return [];
      const db = this.getTenantDb();
      const pattern = { $regex: escapeRegex(needle), $options: 'i' };
      const inText = { role: { $in: ['user', 'assistant'] }, content: pattern };
      // The conversations one of whose messages holds the text, then those whose title does.
      const withMessage = await db
        .collection(COLLECTIONS.agentConversationMessages)
        .distinct('conversationId', { projectId: filters.projectId, ...inText });
      const messageHits = withMessage.map(String).filter((id) => ObjectId.isValid(id)).map((id) => new ObjectId(id));
      const match: Record<string, unknown> = {
        projectId: filters.projectId,
        $or: [{ title: pattern }, ...(messageHits.length > 0 ? [{ _id: { $in: messageHits } }] : [])],
      };
      if (filters.agentKeys) match.agentKey = { $in: filters.agentKeys };
      if (filters.createdBy !== undefined) match.createdBy = filters.createdBy;
      let cursor = db
        .collection(COLLECTIONS.agentConversations)
        .find(match, { projection: CONVERSATION_PROJECTION })
        .sort({ updatedAt: -1, _id: -1 });
      if (filters.skip) cursor = cursor.skip(filters.skip);
      cursor = cursor.limit(filters.limit ?? 20);
      const docs = await cursor.toArray();
      const ends = await this.messageEnds(docs.map((doc) => String(doc._id)));
      const titlePattern = new RegExp(escapeRegex(needle), 'i');
      const hits = await Promise.all(docs.map(async (doc) => {
        const id = String(doc._id);
        const title = typeof doc.title === 'string' ? doc.title : undefined;
        const titleMatch = findConversationSearchMatch(title, [], needle);
        // (a message of the transcript: a row past its end matched nothing anyone sees)
        const first = titleMatch
          ? null
          : await db.collection(COLLECTIONS.agentConversationMessages)
            .findOne({ conversationId: id, ...inText, seq: { $lt: ends.get(id) ?? 0 } }, { sort: { seq: 1 } });
        if (!titleMatch && !first && !(title && titlePattern.test(title))) return null;
        const searchMatch = titleMatch ?? findConversationSearchMatch(undefined, first ? [messageFromDoc(first)] : [], needle);
        return {
          ...doc,
          _id: id,
          messageCount: Number(doc.messageCount ?? 0),
          ...(searchMatch ? { searchMatch } : {}),
        };
      }));
      return hits.filter((hit) => hit !== null) as unknown as IAgentConversationSearchHit[];
    }

    async searchAgentConversationMessages(filter: {
      projectId: string;
      conversationIds: string[];
      patterns: string[];
      after?: Date;
      before?: Date;
      limit: number;
    }): Promise<IAgentConversationMessageHit[]> {
      const bounded = boundMessageSearch(filter);
      if (!bounded) return [];
      // A row past its conversation's end is not part of the transcript (a write that did not commit). The query leaves
      // such rows out, so they take no place in the page.
      const ends = [...(await this.messageEnds(bounded.conversationIds))].filter(([, end]) => end > 0);
      if (ends.length === 0) return [];
      const match: Record<string, unknown> = {
        projectId: filter.projectId,
        conversationId: { $in: ends.map(([conversationId]) => conversationId) },
        $or: ends.map(([conversationId, end]) => ({ conversationId, seq: { $lt: end } })),
        role: { $in: ['user', 'assistant'] },
        content: { $regex: bounded.patterns.map(escapeRegex).join('|'), $options: 'i' },
      };
      const time: Record<string, Date> = {};
      if (filter.after) time.$gte = filter.after;
      if (filter.before) time.$lt = filter.before;
      if (Object.keys(time).length > 0) match.timestamp = time;
      const docs = await this.getTenantDb()
        .collection(COLLECTIONS.agentConversationMessages)
        .find(match, { projection: { conversationId: 1, messageId: 1, seq: 1, role: 1, content: 1, timestamp: 1 } })
        .sort({ timestamp: -1, seq: -1 })
        .limit(bounded.limit)
        .toArray();
      return docs.map((doc) => ({
        conversationId: String(doc.conversationId),
        id: String(doc.messageId),
        seq: Number(doc.seq),
        role: String(doc.role),
        content: typeof doc.content === 'string' ? doc.content : '',
        timestamp: doc.timestamp instanceof Date ? doc.timestamp : new Date(String(doc.timestamp)),
      }));
    }

    // ── Agent session event log ──────────────────────────────────

    async appendAgentSessionEvents(events: NewAgentSessionEvent[]): Promise<void> {
      if (events.length === 0) return;
      const db = this.getTenantDb();
      await ensureTenantCollectionIndexes(db, COLLECTIONS.agentSessionEvents);
      const docs = events.map((event) => ({ ...event, _id: event._id ?? `sevt_${randomUUID().replace(/-/g, '').slice(0, 24)}` }));
      const collection = db.collection(COLLECTIONS.agentSessionEvents);
      try {
        await collection.insertMany(docs as never[], { ordered: true });
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          // An ordered insert keeps the documents before the one that failed.
          // Say which, by what is actually stored (a primary-key lookup) rather
          // than by what the driver reports, which differs between backends:
          // the caller must not store them a second time under new seq numbers.
          const ids = docs.map((doc) => doc._id);
          const stored = await collection
            .find({ _id: { $in: ids } } as never)
            .project({ _id: 1 })
            .toArray()
            .catch(() => []);
          const storedIds = new Set(stored.map((doc) => String(doc._id)));
          throw new AgentSessionEventSeqConflictError(
            events[0].conversationId,
            ids.filter((id) => storedIds.has(id)),
          );
        }
        throw error;
      }
    }

    async listAgentSessionEvents(
      conversationId: string,
      options?: { afterSeq?: number; types?: string[]; limit?: number; runId?: string },
    ): Promise<IAgentSessionEvent[]> {
      const db = this.getTenantDb();
      const filter: Record<string, unknown> = { conversationId };
      if (options?.runId) filter.runId = options.runId;
      if (options?.afterSeq !== undefined && options.afterSeq > 0) filter.seq = { $gt: options.afterSeq };
      if (options?.types && options.types.length > 0) filter.type = { $in: options.types };
      let cursor = db.collection(COLLECTIONS.agentSessionEvents).find(filter).sort({ seq: 1 });
      if (options?.limit) cursor = cursor.limit(options.limit);
      const docs = await cursor.toArray();
      return docs.map((d) => ({ ...d, _id: d._id?.toString() })) as unknown as IAgentSessionEvent[];
    }

    async getAgentSessionMaxSeq(conversationId: string): Promise<number> {
      const db = this.getTenantDb();
      const doc = await db
        .collection(COLLECTIONS.agentSessionEvents)
        .find({ conversationId })
        .sort({ seq: -1 })
        .limit(1)
        .project({ seq: 1 })
        .next();
      return typeof doc?.seq === 'number' ? doc.seq : 0;
    }

    async deleteAgentSessionEvents(conversationId: string): Promise<number> {
      const db = this.getTenantDb();
      const result = await db.collection(COLLECTIONS.agentSessionEvents).deleteMany({ conversationId });
      return result.deletedCount ?? 0;
    }

    async cleanupAgentSessionEventRetention(options: { olderThan: Date; batchSize?: number }): Promise<{ deletedCount: number }> {
      // The TTL index normally does this; the sweep covers a deployment whose
      // TTL monitor is off (some Cosmos tiers) and costs one indexed delete.
      const db = this.getTenantDb();
      const result = await db
        .collection(COLLECTIONS.agentSessionEvents)
        .deleteMany({ expiresAt: { $lt: options.olderThan } });
      return { deletedCount: result.deletedCount ?? 0 };
    }

    // ── Agent pending actions ────────────────────────────────────

    async createAgentPendingActions(
      actions: Array<Omit<IAgentPendingAction, '_id'>>,
    ): Promise<IAgentPendingAction[]> {
      if (actions.length === 0) return [];
      const db = this.getTenantDb();
      await ensureTenantCollectionIndexes(db, COLLECTIONS.agentPendingActions);
      const docs = actions.map((action) => ({ ...action, _id: `act_${randomUUID().replace(/-/g, '').slice(0, 24)}` }));
      await db.collection(COLLECTIONS.agentPendingActions).insertMany(docs as never[]);
      return docs as unknown as IAgentPendingAction[];
    }

    async findAgentPendingActionById(id: string): Promise<IAgentPendingAction | null> {
      const db = this.getTenantDb();
      const doc = await db.collection(COLLECTIONS.agentPendingActions).findOne({ _id: id as never });
      return doc ? ({ ...doc, _id: String(doc._id) } as unknown as IAgentPendingAction) : null;
    }

    async listAgentPendingActions(
      conversationId: string,
      options?: { status?: IAgentPendingAction['status'] },
    ): Promise<IAgentPendingAction[]> {
      const db = this.getTenantDb();
      const filter: Record<string, unknown> = { conversationId };
      if (options?.status) filter.status = options.status;
      const docs = await db.collection(COLLECTIONS.agentPendingActions).find(filter).sort({ requestedAt: 1 }).toArray();
      return docs.map((d) => ({ ...d, _id: String(d._id) })) as unknown as IAgentPendingAction[];
    }

    async updateAgentPendingAction(
      id: string,
      data: Partial<Omit<IAgentPendingAction, '_id' | 'tenantId' | 'projectId' | 'conversationId'>>,
      options?: { onlyIfStatus?: IAgentPendingAction['status'] },
    ): Promise<IAgentPendingAction | null> {
      const db = this.getTenantDb();
      const set: Record<string, unknown> = { ...data };
      delete set._id;
      const doc = await db.collection(COLLECTIONS.agentPendingActions).findOneAndUpdate(
        { _id: id as never, status: options?.onlyIfStatus ?? 'pending' },
        { $set: set },
        { returnDocument: 'after' },
      );
      return doc ? ({ ...doc, _id: String(doc._id) } as unknown as IAgentPendingAction) : null;
    }

    async listExpiredAgentPendingActions(now: Date, limit = 100): Promise<IAgentPendingAction[]> {
      const db = this.getTenantDb();
      const docs = await db
        .collection(COLLECTIONS.agentPendingActions)
        .find({ status: 'pending', expiresAt: { $lt: now } })
        .sort({ expiresAt: 1 })
        .limit(limit)
        .toArray();
      return docs.map((d) => ({ ...d, _id: String(d._id) })) as unknown as IAgentPendingAction[];
    }

    async listPendingAgentActions(limit = 100): Promise<IAgentPendingAction[]> {
      const db = this.getTenantDb();
      const docs = await db
        .collection(COLLECTIONS.agentPendingActions)
        .find({ status: 'pending' })
        .sort({ requestedAt: 1 })
        .limit(limit)
        .toArray();
      return docs.map((d) => ({ ...d, _id: String(d._id) })) as unknown as IAgentPendingAction[];
    }

    async deleteAgentPendingActions(conversationId: string): Promise<number> {
      const db = this.getTenantDb();
      const result = await db.collection(COLLECTIONS.agentPendingActions).deleteMany({ conversationId });
      return result.deletedCount ?? 0;
    }

    // ── Message feedback ─────────────────────────────────────────

    private toFeedback(doc: Record<string, unknown>): IAgentMessageFeedback {
      return { ...doc, _id: String(doc._id) } as unknown as IAgentMessageFeedback;
    }

    private feedbackFilter(filter: AgentMessageFeedbackFilter): Record<string, unknown> {
      const query: Record<string, unknown> = { projectId: filter.projectId, agentKey: filter.agentKey };
      if (filter.rating) query.rating = filter.rating;
      if (filter.portalId) query.portalId = filter.portalId;
      if (filter.reason) query.reasons = filter.reason;
      if (filter.hasComment) query.comment = { $exists: true, $nin: [null, ''] };
      if (filter.from || filter.to) {
        query.createdAt = { ...(filter.from ? { $gte: filter.from } : {}), ...(filter.to ? { $lte: filter.to } : {}) };
      }
      return query;
    }

    async upsertAgentMessageFeedback(
      feedback: Omit<IAgentMessageFeedback, '_id' | 'createdAt' | 'updatedAt' | 'removedAt'>,
    ): Promise<{ feedback: IAgentMessageFeedback; created: boolean }> {
      const db = this.getTenantDb();
      await ensureTenantCollectionIndexes(db, COLLECTIONS.agentMessageFeedback);
      const now = new Date();
      const { conversationId, messageId, userId } = feedback;
      const set: Record<string, unknown> = {
        tenantId: feedback.tenantId,
        projectId: feedback.projectId,
        agentKey: feedback.agentKey,
        agentVersion: feedback.agentVersion ?? null,
        messageIndex: feedback.messageIndex,
        channel: feedback.channel,
        rating: feedback.rating,
        reasons: feedback.reasons ?? [],
        updatedAt: now,
        removedAt: null,
      };
      const unset: Record<string, ''> = {};
      if (feedback.portalId) set.portalId = feedback.portalId; else unset.portalId = '';
      if (feedback.comment) set.comment = feedback.comment; else unset.comment = '';
      const coll = db.collection(COLLECTIONS.agentMessageFeedback);
      const doc = await coll.findOneAndUpdate(
        { conversationId, messageId, userId },
        {
          $set: set,
          ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
          $setOnInsert: { _id: `fb_${randomUUID().replace(/-/g, '').slice(0, 24)}` as never, createdAt: now },
        },
        { upsert: true, returnDocument: 'after', includeResultMetadata: true },
      );
      const stored = doc.value as Record<string, unknown>;
      return { feedback: this.toFeedback(stored), created: doc.lastErrorObject?.updatedExisting !== true };
    }

    async findAgentMessageFeedback(conversationId: string, messageId: string, userId: string): Promise<IAgentMessageFeedback | null> {
      const doc = await this.getTenantDb().collection(COLLECTIONS.agentMessageFeedback).findOne({ conversationId, messageId, userId });
      return doc ? this.toFeedback(doc) : null;
    }

    async deleteAgentMessageFeedback(conversationId: string, messageId: string, userId: string): Promise<boolean> {
      const result = await this.getTenantDb().collection(COLLECTIONS.agentMessageFeedback).deleteOne({ conversationId, messageId, userId });
      return (result.deletedCount ?? 0) > 0;
    }

    async listAgentMessageFeedbackByConversation(conversationId: string, options?: { userId?: string }): Promise<IAgentMessageFeedback[]> {
      const docs = await this.getTenantDb()
        .collection(COLLECTIONS.agentMessageFeedback)
        .find({ conversationId, ...(options?.userId ? { userId: options.userId } : {}) })
        .sort({ messageIndex: 1, createdAt: 1 })
        .toArray();
      return docs.map((doc) => this.toFeedback(doc));
    }

    async listAgentMessageFeedback(
      filter: AgentMessageFeedbackFilter,
      options?: { limit?: number; skip?: number },
    ): Promise<{ items: IAgentMessageFeedback[]; total: number }> {
      const coll = this.getTenantDb().collection(COLLECTIONS.agentMessageFeedback);
      const query = this.feedbackFilter(filter);
      const limit = Math.max(1, Math.min(options?.limit ?? 50, 200));
      const skip = Math.max(0, options?.skip ?? 0);
      const [total, docs] = await Promise.all([
        coll.countDocuments(query),
        coll.find(query).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).toArray(),
      ]);
      return { items: docs.map((doc) => this.toFeedback(doc)), total };
    }

    async aggregateAgentMessageFeedback(filter: AgentMessageFeedbackFilter): Promise<AgentMessageFeedbackTotals> {
      const coll = this.getTenantDb().collection(COLLECTIONS.agentMessageFeedback);
      const query = this.feedbackFilter(filter);
      const [counts] = await coll.aggregate<{ up: number; down: number; withComment: number }>([
        { $match: query },
        {
          $group: {
            _id: null,
            up: { $sum: { $cond: [{ $eq: ['$rating', 'up'] }, 1, 0] } },
            down: { $sum: { $cond: [{ $eq: ['$rating', 'down'] }, 1, 0] } },
            withComment: { $sum: { $cond: [{ $gt: [{ $strLenCP: { $ifNull: ['$comment', ''] } }, 0] }, 1, 0] } },
          },
        },
      ]).toArray();
      const reasonRows = await coll.aggregate<{ _id: string; cnt: number }>([
        { $match: query },
        { $unwind: '$reasons' },
        { $group: { _id: '$reasons', cnt: { $sum: 1 } } },
      ]).toArray();
      const reasons: Partial<Record<AgentFeedbackReason, number>> = {};
      for (const row of reasonRows) reasons[row._id as AgentFeedbackReason] = row.cnt;
      return { up: counts?.up ?? 0, down: counts?.down ?? 0, withComment: counts?.withComment ?? 0, reasons };
    }

    async markAgentMessageFeedbackRemoved(conversationId: string, fromIndex: number, at: Date = new Date()): Promise<number> {
      const result = await this.getTenantDb().collection(COLLECTIONS.agentMessageFeedback).updateMany(
        { conversationId, messageIndex: { $gte: fromIndex }, $or: [{ removedAt: null }, { removedAt: { $exists: false } }] },
        { $set: { removedAt: at } },
      );
      return result.modifiedCount;
    }

    async deleteAgentMessageFeedbackByConversation(conversationId: string): Promise<number> {
      const result = await this.getTenantDb().collection(COLLECTIONS.agentMessageFeedback).deleteMany({ conversationId });
      return result.deletedCount ?? 0;
    }
  };
}
