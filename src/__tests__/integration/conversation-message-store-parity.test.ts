/**
 * The message store on every provider (SQLite, MongoDB, and Postgres when PARITY_POSTGRES_URL is set): a conversation's
 * transcript is one row per message, each at its place (`seq`, no gaps) under a stable id, and the migration moves a
 * transcript kept inline on its conversation (before the message store) into it without changing a message's id and
 * drops the rotation setting of agents, with live appends going on and after a run that stopped half way. Moving
 * messages to the start of a transcript (the room merge's write) needs MongoDB transactions: its MongoDB cases run on a
 * replica set too. The room merge (Enterprise) has its own test: agent-rooms-merge-parity.
 */
import { Collection } from 'mongodb';
import { beforeEach, expect, it, vi } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import { messageIdOf } from '@/lib/database/provider/messageIds';
import { migrateConversationStore } from '@/lib/services/agents/conversationStoreMigration';
import { describeForEachProvider, describeOnMongoReplicaSet, parityKindOf } from './db-parity.helper';
import { at, holdNextMessageInsert, pause, say, writeLegacy } from './legacy-conversation-fields.helper';

const PROJECT = 'proj-store';
const AGENT = 'helper';

/** A fresh tenant per test, and a conversation maker on it. */
function useTenant(getDb: () => DatabaseProvider) {
  let tenantId = '';
  beforeEach(async () => {
    const slug = `ms-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const db = getDb();
    tenantId = String((await db.createTenant({ companyName: 'Store', slug, dbName: `tenant_${slug}`, licenseType: 'FREE', ownerId: 'u1' }))._id);
    await db.switchToTenant(`tenant_${slug}`);
  });
  return {
    tenantId: () => tenantId,
    newConversation: (extra: Record<string, unknown> = {}) => getDb().createAgentConversation({
      tenantId, projectId: PROJECT, agentKey: AGENT, title: 'Chat', metadata: { source: 'console' }, createdBy: 'u1', ...extra,
    }),
  };
}

/**
 * `db` as the migration sees it, with `before` / `after` run around each transcript placement (the migration's one
 * write per transcript): what a live writer does while the migration runs.
 */
function interceptPlacement(
  db: DatabaseProvider,
  before?: (conversationId: string) => Promise<void>,
  after?: (conversationId: string) => Promise<void>,
): DatabaseProvider {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'placeAgentConversationTranscriptHead') {
        return async (...args: Parameters<DatabaseProvider['placeAgentConversationTranscriptHead']>) => {
          await before?.(args[0]);
          const placed = await target.placeAgentConversationTranscriptHead(...args);
          await after?.(args[0]);
          return placed;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

type CollectionMethod = (this: Collection, ...args: unknown[]) => Promise<unknown>;

/**
 * MongoDB: the next insert into the message store writes its first `keep` rows, then waits for `release()`, then
 * fails with `fail`. Later inserts are untouched.
 */
function stallFirstMessageInsert(options: { keep: number; fail: Error }) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  const prototype = Collection.prototype as unknown as { insertMany: CollectionMethod };
  const original = prototype.insertMany;
  let used = false;
  const spy = vi.spyOn(prototype, 'insertMany').mockImplementation(async function (this: Collection, ...args: unknown[]) {
    if (used || this.collectionName !== 'agent_conversation_messages') return original.apply(this, args);
    used = true;
    const [docs, ...rest] = args as [unknown[], ...unknown[]];
    await original.apply(this, [docs.slice(0, options.keep), ...rest]);
    reach();
    await gate;
    throw options.fail;
  });
  return { reached, release, restore: () => spy.mockRestore() };
}

/**
 * MongoDB: the next call of `method` on `collection` fails with `error`; later calls are untouched. `failed()` says
 * whether it did.
 */
function failNextCall(method: 'updateOne' | 'deleteMany', collection: string, error: Error, matches: (args: unknown[]) => boolean = () => true) {
  const prototype = Collection.prototype as unknown as Record<typeof method, CollectionMethod>;
  const original = prototype[method];
  let failed = false;
  const spy = vi.spyOn(prototype, method).mockImplementation(async function (this: Collection, ...args: unknown[]) {
    if (!failed && this.collectionName === collection && matches(args)) {
      failed = true;
      throw error;
    }
    return original.apply(this, args);
  });
  return { failed: () => failed, restore: () => spy.mockRestore() };
}

/** A write that lets go of a writer hold. */
const isLettingGo = (args: unknown[]) => {
  const update = args[1] as { $unset?: Record<string, unknown> } | unknown[] | undefined;
  return !Array.isArray(update) && Boolean(update?.$unset && 'messageWriter' in update.$unset);
};

/**
 * MongoDB: holds the next call of `method` on `collection` that `matches` accepts until `release()`, then runs it: a
 * writer stalled right before that write. `reached` settles once it is held.
 */
function holdNextCall(method: 'updateOne' | 'deleteMany' | 'replaceOne', collection: string, matches: (args: unknown[]) => boolean = () => true) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  const prototype = Collection.prototype as unknown as Record<typeof method, CollectionMethod>;
  const original = prototype[method];
  let used = false;
  const spy = vi.spyOn(prototype, method).mockImplementation(async function (this: Collection, ...args: unknown[]) {
    if (!used && this.collectionName === collection && matches(args)) {
      used = true;
      reach();
      await gate;
    }
    return original.apply(this, args);
  });
  return { reached, release, restore: () => spy.mockRestore() };
}

/** A truncation's commit (the write that lowers the count). */
const isTruncationCommit = (args: unknown[]) => Array.isArray(args[1]) && JSON.stringify(args[1]).includes('"$min"');

/** An append's commit (the write that moves the count over its rows). */
const isAppendCommit = (args: unknown[]) => {
  const update = args[1] as { $set?: Record<string, unknown> } | unknown[] | undefined;
  return !Array.isArray(update) && Boolean(update?.$set && 'messageCount' in update.$set);
};

/** MongoDB: the hold's lease runs out now (as after WRITER_LEASE_MS): the next writer takes it over. */
const expireHold = (db: DatabaseProvider, id: string) => writeLegacy(db, 'agent_conversations', id, { 'messageWriter.until': new Date(0) });

/** MongoDB: the message rows of a conversation as stored, those past its end too, as [seq, content]. */
async function storedRows(db: DatabaseProvider, id: string): Promise<Array<[number, string]>> {
  const rows = await (db as unknown as { getTenantDb(): { collection(name: string): Collection } }).getTenantDb()
    .collection('agent_conversation_messages')
    .find({ conversationId: id })
    .sort({ seq: 1 })
    .toArray();
  return rows.map((row) => [Number(row.seq), String(row.content)]);
}

const listed = async (db: DatabaseProvider, id: string) => (await db.listAgentConversationMessages(id)).map((message) => [message.seq, message.content]);

/**
 * MongoDB: a writer that stalls past its hold's lease is taken over, then resumes. Whatever it sends then changes
 * nothing the transcript holds, and it does not report a write that is not there.
 */
function staleWriterCases(getDb: () => DatabaseProvider, newConversation: () => Promise<{ _id?: unknown }>) {
  it('MongoDB: a truncation that resumes after another writer appended commits nothing and removes nothing', async ({ skip }) => {
    const db = getDb();
    if (parityKindOf(db) !== 'mongodb') skip();
    const id = String((await newConversation())._id);
    await db.appendAgentConversationMessages(id, [say('user', 'q', 1)]);
    const stall = holdNextCall('updateOne', 'agent_conversations', isTruncationCommit);
    try {
      const truncation = db.truncateAgentConversationMessages(id, 0);
      await stall.reached;
      await expireHold(db, id);
      expect((await db.appendAgentConversationMessages(id, [say('user', 'b', 2)]))[0].seq).toBe(1);
      stall.release();
      await expect(truncation).rejects.toMatchObject({ code: 'message_store_busy' });
    } finally {
      stall.release();
      stall.restore();
    }
    expect(await listed(db, id)).toEqual([[0, 'q'], [1, 'b']]);
    expect((await db.findAgentConversationById(id))?.messageCount).toBe(2);
    expect(await storedRows(db, id)).toEqual([[0, 'q'], [1, 'b']]);
  });

  it('MongoDB: a truncation that removes its rows late leaves what was appended since', async ({ skip }) => {
    const db = getDb();
    if (parityKindOf(db) !== 'mongodb') skip();
    const id = String((await newConversation())._id);
    await db.appendAgentConversationMessages(id, [say('user', 'q', 1)]);
    const stall = holdNextCall('deleteMany', 'agent_conversation_messages');
    try {
      const truncation = db.truncateAgentConversationMessages(id, 0);
      await stall.reached;
      // Committed: the cut message is no longer read, and the next append takes its place.
      expect(await listed(db, id)).toEqual([]);
      expect((await db.appendAgentConversationMessages(id, [say('user', 'b', 2)]))[0].seq).toBe(0);
      stall.release();
      expect(await truncation).toBe(1);
    } finally {
      stall.release();
      stall.restore();
    }
    expect(await listed(db, id)).toEqual([[0, 'b']]);
    expect((await db.findAgentConversationById(id))?.messageCount).toBe(1);
    expect(await storedRows(db, id)).toEqual([[0, 'b']]);
  });

  it('MongoDB: an append that writes its rows after a truncation was committed brings nothing back', async ({ skip }) => {
    const db = getDb();
    if (parityKindOf(db) !== 'mongodb') skip();
    const id = String((await newConversation())._id);
    await db.appendAgentConversationMessages(id, [say('user', 'q', 1)]);
    const hold = holdNextMessageInsert();
    try {
      const stalled = db.appendAgentConversationMessages(id, [say('user', 'a', 2)]);
      await hold.reached;
      await expireHold(db, id);
      expect(await db.truncateAgentConversationMessages(id, 0)).toBe(1);
      hold.release();
      await expect(stalled).rejects.toMatchObject({ code: 'message_store_busy' });
    } finally {
      hold.release();
      hold.restore();
    }
    expect(await listed(db, id)).toEqual([]);
    expect((await db.findAgentConversationById(id))?.messageCount ?? 0).toBe(0);
    // The row it wrote is past the end: never read, and the next append removes it and writes in its place.
    expect((await db.appendAgentConversationMessages(id, [say('user', 'c', 3)]))[0].seq).toBe(0);
    expect((await db.appendAgentConversationMessages(id, [say('user', 'd', 4)]))[0].seq).toBe(1);
    expect(await listed(db, id)).toEqual([[0, 'c'], [1, 'd']]);
    expect(await storedRows(db, id)).toEqual([[0, 'c'], [1, 'd']]);
  });

  it('MongoDB: an append taken over after writing its rows does not report them as written', async ({ skip }) => {
    const db = getDb();
    if (parityKindOf(db) !== 'mongodb') skip();
    const id = String((await newConversation())._id);
    const stall = holdNextCall('updateOne', 'agent_conversations', isAppendCommit);
    try {
      const stalled = db.appendAgentConversationMessages(id, [say('user', 'a', 1)]);
      await stall.reached;
      await expireHold(db, id);
      expect((await db.appendAgentConversationMessages(id, [say('user', 'b', 2)]))[0].seq).toBe(0);
      stall.release();
      await expect(stalled).rejects.toMatchObject({ code: 'message_store_busy' });
    } finally {
      stall.release();
      stall.restore();
    }
    expect(await listed(db, id)).toEqual([[0, 'b']]);
    expect((await db.findAgentConversationById(id))?.messageCount).toBe(1);
    expect(await storedRows(db, id)).toEqual([[0, 'b']]);
  });

  it('MongoDB: an edit that resumes after another edit of the message does not write over it', async ({ skip }) => {
    const db = getDb();
    if (parityKindOf(db) !== 'mongodb') skip();
    const id = String((await newConversation())._id);
    const [question] = await db.appendAgentConversationMessages(id, [say('user', 'q', 1)]);
    const stall = holdNextCall('replaceOne', 'agent_conversation_messages');
    try {
      const stalled = db.replaceAgentConversationMessage(id, 0, { ...question, content: 'first edit' });
      await stall.reached;
      await expireHold(db, id);
      expect(await db.replaceAgentConversationMessage(id, 0, { ...question, content: 'second edit' })).toBe(true);
      stall.release();
      await expect(stalled).rejects.toMatchObject({ code: 'message_store_busy' });
    } finally {
      stall.release();
      stall.restore();
    }
    expect(await db.findAgentConversationMessage(id, { seq: 0 })).toMatchObject({ id: question.id, content: 'second edit' });
  });
}

/** Prepending writes the given messages before the held ones, keeping every id and the last activity. */
async function expectPrepend(db: DatabaseProvider, id: string): Promise<void> {
  const later = await db.appendAgentConversationMessages(id, [say('user', 'later', 30)]);
  const written = await db.prependAgentConversationMessages(id, [{ ...say('user', 'early', 1), id: 'msg_early' }, say('assistant', 'reply', 2)]);
  expect(written).toBe(2);
  const all = await db.listAgentConversationMessages(id);
  expect(all.map((message) => [message.seq, message.content])).toEqual([[0, 'early'], [1, 'reply'], [2, 'later']]);
  expect(all[0].id).toBe('msg_early');
  expect(all[2].id).toBe(later[0].id);
  const conversation = await db.findAgentConversationById(id);
  expect(conversation?.messageCount).toBe(3);
  expect(new Date(conversation!.lastMessageAt!).toISOString()).toBe(at(30).toISOString());
  // A turn appends after them.
  expect((await db.appendAgentConversationMessages(id, [say('assistant', 'next', 31)]))[0].seq).toBe(3);
}

/**
 * Messages a prepend finds in the conversation already (another run of the room merge moved them first) are not written
 * twice: of two prepends at once one writes them, the other is refused, and so is a later one.
 */
async function expectPrependOnce(db: DatabaseProvider, id: string): Promise<void> {
  const later = await db.appendAgentConversationMessages(id, [say('user', 'later', 30)]);
  const moved = [{ ...say('user', 'early', 1), id: 'msg_early' }, { ...say('assistant', 'reply', 2), id: 'msg_reply' }];
  const results = await Promise.allSettled([db.prependAgentConversationMessages(id, moved), db.prependAgentConversationMessages(id, moved)]);
  expect(results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []))).toEqual([2]);
  expect(results.flatMap((result) => (result.status === 'rejected' ? [(result.reason as { code?: unknown }).code] : [])))
    .toEqual(['message_store_already_present']);
  await expect(db.prependAgentConversationMessages(id, moved)).rejects.toMatchObject({ code: 'message_store_already_present' });
  const all = await db.listAgentConversationMessages(id);
  expect(all.map((message) => [message.seq, message.id, message.content]))
    .toEqual([[0, 'msg_early', 'early'], [1, 'msg_reply', 'reply'], [2, later[0].id, 'later']]);
  expect((await db.findAgentConversationById(id))?.messageCount).toBe(3);
}

describeForEachProvider('The message store', (getDb) => {
  const { tenantId, newConversation } = useTenant(getDb);

  it('appends at the next places, with ids, and keeps no gap when writers append at the same time', async () => {
    const db = getDb();
    const id = String((await newConversation())._id);
    const first = await db.appendAgentConversationMessages(id, [say('user', 'hi', 1), say('assistant', 'hello', 2)]);
    expect(first.map((message) => message.seq)).toEqual([0, 1]);
    expect(first[0].id).toBe(messageIdOf(id, 0, say('user', 'hi', 1)));

    await Promise.all([3, 4, 5, 6, 7].map((minute) => db.appendAgentConversationMessages(id, [say('user', `m${minute}`, minute)])));
    const all = await db.listAgentConversationMessages(id);
    expect(all.map((message) => message.seq)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(new Set(all.map((message) => message.id)).size).toBe(7);
    expect((await db.findAgentConversationById(id))?.messageCount).toBe(7);

    expect((await db.listAgentConversationMessages(id, { latest: true, limit: 2 })).map((message) => message.seq)).toEqual([5, 6]);
    expect((await db.findAgentConversationMessage(id, { id: first[1].id }))).toMatchObject({ seq: 1, content: 'hello' });
  });

  it('keeps what was stored, and only that, when an append fails', async () => {
    const db = getDb();
    const id = String((await newConversation())._id);
    if (parityKindOf(db) !== 'mongodb') {
      // SQL: a row in the place the next append takes (written there by another writer): the append's transaction is
      // undone.
      await db.placeAgentConversationTranscriptHead(id, [{ ...say('user', 'theirs', 1), id: 'msg_theirs' }]);
      await expect(db.appendAgentConversationMessages(id, [say('user', 'mine', 2)])).rejects.toThrow();
      expect((await db.listAgentConversationMessages(id)).map((message) => [message.seq, message.id])).toEqual([[0, 'msg_theirs']]);
      expect((await db.findAgentConversationById(id))?.messageCount ?? 0).toBe(0);
      return;
    }
    // MongoDB: an append that wrote the first of its two rows, then failed. The earlier message stays; the row it
    // wrote is past the end (never read) until the next append writes over it.
    const [theirs] = await db.appendAgentConversationMessages(id, [say('user', 'theirs', 1)]);
    const stall = stallFirstMessageInsert({ keep: 1, fail: new Error('insert outage') });
    stall.release();
    try {
      await expect(db.appendAgentConversationMessages(id, [say('user', 'mine', 2), say('user', 'mine too', 3)])).rejects.toThrow('insert outage');
    } finally {
      stall.restore();
    }
    expect((await db.listAgentConversationMessages(id)).map((message) => [message.seq, message.id])).toEqual([[0, theirs.id]]);
    expect((await db.findAgentConversationById(id))?.messageCount).toBe(1);
    expect((await db.appendAgentConversationMessages(id, [say('user', 'next', 4)]))[0].seq).toBe(1);
    expect(await storedRows(db, id)).toEqual([[0, 'theirs'], [1, 'next']]);
  });

  it('MongoDB: reads nothing past the end of the transcript, and the next append writes over it', async ({ skip }) => {
    const db = getDb();
    if (parityKindOf(db) !== 'mongodb') skip();
    const id = String((await newConversation())._id);
    // A row no commit counts (what a writer that lost its hold may leave).
    await (db as unknown as { getTenantDb(): { collection(name: string): Collection } }).getTenantDb()
      .collection('agent_conversation_messages')
      .insertOne({ tenantId: tenantId(), projectId: PROJECT, conversationId: id, seq: 0, messageId: 'msg_stray', role: 'user', content: 'stray words', timestamp: at(1) });
    expect(await db.listAgentConversationMessages(id)).toEqual([]);
    expect(await db.findAgentConversationMessage(id, { id: 'msg_stray' })).toBeNull();
    expect(await db.findAgentConversationMessage(id, { seq: 0 })).toBeNull();
    expect(await db.listAgentConversationMessageTallies([id])).toEqual({ [id]: [] });
    expect(await db.searchAgentConversations({ projectId: PROJECT, search: 'stray words' })).toEqual([]);
    expect(await db.replaceAgentConversationMessage(id, 0, say('user', 'edited', 2))).toBe(false);
    const [mine] = await db.appendAgentConversationMessages(id, [say('user', 'mine', 3)]);
    expect(mine.seq).toBe(0);
    expect((await db.listAgentConversationMessages(id)).map((message) => message.id)).toEqual([mine.id]);
    expect(await storedRows(db, id)).toEqual([[0, 'mine']]);
  });

  staleWriterCases(getDb, newConversation);

  it('does not write over a message that moved since it was read', async () => {
    const db = getDb();
    const id = String((await newConversation())._id);
    const [first, second] = await db.appendAgentConversationMessages(id, [say('user', 'q', 1), say('assistant', 'a', 2)]);
    // A writer that read `first` at place 1 (before earlier messages went in front of it) writes it back there.
    expect(await db.replaceAgentConversationMessage(id, 1, { ...first, content: 'edited' })).toBe(false);
    expect((await db.findAgentConversationMessage(id, { seq: 1 }))).toMatchObject({ id: second.id, content: 'a' });
    // Its own place, and a new id (a regenerated answer), are written.
    expect(await db.replaceAgentConversationMessage(id, 0, { ...first, content: 'edited' })).toBe(true);
    expect(await db.replaceAgentConversationMessage(id, 1, { ...say('assistant', 'again', 3), id: 'msg_new' })).toBe(true);
    expect((await db.listAgentConversationMessages(id)).map((message) => [message.id, message.content])).toEqual([[first.id, 'edited'], ['msg_new', 'again']]);
  });

  it('prepends before the messages it holds (MongoDB: only with transactions)', async () => {
    const db = getDb();
    const id = String((await newConversation())._id);
    if (parityKindOf(db) !== 'mongodb') {
      await expectPrepend(db, id);
      return;
    }
    // A standalone mongod has no transactions: nothing is written.
    await db.appendAgentConversationMessages(id, [say('user', 'later', 30)]);
    await expect(db.prependAgentConversationMessages(id, [say('user', 'early', 1)])).rejects.toMatchObject({ code: 'message_store_transactions_required' });
    expect((await db.listAgentConversationMessages(id)).map((message) => [message.seq, message.content])).toEqual([[0, 'later']]);
    expect((await db.findAgentConversationById(id))?.messageCount).toBe(1);
  });

  it('writes messages a prepend finds there already only once (MongoDB: on a replica set, below)', async ({ skip }) => {
    const db = getDb();
    if (parityKindOf(db) === 'mongodb') skip();
    await expectPrependOnce(db, String((await newConversation())._id));
  });

  it('moves an inline transcript into the places it had, before what was written since, and raises the spend', async () => {
    const db = getDb();
    const id = String((await newConversation({ spentUsd: 0.01 }))._id);
    const inline = [say('user', 'old question', 1), say('assistant', 'old answer', 2, { usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.5 } })];
    await writeLegacy(db, 'agent_conversations', id, { messages: inline });
    // A turn after the release, before the migration ran: it goes after the inline messages' places, and its spend
    // counts the inline answers as the floor.
    const since = await db.appendAgentConversationMessages(id, [say('user', 'new question', 10), say('assistant', 'new answer', 11, { usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.25 } })]);
    expect(since.map((message) => message.seq)).toEqual([2, 3]);
    expect(since[0].id).toBe(messageIdOf(id, 2, say('user', 'new question', 10)));
    await db.addAgentConversationSpend(id, { addUsd: 0.25, atLeastUsd: 0.01 });

    expect((await db.listInlineAgentConversationTranscripts({ limit: 10 })).map((row) => row.conversationId)).toEqual([id]);
    const dry = await migrateConversationStore(db, { apply: false });
    expect(dry.transcripts).toMatchObject({ conversations: 1, messages: 2 });
    expect(await db.listAgentConversationMessages(id)).toHaveLength(2);

    const report = await migrateConversationStore(db, { apply: true });
    // (the turn's spend already stood on the inline answers: nothing to raise)
    expect(report.transcripts).toMatchObject({ conversations: 1, messages: 2, alreadyMoved: 0, spendRaised: 0, conflicts: 0 });
    expect(report.held).toBeUndefined();
    const all = await db.listAgentConversationMessages(id);
    expect(all.map((message) => [message.seq, message.content])).toEqual([[0, 'old question'], [1, 'old answer'], [2, 'new question'], [3, 'new answer']]);
    expect(all[0].id).toBe(messageIdOf(id, 0, inline[0]));
    expect(all[1].id).toBe(messageIdOf(id, 1, inline[1]));
    expect(all[2].id).toBe(since[0].id);
    const conversation = await db.findAgentConversationById(id);
    expect(conversation?.messageCount).toBe(4);
    expect(conversation?.spentUsd).toBeCloseTo(0.75, 8);
    expect(conversation).not.toHaveProperty('messages');
    expect(await db.listInlineAgentConversationTranscripts({ limit: 10 })).toEqual([]);
    // A turn after the migration appends after them all.
    expect((await db.appendAgentConversationMessages(id, [say('user', 'next', 12)]))[0].seq).toBe(4);

    // Again: nothing left to move.
    expect((await migrateConversationStore(db, { apply: true })).transcripts.conversations).toBe(0);
  });

  it('counts a live answer once, whether its spend settles before or after the migration drops the transcript', async () => {
    const db = getDb();
    const legacy = [say('user', 'q', 1), say('assistant', 'a', 2, { usage: { inputTokens: 1, outputTokens: 1, costUsd: 10 } })];
    const live = [say('user', 'q2', 10), say('assistant', 'a2', 11, { usage: { inputTokens: 1, outputTokens: 1, costUsd: 3 } })];
    const settle = (id: string) => db.addAgentConversationSpend(id, { addUsd: 3, atLeastUsd: 0 });
    const spent = async (id: string) => (await db.findAgentConversationById(id))?.spentUsd;
    const before = String((await newConversation({ spentUsd: 0 }))._id);
    const after = String((await newConversation({ spentUsd: 0 }))._id);
    const between = String((await newConversation({ spentUsd: 0 }))._id);
    for (const id of [before, after, between]) await writeLegacy(db, 'agent_conversations', id, { messages: legacy });

    // Settled before the migration ran.
    await db.appendAgentConversationMessages(before, live);
    await settle(before);
    // Appended before the migration ran, settled after it.
    await db.appendAgentConversationMessages(after, live);
    // Appended and settled while the migration ran: after it read the transcript, before it moved it.
    const migrating = interceptPlacement(db, async (id) => {
      if (id !== between) return;
      await db.appendAgentConversationMessages(between, live);
      await settle(between);
    });
    const report = await migrateConversationStore(migrating, { apply: true });
    expect(report.transcripts).toMatchObject({ conversations: 3, conflicts: 0, spendRaised: 1 });
    await settle(after);

    for (const id of [before, after, between]) {
      expect(await spent(id)).toBeCloseTo(13, 8);
      expect((await db.listAgentConversationMessages(id)).map((message) => message.content)).toEqual(['q', 'a', 'q2', 'a2']);
    }
  });

  it('keeps a truncation made right after the transcript moved: the next append follows the rows left', async () => {
    const db = getDb();
    const id = String((await newConversation())._id);
    await writeLegacy(db, 'agent_conversations', id, { messages: [say('user', 'q', 1), say('assistant', 'a', 2)] });
    // An edit cuts the transcript after its first message as soon as the migration has moved it.
    const migrating = interceptPlacement(db, undefined, async (conversationId) => {
      await db.truncateAgentConversationMessages(conversationId, 1);
    });
    expect((await migrateConversationStore(migrating, { apply: true })).transcripts).toMatchObject({ conversations: 1, conflicts: 0 });
    expect((await db.findAgentConversationById(id))?.messageCount).toBe(1);
    expect((await db.appendAgentConversationMessages(id, [say('assistant', 'again', 3)]))[0].seq).toBe(1);
    expect((await db.listAgentConversationMessages(id)).map((message) => [message.seq, message.content])).toEqual([[0, 'q'], [1, 'again']]);
    expect(await db.listInlineAgentConversationTranscripts({ limit: 10 })).toEqual([]);
  });

  it('MongoDB: the next append removes what a failed append wrote, after a removal that failed too', async ({ skip }) => {
    const db = getDb();
    if (parityKindOf(db) !== 'mongodb') skip();
    const id = String((await newConversation())._id);
    // An append writes the first of its two rows, then fails: the row stays past the end, where nothing reads it.
    const stall = stallFirstMessageInsert({ keep: 1, fail: new Error('insert outage') });
    stall.release();
    try {
      await expect(db.appendAgentConversationMessages(id, [say('user', 'lost', 1), say('user', 'lost too', 2)])).rejects.toThrow('insert outage');
    } finally {
      stall.restore();
    }
    expect(await listed(db, id)).toEqual([]);
    expect(await storedRows(db, id)).toEqual([[0, 'lost']]);
    // The next append cannot remove it, and fails; the one after removes it and writes in its place.
    const outage = failNextCall('deleteMany', 'agent_conversation_messages', new Error('cleanup outage'));
    try {
      await expect(db.appendAgentConversationMessages(id, [say('user', 'next', 3)])).rejects.toThrow('cleanup outage');
    } finally {
      outage.restore();
    }
    expect(outage.failed()).toBe(true);
    expect((await db.appendAgentConversationMessages(id, [say('user', 'next', 3)]))[0].seq).toBe(0);
    expect(await listed(db, id)).toEqual([[0, 'next']]);
    expect((await db.findAgentConversationById(id))?.messageCount).toBe(1);
    expect(await storedRows(db, id)).toEqual([[0, 'next']]);
  });

  it('MongoDB: a writer that resumes after its hold was taken over does not undo what the next writer relied on', async ({ skip }) => {
    const db = getDb();
    if (parityKindOf(db) !== 'mongodb') skip();
    const id = String((await newConversation())._id);
    const stall = stallFirstMessageInsert({ keep: 1, fail: new Error('insert outage') });
    try {
      // Writer A writes the first of its two rows and stalls past its lease.
      const stalled = db.appendAgentConversationMessages(id, [say('user', 'a1', 1), say('user', 'a2', 2)]);
      await stall.reached;
      await writeLegacy(db, 'agent_conversations', id, { 'messageWriter.until': new Date(0) });
      // Writer B takes the hold over, removes A's row and appends.
      expect((await db.appendAgentConversationMessages(id, [say('user', 'b', 3)])).map((message) => message.seq)).toEqual([0]);
      // A resumes and fails.
      stall.release();
      await expect(stalled).rejects.toThrow('insert outage');
    } finally {
      stall.release();
      stall.restore();
    }
    expect((await db.listAgentConversationMessages(id)).map((message) => [message.seq, message.content])).toEqual([[0, 'b']]);
    expect((await db.findAgentConversationById(id))?.messageCount).toBe(1);
    expect((await db.appendAgentConversationMessages(id, [say('user', 'c', 4)]))[0].seq).toBe(1);
  });

  it('MongoDB: a failed append that cannot let go of its hold leaves nothing to read, and the next writer goes on after the lease', async ({ skip }) => {
    const db = getDb();
    if (parityKindOf(db) !== 'mongodb') skip();
    const id = String((await newConversation())._id);
    // Two of three rows written, then the insert fails, and so does letting go of the hold.
    const stall = stallFirstMessageInsert({ keep: 2, fail: new Error('insert outage') });
    stall.release();
    const outage = failNextCall('updateOne', 'agent_conversations', new Error('outage'), isLettingGo);
    try {
      await expect(db.appendAgentConversationMessages(id, [say('user', 'x1', 1), say('user', 'x2', 2), say('user', 'x3', 3)])).rejects.toThrow('insert outage');
    } finally {
      stall.restore();
      outage.restore();
    }
    expect(outage.failed()).toBe(true);
    expect(await listed(db, id)).toEqual([]);
    // The hold runs out (as after WRITER_LEASE_MS); the next append removes the failed append's rows and writes.
    await expireHold(db, id);
    expect((await db.appendAgentConversationMessages(id, [say('user', 'next', 4)]))[0].seq).toBe(0);
    expect(await listed(db, id)).toEqual([[0, 'next']]);
    expect((await db.findAgentConversationById(id))?.messageCount).toBe(1);
    expect(await storedRows(db, id)).toEqual([[0, 'next']]);
  });

  it('refuses every message write to a room the merge has fenced, and hides it until it is unfenced', async () => {
    const db = getDb();
    const id = String((await newConversation())._id);
    const [first] = await db.appendAgentConversationMessages(id, [say('user', 'q', 1), say('assistant', 'a', 2)]);
    const quiet = { turnQuietSince: new Date() };
    expect(await db.removeMergedAgentConversation(id)).toBe(false);

    expect(await db.fenceAgentConversationForMerge(id, 'target-1', quiet)).toBe('fenced');
    expect(await db.fenceAgentConversationForMerge(id, 'target-1', quiet)).toBe('fenced');
    expect(await db.fenceAgentConversationForMerge(id, 'target-2', quiet)).toBe('busy');
    expect(await db.fenceAgentConversationForMerge('000000000000000000000000', 'target-1', quiet)).toBe('missing');
    await expect(db.appendAgentConversationMessages(id, [say('user', 'late', 3)])).rejects.toMatchObject({ code: 'conversation_merging' });
    await expect(db.replaceAgentConversationMessage(id, 0, { ...first, content: 'edited' })).rejects.toMatchObject({ code: 'conversation_merging' });
    await expect(db.truncateAgentConversationMessages(id, 1)).rejects.toMatchObject({ code: 'conversation_merging' });
    expect(await db.findAgentConversationById(id)).toBeNull();
    expect((await db.listAgentConversationMessages(id)).map((message) => message.content)).toEqual(['q', 'a']);

    await db.unfenceAgentConversationForMerge(id, 'target-2');
    expect(await db.findAgentConversationById(id)).toBeNull();
    await db.unfenceAgentConversationForMerge(id, 'target-1');
    expect((await db.findAgentConversationById(id))?.messageCount).toBe(2);
    expect((await db.appendAgentConversationMessages(id, [say('user', 'late', 3)]))[0].seq).toBe(2);

    expect(await db.fenceAgentConversationForMerge(id, 'target-1', quiet)).toBe('fenced');
    expect(await db.removeMergedAgentConversation(id)).toBe(true);
    expect(await db.listAgentConversationMessages(id)).toEqual([]);
    expect(await db.fenceAgentConversationForMerge(id, 'target-1', quiet)).toBe('missing');
  });

  it('does not fence a room while a turn runs in it', async () => {
    const db = getDb();
    const id = String((await newConversation())._id);
    await db.updateAgentConversationRuntime(id, { runtimeStatus: 'running', runtimeTurnId: 'turn-1' });
    // The room was active within the window a turn may run.
    expect(await db.fenceAgentConversationForMerge(id, 'target-1', { turnQuietSince: new Date(Date.now() - 60_000) })).toBe('busy');
    expect(await db.findAgentConversationById(id)).not.toBeNull();
    // A room that says running but has been quiet for longer than a turn may run: the turn is gone.
    expect(await db.fenceAgentConversationForMerge(id, 'target-1', { turnQuietSince: new Date(Date.now() + 60_000) })).toBe('fenced');
    await db.unfenceAgentConversationForMerge(id, 'target-1');
    // A turn that ended.
    await db.updateAgentConversationRuntime(id, { runtimeStatus: 'idle' });
    expect(await db.fenceAgentConversationForMerge(id, 'target-1', { turnQuietSince: new Date(Date.now() - 60_000) })).toBe('fenced');
  });

  it('MongoDB: a failed append that a successful one waited for leaves no gap', async ({ skip }) => {
    const db = getDb();
    if (parityKindOf(db) !== 'mongodb') skip();
    const id = String((await newConversation())._id);
    await db.appendAgentConversationMessages(id, [say('user', 'first', 1)]);
    const hold = holdNextMessageInsert({ fail: new Error('insert failed') });
    try {
      const failing = db.appendAgentConversationMessages(id, [say('user', 'lost', 2)]);
      await hold.reached;
      // A second writer comes while the first holds its place.
      const succeeding = db.appendAgentConversationMessages(id, [say('user', 'second', 3)]);
      await pause(100);
      hold.release();
      await expect(failing).rejects.toThrow('insert failed');
      expect((await succeeding).map((message) => message.seq)).toEqual([1]);
    } finally {
      hold.release();
      hold.restore();
    }
    expect((await db.listAgentConversationMessages(id)).map((message) => [message.seq, message.content])).toEqual([[0, 'first'], [1, 'second']]);
    expect((await db.findAgentConversationById(id))?.messageCount).toBe(2);
    expect((await db.appendAgentConversationMessages(id, [say('user', 'third', 4)]))[0].seq).toBe(2);
  });

  it('sets the count and last activity of a conversation that had no turn since the release', async () => {
    const db = getDb();
    const id = String((await newConversation())._id);
    await writeLegacy(db, 'agent_conversations', id, { messages: [say('user', 'q', 1), say('assistant', 'a', 2)] });
    await migrateConversationStore(db, { apply: true });
    const conversation = await db.findAgentConversationById(id);
    expect(conversation?.messageCount).toBe(2);
    expect(new Date(conversation!.lastMessageAt!).toISOString()).toBe(at(2).toISOString());
    expect((await db.appendAgentConversationMessages(id, [say('user', 'next', 3)]))[0].seq).toBe(2);
  });

  it('does not copy a transcript twice when a run stopped before dropping the inline copy', async () => {
    const db = getDb();
    const id = String((await newConversation())._id);
    const inline = [say('user', 'q', 1), say('assistant', 'a', 2)];
    await writeLegacy(db, 'agent_conversations', id, { messages: inline });
    await db.placeAgentConversationTranscriptHead(id, inline.map((message, index) => ({ ...message, id: messageIdOf(id, index, message) })));

    const report = await migrateConversationStore(db, { apply: true });
    expect(report.transcripts).toMatchObject({ conversations: 1, alreadyMoved: 1, messages: 0 });
    expect((await db.listAgentConversationMessages(id)).map((message) => message.content)).toEqual(['q', 'a']);
  });

  it('finishes a copy that stopped half way, and drops the inline copy only then', async () => {
    const db = getDb();
    const id = String((await newConversation())._id);
    const inline = [say('user', 'question', 1), say('assistant', 'answer', 2)];
    await writeLegacy(db, 'agent_conversations', id, { messages: inline });
    // A run that wrote the question and stopped.
    await db.placeAgentConversationTranscriptHead(id, [{ ...inline[0], id: messageIdOf(id, 0, inline[0]) }]);

    const report = await migrateConversationStore(db, { apply: true });
    expect(report.transcripts).toMatchObject({ conversations: 1, alreadyMoved: 0, messages: 1, conflicts: 0 });
    const all = await db.listAgentConversationMessages(id);
    expect(all.map((message) => [message.seq, message.content])).toEqual([[0, 'question'], [1, 'answer']]);
    expect(all[1].id).toBe(messageIdOf(id, 1, inline[1]));
    expect(await db.listInlineAgentConversationTranscripts({ limit: 10 })).toEqual([]);
    expect((await db.findAgentConversationById(id))?.messageCount).toBe(2);
  });

  it('leaves a transcript inline when its places hold other messages, and holds the steps after it', async () => {
    const db = getDb();
    const id = String((await newConversation())._id);
    const rotated = String((await newConversation({ scopeKind: 'user', scopeSubject: 'u1', ownerUserId: 'u1' }))._id);
    await writeLegacy(db, 'agent_conversations', rotated, { rotatedFrom: id });
    const inline = [say('user', 'q', 1), say('assistant', 'a', 2)];
    await writeLegacy(db, 'agent_conversations', id, { messages: inline });
    await db.placeAgentConversationTranscriptHead(id, [{ ...say('user', 'other', 1), id: 'msg_other' }]);

    const report = await migrateConversationStore(db, { apply: true });
    expect(report.transcripts).toMatchObject({ conversations: 0, conflicts: 1 });
    expect(report.held).toMatch(/left inline/);
    expect(report.heldReason).toBe('transcript_conflicts');
    expect(report.rotation).toEqual({ conversations: 0, agents: 0, versions: 0 });
    // Nothing dropped: the inline transcript and the rotation fields are where they were.
    expect((await db.listInlineAgentConversationTranscripts({ limit: 10 })).map((row) => row.messages.length)).toEqual([2]);
    expect((await db.listScopedAgentRoomConversations()).find((row) => String(row._id) === rotated)?.rotatedFrom).toBe(id);
    expect((await db.listAgentConversationMessages(id)).map((message) => message.id)).toEqual(['msg_other']);
  });

  it('MongoDB: an append held between taking its places and writing its rows loses nothing to the migration', async ({ skip }) => {
    const db = getDb();
    if (parityKindOf(db) !== 'mongodb') skip();
    const id = String((await newConversation())._id);
    const inline = [say('user', 'old question', 1)];
    await writeLegacy(db, 'agent_conversations', id, { messages: inline });

    const hold = holdNextMessageInsert();
    try {
      const append = db.appendAgentConversationMessages(id, [say('user', 'new question', 10)]);
      await hold.reached;
      // The migration starts while the append has its place and no row yet: it waits for the append.
      const migration = migrateConversationStore(db, { apply: true });
      await pause(100);
      hold.release();
      expect((await append).map((message) => message.seq)).toEqual([1]);
      const report = await migration;
      expect(report.transcripts).toMatchObject({ conversations: 1, messages: 1, conflicts: 0 });
    } finally {
      hold.release();
      hold.restore();
    }
    const all = await db.listAgentConversationMessages(id);
    expect(all.map((message) => [message.seq, message.content])).toEqual([[0, 'old question'], [1, 'new question']]);
    expect(all[0].id).toBe(messageIdOf(id, 0, inline[0]));
    expect((await db.findAgentConversationById(id))?.messageCount).toBe(2);
    expect(await db.listInlineAgentConversationTranscripts({ limit: 10 })).toEqual([]);
  });

  it('without the room merge (no Enterprise host) leaves the rooms where they are and drops their rotation fields', async () => {
    const db = getDb();
    const room = { scopeKind: 'user' as const, scopeSubject: 'u1', ownerUserId: 'u1' };
    const older = String((await newConversation({ ...room, title: 'Monday' }))._id);
    const latest = String((await newConversation({ ...room, title: 'Tuesday' }))._id);
    await writeLegacy(db, 'agent_conversations', older, { closedAt: at(3) });
    await writeLegacy(db, 'agent_conversations', latest, { rotatedFrom: older, metadata: { source: 'room', roomCarry: { lastAnswer: 'x' } } });
    expect(await db.hasAgentRoomRotationFields()).toBe(true);

    const report = await migrateConversationStore(db, { apply: true });
    expect(report.rooms).toEqual({ scopes: 0, rooms: 0, messages: 0, references: 0, skipped: 0 });
    expect(report.rotation.conversations).toBe(2);
    const scoped = await db.listScopedAgentRoomConversations();
    expect(scoped.map((row) => String(row._id)).sort()).toEqual([older, latest].sort());
    for (const row of scoped) {
      expect(row.rotatedFrom ?? null).toBeNull();
      expect(row.closedAt ?? null).toBeNull();
      expect(row.metadata?.roomCarry).toBeUndefined();
    }
    expect(await db.hasAgentRoomRotationFields()).toBe(false);
  });

  it('tells whether a rotation field is left, each field on its own, and not for a setting that only shares a name', async () => {
    const db = getDb();
    expect(await db.hasAgentRoomRotationFields()).toBe(false);
    // `rotate` and `roomCarry` that are not the rotation fields: another setting's key, a key nested in the metadata.
    await db.createAgent({
      tenantId: tenantId(), projectId: PROJECT, key: 'plain', name: 'Plain', status: 'active', createdBy: 'u1',
      config: { modelKey: 'm', session: { scope: 'user' }, memory: { rotate: true } } as never,
    });
    const id = String((await newConversation({ metadata: { source: 'console', note: { roomCarry: 1 } } }))._id);
    expect(await db.hasAgentRoomRotationFields()).toBe(false);

    for (const field of [{ closedAt: at(1) }, { rotatedFrom: 'an-earlier-room' }, { metadata: { source: 'room', roomCarry: { lastAnswer: 'x' } } }]) {
      await writeLegacy(db, 'agent_conversations', id, field);
      expect(await db.hasAgentRoomRotationFields()).toBe(true);
      await db.clearAgentRoomRotationFields();
      expect(await db.hasAgentRoomRotationFields()).toBe(false);
    }
  });

  it('looks past more candidates than one page holds to find the rotation setting', async () => {
    const db = getDb();
    const agent = (key: string, config: Record<string, unknown>) => db.createAgent({
      tenantId: tenantId(), projectId: PROJECT, key, name: key, status: 'active', createdBy: 'u1', config: config as never,
    });
    // More settings that only share the name than the SQL providers read at once (100).
    for (let i = 0; i < 150; i += 1) await agent(`plain-${i}`, { modelKey: 'm', session: { scope: 'user' }, memory: { rotate: true } });
    expect(await db.hasAgentRoomRotationFields()).toBe(false);
    await agent('rotating', { modelKey: 'm', session: { scope: 'user', rotate: { mode: 'daily' } } });
    expect(await db.hasAgentRoomRotationFields()).toBe(true);
  });

  it('removes the rotation setting of agents', async () => {
    const db = getDb();
    const agent = await db.createAgent({
      tenantId: tenantId(), projectId: PROJECT, key: 'rotating', name: 'Rotating', status: 'active', createdBy: 'u1',
      config: { modelKey: 'm', session: { scope: 'user', rotate: { mode: 'daily' } } } as never,
    });
    expect(await db.hasAgentRoomRotationFields()).toBe(true);
    const report = await migrateConversationStore(db, { apply: true });
    expect(report.rotation.agents).toBe(1);
    expect(await db.hasAgentRoomRotationFields()).toBe(false);
    const stored = await db.findAgentByKey('rotating', PROJECT);
    expect((stored?.config as { session?: Record<string, unknown> }).session).toEqual({ scope: 'user' });
    expect(String(stored?._id)).toBe(String(agent._id));
  });
});

describeOnMongoReplicaSet('The message store on a MongoDB replica set', (getDb) => {
  const { newConversation } = useTenant(getDb);

  staleWriterCases(getDb, newConversation);

  it('prepends before the messages it holds, in one transaction', async () => {
    await expectPrepend(getDb(), String((await newConversation())._id));
  });

  it('writes messages a prepend finds there already only once', async () => {
    await expectPrependOnce(getDb(), String((await newConversation())._id));
  });

  it('waits for an append between taking its places and writing its rows, and moves nothing while it does', { timeout: 20_000 }, async () => {
    const db = getDb();
    const id = String((await newConversation())._id);
    await db.appendAgentConversationMessages(id, [say('user', 'first', 10)]);
    const hold = holdNextMessageInsert();
    let append: Promise<unknown> | null = null;
    try {
      append = db.appendAgentConversationMessages(id, [say('user', 'second', 11)]);
      await hold.reached;
      await expect(db.prependAgentConversationMessages(id, [say('user', 'early', 1)])).rejects.toMatchObject({ code: 'message_store_busy' });
    } finally {
      hold.release();
      hold.restore();
    }
    await append;
    expect((await db.listAgentConversationMessages(id)).map((message) => [message.seq, message.content])).toEqual([[0, 'first'], [1, 'second']]);
    // Once the append has written its rows, the move goes through.
    expect(await db.prependAgentConversationMessages(id, [say('user', 'early', 1)])).toBe(1);
    expect((await db.listAgentConversationMessages(id)).map((message) => message.content)).toEqual(['early', 'first', 'second']);
  });
});
