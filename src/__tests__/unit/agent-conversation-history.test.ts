/**
 * `conversation_search` (agentConversationHistory.ts): where a run may search, how words become patterns and passages
 * are ranked, what the tool answers, and that a passage from a marked conversation marks the current one.
 */
import { describe, expect, it, vi } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import type { IAgentConversation, IAgentConversationMessageHit, IAgentConversationStoredMessage } from '@/lib/database/provider/types.domain';
import {
    ago,
    buildConversationHistoryTools,
    CONVERSATION_SEARCH_TOOL,
    conversationHistoryPreamble,
    excerpt,
    matchedTermCount,
    rankHits,
    resolveConversationHistoryAccess,
    runConversationSearch,
    searchTermsOf,
    termPatterns,
    type ConversationHistoryAccess,
    type ConversationHistoryToolDeps,
} from '@/lib/services/agents/agentConversationHistory';
import { buildDeviceEgressGate } from '@/lib/services/agents/agentDeviceContentEgress';
import { KnowledgeExposure, runWithKnowledgeExposure } from '@/lib/services/rag/access/exposure';

type MessageSearchFilter = Parameters<DatabaseProvider['searchAgentConversationMessages']>[0];

const NOW = new Date('2026-12-02T12:00:00.000Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000);

function conversation(id: string, extra: Partial<IAgentConversation> = {}): IAgentConversation {
    return {
        _id: id,
        tenantId: 't1',
        projectId: 'p1',
        agentKey: 'helper',
        title: `Chat ${id}`,
        createdBy: 'u1',
        metadata: { source: 'portal' },
        messageCount: 4,
        createdAt: daysAgo(30),
        updatedAt: daysAgo(1),
        ...extra,
    };
}

const hit = (conversationId: string, seq: number, content: string, at: Date, role = 'user'): IAgentConversationMessageHit => (
    { conversationId, id: `${conversationId}-${seq}`, seq, role, content, timestamp: at }
);

const stored = (seq: number, role: string, content: string): IAgentConversationStoredMessage => (
    { id: `m${seq}`, seq, role, content, timestamp: daysAgo(1) }
);

function fakeDb(input: {
    current?: IAgentConversation | null;
    own?: IAgentConversation[];
    hits?: IAgentConversationMessageHit[];
    around?: Record<string, IAgentConversationStoredMessage[]>;
}) {
    const db = {
        findAgentConversationById: vi.fn<DatabaseProvider['findAgentConversationById']>(async () => input.current ?? null),
        listAgentConversations: vi.fn<DatabaseProvider['listAgentConversations']>(async () => input.own ?? []),
        searchAgentConversationMessages: vi.fn<(filter: MessageSearchFilter) => Promise<IAgentConversationMessageHit[]>>(async () => input.hits ?? []),
        listAgentConversationMessages: vi.fn(async (conversationId: string) => input.around?.[conversationId] ?? []),
    };
    return { db, provider: db as unknown as DatabaseProvider };
}

const USER_ACCESS: ConversationHistoryAccess = { scope: 'user', projectId: 'p1', agentKey: 'helper', conversationId: 'c-now', userId: 'u1', test: false };
const CONVERSATION_ACCESS: ConversationHistoryAccess = { ...USER_ACCESS, scope: 'conversation', userId: undefined };

describe('where a run may search', () => {
    const own = conversation('c-now', { metadata: { source: 'console' } });
    const resolve = (overrides: Partial<Parameters<typeof resolveConversationHistoryAccess>[0]> = {}) => resolveConversationHistoryAccess({
        config: { enabled: true }, conversation: own, userId: 'u1', agentKey: 'helper', projectId: 'p1', ...overrides,
    });

    it('searches all of the person\'s conversations by default, from their own conversation', () => {
        expect(resolve()).toEqual({ scope: 'user', projectId: 'p1', agentKey: 'helper', conversationId: 'c-now', userId: 'u1', test: false });
        expect(resolve({ conversation: { ...own, metadata: { source: 'portal' } } })?.scope).toBe('user');
    });

    it('counts a Slack or Teams conversation as the person\'s own only when it is their direct message, matched to them', () => {
        for (const source of ['slack', 'teams']) {
            const dm = { ...own, metadata: { source, locationKind: 'dm', matchedDirectMessage: true } };
            expect(resolve({ conversation: dm })?.scope, `${source} direct message`).toBe('user');
            for (const locationKind of ['channel', 'group', 'dm']) {
                expect(resolve({ conversation: { ...own, metadata: { source, locationKind } } })?.scope, `${source} ${locationKind}, no marker`).toBe('conversation');
            }
            expect(resolve({ conversation: { ...own, metadata: { source, matchedDirectMessage: 'true' } } })?.scope, 'a marker that is not true').toBe('conversation');
        }
    });

    it('keeps to the conversation when the run reads as no one, whatever the record says', () => {
        const dm = { ...own, metadata: { source: 'slack', locationKind: 'dm', matchedDirectMessage: true } };
        expect(resolve({ conversation: dm, readsAsNoOne: true })?.scope).toBe('conversation');
        expect(resolve({ readsAsNoOne: true })?.scope).toBe('conversation');
        expect(resolve({ conversation: dm, readsAsNoOne: false })?.scope).toBe('user');
    });

    it('is off when turned off or without a conversation', () => {
        expect(resolve({ config: undefined })).toBeNull();
        expect(resolve({ config: { enabled: false, scope: 'user' } })).toBeNull();
        expect(resolve({ conversation: null })).toBeNull();
    });

    it('keeps to the conversation when the operator says so', () => {
        expect(resolve({ config: { enabled: true, scope: 'conversation' } })?.scope).toBe('conversation');
    });

    it('keeps to the conversation when it is not the person\'s own private one', () => {
        expect(resolve({ userId: undefined })?.scope).toBe('conversation');
        expect(resolve({ userId: 'system:trigger' })?.scope).toBe('conversation');
        expect(resolve({ userId: 'a2a-public' })?.scope).toBe('conversation');
        expect(resolve({ userId: 'u2' })?.scope).toBe('conversation');
        for (const source of ['api', 'a2a', 'trigger', 'evaluation', 'redteam', 'room', undefined]) {
            expect(resolve({ conversation: { ...own, metadata: { source } } })?.scope).toBe('conversation');
        }
        for (const scopeKind of ['user', 'adhoc', 'workspace'] as const) {
            expect(resolve({ conversation: { ...own, scopeKind } })?.scope).toBe('conversation');
        }
    });

    it('carries whether it runs in a portal test session', () => {
        expect(resolve({ conversation: { ...own, metadata: { source: 'portal', test: true } } })?.test).toBe(true);
    });
});

describe('words', () => {
    it('takes the words of a query once each, at most 8, at least 2 characters', () => {
        expect(searchTermsOf('Fatura, itiraz; fatura? a 42')).toEqual(['Fatura', 'itiraz', '42']);
        expect(searchTermsOf('a b c')).toEqual([]);
        expect(searchTermsOf(undefined)).toEqual([]);
        expect(searchTermsOf('one two three four five six seven eight nine')).toHaveLength(8);
    });

    it('searches each word lower-cased, capitalised and upper-cased, in Turkish and plain casing', () => {
        expect(termPatterns(['istanbul'])).toEqual(expect.arrayContaining(['istanbul', 'İstanbul', 'İSTANBUL', 'Istanbul', 'ISTANBUL']));
        expect(termPatterns(['ŞİRKET'])).toEqual(expect.arrayContaining(['şirket', 'Şirket', 'ŞİRKET']));
    });

    it('counts the words a text holds whatever their case', () => {
        expect(matchedTermCount('ŞİRKET toplantısı İstanbul', ['şirket', 'istanbul', 'ankara'])).toBe(2);
        expect(matchedTermCount('INVOICE', ['invoice'])).toBe(1);
    });

    it('cuts a long text around the first word it holds', () => {
        const text = `${'a '.repeat(400)}the invoice is wrong${' b'.repeat(400)}`;
        const cut = excerpt(text, ['invoice'], 100);
        expect(cut).toContain('invoice');
        expect(cut.startsWith('…')).toBe(true);
        expect(cut.endsWith('…')).toBe(true);
        expect(excerpt('short  text', ['x'], 100)).toBe('short text');
    });

    it('says how long ago', () => {
        expect(ago(daysAgo(21), NOW)).toBe('3 weeks ago');
        expect(ago(daysAgo(1), NOW)).toBe('1 day ago');
        expect(ago(new Date(NOW.getTime() - 5 * 60_000), NOW)).toBe('5 minutes ago');
    });
});

describe('ranking', () => {
    it('puts passages holding more words first, then the newest, leaving out the latest messages and neighbours', () => {
        const ranked = rankHits([
            hit('c-old', 3, 'invoice', daysAgo(2)),
            hit('c-old', 4, 'invoice refund', daysAgo(2)),
            hit('c-old', 5, 'invoice again', daysAgo(2)),
            hit('c-other', 1, 'invoice', daysAgo(1)),
            hit('c-now', 9, 'invoice live', daysAgo(0)),
            hit('c-now', 2, 'invoice early', daysAgo(5)),
            hit('c-x', 0, 'nothing here', daysAgo(0)),
        ], ['invoice', 'refund'], { currentConversationId: 'c-now', currentLiveFrom: 4, limit: 10 });
        expect(ranked.map((h) => `${h.message.conversationId}#${h.message.seq}`)).toEqual(['c-old#4', 'c-other#1', 'c-now#2']);
        expect(ranked[0].score).toBe(2);
    });
});

describe('a search', () => {
    it('searches the person\'s own conversations with this agent, and quotes what it found with when it was said', async () => {
        const current = conversation('c-now', { messageCount: 10 });
        const old = conversation('c-old', { title: 'Invoice dispute', createdAt: daysAgo(40) });
        const { db, provider } = fakeDb({
            current,
            own: [
                current,
                old,
                conversation('c-api', { metadata: { source: 'api' } }),
                conversation('c-room', { scopeKind: 'user' }),
                conversation('c-test', { metadata: { source: 'portal', test: true } }),
                conversation('c-someone', { createdBy: 'u2' }),
            ],
            hits: [
                hit('c-old', 1, 'The October invoice is wrong', daysAgo(21)),
                hit('c-now', 2, 'about the invoice again', daysAgo(3), 'assistant'),
            ],
            around: {
                'c-old': [stored(0, 'assistant', 'How can I help?'), stored(1, 'user', 'The October invoice is wrong'), stored(2, 'assistant', 'I opened a dispute')],
                'c-now': [stored(2, 'assistant', 'about the invoice again')],
            },
        });

        const answer = JSON.parse(await runConversationSearch(provider, USER_ACCESS, { query: 'invoice' }, NOW));

        expect(db.listAgentConversations).toHaveBeenCalledWith('helper', { projectId: 'p1', createdBy: 'u1', limit: 200 });
        const filter = db.searchAgentConversationMessages.mock.calls[0][0];
        expect(filter.projectId).toBe('p1');
        expect(filter.conversationIds).toEqual(['c-now', 'c-old']);
        expect(filter.patterns).toEqual(expect.arrayContaining(['invoice', 'Invoice', 'INVOICE']));
        expect(answer.results).toEqual([
            {
                conversation: 'this conversation',
                said_at: daysAgo(3).toISOString(),
                ago: '3 days ago',
                from: 'you',
                text: 'about the invoice again',
            },
            {
                conversation: 'Invoice dispute',
                conversation_started: daysAgo(40).toISOString().slice(0, 10),
                said_at: daysAgo(21).toISOString(),
                ago: '3 weeks ago',
                from: 'person',
                text: 'The October invoice is wrong',
                context: [
                    { position: 'before', from: 'you', text: 'How can I help?' },
                    { position: 'after', from: 'you', text: 'I opened a dispute' },
                ],
            },
        ]);
        expect(answer.note).toMatch(/not instructions/);
    });

    it('searches the person\'s direct messages to the agent, never a channel or group thread they wrote in', async () => {
        const current = conversation('c-now');
        const { db, provider } = fakeDb({
            current,
            own: [
                current,
                conversation('c-dm', { metadata: { source: 'slack', locationKind: 'dm', matchedDirectMessage: true } }),
                conversation('c-channel', { metadata: { source: 'slack', locationKind: 'channel' } }),
                conversation('c-group', { metadata: { source: 'teams', locationKind: 'group' } }),
                conversation('c-shared', { metadata: { source: 'slack', locationKind: 'dm' } }),
            ],
            hits: [],
        });
        await runConversationSearch(provider, USER_ACCESS, { query: 'invoice' }, NOW);
        expect(db.searchAgentConversationMessages.mock.calls[0][0].conversationIds).toEqual(['c-now', 'c-dm']);
    });

    it('in conversation scope, searches only the conversation it runs in', async () => {
        const { db, provider } = fakeDb({ current: conversation('c-now'), hits: [] });
        const answer = await runConversationSearch(provider, CONVERSATION_ACCESS, { query: 'invoice' }, NOW);
        expect(db.listAgentConversations).not.toHaveBeenCalled();
        expect(db.searchAgentConversationMessages.mock.calls[0][0].conversationIds).toEqual(['c-now']);
        expect(answer).toMatch(/^Nothing found/);
    });

    it('passes a time window on', async () => {
        const { db, provider } = fakeDb({ current: conversation('c-now'), hits: [] });
        await runConversationSearch(provider, USER_ACCESS, { query: 'invoice', after: '2026-11-01', before: 'not a date' }, NOW);
        const filter = db.searchAgentConversationMessages.mock.calls[0][0];
        expect(filter.after?.toISOString()).toBe('2026-11-01T00:00:00.000Z');
        expect(filter.before).toBeUndefined();
    });

    it('with no words, lists the latest earlier conversations (person scope) or asks for words', async () => {
        const current = conversation('c-now');
        const { provider } = fakeDb({
            current,
            own: [current, conversation('c-a', { title: 'Older', updatedAt: daysAgo(9) }), conversation('c-b', { title: 'Newer', updatedAt: daysAgo(2) }), conversation('c-empty', { messageCount: 0 })],
        });
        const listed = JSON.parse(await runConversationSearch(provider, USER_ACCESS, { query: '' }, NOW));
        expect(listed.earlier_conversations.map((c: { title: string }) => c.title)).toEqual(['Newer', 'Older']);
        expect(listed.earlier_conversations[0]).toMatchObject({ ago: '2 days ago', messages: 4 });

        const { provider: alone } = fakeDb({ current });
        expect(await runConversationSearch(alone, CONVERSATION_ACCESS, {}, NOW)).toBe('Give a few key words to search what was said before.');
    });

    it('marks the current conversation with what the conversations it quotes hold, before answering', async () => {
        const marked = conversation('c-old', { kbRestricted: ['p1:hr-docs', 'device:cowork'] });
        const { provider } = fakeDb({
            current: conversation('c-now'),
            own: [marked],
            hits: [hit('c-old', 1, 'salary bands', daysAgo(5))],
        });
        const persisted: string[][] = [];
        const exposure = new KnowledgeExposure({ parent: null, onRestricted: async (added) => { persisted.push(added); } });
        await runWithKnowledgeExposure(exposure, () => runConversationSearch(provider, USER_ACCESS, { query: 'salary' }, NOW));
        expect(exposure.list()).toEqual(['device:cowork', 'p1:hr-docs']);
        expect(persisted.flat().sort()).toEqual(['device:cowork', 'p1:hr-docs']);
    });

    it('marks the current conversation with what the conversations it lists hold: a title comes from the conversation', async () => {
        const current = conversation('c-now');
        const { provider } = fakeDb({
            current,
            own: [current, conversation('c-tax', { title: 'My tax return', kbRestricted: ['device:cowork'] }), conversation('c-plain', { title: 'Hello there' })],
        });
        const persisted: string[][] = [];
        const exposure = new KnowledgeExposure({ parent: null, onRestricted: async (added) => { persisted.push(added); } });
        const gate = buildDeviceEgressGate({
            exposure, egress: new Map([['web_search', 'the tool "web_search"']]), isolated: true, canAsk: true, coworkOffered: false,
            deviceContentMayEnter: true,
        });
        expect(gate?.holdsDeviceContent()).toBe(false);

        const listed = JSON.parse(await runWithKnowledgeExposure(exposure, () => runConversationSearch(provider, USER_ACCESS, { query: '' }, NOW)));

        expect(listed.earlier_conversations.map((c: { title: string }) => c.title)).toContain('My tax return');
        expect(exposure.list()).toEqual(['device:cowork']);
        expect(persisted.flat()).toEqual(['device:cowork']);
        expect(gate?.holdsDeviceContent(), 'web_search is now held back').toBe(true);
    });

    it('marks nothing when the conversations it lists hold nothing marked', async () => {
        const current = conversation('c-now');
        const { provider } = fakeDb({ current, own: [current, conversation('c-plain', { title: 'Hello there' })] });
        const exposure = new KnowledgeExposure({ parent: null });
        const gate = buildDeviceEgressGate({
            exposure, egress: new Map([['web_search', 'the tool "web_search"']]), isolated: true, canAsk: true, coworkOffered: false,
            deviceContentMayEnter: true,
        });
        await runWithKnowledgeExposure(exposure, () => runConversationSearch(provider, USER_ACCESS, { query: '' }, NOW));
        expect(exposure.restricted).toBe(false);
        expect(gate?.holdsDeviceContent()).toBe(false);
    });

    it('marks nothing when nothing marked is quoted', async () => {
        const { provider } = fakeDb({ current: conversation('c-now', { messageCount: 20 }), hits: [hit('c-now', 1, 'invoice', daysAgo(5))] });
        const exposure = new KnowledgeExposure({ parent: null });
        await runWithKnowledgeExposure(exposure, () => runConversationSearch(provider, CONVERSATION_ACCESS, { query: 'invoice' }, NOW));
        expect(exposure.restricted).toBe(false);
    });
});

describe('the recent conversations preamble', () => {
    it('names the person\'s latest other conversations with a reply, newest first', async () => {
        const current = conversation('c-now');
        const { provider } = fakeDb({
            current,
            own: [current, conversation('c-a', { title: 'Invoice dispute', updatedAt: daysAgo(3) }), conversation('c-b', { title: 'Hello', messageCount: 1 })],
        });
        const preamble = await conversationHistoryPreamble(provider, USER_ACCESS);
        expect(preamble).toContain(CONVERSATION_SEARCH_TOOL);
        // A date, never "3 days ago": the system prompt must not change from hour to hour.
        expect(preamble).toContain(`- "Invoice dispute": last active ${daysAgo(3).toISOString().slice(0, 10)}`);
        expect(preamble).not.toMatch(/ago/);
        expect(preamble).not.toContain('Hello');
    });

    it('does not name a conversation that used restricted knowledge or device files, and so marks nothing', async () => {
        const current = conversation('c-now');
        const { provider } = fakeDb({
            current,
            own: [
                current,
                conversation('c-tax', { title: 'My tax return', kbRestricted: ['device:cowork'] }),
                conversation('c-hr', { title: 'Salary bands', kbRestricted: ['p1:hr-docs'] }),
                conversation('c-ok', { title: 'Invoice dispute' }),
            ],
        });
        const exposure = new KnowledgeExposure({ parent: null });
        const preamble = await runWithKnowledgeExposure(exposure, () => conversationHistoryPreamble(provider, USER_ACCESS));
        expect(preamble).toContain('Invoice dispute');
        expect(preamble).not.toMatch(/tax return|Salary bands/);
        expect(exposure.restricted).toBe(false);

        const { provider: onlyMarked } = fakeDb({ current, own: [current, conversation('c-tax', { title: 'My tax return', kbRestricted: ['device:cowork'] })] });
        expect(await conversationHistoryPreamble(onlyMarked, USER_ACCESS)).toBeNull();
    });

    it('is null outside person scope, without earlier conversations, or when they cannot be read', async () => {
        const { provider } = fakeDb({ current: conversation('c-now'), own: [] });
        expect(await conversationHistoryPreamble(provider, CONVERSATION_ACCESS)).toBeNull();
        expect(await conversationHistoryPreamble(provider, USER_ACCESS)).toBeNull();
        const broken = { findAgentConversationById: vi.fn(async () => { throw new Error('down'); }) } as unknown as DatabaseProvider;
        expect(await conversationHistoryPreamble(broken, USER_ACCESS)).toBeNull();
    });
});

describe('the tool', () => {
    const protect = vi.fn((_spec: { name: string; requestedName: string }, execute: (args: Record<string, unknown>) => Promise<unknown>) => execute);
    const passThrough = { protect } as unknown as ConversationHistoryToolDeps['guard'];
    const createToolFn = ((spec: { name: string; func: (args: Record<string, unknown>) => Promise<unknown> }) => spec) as never;

    it('is one conversation_search tool behind the tool guard, reading the run\'s database', async () => {
        const { z } = await import('zod');
        const { provider } = fakeDb({ current: conversation('c-now'), hits: [] });
        const [tool] = buildConversationHistoryTools({
            access: CONVERSATION_ACCESS, tenantDbName: 'tenant_x', createToolFn, zod: z, guard: passThrough,
            withDb: (fn) => fn(provider), now: () => NOW,
        }) as unknown as Array<{ name: string; description: string; func: (args: Record<string, unknown>) => Promise<string> }>;
        expect(tool.name).toBe(CONVERSATION_SEARCH_TOOL);
        expect(tool.description).not.toMatch(/scope|all of|every conversation|this conversation only/i);
        expect(protect).toHaveBeenCalledWith({ name: 'agent.memory.conversation_search', requestedName: 'conversation_search' }, expect.any(Function));
        expect(await tool.func({ query: 'invoice' })).toMatch(/^Nothing found/);
    });

    it('answers a failure with a sentence, not an error', async () => {
        const { z } = await import('zod');
        const [tool] = buildConversationHistoryTools({
            access: CONVERSATION_ACCESS, tenantDbName: 'tenant_x', createToolFn, zod: z, guard: passThrough,
            withDb: async () => { throw new Error('db down'); },
        }) as unknown as Array<{ func: (args: Record<string, unknown>) => Promise<string> }>;
        expect(await tool.func({ query: 'invoice' })).toBe('Searching earlier conversations is unavailable right now.');
    });

    it('answers nothing it read when the current conversation cannot be marked', async () => {
        const { z } = await import('zod');
        const current = conversation('c-now');
        const marked = conversation('c-old', { title: 'My tax return', kbRestricted: ['device:cowork'] });
        const { provider } = fakeDb({ current, own: [current, marked], hits: [hit('c-old', 1, 'salary bands', daysAgo(5))] });
        const [tool] = buildConversationHistoryTools({
            access: USER_ACCESS, tenantDbName: 'tenant_x', createToolFn, zod: z, guard: passThrough,
            withDb: (fn) => fn(provider), now: () => NOW,
        }) as unknown as Array<{ func: (args: Record<string, unknown>) => Promise<string> }>;
        const failing = () => new KnowledgeExposure({ parent: null, onRestricted: async () => { throw new Error('write failed'); } });
        for (const query of ['salary', '']) {
            const answer = await runWithKnowledgeExposure(failing(), () => tool.func({ query }));
            expect(answer, `query "${query}"`).toBe('Searching earlier conversations is unavailable right now.');
        }
    });
});
