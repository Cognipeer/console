/**
 * `searchAgentConversationMessages` on every provider (SQLite, MongoDB, and Postgres when PARITY_POSTGRES_URL is set):
 * the user and assistant messages of the named conversations whose text holds any of the patterns, case-insensitive
 * and literal, newest first, within a time window — what `conversation_search` reads (agentConversationHistory.ts).
 */
import type { Collection } from 'mongodb';
import { beforeEach, expect, it } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import { termPatterns } from '@/lib/services/agents/agentConversationHistory';
import { describeForEachProvider, parityKindOf } from './db-parity.helper';
import { at, say } from './legacy-conversation-fields.helper';

const PROJECT = 'proj-history';
const AGENT = 'helper';

describeForEachProvider('Searching conversation messages', (getDb) => {
  let tenantId = '';
  beforeEach(async () => {
    const slug = `hs-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const db = getDb();
    tenantId = String((await db.createTenant({ companyName: 'History', slug, dbName: `tenant_${slug}`, licenseType: 'FREE', ownerId: 'u1' }))._id);
    await db.switchToTenant(`tenant_${slug}`);
  });

  const newConversation = async (db: DatabaseProvider, projectId = PROJECT) => String((await db.createAgentConversation({
    tenantId, projectId, agentKey: AGENT, title: 'Chat', metadata: { source: 'console' }, createdBy: 'u1',
  }))._id);

  it('finds the user and assistant messages of the named conversations that hold any pattern, newest first', async () => {
    const db = getDb();
    const a = await newConversation(db);
    const b = await newConversation(db);
    const other = await newConversation(db);
    await db.appendAgentConversationMessages(a, [
      say('user', 'The invoice for October is wrong', 1),
      say('assistant', 'I will check the INVOICE', 2),
      say('user', 'thanks', 3),
      { role: 'system', content: 'invoice rules', timestamp: at(4) },
      { role: 'tool', content: 'invoice 42 found', timestamp: at(5) },
    ]);
    await db.appendAgentConversationMessages(b, [say('user', 'A refund, not an invoice', 6), say('assistant', 'Refund noted', 7)]);
    await db.appendAgentConversationMessages(other, [say('user', 'invoice in a conversation not asked for', 8)]);

    const hits = await db.searchAgentConversationMessages({
      projectId: PROJECT, conversationIds: [a, b], patterns: ['invoice', 'refund'], limit: 10,
    });
    expect(hits.map((hit) => [hit.conversationId, hit.seq, hit.role])).toEqual([
      [b, 1, 'assistant'],
      [b, 0, 'user'],
      [a, 1, 'assistant'],
      [a, 0, 'user'],
    ]);
    expect(hits[0]).toMatchObject({ content: 'Refund noted', timestamp: at(7) });
    expect(typeof hits[0].id).toBe('string');
    expect(hits[0].timestamp).toBeInstanceOf(Date);
  });

  it('takes patterns literally, narrows by time and limit, and matches nothing without ids or patterns', async () => {
    const db = getDb();
    const id = await newConversation(db);
    await db.appendAgentConversationMessages(id, [
      say('user', 'costs rose 50% in Q3', 1),
      say('user', 'costs rose 50 in Q3', 2),
      say('user', 'snake_case', 3),
      say('user', 'snakeXcase', 4),
      say('user', 'later costs', 30),
    ]);

    const percent = await db.searchAgentConversationMessages({ projectId: PROJECT, conversationIds: [id], patterns: ['50%'], limit: 10 });
    expect(percent.map((hit) => hit.seq)).toEqual([0]);
    const underscore = await db.searchAgentConversationMessages({ projectId: PROJECT, conversationIds: [id], patterns: ['e_c'], limit: 10 });
    expect(underscore.map((hit) => hit.seq)).toEqual([2]);
    const dot = await db.searchAgentConversationMessages({ projectId: PROJECT, conversationIds: [id], patterns: ['Q.'], limit: 10 });
    expect(dot).toEqual([]);

    const window = await db.searchAgentConversationMessages({
      projectId: PROJECT, conversationIds: [id], patterns: ['costs'], after: at(2), before: at(30), limit: 10,
    });
    expect(window.map((hit) => hit.seq)).toEqual([1]);
    const limited = await db.searchAgentConversationMessages({ projectId: PROJECT, conversationIds: [id], patterns: ['costs'], limit: 2 });
    expect(limited.map((hit) => hit.seq)).toEqual([4, 1]);

    expect(await db.searchAgentConversationMessages({ projectId: PROJECT, conversationIds: [], patterns: ['costs'], limit: 10 })).toEqual([]);
    expect(await db.searchAgentConversationMessages({ projectId: PROJECT, conversationIds: [id], patterns: [], limit: 10 })).toEqual([]);
    expect(await db.searchAgentConversationMessages({ projectId: PROJECT, conversationIds: [id], patterns: ['  '], limit: 10 })).toEqual([]);
  });

  it('stays in its project', async () => {
    const db = getDb();
    const elsewhere = await newConversation(db, 'proj-other');
    await db.appendAgentConversationMessages(elsewhere, [say('user', 'invoice', 1)]);
    expect(await db.searchAgentConversationMessages({ projectId: PROJECT, conversationIds: [elsewhere], patterns: ['invoice'], limit: 10 })).toEqual([]);
  });

  it('finds a word whatever its case, Turkish letters included, with the forms the tool searches', async () => {
    const db = getDb();
    const id = await newConversation(db);
    await db.appendAgentConversationMessages(id, [
      say('user', 'Şirket toplantısı yarın', 1),
      say('user', 'İSTANBUL ofisi', 2),
      say('assistant', 'şirketin adresi değişti', 3),
      say('user', 'ilgisiz', 4),
    ]);
    const company = await db.searchAgentConversationMessages({ projectId: PROJECT, conversationIds: [id], patterns: termPatterns(['şirket']), limit: 10 });
    expect(company.map((hit) => hit.seq)).toEqual([2, 0]);
    const city = await db.searchAgentConversationMessages({ projectId: PROJECT, conversationIds: [id], patterns: termPatterns(['istanbul']), limit: 10 });
    expect(city.map((hit) => hit.seq)).toEqual([1]);
  });

  it('MongoDB: does not return a row past the conversation\'s end (a write that did not commit)', async (context) => {
    const db = getDb();
    if (parityKindOf(db) !== 'mongodb') {
      context.skip();
      return;
    }
    const id = await newConversation(db);
    await db.appendAgentConversationMessages(id, [say('user', 'invoice one', 1)]);
    await (db as unknown as { getTenantDb(): { collection(name: string): Collection } }).getTenantDb()
      .collection('agent_conversation_messages')
      .insertOne({ tenantId, projectId: PROJECT, conversationId: id, seq: 1, messageId: 'msg_uncommitted', role: 'user', content: 'invoice two', timestamp: at(2) } as never);
    const hits = await db.searchAgentConversationMessages({ projectId: PROJECT, conversationIds: [id], patterns: ['invoice'], limit: 10 });
    expect(hits.map((hit) => hit.content)).toEqual(['invoice one']);
  });

  it('MongoDB: rows past a conversation\'s end take no place in the page, however many there are', async (context) => {
    const db = getDb();
    if (parityKindOf(db) !== 'mongodb') {
      context.skip();
      return;
    }
    const id = await newConversation(db);
    const other = await newConversation(db);
    const empty = await newConversation(db);
    await db.appendAgentConversationMessages(id, [say('user', 'invoice one', 1), say('assistant', 'invoice two', 2)]);
    await db.appendAgentConversationMessages(other, [say('user', 'invoice three', 3)]);
    const past = (conversationId: string, from: number) => Array.from({ length: 80 }, (_, i) => ({
      tenantId, projectId: PROJECT, conversationId, seq: from + i, messageId: `msg_${conversationId}_${i}`, role: 'user', content: 'invoice', timestamp: at(10 + i),
    }));
    await (db as unknown as { getTenantDb(): { collection(name: string): Collection } }).getTenantDb()
      .collection('agent_conversation_messages')
      .insertMany([...past(id, 2), ...past(other, 1), ...past(empty, 0)] as never);

    const search = (conversationIds: string[], limit: number) => db.searchAgentConversationMessages({ projectId: PROJECT, conversationIds, patterns: ['invoice'], limit });
    expect((await search([id, other, empty], 10)).map((hit) => hit.content)).toEqual(['invoice three', 'invoice two', 'invoice one']);
    expect((await search([id, other, empty], 2)).map((hit) => hit.content)).toEqual(['invoice three', 'invoice two']);
    expect(await search([empty], 10)).toEqual([]);
  });
});
