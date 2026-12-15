/**
 * Agents, conversations, the session event log, pending actions, feedback, background runs, triggers and webhook
 * deliveries, differential: every scenario runs on MongoDB (the reference) and on every other provider and the
 * normalized answers are compared (see `differential.helper.ts`). The `*-parity.test.ts` files hold the written
 * contract; this file hunts what they do not assert: search folding, ties and tie-breakers, boundaries of the
 * reconciler queries, null / undefined / empty in patches, number types, the neutral error classes, and races
 * between 20 callers of one atomic operation.
 *
 * Community core only: nothing here imports an enterprise module.
 */

import { expect, it } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import type { IAgentRun } from '@/lib/database/provider.interface';
import { describeForEachProvider } from './db-parity.helper';
import { createConversationWithMessages, readConversation } from '../helpers/conversationMessages';
import { describeDifferential, type ScenarioContext } from './differential.helper';
import { actionRequiredEventData, toMessagePendingAction, toPublicPendingAction } from '@/lib/services/agents/agentPendingActions';
import { toClientPendingAction } from '@/lib/services/agents/clientWire';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const T0 = new Date('2026-04-01T00:00:00.000Z');
const at = (seconds: number, ms = 0) => new Date(T0.getTime() + seconds * 1000 + ms);
const PROJECT = 'proj-1';
const GENERATED = ['createdAt', 'updatedAt'];

const errorName = async (fn: () => Promise<unknown>): Promise<string> => {
  try {
    await fn();
    return 'ok';
  } catch (error) {
    return (error as Error).name;
  }
};

async function sequential<T>(items: T[], create: (item: T, index: number) => Promise<unknown>): Promise<void> {
  for (const [index, item] of items.entries()) {
    await create(item, index);
    await sleep(4);
  }
}

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────────────────────

const agentRecord = (tenantId: string, key: string, extra: Record<string, unknown> = {}) => ({
  tenantId, projectId: PROJECT, key, name: `Agent ${key}`, config: { modelKey: 'm' }, status: 'active' as const, createdBy: 'u1', ...extra,
});

const conversationRecord = (tenantId: string, extra: Record<string, unknown> = {}) => ({
  tenantId, projectId: PROJECT, agentKey: 'bot', title: 'Untitled', createdBy: 'u1', ...extra,
});

const message = (role: string, content: string, extra: Record<string, unknown> = {}) => ({ role, content, timestamp: at(1, 234), ...extra });

const runRecord = (ctx: ScenarioContext, conversationId: string, extra: Record<string, unknown> = {}) => ({
  mode: 'background' as const, tenantId: ctx.tenantId, tenantDbName: ctx.tenantDbName, projectId: PROJECT, agentKey: 'bot', conversationId,
  userMessage: 'hello', status: 'queued' as const, callbackAttempts: 0, queueGeneration: 1, ...extra,
});

const createRun = (db: DatabaseProvider, ctx: ScenarioContext, conversationId: string, extra: Record<string, unknown> = {}) =>
  db.createAgentRun(runRecord(ctx, conversationId, extra) as never);

const sessionEvent = (tenantId: string, conversationId: string, seq: number, extra: Record<string, unknown> = {}) => ({
  tenantId, projectId: PROJECT, agentKey: 'bot', conversationId, seq, type: 'agent.tool_use', data: { n: seq }, createdAt: at(seq), expiresAt: at(10_000), ...extra,
});

const pendingAction = (tenantId: string, conversationId: string, extra: Record<string, unknown> = {}) => ({
  tenantId, projectId: PROJECT, agentKey: 'bot', conversationId, kind: 'tool_approval' as const, sdkId: 'sdk-1', toolName: 'exec', args: { cmd: 'ls' },
  status: 'pending' as const, requestedAt: at(1), ...extra,
});

const feedbackRow = (tenantId: string, extra: Record<string, unknown> = {}) => ({
  tenantId, projectId: PROJECT, agentKey: 'bot', agentVersion: 3 as number | null, conversationId: 'conv-1', messageId: 'msg_a', messageIndex: 1,
  userId: 'u1', channel: 'portal', rating: 'down' as const, reasons: ['inaccurate'] as string[], comment: 'wrong date', ...extra,
});

const triggerRecord = (tenantId: string, extra: Record<string, unknown> = {}) => ({
  tenantId, projectId: PROJECT, agentKey: 'bot', name: 'Nightly', enabled: true, type: 'schedule', schedule: { cron: '0 2 * * *', timezone: 'Europe/Istanbul' },
  prompt: 'Summarise.', runClass: 'default', createdBy: 'u1', ...extra,
});

const webhookEndpoint = (tenantId: string, extra: Record<string, unknown> = {}) => ({
  tenantId, projectId: PROJECT, url: 'https://hooks.example.com/in', events: ['session.idled'], secretSealed: 'sealed', status: 'active' as const, createdBy: 'u1', ...extra,
});

const webhookDelivery = (tenantId: string, endpointId: string, extra: Record<string, unknown> = {}) => ({
  tenantId, projectId: PROJECT, endpointId, eventId: 'evt-1', eventType: 'session.idled', payload: { id: 'evt-1', data: { n: 1 } }, status: 'pending' as const,
  attempts: 0, nextAttemptAt: at(1), createdAt: at(0), ...extra,
});

// ── agents and versions ──────────────────────────────────────────────────────────────────────────────────────────

describeDifferential('Agents and versions', (scenario) => {
  const NAMES = [
    { key: 'sifre', name: 'Şifre botu', description: 'ŞİFRE sıfırlama' }, { key: 'istanbul', name: 'İstanbul', description: 'istanbul' },
    { key: 'ISTANBUL-UP', name: 'ISTANBUL', description: undefined }, { key: 'unal', name: 'Ünal', description: 'ünal' },
    { key: 'pct', name: '100% bot', description: 'cost 100%' }, { key: 'usc', name: 'a_b', description: 'axb' }, { key: 'bsl', name: 'a\\b', description: 'x' },
  ];

  scenario('listAgents search folds case: Turkish letters and accents', async (db, { tenantId }) => {
    await sequential(NAMES, (row) => db.createAgent(agentRecord(tenantId, row.key, { name: row.name, description: row.description }) as never));
    const out: Record<string, string[]> = {};
    for (const search of ['şifre', 'ŞİFRE', 'Şifre', 'istanbul', 'İstanbul', 'ISTANBUL', 'ünal', 'ÜNAL']) {
      out[search] = (await db.listAgents({ projectId: PROJECT, search })).map((row) => row.key).sort();
    }
    return out;
  }, { acceptedKeys: { postgres: { keys: ['İstanbul'], why: 'PostgreSQL folds the dotted İ to i (builtin C.UTF-8 case mapping); MongoDB regex /i does not. Accepted: better for Turkish search' } }, knownDiff: { sqlite: 'SQLite LIKE folds ASCII case only (Ş/ş, İ/i, Ü/ü do not match); MongoDB regex /i folds Unicode' } });

  scenario('listAgents search: wildcards and regex metacharacters are literal', async (db, { tenantId }) => {
    await sequential(NAMES, (row) => db.createAgent(agentRecord(tenantId, row.key, { name: row.name, description: row.description }) as never));
    const out: Record<string, string[]> = {};
    for (const search of ['100%', '%', '_', 'a_b', 'a\\b', '\\', '.', '.*', '(', '[', '^']) {
      out[search] = (await db.listAgents({ projectId: PROJECT, search })).map((row) => row.key).sort();
    }
    return out;
  });

  scenario('listAgents: order and filters (status, project) on sequentially created rows', async (db, { tenantId }) => {
    await sequential(['b', 'a', 'C', 'ç', 'A'], (key, i) => db.createAgent(agentRecord(tenantId, key, { status: i === 1 ? 'disabled' : 'active' }) as never));
    await db.createAgent(agentRecord(tenantId, 'other', { projectId: 'proj-2' }) as never);
    return {
      all: (await db.listAgents({ projectId: PROJECT })).map((row) => row.key), active: (await db.listAgents({ projectId: PROJECT, status: 'active' })).map((row) => row.key),
      other: (await db.listAgents({ projectId: 'proj-2' })).map((row) => row.key), count: await db.countAgents(PROJECT), countType: typeof (await db.countAgents(PROJECT)),
      countAll: await db.countAgents(),
    };
  });

  scenario('listAgents: agents created in one millisecond all come back (order ignored)', async (db, { tenantId }) => {
    await Promise.all(Array.from({ length: 8 }, (_, i) => db.createAgent(agentRecord(tenantId, `t${i}`) as never)));
    return (await db.listAgents({ projectId: PROJECT })).map((row) => row.key);
  }, { unordered: true });

  scenario('findAgentByKey: case-sensitive, scoped by project when given, an unknown key is null', async (db, { tenantId }) => {
    await db.createAgent(agentRecord(tenantId, 'dup', { name: 'one' }) as never);
    await db.createAgent(agentRecord(tenantId, 'other', { projectId: 'proj-2', name: 'two' }) as never);
    return {
      p1: (await db.findAgentByKey('dup', PROJECT))?.name, anyProject: (await db.findAgentByKey('dup'))?.name, wrong: await db.findAgentByKey('dup', 'proj-2'), p2: (await db.findAgentByKey('other', 'proj-2'))?.name,
      upper: await db.findAgentByKey('DUP', PROJECT), empty: await db.findAgentByKey('', PROJECT), zero: await db.findAgentById('000000000000000000000000'),
    };
  }, { strictNull: true });

  scenario('a second agent with the same key in one project: stored or rejected, and with what error', async (db, { tenantId }) => {
    await db.createAgent(agentRecord(tenantId, 'dup', { name: 'one' }) as never);
    const second = await errorName(() => db.createAgent(agentRecord(tenantId, 'dup', { name: 'two' }) as never));
    return { second, count: await db.countAgents(PROJECT) };
  }, { knownDiff: { postgres: 'accepted (hub Q2): PostgreSQL enforces this natural key with a conflict error; MongoDB stores the duplicate (the pre-migration duplicate scan reports them)', sqlite: 'MongoDB has no unique index on agents (the service checks): the duplicate is stored (count 2). SQLite has `key TEXT NOT NULL UNIQUE` and throws a raw SqliteError (count 1)' } });

  scenario('the same agent key in another project: stored or rejected', async (db, { tenantId }) => {
    await db.createAgent(agentRecord(tenantId, 'dup', { name: 'one' }) as never);
    const other = await errorName(() => db.createAgent(agentRecord(tenantId, 'dup', { projectId: 'proj-2', name: 'two' }) as never));
    return { other, p2: (await db.findAgentByKey('dup', 'proj-2'))?.name ?? null };
  }, { knownDiff: { sqlite: 'the SQLite UNIQUE on agents.key is per tenant database, not per project: the second project cannot reuse a key (raw SqliteError); MongoDB stores it' } });

  scenario('malformed ids: agent / conversation / run calls with an id that is not a 24-hex ObjectId', async (db, ctx) => {
    const out: Record<string, string> = {};
    const probes: Record<string, () => Promise<unknown>> = {
      findAgentById: () => db.findAgentById('nope'), updateAgent: () => db.updateAgent('nope', { name: 'x' } as never), deleteAgent: () => db.deleteAgent('nope'),
      findConversation: () => db.findAgentConversationById('nope'), deleteConversation: () => db.deleteAgentConversation('nope'), updateConversation: () => db.updateAgentConversation('nope', { title: 'x' } as never),
      claimRun: () => db.claimAgentRun('nope', ctx.tenantId, 'w', at(1)), deleteRun: () => db.deleteAgentRun('nope'), getRun: () => db.getAgentRunById('nope', ctx.tenantId, PROJECT),
    };
    for (const [name, probe] of Object.entries(probes)) out[name] = await errorName(probe);
    return out;
  });

  scenario('agent patch: null clears, undefined leaves, "" and nested config round-trip', async (db, { tenantId }) => {
    const created = await db.createAgent(agentRecord(tenantId, 'a', {
      description: 'd', config: { modelKey: 'm', nested: { list: [1, { a: null }, 'ş'], zero: 0, no: false, empty: '' }, tools: [] },
    }) as never);
    const id = String(created._id);
    const afterUndefined = await db.updateAgent(id, { description: undefined, name: 'Renamed' } as never);
    const afterNull = await db.updateAgent(id, { description: null } as never);
    return { afterUndefined, afterNull, final: await db.findAgentById(id) };
  }, { ignoreKeys: [...GENERATED, 'metadata', 'publishedVersion'] });

  scenario('empty strings survive a round trip: agent description, version changelog, conversation title', async (db, { tenantId }) => {
    const agent = await db.createAgent(agentRecord(tenantId, 'a', { description: '' }) as never);
    const agentId = String(agent._id);
    await db.createAgentVersion({ tenantId, projectId: PROJECT, agentId, agentKey: 'a', version: 1, snapshot: { name: 'A', config: { modelKey: 'm' }, status: 'active' }, publishedBy: 'u1', changelog: '' } as never);
    const conversation = await createConversationWithMessages(db, conversationRecord(tenantId, { title: '' }) as never);
    return {
      description: (await db.findAgentById(agentId))?.description ?? 'absent', changelog: (await db.findLatestAgentVersion(agentId))?.changelog ?? 'absent',
      title: (await db.findAgentConversationById(String(conversation._id)))?.title ?? 'absent',
    };
  }, { knownDiff: { sqlite: 'SQLite reads an empty string back as absent (stored as NULL); MongoDB keeps "" (description, changelog and title all differ)' } });

  scenario('updateAgent / deleteAgent on a missing id: null and false, no throw', async (db) => ({
    update: await db.updateAgent('000000000000000000000000', { name: 'x' } as never), del: await db.deleteAgent('000000000000000000000000'),
  }), { strictNull: true });

  scenario('versions: latest by NUMBER (9 < 10 < 100), listed newest first, paged, totals are numbers', async (db, { tenantId }) => {
    const agent = await db.createAgent(agentRecord(tenantId, 'a') as never);
    const agentId = String(agent._id);
    for (const n of [1, 9, 10, 2, 100, 11]) {
      await db.createAgentVersion({ tenantId, projectId: PROJECT, agentId, agentKey: 'a', version: n, snapshot: { name: 'A', config: { modelKey: 'm', n }, status: 'active' }, publishedBy: 'u1', changelog: `v${n}` } as never);
    }
    const page = await db.listAgentVersions(agentId, { limit: 2, skip: 1 });
    const all = await db.listAgentVersions(agentId);
    return {
      latest: (await db.findLatestAgentVersion(agentId))?.version, got10: (await db.findAgentVersion(agentId, 10))?.snapshot, missing: await db.findAgentVersion(agentId, 3),
      page: page.versions.map((row) => row.version), pageTotal: page.total, totalType: typeof page.total, all: all.versions.map((row) => row.version),
      changelogs: all.versions.map((row) => row.changelog ?? 'absent'), none: await db.findLatestAgentVersion('000000000000000000000000'),
    };
  }, { strictNull: true });

  scenario('a duplicate (agent, version) is stored or rejected, and with what error', async (db, { tenantId }) => {
    const agent = await db.createAgent(agentRecord(tenantId, 'a') as never);
    const agentId = String(agent._id);
    const row = { tenantId, projectId: PROJECT, agentId, agentKey: 'a', version: 1, snapshot: { name: 'A', config: { modelKey: 'm' }, status: 'active' }, publishedBy: 'u1' };
    await db.createAgentVersion(row as never);
    const second = await errorName(() => db.createAgentVersion(row as never));
    return { second, count: (await db.listAgentVersions(agentId)).total };
  }, { knownDiff: { postgres: 'accepted (hub Q2): PostgreSQL enforces this natural key with a conflict error; MongoDB stores the duplicate (the pre-migration duplicate scan reports them)', sqlite: 'MongoDB has only a plain index on (agentId, version): the duplicate is stored (total 2). SQLite has a unique constraint and throws a raw SqliteError (total 1)' } });
});

// ── conversations ────────────────────────────────────────────────────────────────────────────────────────────────

describeDifferential('Agent conversations', (scenario) => {
  scenario('a conversation with nested messages round-trips (Dates to the ms, steps, citations, unicode)', async (db, { tenantId }) => {
    const created = await createConversationWithMessages(db, conversationRecord(tenantId, {
      title: 'Şişli — 😀',
      messages: [
        message('user', 'Merhaba İıŞşÜü', { id: 'm1', attachments: [{ name: 'a.txt', size: 3 }] }),
        message('assistant', 'Hello', { reasoning: 'thinking', steps: [{ tool: 'x', args: { a: [1, { b: null }] }, ok: true }], output: { deep: { list: [1, 2] } }, citationSeq: 0 }),
        message('user', ''),
      ],
    }) as never);
    const read = await readConversation(db, String(created._id));
    // A message without an id of its own gets one derived from its conversation, so it differs between providers: only
    // that it has one is compared. A given id (`m1`) is kept as written.
    const idOf = (id: string) => (id === 'm1' ? id : /^msg_[0-9a-f]{20}$/.test(id) ? '<derived id>' : id);
    return { read: { ...read, messages: read.messages.map((m) => ({ ...m, id: idOf(m.id), timestamp: new Date(m.timestamp).toISOString() })) } };
  }, { strictNull: true, keepDates: true, ignoreKeys: [...GENERATED, 'metadata'] });

  scenario('message timestamps read back as Date objects (not ISO strings), to the millisecond', async (db, { tenantId }) => {
    const created = await createConversationWithMessages(db, conversationRecord(tenantId, { messages: [message('user', 'a')] }) as never);
    const read = await readConversation(db, String(created._id));
    const listed = await db.listAgentConversationMessages(String(created._id));
    const type = (m?: { timestamp?: unknown }) => (m?.timestamp instanceof Date ? m.timestamp.toISOString() : `${typeof m?.timestamp}`);
    return { created: type(created.messages[0]), read: type(read.messages[0]), listed: type(listed[0]) };
  });

  scenario('title and message updates: null / undefined / empty, and the transcript is appended to, never replaced by an update', async (db, { tenantId }) => {
    const created = await createConversationWithMessages(db, conversationRecord(tenantId, { title: 'T', messages: [message('user', 'a')], metadata: { k: 'v' } }) as never);
    const id = String(created._id);
    const appended = await db.appendAgentConversationMessages(id, [message('assistant', 'b')] as never);
    const cleared = await db.updateAgentConversation(id, { title: null, metadata: null } as never);
    return { appended: appended.map((m) => [m.seq, m.content]), cleared: [cleared?.title ?? 'none', cleared?.messageCount], final: (await readConversation(db, id)).messages.map((m) => m.content) };
  });

  scenario('a patch with `title: undefined` keeps the title (SQLite) or wipes it to null (MongoDB $set)', async (db, { tenantId }) => {
    const created = await createConversationWithMessages(db, conversationRecord(tenantId, { title: 'T' }) as never);
    const id = String(created._id);
    await db.updateAgentConversation(id, { title: undefined } as never);
    return (await db.findAgentConversationById(id))?.title ?? 'wiped';
  }, { knownDiff: { postgres: 'accepted (hub C1): an undefined field in a patch leaves the stored value on PostgreSQL, as on SQLite; MongoDB $set stores null. Callers that mean to clear pass null', sqlite: 'SQLite skips undefined keys of a patch and keeps the title; MongoDB $set stores null, so the title is wiped' } });

  scenario('listAgentConversations: project, agent and owner filters; newest-updated first; paging', async (db, { tenantId }) => {
    await sequential([
      { title: 'c1', createdBy: 'u1' }, { title: 'c2', createdBy: 'u2' }, { title: 'c3', createdBy: 'u1', agentKey: 'other' }, { title: 'c4', createdBy: 'u1', projectId: 'proj-2' },
      { title: 'c5', createdBy: 'u1' }, { title: 'c6', createdBy: 'u3' },
    ], (row) => createConversationWithMessages(db, conversationRecord(tenantId, row) as never));
    const titles = async (filters?: Record<string, unknown>) => (await db.listAgentConversations('bot', filters as never)).map((row) => row.title);
    return {
      all: await titles(), project: await titles({ projectId: PROJECT }), mine: await titles({ createdBy: 'u1' }), page: await titles({ limit: 2, skip: 1 }),
      zero: await titles({ limit: 0 }), skipPast: await titles({ limit: 5, skip: 99 }), emptyOwner: await titles({ createdBy: '' }),
    };
  });

  scenario('listAgentConversations: skip without a limit', async (db, { tenantId }) => {
    await sequential(['c1', 'c2', 'c3'], (title) => createConversationWithMessages(db, conversationRecord(tenantId, { title }) as never));
    return (await db.listAgentConversations('bot', { skip: 1 })).map((row) => row.title);
  });

  scenario('a conversation touched later moves to the top of the updated-order lists', async (db, { tenantId }) => {
    const rows: string[] = [];
    for (const title of ['x1', 'x2', 'x3']) {
      rows.push(String((await createConversationWithMessages(db, conversationRecord(tenantId, { title }) as never))._id));
      await sleep(4);
    }
    await db.updateAgentConversation(rows[0], { title: 'x1-touched' } as never);
    return {
      list: (await db.listAgentConversations('bot')).map((row) => row.title),
      project: (await db.listProjectAgentConversations({ projectId: PROJECT, limit: 10 })).map((row) => row.title),
      byCreated: (await db.listAgentConversationPage({ projectId: PROJECT, limit: 10 })).map((row) => row.title),
    };
  });

  const CONVERSATIONS = [
    { title: 'Şifre sıfırlama', messages: [message('user', 'şifremi unuttum'), message('assistant', 'tamam')] },
    { title: 'ŞİFRE', messages: [] }, { title: 'İstanbul', messages: [message('user', 'istanbul hava')] }, { title: 'istanbul', messages: [] },
    { title: 'ISTANBUL', messages: [] }, { title: 'Ünal', messages: [message('assistant', 'Merhaba ÜNAL bey')] },
    { title: '100% off', messages: [message('user', 'a_b')] }, { title: 'plain', messages: [message('user', 'axb'), message('user', 'a\\b'), message('system', 'secret needle')] },
    { title: 'naïve', messages: [message('user', 'café ☕')] }, { title: 'Other project', projectId: 'proj-2', messages: [message('user', 'şifre')] },
  ];

  scenario('searchAgentConversations: Turkish and accented case folding, hits and where they matched', async (db, { tenantId }) => {
    await sequential(CONVERSATIONS, (row) => createConversationWithMessages(db, conversationRecord(tenantId, row) as never));
    const out: Record<string, unknown> = {};
    for (const search of ['şifre', 'ŞİFRE', 'Şifre', 'istanbul', 'İstanbul', 'ISTANBUL', 'ünal', 'ÜNAL', 'café', 'CAFÉ']) {
      const hits = await db.searchAgentConversations({ projectId: PROJECT, search });
      out[search] = hits.map((hit) => [hit.title, hit.searchMatch?.field, hit.searchMatch?.snippet, hit.messageCount]);
    }
    return out;
  }, { acceptedKeys: { postgres: { keys: ['İstanbul', 'Şifre', 'ŞİFRE', 'şifre'], why: 'PostgreSQL folds the dotted İ to i (builtin C.UTF-8 case mapping); MongoDB regex /i does not. Accepted: better for Turkish search' } }, knownDiff: { sqlite: 'SQLite LIKE folds ASCII case only (Ş/ş, İ/i, Ü/ü, é/É do not match); MongoDB regex /i folds Unicode, so the hit lists differ' } });

  scenario('searchAgentConversations: ASCII case folding and literal % _ \\ . * ( [', async (db, { tenantId }) => {
    await sequential(CONVERSATIONS, (row) => createConversationWithMessages(db, conversationRecord(tenantId, row) as never));
    const out: Record<string, unknown> = {};
    for (const search of ['PLAIN', 'plain', '100%', '%', '_', 'a_b', 'a\\b', '\\', 'a.', '.*', '(', '[', 'NEEDLE', 'secret']) {
      const hits = await db.searchAgentConversations({ projectId: PROJECT, search });
      out[search] = hits.map((hit) => [hit.title, hit.searchMatch?.field, hit.searchMatch?.role, hit.searchMatch?.snippet]);
    }
    return out;
  });

  scenario('searchAgentConversations: min length 2, trimmed, cut at 200, agentKeys [] matches nothing, owner, paging', async (db, { tenantId }) => {
    await sequential([
      { title: 'alpha one', createdBy: 'u1' }, { title: 'alpha two', createdBy: 'u2' }, { title: 'alpha three', createdBy: 'u1', agentKey: 'other' }, { title: `x${'long '.repeat(60)}`, createdBy: 'u1' },
    ], (row) => createConversationWithMessages(db, conversationRecord(tenantId, row) as never));
    const titles = async (filters: Record<string, unknown>) => (await db.searchAgentConversations({ projectId: PROJECT, ...filters } as never)).map((hit) => hit.title);
    const longNeedle = `x${'long '.repeat(60)}`;
    return {
      one: await titles({ search: 'a' }), two: await titles({ search: 'al' }), padded: await titles({ search: '  alpha  ' }), blank: await titles({ search: '   ' }),
      emptyAgents: await titles({ search: 'alpha', agentKeys: [] }), agents: await titles({ search: 'alpha', agentKeys: ['other'] }), owner: await titles({ search: 'alpha', createdBy: 'u1' }),
      page: await titles({ search: 'alpha', limit: 1, skip: 1 }), long: await titles({ search: `${longNeedle}${'z'.repeat(50)}` }), foreignProject: await titles({ search: 'alpha', projectId: 'nope' }),
    };
  });

  scenario('searchAgentConversations: the hit carries no transcript and counts its messages', async (db, { tenantId }) => {
    await createConversationWithMessages(db, conversationRecord(tenantId, { title: 'needle', messages: [message('user', 'one'), message('assistant', 'two')] }) as never);
    const [hit] = await db.searchAgentConversations({ projectId: PROJECT, search: 'needle' });
    return { keys: Object.keys(hit ?? {}).filter((key) => key !== 'metadata' && (hit as unknown as Record<string, unknown>)[key] !== undefined).sort(), hasMessages: 'messages' in (hit ?? {}), count: hit?.messageCount, countType: typeof hit?.messageCount };
  }, { ignoreKeys: [...GENERATED, 'metadata'] });

  scenario('a conversation read has no `metadata: {}` the caller never wrote', async (db, { tenantId }) => {
    const created = await createConversationWithMessages(db, conversationRecord(tenantId) as never);
    const [hit] = await db.searchAgentConversations({ projectId: PROJECT, search: 'Untitled' });
    return { read: 'metadata' in ((await db.findAgentConversationById(String(created._id))) ?? {}), hit: 'metadata' in (hit ?? {}) };
  }, { knownDiff: { sqlite: 'SQLite adds `metadata: {}` (column default) to every conversation it reads or searches; MongoDB leaves the field absent' } });

  scenario('listAgentConversationPage: keyset cursor, idle matches never-run, excluded agents, owner / viewable agents', async (db, { tenantId }) => {
    const ids: string[] = [];
    const rows = [
      { title: 'p1', agentKey: 'a' }, { title: 'p2', agentKey: 'a', createdBy: 'u2' }, { title: 'p3', agentKey: 'b' }, { title: 'p4', agentKey: 'hidden' }, { title: 'p5', agentKey: 'a', createdBy: 'u2' },
    ];
    for (const row of rows) {
      ids.push(String((await createConversationWithMessages(db, conversationRecord(tenantId, row) as never))._id));
      await sleep(4);
    }
    await db.updateAgentConversationRuntime(ids[1], { runtimeStatus: 'running' });
    await db.updateAgentConversationRuntime(ids[2], { runtimeStatus: 'idle' });
    const first = await db.listAgentConversationPage({ projectId: PROJECT, limit: 2 });
    const second = await db.listAgentConversationPage({ projectId: PROJECT, limit: 2, after: { createdAt: first[1].createdAt as Date, id: String(first[1]._id) } });
    const titles = async (extra: Record<string, unknown>) => (await db.listAgentConversationPage({ projectId: PROJECT, limit: 10, ...extra } as never)).map((row) => row.title);
    return {
      first: first.map((row) => row.title), second: second.map((row) => row.title), idle: await titles({ runtimeStatus: 'idle' }), running: await titles({ runtimeStatus: 'running' }),
      byAgent: await titles({ agentKey: 'a' }), excluded: await titles({ excludeAgentKeys: ['hidden'] }), excludedEmpty: await titles({ excludeAgentKeys: [] }),
      own: await titles({ ownOnly: { userId: 'u2' } }), ownViewable: await titles({ ownOnly: { userId: 'u2', viewableAgentKeys: ['b'] } }), ownNobody: await titles({ ownOnly: { userId: 'nobody' } }),
    };
  });

  scenario('listProjectAgentConversations: status / ids filters (empty list matches nothing), tallies, keyset', async (db, { tenantId }) => {
    const ids: string[] = [];
    for (const row of [{ title: 'q1', messages: [message('user', 'a'), message('assistant', 'b')] }, { title: 'q2' }, { title: 'q3', agentKey: 'x' }]) {
      ids.push(String((await createConversationWithMessages(db, conversationRecord(tenantId, row) as never))._id));
      await sleep(4);
    }
    await db.updateAgentConversationRuntime(ids[0], { runtimeStatus: 'requires_action' as never });
    const titles = async (extra: Record<string, unknown>) => (await db.listProjectAgentConversations({ projectId: PROJECT, limit: 10, ...extra } as never)).map((row) => row.title);
    const all = await db.listProjectAgentConversations({ projectId: PROJECT, limit: 10 });
    const next = await db.listProjectAgentConversations({ projectId: PROJECT, limit: 10, before: { updatedAt: all[0].updatedAt as Date, id: String(all[0]._id) } });
    return {
      all: all.map((row) => row.title), tallies: all.map((row) => Object.fromEntries(Object.entries(row).filter(([, value]) => typeof value === 'number'))), next: next.map((row) => row.title),
      status: await titles({ runtimeStatuses: ['requires_action'] }), idle: await titles({ runtimeStatuses: ['idle'] }), emptyStatuses: await titles({ runtimeStatuses: [] }),
      ids: await titles({ ids: [ids[1]] }), emptyIds: await titles({ ids: [] }), both: await titles({ ids: [ids[0], ids[1]], runtimeStatuses: ['idle'] }),
    };
  }, { strictNull: true });

  scenario('listAgentConversationsForAnalysis: meta blanks content, full keeps it, filters and keyset', async (db, { tenantId }) => {
    const ids: string[] = [];
    for (const row of [{ title: 'z1', messages: [message('user', 'secret one')] }, { title: 'z2', agentKey: 'x', messages: [message('assistant', 'secret two')] }, { title: 'z3' }]) {
      ids.push(String((await createConversationWithMessages(db, conversationRecord(tenantId, row) as never))._id));
      await sleep(4);
    }
    const run = async (extra: Record<string, unknown>) => (await db.listAgentConversationsForAnalysis({ projectId: PROJECT, limit: 10, fields: 'full', ...extra } as never)).map((row) => [row.title, (row.messages ?? []).map((m) => m.content)]);
    return {
      meta: await run({ fields: 'meta' }), full: await run({}), agents: await run({ agentKeys: ['x'] }), emptyAgents: await run({ agentKeys: [] }), ids: await run({ ids: [ids[2]] }),
      emptyIds: await run({ ids: [] }), from: await run({ updatedFrom: new Date(Date.now() + 60_000) }), limit: await run({ limit: 1 }),
    };
  });

  scenario('runtime fields: onlyIfTurn guard, budget null removes, never bumps updatedAt', async (db, { tenantId }) => {
    const created = await createConversationWithMessages(db, conversationRecord(tenantId) as never);
    const id = String(created._id);
    const before = (await db.findAgentConversationById(id))?.updatedAt?.getTime();
    await sleep(8);
    const out: Record<string, unknown> = {};
    out.start = await db.updateAgentConversationRuntime(id, { runtimeStatus: 'running', runtimeTurnId: 'turn-1', budget: { maxUsd: 5 } as never, spentUsd: 0.25, lastEventSeq: 3, transcriptHash: 'h1' });
    out.otherTurn = await db.updateAgentConversationRuntime(id, { runtimeStatus: 'idle' }, { onlyIfTurn: 'turn-2' });
    out.sameTurn = await db.updateAgentConversationRuntime(id, { runtimeStatus: 'idle', stopReason: 'end_turn' }, { onlyIfTurn: 'turn-1' });
    out.afterGuard = await db.findAgentConversationById(id);
    await db.updateAgentConversationRuntime(id, { budget: null as never, pendingActionIds: ['a', 'b'] });
    const final = await db.findAgentConversationById(id);
    out.budgetCleared = final?.budget ?? 'none';
    out.pending = final?.pendingActionIds;
    out.updatedAtMoved = (final?.updatedAt?.getTime() ?? 0) !== before;
    out.missing = await db.updateAgentConversationRuntime('000000000000000000000000', { runtimeStatus: 'idle' }, { onlyIfTurn: 'x' });
    return out;
  }, { strictNull: true, ignoreKeys: [...GENERATED, 'metadata'] });

  scenario('onlyIfTurn on a session without an owner writes (legacy), and returns true/false the same way', async (db, { tenantId }) => {
    const id = String((await createConversationWithMessages(db, conversationRecord(tenantId) as never))._id);
    const legacy = await db.updateAgentConversationRuntime(id, { runtimeStatus: 'idle' }, { onlyIfTurn: 'turn-9' });
    return { legacy, status: (await db.findAgentConversationById(id))?.runtimeStatus };
  }, { strictNull: true });

  scenario('addAgentConversationSpend: 20 concurrent adders sum exactly; atLeastUsd lifts, never lowers', async (db, { tenantId }) => {
    const id = String((await createConversationWithMessages(db, conversationRecord(tenantId) as never))._id);
    await Promise.all(Array.from({ length: 20 }, () => db.addAgentConversationSpend(id, { addUsd: 0.5 })));
    const afterAdds = (await db.findAgentConversationById(id))?.spentUsd;
    await db.addAgentConversationSpend(id, { atLeastUsd: 3 });
    const lifted = (await db.findAgentConversationById(id))?.spentUsd;
    await db.addAgentConversationSpend(id, { atLeastUsd: 50, addUsd: 1 });
    const both = (await db.findAgentConversationById(id))?.spentUsd;
    await db.addAgentConversationSpend(id, { atLeastUsd: 1 });
    const fresh = String((await createConversationWithMessages(db, conversationRecord(tenantId) as never))._id);
    await db.addAgentConversationSpend(fresh, { addUsd: 0.1 });
    await db.addAgentConversationSpend(fresh, { addUsd: 0.2 });
    return { afterAdds, lifted, both, notLowered: (await db.findAgentConversationById(id))?.spentUsd, missingStart: (await db.findAgentConversationById(fresh))?.spentUsd };
  }, { strictNull: true });

  scenario('restriction tags: a set (no duplicates), 20 concurrent adders, restricted lookup leaves the rest out', async (db, { tenantId }) => {
    const a = String((await createConversationWithMessages(db, conversationRecord(tenantId, { createdBy: 'u1' }) as never))._id);
    const b = String((await createConversationWithMessages(db, conversationRecord(tenantId, { createdBy: 'u2' }) as never))._id);
    await Promise.all(Array.from({ length: 20 }, (_, i) => db.addAgentConversationRestriction(a, [`t${i % 5}`, 'common'])));
    await db.addAgentConversationRestriction(b, []);
    const found = await db.findRestrictedAgentConversations([a, b, '000000000000000000000000', 'nope']);
    return { tags: [...(found[0]?.kbRestricted ?? [])].sort(), count: found.length, owner: found[0]?.createdBy, keys: Object.keys(found[0] ?? {}).sort() };
  }, { strictNull: true });

  scenario('findAgentConversationsByTranscriptHash: owner, agent and project scoped, most recently updated first, limited', async (db, { tenantId }) => {
    for (const [title, extra] of [['h1', {}], ['h2', {}], ['h3', { createdBy: 'u2' }], ['h4', { agentKey: 'other' }], ['h5', {}], ['h6', { projectId: 'proj-2' }]] as const) {
      const id = String((await createConversationWithMessages(db, conversationRecord(tenantId, { title, ...extra }) as never))._id);
      await db.updateAgentConversationRuntime(id, { transcriptHash: 'hash' });
      await sleep(4);
    }
    const find = async (limit: number) => (await db.findAgentConversationsByTranscriptHash({ projectId: PROJECT, agentKey: 'bot', createdBy: 'u1', transcriptHash: 'hash' }, limit)).map((row) => row.title);
    return { all: await find(10), two: await find(2), none: (await db.findAgentConversationsByTranscriptHash({ projectId: PROJECT, agentKey: 'bot', createdBy: 'u1', transcriptHash: 'HASH' }, 5)).length };
  });

  scenario('conversation state: upsert by conversationId, large snapshot, paused snapshot cleared by an undefined', async (db, { tenantId }) => {
    const state = (extra: Record<string, unknown> = {}) => ({ conversationId: 'conv-1', tenantId, projectId: PROJECT, agentKey: 'bot', snapshot: JSON.stringify({ a: 'Şİ😀'.repeat(1000) }), messageCount: 2, sizeBytes: 12345, ...extra });
    await db.saveAgentConversationState(state({ pausedSnapshot: 'paused' }) as never);
    const first = await db.findAgentConversationState('conv-1');
    await db.saveAgentConversationState(state({ messageCount: 4, pausedSnapshot: undefined }) as never);
    const second = await db.findAgentConversationState('conv-1');
    return { first, second, missing: await db.findAgentConversationState('conv-x'), del: await db.deleteAgentConversationState('conv-1'), delAgain: await db.deleteAgentConversationState('conv-1') };
  }, { strictNull: true, ignoreKeys: GENERATED });

  scenario('20 concurrent saves of one state leave one row', async (db, { tenantId }) => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => db.saveAgentConversationState({ conversationId: 'conv-r', tenantId, projectId: PROJECT, agentKey: 'bot', snapshot: `s${i}`, messageCount: i, sizeBytes: i } as never)));
    return { found: (await db.findAgentConversationState('conv-r'))?.snapshot?.startsWith('s'), del: await db.deleteAgentConversationState('conv-r'), again: await db.deleteAgentConversationState('conv-r') };
  });

  scenario('delete: true once, false after; a malformed or foreign id is false, never a throw', async (db, { tenantId }) => {
    const id = String((await createConversationWithMessages(db, conversationRecord(tenantId) as never))._id);
    return {
      zero: await db.deleteAgentConversation('000000000000000000000000'), first: await db.deleteAgentConversation(id),
      second: await db.deleteAgentConversation(id), find: await db.findAgentConversationById(id),
    };
  }, { strictNull: true });
});

// ── session event log, pending actions, feedback ─────────────────────────────────────────────────────────────────

describeDifferential('Agent session events', (scenario) => {
  scenario('append, range reads, type filter, limit, run filter and max seq', async (db, { tenantId }) => {
    await db.appendAgentSessionEvents([1, 2, 3, 4, 5].map((seq) => sessionEvent(tenantId, 'c1', seq, { type: seq % 2 ? 'agent.tool_use' : 'agent.message', ...(seq > 3 ? { runId: 'run-1' } : {}) })) as never);
    await db.appendAgentSessionEvents([sessionEvent(tenantId, 'c2', 1)] as never);
    const seqs = async (options?: Record<string, unknown>) => (await db.listAgentSessionEvents('c1', options as never)).map((row) => row.seq);
    return {
      all: await seqs(), after2: await seqs({ afterSeq: 2 }), afterNeg: await seqs({ afterSeq: -3 }), afterEnd: await seqs({ afterSeq: 5 }), limit2: await seqs({ limit: 2 }), limit0: await seqs({ limit: 0 }),
      types: await seqs({ types: ['agent.message'] }), emptyTypes: await seqs({ types: [] }), run: await seqs({ runId: 'run-1' }), combo: await seqs({ afterSeq: 1, types: ['agent.tool_use'], limit: 2 }),
      max: await db.getAgentSessionMaxSeq('c1'), maxEmpty: await db.getAgentSessionMaxSeq('c9'), maxType: typeof (await db.getAgentSessionMaxSeq('c1')), seqType: typeof (await db.listAgentSessionEvents('c1'))[0].seq,
    };
  });

  scenario('events keep nested data (null, falsy, unicode) and the dates given', async (db, { tenantId }) => {
    await db.appendAgentSessionEvents([sessionEvent(tenantId, 'c1', 1, { data: { a: [1, { b: null }], zero: 0, no: false, empty: '', s: 'Şİ😀', nested: { deep: {} } } }), sessionEvent(tenantId, 'c1', 2, { data: {} })] as never);
    return (await db.listAgentSessionEvents('c1')).map((row) => ({ seq: row.seq, data: row.data, created: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt, expires: row.expiresAt instanceof Date ? row.expiresAt.toISOString() : row.expiresAt }));
  }, { strictNull: true, keepDates: true });

  scenario('a seq that exists throws AgentSessionEventSeqConflictError naming the conversation', async (db, { tenantId }) => {
    await db.appendAgentSessionEvents([sessionEvent(tenantId, 'c1', 1), sessionEvent(tenantId, 'c1', 2)] as never);
    let error: { name?: string; conversationId?: string; writtenIdsType?: string } = {};
    try {
      await db.appendAgentSessionEvents([sessionEvent(tenantId, 'c1', 2)] as never);
    } catch (caught) {
      const e = caught as { name: string; conversationId: string; writtenIds: unknown };
      error = { name: e.name, conversationId: e.conversationId, writtenIdsType: Array.isArray(e.writtenIds) ? 'array' : typeof e.writtenIds };
    }
    return { error, seqs: (await db.listAgentSessionEvents('c1')).map((row) => row.seq) };
  });

  scenario('a conflicting batch: events before the conflict are kept (MongoDB) or rolled back (SQLite); writtenIds says which', async (db, { tenantId }) => {
    await db.appendAgentSessionEvents([sessionEvent(tenantId, 'c1', 2)] as never);
    let written = -1;
    try {
      await db.appendAgentSessionEvents([sessionEvent(tenantId, 'c1', 3), sessionEvent(tenantId, 'c1', 2), sessionEvent(tenantId, 'c1', 4)] as never);
    } catch (caught) {
      written = ((caught as { writtenIds?: string[] }).writtenIds ?? []).length;
    }
    return { writtenIds: written, stored: (await db.listAgentSessionEvents('c1')).map((row) => row.seq) };
  }, { knownDiff: { postgres: 'accepted (hub C3): a batch with a conflict is atomic on PostgreSQL (nothing written), as on SQLite; MongoDB keeps the events before the conflict', sqlite: 'documented in the contract: an ordered MongoDB insert keeps the events before the conflict (seq 3, writtenIds has 1); SQLite rolls the whole batch back (writtenIds is empty)' } });

  scenario('20 concurrent writers of the same seq: exactly one wins, the others throw the neutral error', async (db, { tenantId }) => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => errorName(() => db.appendAgentSessionEvents([sessionEvent(tenantId, 'c1', 1, { data: { i } })] as never))));
    return { ok: results.filter((r) => r === 'ok').length, errors: [...new Set(results.filter((r) => r !== 'ok'))], stored: (await db.listAgentSessionEvents('c1')).length };
  });

  scenario('the same seq in two conversations is fine; an explicit _id is kept; a repeated _id is a conflict', async (db, { tenantId }) => {
    await db.appendAgentSessionEvents([sessionEvent(tenantId, 'c1', 1, { _id: 'sevt_fixed' }), sessionEvent(tenantId, 'c2', 1)] as never);
    const dup = await errorName(() => db.appendAgentSessionEvents([sessionEvent(tenantId, 'c3', 1, { _id: 'sevt_fixed' })] as never));
    return { c1: (await db.listAgentSessionEvents('c1')).map((row) => String(row._id)), dup, c3: (await db.listAgentSessionEvents('c3')).length };
  });

  scenario('retention: only rows expired before the cut go (strict), deletedCount is a number; delete by conversation counts', async (db, { tenantId }) => {
    await db.appendAgentSessionEvents([1, 2, 3, 4, 5].map((seq) => sessionEvent(tenantId, 'c1', seq, { expiresAt: seq <= 3 ? at(5) : seq === 4 ? at(10) : at(5000) })) as never);
    const first = await db.cleanupAgentSessionEventRetention({ olderThan: at(10), batchSize: 100 });
    const second = await db.cleanupAgentSessionEventRetention({ olderThan: at(10) });
    const left = (await db.listAgentSessionEvents('c1')).map((row) => row.seq);
    const deleted = await db.deleteAgentSessionEvents('c1');
    return { first, second, left, deleted, deletedType: typeof deleted, again: await db.deleteAgentSessionEvents('c1') };
  });

  scenario('retention batchSize caps one sweep', async (db, { tenantId }) => {
    await db.appendAgentSessionEvents([1, 2, 3].map((seq) => sessionEvent(tenantId, 'c1', seq, { expiresAt: at(5) })) as never);
    const first = await db.cleanupAgentSessionEventRetention({ olderThan: at(10), batchSize: 2 });
    const second = await db.cleanupAgentSessionEventRetention({ olderThan: at(10), batchSize: 2 });
    return { first, second };
  }, { knownDiff: { postgres: 'as SQLite: PostgreSQL deletes at most batchSize rows per call (2, then 1); MongoDB ignores batchSize (MongoDB outlier, triage backlog)', sqlite: 'SQLite deletes at most batchSize rows per call (2, then 1); the MongoDB provider ignores batchSize and deletes every expired row (3, then 0)' } });
});

describeDifferential('Agent pending actions', (scenario) => {
  // A writer passes optional fields as undefined; MongoDB stores that as null. What the API returns must not show them.
  scenario('a request written with its optional fields undefined shows none of them in what the API returns', async (db, { tenantId }) => {
    const [made] = await db.createAgentPendingActions([pendingAction(tenantId, 'c-null', { args: undefined, allowFreeText: undefined, expiresAt: undefined, clientTool: undefined, reason: undefined })] as never);
    const [row] = await db.listAgentPendingActions('c-null');
    const message = toMessagePendingAction(row);
    return {
      made: Boolean(made),
      public: toPublicPendingAction(row),
      message,
      event: actionRequiredEventData(row),
      wire: toClientPendingAction({ ...message, id: String(message.id), status: String(message.status) } as never),
    };
  }, { strictNull: true });

  scenario('create returns ids in input order; list by conversation and status; foreign conversation empty', async (db, { tenantId }) => {
    const created = await db.createAgentPendingActions([pendingAction(tenantId, 'c1', { toolName: 'a' }), pendingAction(tenantId, 'c1', { toolName: 'b', status: 'approved' as never }), pendingAction(tenantId, 'c2')] as never);
    const names = async (conversationId: string, status?: string) => (await db.listAgentPendingActions(conversationId, status ? { status: status as never } : undefined)).map((row) => row.toolName).sort();
    return {
      created: created.map((row) => row.toolName), c1: await names('c1'), pending: await names('c1', 'pending'), approved: await names('c1', 'approved'), c3: await names('c3'),
      found: (await db.findAgentPendingActionById(String(created[0]._id)))?.toolName, missing: await db.findAgentPendingActionById('apa_missing'), empty: (await db.createAgentPendingActions([])).length,
    };
  }, { strictNull: true });

  scenario('args and nested JSON round-trip, dates to the ms', async (db, { tenantId }) => {
    const [row] = await db.createAgentPendingActions([pendingAction(tenantId, 'c1', { args: { a: [1, { b: null }], s: 'Şİ😀', zero: 0, empty: '', no: false }, expiresAt: at(9, 321) })] as never);
    const read = await db.findAgentPendingActionById(String(row._id));
    return { args: read?.args, requested: read?.requestedAt instanceof Date ? read.requestedAt.toISOString() : read?.requestedAt, expires: read?.expiresAt instanceof Date ? read.expiresAt.toISOString() : read?.expiresAt };
  }, { strictNull: true, keepDates: true });

  scenario('update is a compare-and-set on status; null / undefined patch fields', async (db, { tenantId }) => {
    const [row] = await db.createAgentPendingActions([pendingAction(tenantId, 'c1', { expiresAt: at(9) })] as never);
    const id = String(row._id);
    const wrong = await db.updateAgentPendingAction(id, { status: 'approved' as never }, { onlyIfStatus: 'approved' as never });
    const ok = await db.updateAgentPendingAction(id, { status: 'approved' as never, resolvedBy: 'u1', resolvedAt: at(2) } as never);
    const again = await db.updateAgentPendingAction(id, { status: 'denied' as never });
    const cleared = await db.updateAgentPendingAction(id, { expiresAt: null } as never, { onlyIfStatus: 'approved' as never });
    return { wrong, ok, again, cleared, missing: await db.updateAgentPendingAction('apa_missing', { status: 'denied' as never }) };
  }, { keepDates: true, ignoreKeys: ['_id', 'agentVersion'] });

  scenario('a patch with `resolvedBy: undefined` keeps the value (SQLite) or wipes it (MongoDB $set)', async (db, { tenantId }) => {
    const [row] = await db.createAgentPendingActions([pendingAction(tenantId, 'c1', { resolvedBy: 'u1' })] as never);
    const updated = await db.updateAgentPendingAction(String(row._id), { status: 'approved' as never, resolvedBy: undefined } as never);
    return updated?.resolvedBy ?? 'wiped';
  }, { knownDiff: { postgres: 'accepted (hub C1): an undefined field in a patch leaves the stored value on PostgreSQL, as on SQLite; MongoDB $set stores null. Callers that mean to clear pass null', sqlite: 'SQLite skips undefined keys of a patch (resolvedBy stays u1); MongoDB $set stores null (resolvedBy is wiped)' } });

  scenario('20 concurrent resolvers: exactly one wins the CAS', async (db, { tenantId }) => {
    const [row] = await db.createAgentPendingActions([pendingAction(tenantId, 'c1')] as never);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => db.updateAgentPendingAction(String(row._id), { status: 'approved' as never, resolvedBy: `u${i}` } as never)));
    const winners = results.filter(Boolean);
    return { winners: winners.length, stored: (await db.findAgentPendingActionById(String(row._id)))?.resolvedBy === winners[0]?.resolvedBy };
  });

  scenario('expired list: pending only, expiresAt < now strict, oldest first, limited; delete returns a number', async (db, { tenantId }) => {
    await db.createAgentPendingActions([
      pendingAction(tenantId, 'c1', { toolName: 'old', expiresAt: at(5) }), pendingAction(tenantId, 'c1', { toolName: 'older', expiresAt: at(3) }), pendingAction(tenantId, 'c1', { toolName: 'edge', expiresAt: at(10) }),
      pendingAction(tenantId, 'c1', { toolName: 'future', expiresAt: at(10, 1) }), pendingAction(tenantId, 'c1', { toolName: 'noexp' }), pendingAction(tenantId, 'c1', { toolName: 'done', expiresAt: at(1), status: 'approved' as never }),
    ] as never);
    const names = async (limit?: number) => (await db.listExpiredAgentPendingActions(at(10), limit)).map((row) => row.toolName);
    const deleted = await db.deleteAgentPendingActions('c1');
    return { all: await names(), limited: await names(1), deleted, deletedType: typeof deleted, again: await db.deleteAgentPendingActions('c1') };
  });
});

describeDifferential('Agent message feedback', (scenario) => {
  scenario('upsert replaces the same (conversation, message, user), created flag, other users and messages are separate', async (db, { tenantId }) => {
    const first = await db.upsertAgentMessageFeedback(feedbackRow(tenantId) as never);
    const replaced = await db.upsertAgentMessageFeedback(feedbackRow(tenantId, { rating: 'up', reasons: [], comment: '' }) as never);
    const other = await db.upsertAgentMessageFeedback(feedbackRow(tenantId, { userId: 'u2' }) as never);
    const other2 = await db.upsertAgentMessageFeedback(feedbackRow(tenantId, { messageId: 'msg_b', messageIndex: 3 }) as never);
    return {
      created: [first.created, replaced.created, other.created, other2.created], replaced: replaced.feedback, found: await db.findAgentMessageFeedback('conv-1', 'msg_a', 'u1'),
      byConversation: (await db.listAgentMessageFeedbackByConversation('conv-1')).map((row) => [row.userId, row.messageId]), mine: (await db.listAgentMessageFeedbackByConversation('conv-1', { userId: 'u2' })).length,
    };
  }, { strictNull: true, ignoreKeys: [...GENERATED, '_id'] });

  scenario('20 concurrent upserts of one rating leave one row and exactly one created=true', async (db, { tenantId }) => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => db.upsertAgentMessageFeedback(feedbackRow(tenantId, { comment: `c${i}` }) as never)));
    return { created: results.filter((r) => r.created).length, rows: (await db.listAgentMessageFeedbackByConversation('conv-1')).length };
  });

  async function seedFeedback(db: DatabaseProvider, tenantId: string) {
    const rows: Array<Record<string, unknown>> = [
      { messageId: 'm1', rating: 'up', reasons: [], comment: undefined },
      { messageId: 'm2', rating: 'down', reasons: ['inaccurate', 'unhelpful'], comment: 'bad' },
      { messageId: 'm3', rating: 'down', reasons: ['inaccurate'], comment: '' },
      { messageId: 'm4', rating: 'up', reasons: ['other'], comment: 'nice', portalId: 'p1' },
      { messageId: 'm5', rating: 'down', reasons: ['unhelpful'], comment: 'Şifre ✓', portalId: 'p1' },
    ];
    for (const [index, row] of rows.entries()) {
      await db.upsertAgentMessageFeedback(feedbackRow(tenantId, { messageIndex: index, ...row }) as never);
      await sleep(4);
    }
    await db.upsertAgentMessageFeedback(feedbackRow(tenantId, { messageId: 'mx', agentKey: 'other-bot', rating: 'up', reasons: [] }) as never);
  }

  scenario('totals: numbers, reasons counted per rating, filters (rating, reason, portal, comment), empty comment is no comment', async (db, { tenantId }) => {
    await seedFeedback(db, tenantId);
    const base = { projectId: PROJECT, agentKey: 'bot' };
    const totals = async (extra: Record<string, unknown> = {}) => db.aggregateAgentMessageFeedback({ ...base, ...extra } as never);
    const all = await totals();
    return {
      all, types: [typeof all.up, typeof all.down, typeof all.withComment], up: await totals({ rating: 'up' }), reason: await totals({ reason: 'inaccurate' }), portal: await totals({ portalId: 'p1' }),
      withComment: await totals({ hasComment: true }), withoutComment: await totals({ hasComment: false }), none: await totals({ agentKey: 'nobody' }),
    };
  });

  scenario('list: newest first, paging, filters, total is a number, from/to boundaries are inclusive', async (db, { tenantId }) => {
    await seedFeedback(db, tenantId);
    const base = { projectId: PROJECT, agentKey: 'bot' };
    const page = await db.listAgentMessageFeedback(base as never, { limit: 2, skip: 1 });
    const ids = async (extra: Record<string, unknown>) => (await db.listAgentMessageFeedback({ ...base, ...extra } as never)).items.map((row) => row.messageId);
    const all = await db.listAgentMessageFeedback(base as never);
    const second = all.items[1];
    return {
      all: all.items.map((row) => row.messageId), total: all.total, totalType: typeof all.total, page: page.items.map((row) => row.messageId), pageTotal: page.total,
      down: await ids({ rating: 'down' }), reason: await ids({ reason: 'unhelpful' }), comment: await ids({ hasComment: true }), noComment: await ids({ hasComment: false }),
      fromEdge: await ids({ from: second.createdAt }), toEdge: await ids({ to: second.createdAt }), zeroLimit: (await db.listAgentMessageFeedback(base as never, { limit: 0 })).items.length,
    };
  });

  scenario('markRemoved: at or after the index, returns a number, removed ratings drop out of totals', async (db, { tenantId }) => {
    await seedFeedback(db, tenantId);
    const marked = await db.markAgentMessageFeedbackRemoved('conv-1', 3, at(7));
    const again = await db.markAgentMessageFeedbackRemoved('conv-1', 3, at(8));
    const totals = await db.aggregateAgentMessageFeedback({ projectId: PROJECT, agentKey: 'bot' });
    const rows = await db.listAgentMessageFeedbackByConversation('conv-1');
    return {
      marked, markedType: typeof marked, again, totals, removed: rows.map((row) => [row.messageId, row.removedAt ? (row.removedAt as Date).toISOString() : null]),
      listed: (await db.listAgentMessageFeedback({ projectId: PROJECT, agentKey: 'bot' })).items.map((row) => row.messageId),
    };
  }, { strictNull: true, keepDates: true });

  scenario('delete: true once, false after; deleting a conversation removes its ratings and counts them', async (db, { tenantId }) => {
    await seedFeedback(db, tenantId);
    const first = await db.deleteAgentMessageFeedback('conv-1', 'm1', 'u1');
    const second = await db.deleteAgentMessageFeedback('conv-1', 'm1', 'u1');
    const removed = await db.deleteAgentMessageFeedbackByConversation('conv-1');
    return { first, second, removed, removedType: typeof removed, left: (await db.listAgentMessageFeedbackByConversation('conv-1')).length };
  });
});

// ── background runs ──────────────────────────────────────────────────────────────────────────────────────────────

describeDifferential('Agent runs: creation and constraints', (scenario) => {
  scenario('an Idempotency-Key bound to another run throws AgentRunIdempotencyKeyTakenError; other projects and no key are free', async (db, ctx) => {
    await createRun(db, ctx, 'c1', { idempotencyKey: 'K1' });
    const same = await errorName(() => createRun(db, ctx, 'c2', { idempotencyKey: 'K1' }));
    const lower = await errorName(() => createRun(db, ctx, 'c3', { idempotencyKey: 'k1' }));
    const otherProject = await errorName(() => createRun(db, ctx, 'c4', { idempotencyKey: 'K1', projectId: 'proj-2' }));
    const noKeyA = await errorName(() => createRun(db, ctx, 'c5'));
    const noKeyB = await errorName(() => createRun(db, ctx, 'c6'));
    const nullKeyA = await errorName(() => createRun(db, ctx, 'c7', { idempotencyKey: null }));
    const nullKeyB = await errorName(() => createRun(db, ctx, 'c8', { idempotencyKey: null }));
    return {
      same, lower, otherProject, noKeyA, noKeyB, nullKeyA, nullKeyB, found: (await db.getAgentRunByIdempotencyKey(ctx.tenantId, PROJECT, 'K1'))?.conversationId,
      foundLower: (await db.getAgentRunByIdempotencyKey(ctx.tenantId, PROJECT, 'k1'))?.conversationId, otherTenant: await db.getAgentRunByIdempotencyKey('other', PROJECT, 'K1'),
      wrongProject: await db.getAgentRunByIdempotencyKey(ctx.tenantId, 'proj-9', 'K1'),
    };
  }, { ignoreKeys: ['tenantDbName'] });

  scenario('an empty-string Idempotency-Key is no key: two runs may carry it', async (db, ctx) => {
    const a = await errorName(() => createRun(db, ctx, 'c1', { idempotencyKey: '' }));
    const b = await errorName(() => createRun(db, ctx, 'c2', { idempotencyKey: '' }));
    const stored = (await db.listAgentRuns({ tenantId: ctx.tenantId, projectId: PROJECT })).map((run) => String(run.conversationId)).sort();
    // A lookup of '' returns the newest run that carries it, by createdAt (ms): two runs created in the same millisecond
    // tie, and which one wins a tie is not defined (MongoDB happens to return c1, PostgreSQL either). Only that it is one
    // of them is compared. The API never looks '' up: an empty Idempotency-Key header is no key (readIdempotencyKey).
    const lookup = await db.getAgentRunByIdempotencyKey(ctx.tenantId, PROJECT, '');
    return { a, b, stored, lookupIsOneOfThem: lookup ? ['c1', 'c2'].includes(String(lookup.conversationId)) : null };
  }, { knownDiff: { sqlite: 'SQLite treats "" as a key: the second run throws AgentRunConflictError (the wrong class: the conversation is different); MongoDB stores both' } });

  scenario('20 concurrent creators of one Idempotency-Key: exactly one run exists, the rest throw the neutral error', async (db, ctx) => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => errorName(() => createRun(db, ctx, `c${i}`, { idempotencyKey: 'same' }))));
    return { ok: results.filter((r) => r === 'ok').length, errors: [...new Set(results.filter((r) => r !== 'ok'))], rows: (await db.listAgentRuns({ tenantId: ctx.tenantId, projectId: PROJECT })).length };
  });

  scenario('one active run per conversation: queued / running block, finished and scheduled do not, other conversations are free', async (db, ctx) => {
    const first = await createRun(db, ctx, 'c1');
    const queuedAgain = await errorName(() => createRun(db, ctx, 'c1'));
    await db.claimAgentRun(String(first._id), ctx.tenantId, 'w1', at(1));
    const runningAgain = await errorName(() => createRun(db, ctx, 'c1'));
    const otherConversation = await errorName(() => createRun(db, ctx, 'c2'));
    const syncMode = await errorName(() => createRun(db, ctx, 'c1', { mode: 'sync' }));
    await db.finalizeAgentRun(String(first._id), ctx.tenantId, { status: 'succeeded', completedAt: at(2) } as never);
    const afterFinish = await errorName(() => createRun(db, ctx, 'c1'));
    const scheduled = await errorName(() => createRun(db, ctx, 'c3', { status: 'scheduled', notBefore: at(500) }));
    const scheduledAgain = await errorName(() => createRun(db, ctx, 'c3', { status: 'scheduled', notBefore: at(600) }));
    const queuedBesideScheduled = await errorName(() => createRun(db, ctx, 'c3'));
    return { queuedAgain, runningAgain, otherConversation, syncMode, afterFinish, scheduled, scheduledAgain, queuedBesideScheduled };
  });

  scenario('20 concurrent creators for one conversation: exactly one wins, the others throw AgentRunConflictError', async (db, ctx) => {
    const results = await Promise.all(Array.from({ length: 20 }, () => errorName(() => createRun(db, ctx, 'same-conv'))));
    return { ok: results.filter((r) => r === 'ok').length, errors: [...new Set(results.filter((r) => r !== 'ok'))], active: await db.countActiveAgentRuns(ctx.tenantId, PROJECT) };
  });

  scenario('a conflict leaves no half-written run behind (the key of the failed insert stays free)', async (db, ctx) => {
    await createRun(db, ctx, 'c1');
    const conflict = await errorName(() => createRun(db, ctx, 'c1', { idempotencyKey: 'leftover' }));
    const claimedByNobody = await db.getAgentRunByIdempotencyKey(ctx.tenantId, PROJECT, 'leftover');
    const retry = await errorName(() => createRun(db, ctx, 'c2', { idempotencyKey: 'leftover' }));
    return { conflict, claimedByNobody, retry };
  }, { strictNull: true });

  scenario('a run round-trips nested JSON (metadata, triggerData, usage, callback), dates to the ms, and counters stay numbers', async (db, ctx) => {
    const created = await createRun(db, ctx, 'c1', {
      metadata: { a: 'b', 'Ş': 'İ' }, triggerData: { deep: { list: [1, { a: null }, 'ş'], zero: 0, empty: '' } }, callbackUrl: 'https://example.com/cb', callbackAttempts: 0, notBefore: at(7, 89),
      expiresAt: at(9, 87), channel: 'api', trigger: 'api', runClass: 'default', unattended: true,
    });
    const read = await db.getAgentRunById(String(created._id), ctx.tenantId, PROJECT);
    return { read, types: [typeof read?.callbackAttempts, typeof read?.queueGeneration] };
  }, { keepDates: true, ignoreKeys: [...GENERATED, 'tenantDbName'] });

  scenario('a read run omits unset fields instead of returning them as null', async (db, ctx) => {
    const created = await createRun(db, ctx, 'c1');
    const read = await db.getAgentRunById(String(created._id), ctx.tenantId, PROJECT);
    return Object.keys(read ?? {}).filter((key) => (read as unknown as Record<string, unknown>)[key] === null).sort();
  }, { knownDiff: { postgres: 'accepted (hub C2): null and absent are one value; PostgreSQL and MongoDB differ only in which of the two an unset field reads back as', sqlite: 'SQLite returns ~40 unset columns as null (workerId, startedAt, callbackUrl, ...); MongoDB omits them: a consumer that tests `=== undefined` or iterates keys sees different rows' } });

  scenario('getAgentRunById is scoped by tenant and project; malformed ids find nothing', async (db, ctx) => {
    const run = await createRun(db, ctx, 'c1');
    const id = String(run._id);
    return {
      ok: !!(await db.getAgentRunById(id, ctx.tenantId, PROJECT)), project: await db.getAgentRunById(id, ctx.tenantId, 'proj-9'), tenant: await db.getAgentRunById(id, 'other', PROJECT),
      bad: await errorName(() => db.getAgentRunById('nope', ctx.tenantId, PROJECT)), zero: await db.getAgentRunById('000000000000000000000000', ctx.tenantId, PROJECT),
    };
  }, { strictNull: true });
});

describeDifferential('Agent runs: claims, heartbeats and finalization', (scenario) => {
  scenario('claimAgentRun with 20 concurrent racers: exactly one winner, status running, workerId of the winner', async (db, ctx) => {
    const run = await createRun(db, ctx, 'c1');
    const id = String(run._id);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => db.claimAgentRun(id, ctx.tenantId, `w${i}`, at(1, i))));
    const winners = results.filter(Boolean);
    const stored = await db.getAgentRunById(id, ctx.tenantId, PROJECT);
    return { winners: winners.length, status: stored?.status, workerMatches: stored?.workerId === winners[0]?.workerId, hasStarted: stored?.startedAt instanceof Date, hasHeartbeat: stored?.heartbeatAt instanceof Date };
  });

  scenario('claim: only a queued run, tenant scoped, durable flag recorded, a second claim is null', async (db, ctx) => {
    const run = await createRun(db, ctx, 'c1');
    const id = String(run._id);
    const foreign = await db.claimAgentRun(id, 'other', 'w', at(1));
    const first = await db.claimAgentRun(id, ctx.tenantId, 'w1', at(2, 5), { durable: true });
    const second = await db.claimAgentRun(id, ctx.tenantId, 'w2', at(3));
    return { foreign, first, second };
  }, { keepDates: true, ignoreKeys: [...GENERATED, 'tenantDbName'] });

  scenario('heartbeat: only the owning worker of a running run (and generation) moves it', async (db, ctx) => {
    const run = await createRun(db, ctx, 'c1', { queueGeneration: 2 });
    const id = String(run._id);
    const beforeClaim = await db.updateAgentRunHeartbeat(id, 'w1', at(5));
    await db.claimAgentRun(id, ctx.tenantId, 'w1', at(1));
    const wrongWorker = await db.updateAgentRunHeartbeat(id, 'w2', at(6));
    const ok = await db.updateAgentRunHeartbeat(id, 'w1', at(7, 11), { generation: 2 });
    const wrongGeneration = await db.updateAgentRunHeartbeat(id, 'w1', at(8), { generation: 1 });
    await db.finalizeAgentRun(id, ctx.tenantId, { status: 'failed' } as never);
    const afterFinish = await db.updateAgentRunHeartbeat(id, 'w1', at(9));
    return { beforeClaim, wrongWorker, ok: ok?.heartbeatAt, wrongGeneration, afterFinish };
  }, { strictNull: true, keepDates: true });

  scenario('finalize is a CAS on running (or paused): a second finalize, a queued run and a stale generation change nothing', async (db, ctx) => {
    const run = await createRun(db, ctx, 'c1', { queueGeneration: 3 });
    const id = String(run._id);
    const queued = await db.finalizeAgentRun(id, ctx.tenantId, { status: 'succeeded' } as never);
    await db.claimAgentRun(id, ctx.tenantId, 'w1', at(1));
    const stale = await db.finalizeAgentRun(id, ctx.tenantId, { status: 'succeeded' } as never, { generation: 2 });
    const foreign = await db.finalizeAgentRun(id, 'other', { status: 'succeeded' } as never);
    const first = await db.finalizeAgentRun(id, ctx.tenantId, { status: 'succeeded', completedAt: at(5), result: { text: 'Şİ', nested: [1, { a: null }] }, error: undefined } as never, { generation: 3 });
    const second = await db.finalizeAgentRun(id, ctx.tenantId, { status: 'failed' } as never);
    return { queued, stale, foreign, first, second, final: (await db.getAgentRunById(id, ctx.tenantId, PROJECT))?.status };
  }, { keepDates: true, ignoreKeys: [...GENERATED, 'tenantDbName'] });

  scenario('20 racers finalizing one running run: exactly one wins', async (db, ctx) => {
    const run = await createRun(db, ctx, 'c1');
    const id = String(run._id);
    await db.claimAgentRun(id, ctx.tenantId, 'w1', at(1));
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => db.finalizeAgentRun(id, ctx.tenantId, { status: i % 2 ? 'succeeded' : 'failed' } as never)));
    const winners = results.filter(Boolean);
    return { winners: winners.length, matches: (await db.getAgentRunById(id, ctx.tenantId, PROJECT))?.status === winners[0]?.status };
  });

  scenario('requestAgentRunCancel: queued and scheduled become canceled, running is only stamped, finished is untouched, project scoped', async (db, ctx) => {
    const queued = await createRun(db, ctx, 'c1');
    const scheduled = await createRun(db, ctx, 'c2', { status: 'scheduled', notBefore: at(900) });
    const running = await createRun(db, ctx, 'c3');
    await db.claimAgentRun(String(running._id), ctx.tenantId, 'w1', at(1));
    const done = await createRun(db, ctx, 'c4');
    await db.claimAgentRun(String(done._id), ctx.tenantId, 'w1', at(1));
    await db.finalizeAgentRun(String(done._id), ctx.tenantId, { status: 'succeeded' } as never);
    const cancel = async (run: IAgentRun, projectId = PROJECT) => {
      const row = await db.requestAgentRunCancel(String(run._id), ctx.tenantId, projectId);
      return row ? { status: row.status, requested: row.cancelRequestedAt instanceof Date } : null;
    };
    return { queued: await cancel(queued), scheduled: await cancel(scheduled), running: await cancel(running), runningAgain: await cancel(running), done: await cancel(done), wrongProject: await cancel(queued, 'proj-9') };
  }, { strictNull: true });

  scenario('requeue for resume: only from requires_action, increments the generation, 20 racers give one winner', async (db, ctx) => {
    const run = await createRun(db, ctx, 'c1', { queueGeneration: 1 });
    const id = String(run._id);
    const notPaused = await db.requeueAgentRunForResume(id, ctx.tenantId, ['a1']);
    await db.claimAgentRun(id, ctx.tenantId, 'w1', at(1));
    await db.finalizeAgentRun(id, ctx.tenantId, { status: 'requires_action', pendingActionIds: ['a1'] } as never);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => db.requeueAgentRunForResume(id, ctx.tenantId, ['a1'], { trigger: 'resume', userId: `u${i}` }).then((row) => (row ? 'won' : 'null'), (error: Error) => error.name)));
    const stored = await db.getAgentRunById(id, ctx.tenantId, PROJECT);
    return { notPaused, won: results.filter((r) => r === 'won').length, losersAreNullOrConflict: results.filter((r) => r !== 'won').every((r) => r === 'null' || r === 'AgentRunConflictError'), generation: stored?.queueGeneration, status: stored?.status, resumeUser: !!stored?.resumeUserId };
  });

  scenario('a second sequential requeue / promote of the same run answers null (the contract), not a conflict', async (db, ctx) => {
    const paused = await createRun(db, ctx, 'c1');
    await db.claimAgentRun(String(paused._id), ctx.tenantId, 'w', at(1));
    await db.finalizeAgentRun(String(paused._id), ctx.tenantId, { status: 'requires_action' } as never);
    const resumed = await db.requeueAgentRunForResume(String(paused._id), ctx.tenantId, ['a']);
    const resumedAgain = await errorName(async () => (await db.requeueAgentRunForResume(String(paused._id), ctx.tenantId, ['a'])) ?? 'null');
    const scheduled = await createRun(db, ctx, 'c2', { status: 'scheduled', notBefore: at(5) });
    const promoted = await db.promoteScheduledAgentRun(String(scheduled._id), ctx.tenantId);
    const promotedAgainResult: string = await db.promoteScheduledAgentRun(String(scheduled._id), ctx.tenantId).then((row) => (row ? 'row' : 'null'), (error: Error) => error.name);
    return { resumed: resumed?.status, resumedAgain, promoted: promoted?.status, promotedAgain: promotedAgainResult };
  });

  scenario('requeue for resume throws AgentRunConflictError when another run holds the conversation slot', async (db, ctx) => {
    const run = await createRun(db, ctx, 'c1');
    const id = String(run._id);
    await db.claimAgentRun(id, ctx.tenantId, 'w1', at(1));
    await db.finalizeAgentRun(id, ctx.tenantId, { status: 'requires_action' } as never);
    await createRun(db, ctx, 'c1');
    const conflict = await errorName(() => db.requeueAgentRunForResume(id, ctx.tenantId, ['a']));
    return { conflict, status: (await db.getAgentRunById(id, ctx.tenantId, PROJECT))?.status };
  });

  scenario('requeue for recovery: handoff vs orphan guards; 20 racers give one winner and one bumped generation', async (db, ctx) => {
    const run = await createRun(db, ctx, 'c1', { queueGeneration: 1 });
    const id = String(run._id);
    await db.claimAgentRun(id, ctx.tenantId, 'w1', at(1), { durable: true });
    const wrongWorker = await db.requeueAgentRunForRecovery(id, ctx.tenantId, { fromWorkerId: 'w2' }, { reason: 'handoff', deadlineAt: at(99) });
    const notStale = await db.requeueAgentRunForRecovery(id, ctx.tenantId, { staleBefore: at(0) }, { reason: 'orphaned', deadlineAt: at(99) });
    const results = await Promise.all(Array.from({ length: 20 }, () => db.requeueAgentRunForRecovery(id, ctx.tenantId, { staleBefore: at(100) }, { reason: 'orphaned', deadlineAt: at(99, 5) })));
    const stored = await db.getAgentRunById(id, ctx.tenantId, PROJECT);
    return { wrongWorker, notStale, winners: results.filter(Boolean).length, generation: stored?.queueGeneration, recoveryCount: stored?.recoveryCount, status: stored?.status, worker: stored?.workerId ?? 'none', deadline: stored?.recoveryDeadlineAt };
  }, { strictNull: true, keepDates: true });

  scenario('callback bookkeeping: not guarded by status, onlyIfEventId protects a newer event, null clears the event id', async (db, ctx) => {
    const run = await createRun(db, ctx, 'c1', { callbackUrl: 'https://x.test/cb' });
    const id = String(run._id);
    await db.claimAgentRun(id, ctx.tenantId, 'w1', at(1));
    await db.finalizeAgentRun(id, ctx.tenantId, { status: 'succeeded' } as never);
    const first = await db.updateAgentRunCallback(id, ctx.tenantId, { callbackStatus: 'pending', callbackAttempts: 1, callbackEventId: 'e1' });
    const stale = await db.updateAgentRunCallback(id, ctx.tenantId, { callbackStatus: 'delivered' as never, callbackAttempts: 2, callbackEventId: 'e0' }, { onlyIfEventId: 'e0' });
    const ok = await db.updateAgentRunCallback(id, ctx.tenantId, { callbackStatus: 'delivered' as never, callbackAttempts: 2, callbackEventId: 'e1' }, { onlyIfEventId: 'e1' });
    const cleared = await db.updateAgentRunCallback(id, ctx.tenantId, { callbackStatus: 'failed' as never, callbackAttempts: 3, callbackEventId: null });
    return { first: first?.callbackAttempts, stale, ok: ok?.callbackStatus, cleared: [cleared?.callbackEventId ?? 'none', cleared?.callbackAttempts], foreign: await db.updateAgentRunCallback(id, 'other', { callbackStatus: 'failed' as never, callbackAttempts: 9 }) };
  }, { strictNull: true });

  scenario('deleteAgentRun frees the conversation slot; the second delete is false', async (db, ctx) => {
    const run = await createRun(db, ctx, 'c1', { mode: 'sync' });
    const blocked = await errorName(() => createRun(db, ctx, 'c1'));
    const first = await db.deleteAgentRun(String(run._id));
    const second = await db.deleteAgentRun(String(run._id));
    const after = await errorName(() => createRun(db, ctx, 'c1'));
    return { blocked, first, second, after };
  });
});

describeDifferential('Agent runs: reconciler queries, listing and counts', (scenario) => {
  scenario('listStaleAgentRuns: running only, heartbeatAt < cutoff strict, every mode, tenant scoped', async (db, ctx) => {
    const mk = async (conv: string, heartbeat: Date | null, extra: Record<string, unknown> = {}) => {
      const run = await createRun(db, ctx, conv, extra);
      await db.claimAgentRun(String(run._id), ctx.tenantId, 'w', at(0));
      if (heartbeat) await db.updateAgentRunHeartbeat(String(run._id), 'w', heartbeat);
      return run;
    };
    await mk('old', at(10));
    await mk('edge', at(20));
    await mk('fresh', at(20, 1));
    await mk('inline', at(5), { mode: 'inline' });
    await createRun(db, ctx, 'queued');
    const done = await mk('done', at(1));
    await db.finalizeAgentRun(String(done._id), ctx.tenantId, { status: 'succeeded' } as never);
    const stale = await db.listStaleAgentRuns(ctx.tenantId, at(20));
    return { stale: stale.map((row) => row.conversationId).sort(), foreign: (await db.listStaleAgentRuns('other', at(20))).length };
  });

  scenario('listQueuedAgentRuns: queued only (not scheduled, not deferred), createdBefore strict, oldest first, limit', async (db, ctx) => {
    await createRun(db, ctx, 'q1', { createdAt: at(1) });
    await createRun(db, ctx, 'q2', { createdAt: at(2) });
    await createRun(db, ctx, 'q3', { createdAt: at(3) });
    await createRun(db, ctx, 's1', { status: 'scheduled', notBefore: at(500), createdAt: at(1) });
    const running = await createRun(db, ctx, 'r1');
    await db.claimAgentRun(String(running._id), ctx.tenantId, 'w', at(1));
    const list = async (options?: Record<string, unknown>) => (await db.listQueuedAgentRuns(ctx.tenantId, options as never)).map((row) => row.conversationId);
    return { all: await list(), limited: await list({ limit: 2 }), before: await list({ createdBefore: new Date(Date.now() + 60_000) }), longAgo: await list({ createdBefore: at(-5) }), zero: await list({ limit: 0 }) };
  }, { knownDiff: undefined });

  scenario('listAgentRunsWithUndeliveredCallbacks: url, pending/failed, attempts < max, terminal or requires_action, untouched since', async (db, ctx) => {
    const mk = async (conv: string, status: string, callbackStatus: string | undefined, attempts: number, withUrl = true) => {
      const run = await createRun(db, ctx, conv, { ...(withUrl ? { callbackUrl: 'https://x.test' } : {}), ...(callbackStatus ? { callbackStatus } : {}), callbackAttempts: attempts });
      if (status !== 'queued') {
        await db.claimAgentRun(String(run._id), ctx.tenantId, 'w', at(1));
        if (status !== 'running') await db.finalizeAgentRun(String(run._id), ctx.tenantId, { status } as never);
      }
    };
    await mk('pending-done', 'succeeded', 'pending', 0);
    await mk('failed-done', 'failed', 'failed', 2);
    await mk('exhausted', 'failed', 'failed', 3);
    await mk('delivered', 'succeeded', 'delivered', 1);
    await mk('paused', 'requires_action', 'pending', 0);
    await mk('still-running', 'running', 'pending', 0);
    await mk('no-url', 'succeeded', 'pending', 0, false);
    await mk('no-status', 'succeeded', undefined, 0);
    const list = async (extra: Record<string, unknown> = {}) => (await db.listAgentRunsWithUndeliveredCallbacks(ctx.tenantId, { updatedBefore: new Date(Date.now() + 60_000), maxAttempts: 3, ...extra } as never)).map((row) => row.conversationId).sort();
    return { all: await list(), max1: await list({ maxAttempts: 1 }), limited: (await list({ limit: 2 })).length, tooRecent: await list({ updatedBefore: at(0) }) };
  });

  scenario('listAgentRuns: filters (status set, mode, excludeModes, class, trigger, channel, metadata, trigger id, agent, owner)', async (db, ctx) => {
    const rows: Array<[string, Record<string, unknown>]> = [
      ['r1', { createdAt: at(1) }], ['r2', { createdAt: at(2), agentKey: 'other', userId: 'u2', metadata: { team: 'ops', env: 'prod' } }], ['r3', { createdAt: at(3), mode: 'inline', runClass: 'deferred' }],
      ['r4', { createdAt: at(4), trigger: 'schedule', triggerId: 'trg-1', channel: 'api' }], ['r5', { createdAt: at(5), metadata: { team: 'ops' }, userId: 'u1' }], ['r6', { createdAt: at(6), projectId: 'proj-2' }],
    ];
    for (const [conv, extra] of rows) await createRun(db, ctx, conv, extra);
    const list = async (extra: Record<string, unknown> = {}) => (await db.listAgentRuns({ tenantId: ctx.tenantId, projectId: PROJECT, ...extra } as never)).map((row) => row.conversationId);
    return {
      all: await list(), status: await list({ status: ['queued'] }), emptyStatus: await list({ status: [] }), mode: await list({ mode: 'inline' }), modes: await list({ mode: ['inline', 'background'] }),
      excludeModes: await list({ excludeModes: ['inline'] }), defaultClass: await list({ runClass: 'default' }), deferred: await list({ runClass: 'deferred' }), trigger: await list({ trigger: 'schedule' }),
      triggerId: await list({ triggerId: 'trg-1' }), channel: await list({ channel: 'api' }), metadata: await list({ metadata: { team: 'ops' } }), metadataTwo: await list({ metadata: { team: 'ops', env: 'prod' } }),
      metadataNone: await list({ metadata: { team: 'nope' } }), agent: await list({ agentKey: 'other' }), owner: await list({ userId: 'u1' }), excludeAgents: await list({ excludeAgentKeys: ['other'] }),
      conversation: await list({ conversationId: 'r3' }), after: await list({ createdAfter: at(3) }), before: await list({ createdBefore: at(3) }), window: await list({ createdAfter: at(2), createdBefore: at(5) }),
    };
  });

  scenario('listAgentRuns: newest first, id-cursor paging covers every row once, ties give a full cover, limit clamps', async (db, ctx) => {
    for (let i = 0; i < 9; i += 1) await createRun(db, ctx, `n${i}`, { createdAt: at(i % 3) });
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 6; page += 1) {
      const rows = await db.listAgentRuns({ tenantId: ctx.tenantId, projectId: PROJECT, limit: 4, ...(cursor ? { cursor } : {}) });
      seen.push(...rows.map((row) => row.conversationId));
      if (rows.length < 4) break;
      cursor = String(rows[rows.length - 1]._id);
    }
    const bad = await errorName(() => db.listAgentRuns({ tenantId: ctx.tenantId, projectId: PROJECT, cursor: 'not-a-run' }));
    const all = await db.listAgentRuns({ tenantId: ctx.tenantId, projectId: PROJECT });
    return {
      cover: [...seen].sort(), distinct: new Set(seen).size, newestFirst: all.every((row, i) => i === 0 || (all[i - 1].createdAt as Date).getTime() >= (row.createdAt as Date).getTime()), bad,
      limit0: (await db.listAgentRuns({ tenantId: ctx.tenantId, projectId: PROJECT, limit: 0 })).length, limit1: (await db.listAgentRuns({ tenantId: ctx.tenantId, projectId: PROJECT, limit: 1 })).length,
    };
  });

  scenario('counts: active (queued + running) by project / mode / class, per-status counts include zeros, all numbers', async (db, ctx) => {
    const a = await createRun(db, ctx, 'a');
    await createRun(db, ctx, 'b', { mode: 'inline', runClass: 'deferred' });
    await createRun(db, ctx, 'c', { projectId: 'proj-2', createdAt: at(50) });
    await createRun(db, ctx, 'd', { status: 'scheduled', notBefore: at(500) });
    await db.claimAgentRun(String(a._id), ctx.tenantId, 'w', at(1));
    const done = await createRun(db, ctx, 'e');
    await db.claimAgentRun(String(done._id), ctx.tenantId, 'w', at(1));
    await db.finalizeAgentRun(String(done._id), ctx.tenantId, { status: 'failed' } as never);
    const byStatus = await db.countAgentRunsByStatus(ctx.tenantId, { statuses: ['queued', 'running', 'failed', 'canceled'] });
    return {
      active: await db.countActiveAgentRuns(ctx.tenantId, PROJECT), activeAll: await db.countActiveAgentRuns(ctx.tenantId), inline: await db.countActiveAgentRuns(ctx.tenantId, PROJECT, { mode: 'inline' }),
      deferred: await db.countActiveAgentRuns(ctx.tenantId, PROJECT, { runClass: 'deferred' }), defaultClass: await db.countActiveAgentRuns(ctx.tenantId, PROJECT, { runClass: 'default' }),
      byStatus, types: Object.values(byStatus).map((v) => typeof v), project: await db.countAgentRunsByStatus(ctx.tenantId, { statuses: ['queued'], projectId: 'proj-2' }),
      after: await db.countAgentRunsByStatus(ctx.tenantId, { statuses: ['queued'], createdAfter: at(40) }), none: await db.countAgentRunsByStatus('other', { statuses: ['queued', 'running'] }), activeType: typeof (await db.countActiveAgentRuns(ctx.tenantId)),
    };
  });

  scenario('scheduled runs: due list by notBefore (inclusive), oldest first; promote is a CAS; promote conflicts on a busy conversation', async (db, ctx) => {
    await createRun(db, ctx, 's1', { status: 'scheduled', notBefore: at(30) });
    await createRun(db, ctx, 's2', { status: 'scheduled', notBefore: at(10) });
    const edge = await createRun(db, ctx, 's3', { status: 'scheduled', notBefore: at(40) });
    await createRun(db, ctx, 's4', { status: 'scheduled', notBefore: at(40, 1) });
    const busy = await createRun(db, ctx, 'busy', { status: 'scheduled', notBefore: at(5) });
    await createRun(db, ctx, 'busy');
    const due = await db.listDueScheduledAgentRuns(ctx.tenantId, at(40), 10);
    const results = await Promise.all(Array.from({ length: 20 }, () => db.promoteScheduledAgentRun(String(edge._id), ctx.tenantId).catch(() => null)));
    const conflict = await errorName(() => db.promoteScheduledAgentRun(String(busy._id), ctx.tenantId));
    return {
      due: due.map((row) => row.conversationId), limited: (await db.listDueScheduledAgentRuns(ctx.tenantId, at(40), 1)).map((row) => row.conversationId), winners: results.filter(Boolean).length,
      promoted: (await db.getAgentRunById(String(edge._id), ctx.tenantId, PROJECT))?.status, conflict, still: (await db.getAgentRunById(String(busy._id), ctx.tenantId, PROJECT))?.status,
    };
  });
});

describeDifferential('Agent run checkpoints', (scenario) => {
  const write = (ctx: ScenarioContext, extra: Record<string, unknown> = {}) => ({
    runId: 'run-1', tenantId: ctx.tenantId, conversationId: 'c1', generation: 1, schema: 1, mode: 'reset' as const, head: 'H0', messageChunks: ['m0'], toolHistoryChunks: [],
    messageCount: 1, toolHistoryCount: 0, sizeBytes: 10, expiresAt: at(1000, 123), ...extra,
  });

  scenario('reset creates, append adds chunks and keeps the head, a second reset replaces', async (db, ctx) => {
    const out: Record<string, unknown> = {};
    out.appendToNothing = await db.writeAgentRunCheckpoint(write(ctx, { mode: 'append', seq: 1 }) as never);
    out.reset = await db.writeAgentRunCheckpoint(write(ctx, { seq: 1 }) as never);
    out.append = await db.writeAgentRunCheckpoint(write(ctx, { mode: 'append', seq: 2, head: undefined, messageChunks: ['m1', 'm2'], toolHistoryChunks: ['t1'], messageCount: 3, toolHistoryCount: 1, sizeBytes: 25 }) as never);
    out.afterAppend = await db.findAgentRunCheckpoint('run-1', ctx.tenantId);
    out.appendHead = await db.writeAgentRunCheckpoint(write(ctx, { mode: 'append', seq: 3, head: 'H3', messageChunks: [], messageCount: 3, sizeBytes: 27 }) as never);
    out.afterHead = (await db.findAgentRunCheckpoint('run-1', ctx.tenantId))?.head;
    out.reset2 = await db.writeAgentRunCheckpoint(write(ctx, { seq: 10, head: 'H9', messageChunks: ['only'], messageCount: 1, sizeBytes: 5 }) as never);
    out.afterReset = await db.findAgentRunCheckpoint('run-1', ctx.tenantId);
    return out;
  }, { keepDates: true, ignoreKeys: GENERATED });

  // `seq` only keys a stored write on MongoDB: a write repeating a (generation, seq) applies as on the other providers.
  scenario('a reset repeating a (generation, seq) the run already wrote replaces the checkpoint', async (db, ctx) => {
    await db.writeAgentRunCheckpoint(write(ctx, { seq: 1 }) as never);
    const again = await db.writeAgentRunCheckpoint(write(ctx, { seq: 1, head: 'H2', messageChunks: ['n0'] }) as never).then((ok) => `returned ${ok}`, (error: Error) => error.name);
    const stored = await db.findAgentRunCheckpoint('run-1', ctx.tenantId);
    return { again, head: stored?.head, messageChunks: stored?.messageChunks };
  });

  scenario('an append repeating a (generation, seq) the run already wrote adds its chunks after the stored ones', async (db, ctx) => {
    await db.writeAgentRunCheckpoint(write(ctx, { seq: 1 }) as never);
    const first = await db.writeAgentRunCheckpoint(write(ctx, { mode: 'append', seq: 2, head: undefined, messageChunks: ['m1'], messageCount: 2 }) as never);
    const again = await db.writeAgentRunCheckpoint(write(ctx, { mode: 'append', seq: 2, head: 'H2', messageChunks: ['m2'], toolHistoryChunks: ['t2'], messageCount: 3, toolHistoryCount: 1 }) as never)
      .then((ok) => `returned ${ok}`, (error: Error) => error.name);
    const next = await db.writeAgentRunCheckpoint(write(ctx, { mode: 'append', seq: 3, head: undefined, messageChunks: ['m3'], messageCount: 4, toolHistoryCount: 1 }) as never);
    const stored = await db.findAgentRunCheckpoint('run-1', ctx.tenantId);
    return { first, again, next, head: stored?.head, messageChunks: stored?.messageChunks, toolHistoryChunks: stored?.toolHistoryChunks, messageCount: stored?.messageCount };
  });

  scenario('a reset repeating a (generation, seq) after appends drops the appended chunks', async (db, ctx) => {
    await db.writeAgentRunCheckpoint(write(ctx, { seq: 1 }) as never);
    await db.writeAgentRunCheckpoint(write(ctx, { mode: 'append', seq: 2, head: undefined, messageChunks: ['m1'], messageCount: 2 }) as never);
    const again = await db.writeAgentRunCheckpoint(write(ctx, { seq: 2, head: 'H9', messageChunks: ['only'] }) as never);
    const stored = await db.findAgentRunCheckpoint('run-1', ctx.tenantId);
    return { again, head: stored?.head, messageChunks: stored?.messageChunks };
  });

  scenario('fencing: an older generation is refused, a newer one replaces; sealed and sizes round-trip as numbers', async (db, ctx) => {
    const out: Record<string, unknown> = {};
    out.g2 = await db.writeAgentRunCheckpoint(write(ctx, { generation: 2 }) as never);
    out.g1 = await db.writeAgentRunCheckpoint(write(ctx, { generation: 1, head: 'OLD' }) as never);
    out.g1append = await db.writeAgentRunCheckpoint(write(ctx, { generation: 1, mode: 'append', messageChunks: ['x'] }) as never);
    out.g3 = await db.writeAgentRunCheckpoint(write(ctx, { generation: 3, head: 'H3', sealed: 'too_large' }) as never);
    const read = await db.findAgentRunCheckpoint('run-1', ctx.tenantId);
    out.read = read;
    out.types = [typeof read?.generation, typeof read?.messageCount, typeof read?.sizeBytes, typeof read?.schema];
    out.foreign = await db.findAgentRunCheckpoint('run-1', 'other');
    return out;
  }, { strictNull: true, keepDates: true, ignoreKeys: GENERATED });

  scenario('large and unicode chunks round-trip byte for byte', async (db, ctx) => {
    const big = 'Şİ😀 '.repeat(200_000);
    await db.writeAgentRunCheckpoint(write(ctx, { messageChunks: [big, 'çğ'], head: 'ünal', sizeBytes: big.length }) as never);
    const read = await db.findAgentRunCheckpoint('run-1', ctx.tenantId);
    return { sameChunk: read?.messageChunks[0] === big, length: read?.messageChunks[0]?.length, second: read?.messageChunks[1], head: read?.head };
  }, { timeout: 60_000 });

  scenario('20 concurrent appends of one execution all land (the chunk set is complete, order ignored)', async (db, ctx) => {
    await db.writeAgentRunCheckpoint(write(ctx) as never);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => db.writeAgentRunCheckpoint(write(ctx, { mode: 'append', seq: i + 2, head: undefined, messageChunks: [`c${i}`], messageCount: i + 2, sizeBytes: 10 + i }) as never)));
    const read = await db.findAgentRunCheckpoint('run-1', ctx.tenantId);
    return { accepted: results.filter(Boolean).length, chunks: [...(read?.messageChunks ?? [])].sort() };
  }, { unordered: true });

  scenario('delete removes it, deleting twice or a foreign tenant is a no-op', async (db, ctx) => {
    await db.writeAgentRunCheckpoint(write(ctx) as never);
    await db.deleteAgentRunCheckpoint('run-1', 'other');
    const stillThere = !!(await db.findAgentRunCheckpoint('run-1', ctx.tenantId));
    await db.deleteAgentRunCheckpoint('run-1', ctx.tenantId);
    await db.deleteAgentRunCheckpoint('run-1', ctx.tenantId);
    return { stillThere, gone: await db.findAgentRunCheckpoint('run-1', ctx.tenantId), missing: await db.findAgentRunCheckpoint('run-zzz', ctx.tenantId) };
  }, { strictNull: true });
});

// ── triggers and webhooks ────────────────────────────────────────────────────────────────────────────────────────

describeDifferential('Agent triggers', (scenario) => {
  scenario('listDueTriggers: enabled, nextFireAt <= now inclusive, most overdue first, limit', async (db, { tenantId }) => {
    const mk = (name: string, extra: Record<string, unknown>) => db.createAgentTrigger(triggerRecord(tenantId, { name, ...extra }) as never);
    await mk('late', { nextFireAt: at(59) });
    await mk('early', { nextFireAt: at(10) });
    await mk('edge', { nextFireAt: at(60) });
    await mk('future', { nextFireAt: at(60, 1) });
    await mk('disabled', { enabled: false, nextFireAt: at(1) });
    await mk('nofire', {});
    await mk('other-project', { projectId: 'proj-2', nextFireAt: at(2) });
    const names = async (limit: number) => (await db.listDueTriggers(at(60), limit)).map((row) => row.name);
    return { all: await names(50), two: await names(2), zero: await names(0) };
  });

  scenario('due triggers with the same nextFireAt are all returned (order of ties ignored)', async (db, { tenantId }) => {
    for (let i = 0; i < 6; i += 1) await db.createAgentTrigger(triggerRecord(tenantId, { name: `t${i}`, nextFireAt: at(5) }) as never);
    return (await db.listDueTriggers(at(60), 50)).map((row) => row.name);
  }, { unordered: true });

  scenario('advanceTriggerNextFire is a CAS: 20 racers, exactly one moves it; null clears it; a stale `from` is refused', async (db, { tenantId }) => {
    const trigger = await db.createAgentTrigger(triggerRecord(tenantId, { nextFireAt: at(10) }) as never);
    const id = String(trigger._id);
    const results = await Promise.all(Array.from({ length: 20 }, () => db.advanceTriggerNextFire(id, at(10), at(20))));
    const afterRace = (await db.getAgentTrigger(id, tenantId, PROJECT))?.nextFireAt;
    const stale = await db.advanceTriggerNextFire(id, at(10), at(30));
    const msOff = await db.advanceTriggerNextFire(id, at(20, 1), at(30));
    const cleared = await db.advanceTriggerNextFire(id, at(20), null);
    return { winners: results.filter(Boolean).length, afterRace, stale, msOff, cleared, final: (await db.getAgentTrigger(id, tenantId, PROJECT))?.nextFireAt ?? 'none', missing: await db.advanceTriggerNextFire('000000000000000000000000', at(1), at(2)) };
  }, { strictNull: true, keepDates: true });

  scenario('setTriggerFireResult: newest fire wins, a late older fire is refused, error text and runId null round-trip', async (db, { tenantId }) => {
    const trigger = await db.createAgentTrigger(triggerRecord(tenantId) as never);
    const id = String(trigger._id);
    const first = await db.setTriggerFireResult(id, { fireAt: at(10), status: 'started', runId: 'run-1' });
    const newer = await db.setTriggerFireResult(id, { fireAt: at(20), status: 'failed', error: 'limit Şİ', runId: null });
    const older = await db.setTriggerFireResult(id, { fireAt: at(15), status: 'started', runId: 'run-x' });
    const same = await db.setTriggerFireResult(id, { fireAt: at(20), status: 'started', runId: 'run-same' });
    const read = await db.getAgentTrigger(id, tenantId, PROJECT);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => db.setTriggerFireResult(id, { fireAt: at(100 + i), status: 'started', runId: `r${i}` })));
    return { first, newer, older, same, lastFireAt: read?.lastFireAt, lastStatus: read?.lastStatus, lastError: read?.lastError ?? 'none', raceWinners: results.filter(Boolean).length > 0, final: (await db.getAgentTrigger(id, tenantId, PROJECT))?.lastRunId };
  }, { strictNull: true, keepDates: true });

  scenario('webhook triggers are found by hook id (exact, case-sensitive); other types and unknown ids find nothing', async (db, { tenantId }) => {
    await db.createAgentTrigger(triggerRecord(tenantId, { name: 'hook', type: 'webhook', schedule: undefined, webhook: { hookId: 'HookAbc', secretSealed: 's', createdAt: at(1, 7) } }) as never);
    await db.createAgentTrigger(triggerRecord(tenantId, { name: 'other' }) as never);
    return { exact: (await db.findAgentTriggerByHookId('HookAbc'))?.name, lower: await db.findAgentTriggerByHookId('hookabc'), unknown: await db.findAgentTriggerByHookId('zzz'), empty: await db.findAgentTriggerByHookId('') };
  }, { strictNull: true });

  scenario('trigger patch: null clears, undefined leaves, an empty object is stored; list is oldest first', async (db, { tenantId }) => {
    const first = await db.createAgentTrigger(triggerRecord(tenantId, { name: 'one', metadata: { a: 'b' }, variables: { region: 'eu' }, nextFireAt: at(5) }) as never);
    await sleep(4);
    await db.createAgentTrigger(triggerRecord(tenantId, { name: 'two' }) as never);
    const id = String(first._id);
    const undef = await db.updateAgentTrigger(id, tenantId, PROJECT, { metadata: undefined, name: 'one-b' });
    const empty = await db.updateAgentTrigger(id, tenantId, PROJECT, { variables: {} } as never);
    const nulls = await db.updateAgentTrigger(id, tenantId, PROJECT, { metadata: null, nextFireAt: null } as never);
    return { undef, empty, nulls, list: (await db.listAgentTriggers({ tenantId, projectId: PROJECT })).map((row) => row.name), foreign: await db.updateAgentTrigger(id, tenantId, 'proj-9', { name: 'x' }) };
  }, { keepDates: true, ignoreKeys: GENERATED });

  scenario('delivery log: newest first with a cursor, ties, retention batches, cascade by trigger', async (db, { tenantId }) => {
    const row = (extra: Record<string, unknown>) => db.recordAgentTriggerDelivery({ tenantId, projectId: PROJECT, triggerId: 't1', receivedAt: at(1), expiresAt: at(100), outcome: 'accepted', httpStatus: 202, event: 'push', deliveryId: 'd', runId: 'r', reason: null, bytes: 10, ...extra } as never);
    const ids: string[] = [];
    for (const [i, extra] of [{ receivedAt: at(1) }, { receivedAt: at(2) }, { receivedAt: at(2) }, { receivedAt: at(3), expiresAt: at(1) }].entries()) {
      ids.push(String((await row({ deliveryId: `d${i}`, ...extra }))._id));
      await sleep(3);
    }
    const page = await db.listAgentTriggerDeliveries({ tenantId, projectId: PROJECT, triggerId: 't1', limit: 2 });
    const rest = await db.listAgentTriggerDeliveries({ tenantId, projectId: PROJECT, triggerId: 't1', limit: 10, before: String(page[1]._id) });
    const cleaned = await db.cleanupAgentTriggerDeliveryRetention({ olderThan: at(50), batchSize: 5 });
    return {
      page: page.map((r) => r.deliveryId), rest: rest.map((r) => r.deliveryId), badCursor: await db.listAgentTriggerDeliveries({ tenantId, projectId: PROJECT, triggerId: 't1', limit: 10, before: 'nope' }),
      cleaned, removed: await db.deleteAgentTriggerDeliveries('t1'), removedType: typeof (await db.deleteAgentTriggerDeliveries('t1')),
    };
  });
});

describeDifferential('Webhook endpoints and deliveries', (scenario) => {
  scenario('claimWebhookDelivery: 20 racers, exactly one winner; the lease hides the row until it runs out', async (db, { tenantId }) => {
    const endpoint = await db.createWebhookEndpoint(webhookEndpoint(tenantId) as never);
    const [delivery] = await db.createWebhookDeliveries([webhookDelivery(tenantId, String(endpoint._id))] as never);
    const id = String(delivery._id);
    const results = await Promise.all(Array.from({ length: 20 }, () => db.claimWebhookDelivery(id, at(2), at(100))));
    const stored = await db.findWebhookDeliveryById(id);
    const again = await db.claimWebhookDelivery(id, at(50), at(200));
    const expired = await db.claimWebhookDelivery(id, at(100), at(300));
    return { winners: results.filter(Boolean).length, nextAttemptAt: stored?.nextAttemptAt, again, expired: expired?.nextAttemptAt, stillPending: stored?.status };
  }, { strictNull: true, keepDates: true });

  scenario('claim: not due, not pending, unknown id; due boundary is inclusive', async (db, { tenantId }) => {
    const endpoint = await db.createWebhookEndpoint(webhookEndpoint(tenantId) as never);
    const endpointId = String(endpoint._id);
    const [future, edge, delivered] = await db.createWebhookDeliveries([
      webhookDelivery(tenantId, endpointId, { eventId: 'f', nextAttemptAt: at(10, 1) }), webhookDelivery(tenantId, endpointId, { eventId: 'e', nextAttemptAt: at(10) }),
      webhookDelivery(tenantId, endpointId, { eventId: 'd', status: 'delivered', nextAttemptAt: at(1) }),
    ] as never);
    return {
      future: await db.claimWebhookDelivery(String(future._id), at(10), at(99)), edge: !!(await db.claimWebhookDelivery(String(edge._id), at(10), at(99))),
      delivered: await db.claimWebhookDelivery(String(delivered._id), at(10), at(99)), unknown: await db.claimWebhookDelivery('whd_missing', at(10), at(99)),
    };
  }, { strictNull: true });

  scenario('listDueWebhookDeliveries: pending and due only, oldest due first, tenant scoped, limited', async (db, { tenantId }) => {
    const endpoint = await db.createWebhookEndpoint(webhookEndpoint(tenantId) as never);
    const endpointId = String(endpoint._id);
    await db.createWebhookDeliveries([
      webhookDelivery(tenantId, endpointId, { eventId: 'c', nextAttemptAt: at(30) }), webhookDelivery(tenantId, endpointId, { eventId: 'a', nextAttemptAt: at(10) }),
      webhookDelivery(tenantId, endpointId, { eventId: 'b', nextAttemptAt: at(20) }), webhookDelivery(tenantId, endpointId, { eventId: 'edge', nextAttemptAt: at(40) }),
      webhookDelivery(tenantId, endpointId, { eventId: 'future', nextAttemptAt: at(40, 1) }), webhookDelivery(tenantId, endpointId, { eventId: 'done', status: 'delivered', nextAttemptAt: at(1) }),
      webhookDelivery(tenantId, endpointId, { eventId: 'nodate', nextAttemptAt: null }),
    ] as never);
    const ids = async (limit?: number) => (await db.listDueWebhookDeliveries(tenantId, at(40), limit)).map((row) => row.eventId);
    return { all: await ids(), limited: await ids(2), foreign: (await db.listDueWebhookDeliveries('other', at(40))).length };
  });

  scenario('deliveries: newest first, status filter, paging; payload nested JSON and nulls round-trip', async (db, { tenantId }) => {
    const endpoint = await db.createWebhookEndpoint(webhookEndpoint(tenantId) as never);
    const endpointId = String(endpoint._id);
    for (const [i, status] of (['pending', 'failed', 'delivered', 'failed'] as const).entries()) {
      await db.createWebhookDeliveries([webhookDelivery(tenantId, endpointId, { eventId: `e${i}`, status, createdAt: at(i), payload: { id: `e${i}`, data: { list: [1, { a: null }], s: 'Şİ😀', zero: 0 } }, lastStatusCode: status === 'failed' ? 500 : null })] as never);
      await sleep(3);
    }
    const ids = async (options?: Record<string, unknown>) => (await db.listWebhookDeliveries(endpointId, options as never)).map((row) => row.eventId);
    const [first] = await db.listWebhookDeliveries(endpointId, { limit: 1 });
    return { all: await ids(), failed: await ids({ status: 'failed' }), page: await ids({ limit: 2, skip: 1 }), zero: await ids({ limit: 0 }), first, other: await ids().then(() => db.listWebhookDeliveries('whk_other')) };
  }, { ignoreKeys: [...GENERATED, '_id', 'endpointId'] });

  scenario('endpoints: project scopes (null = tenant-wide), status filter, oldest first, update null / undefined, delete removes deliveries', async (db, { tenantId }) => {
    const rows: Array<Record<string, unknown>> = [{ description: 'tenant-wide', projectId: null }, { description: 'p1' }, { description: 'p2', projectId: 'proj-2', status: 'disabled' }];
    const ids: string[] = [];
    for (const row of rows) {
      ids.push(String((await db.createWebhookEndpoint(webhookEndpoint(tenantId, row) as never))._id));
      await sleep(4);
    }
    const names = async (filter?: Record<string, unknown>) => (await db.listWebhookEndpoints(tenantId, filter as never)).map((row) => row.description);
    await db.createWebhookDeliveries([webhookDelivery(tenantId, ids[1])] as never);
    const updated = await db.updateWebhookEndpoint(ids[1], { url: 'https://new.example.com' } as never);
    const cleared = await db.updateWebhookEndpoint(ids[1], { description: null } as never);
    const del = await db.deleteWebhookEndpoint(ids[1]);
    return {
      all: await names(), p1: await names({ projectScopes: [PROJECT] }), wide: await names({ projectScopes: [null] }), both: await names({ projectScopes: [null, PROJECT] }), none: await names({ projectScopes: [] }),
      disabled: await names({ status: 'disabled' }), updated: updated?.description, url: updated?.url, cleared: cleared?.description ?? 'none', del, delAgain: await db.deleteWebhookEndpoint(ids[1]),
      deliveries: (await db.listWebhookDeliveries(ids[1])).length, foreign: (await db.listWebhookEndpoints('other')).length,
    };
  }, { strictNull: true });

  scenario('a patch with `description: undefined` keeps the description (SQLite) or wipes it (MongoDB $set)', async (db, { tenantId }) => {
    const id = String((await db.createWebhookEndpoint(webhookEndpoint(tenantId, { description: 'keep' }) as never))._id);
    return (await db.updateWebhookEndpoint(id, { description: undefined, url: 'https://new.example.com' } as never))?.description ?? 'wiped';
  }, { knownDiff: { postgres: 'accepted (hub C1): an undefined field in a patch leaves the stored value on PostgreSQL, as on SQLite; MongoDB $set stores null. Callers that mean to clear pass null', sqlite: 'SQLite skips undefined keys of a patch; MongoDB $set stores null' } });

  scenario('failPendingWebhookDeliveries marks only pending ones of that endpoint and counts them; retention keeps pending', async (db, { tenantId }) => {
    const a = String((await db.createWebhookEndpoint(webhookEndpoint(tenantId) as never))._id);
    const b = String((await db.createWebhookEndpoint(webhookEndpoint(tenantId) as never))._id);
    await db.createWebhookDeliveries([
      webhookDelivery(tenantId, a, { eventId: '1' }), webhookDelivery(tenantId, a, { eventId: '2' }), webhookDelivery(tenantId, a, { eventId: '3', status: 'delivered' }),
      webhookDelivery(tenantId, b, { eventId: '4' }), webhookDelivery(tenantId, b, { eventId: '5', status: 'failed', createdAt: at(1) }), webhookDelivery(tenantId, b, { eventId: '6', createdAt: at(1) }),
    ] as never);
    const failed = await db.failPendingWebhookDeliveries(a, 'endpoint disabled');
    const failedAgain = await db.failPendingWebhookDeliveries(a, 'again');
    const cleaned = await db.cleanupWebhookDeliveryRetention({ olderThan: at(500), batchSize: 2 });
    const cleanedMore = await db.cleanupWebhookDeliveryRetention({ olderThan: at(500) });
    return {
      failed, failedType: typeof failed, failedAgain, cleaned, cleanedMore, left: [...(await db.listWebhookDeliveries(a)), ...(await db.listWebhookDeliveries(b))].map((row) => `${row.eventId}:${row.status}`).sort(),
      reason: (await db.listWebhookDeliveries(a)).map((row) => row.lastError ?? 'none').sort(),
    };
  }, { strictNull: true });
});

// ── Invariants that are not comparisons ──────────────────────────────────────────────────────────────────────────

describeForEachProvider('Agents / runs invariants (each provider on its own)', (getDb) => {
  async function context(): Promise<ScenarioContext> {
    const db = getDb();
    const slug = `agr-inv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'Inv', slug, dbName, licenseType: 'FREE', ownerId: 'o' });
    await db.switchToTenant(dbName);
    return { tenantId: String(tenant._id), tenantDbName: dbName, tenantSlug: slug, kind: 'sqlite' };
  }

  it('listAgentConversationPage covers every conversation exactly once when createdAt ties (keyset paging)', async () => {
    // MongoDB tie-breaks on _id; the order of ties is not part of the contract, the full cover is.
    const db = getDb();
    const ctx = await context();
    await Promise.all(Array.from({ length: 10 }, (_, i) => createConversationWithMessages(db, conversationRecord(ctx.tenantId, { title: `t${i}` }) as never)));
    const seen: string[] = [];
    let after: { createdAt: Date; id: string } | undefined;
    for (let page = 0; page < 6; page += 1) {
      const rows = await db.listAgentConversationPage({ projectId: PROJECT, limit: 3, ...(after ? { after } : {}) });
      seen.push(...rows.map((row) => row.title as string));
      if (rows.length < 3) break;
      after = { createdAt: rows[rows.length - 1].createdAt as Date, id: String(rows[rows.length - 1]._id) };
    }
    expect([...seen].sort()).toEqual(Array.from({ length: 10 }, (_, i) => `t${i}`).sort());
  });

  it('a conflicting run insert throws the neutral error classes, never a driver error', async () => {
    const db = getDb();
    const ctx = await context();
    await createRun(db, ctx, 'c1', { idempotencyKey: 'k' });
    await expect(createRun(db, ctx, 'c1')).rejects.toMatchObject({ name: 'AgentRunConflictError', conversationId: 'c1' });
    await expect(createRun(db, ctx, 'c2', { idempotencyKey: 'k' })).rejects.toMatchObject({ name: 'AgentRunIdempotencyKeyTakenError', idempotencyKey: 'k' });
  });

  it('counts are JS numbers, never strings or bigints', async () => {
    const db = getDb();
    const ctx = await context();
    await createRun(db, ctx, 'c1');
    await db.createAgent(agentRecord(ctx.tenantId, 'a') as never);
    const byStatus = await db.countAgentRunsByStatus(ctx.tenantId, { statuses: ['queued', 'running'] });
    const types = [typeof await db.countActiveAgentRuns(ctx.tenantId), typeof await db.countAgents(PROJECT), typeof await db.getAgentSessionMaxSeq('x'), ...Object.values(byStatus).map((v) => typeof v)];
    expect(new Set(types)).toEqual(new Set(['number']));
  });
});
