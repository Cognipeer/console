/**
 * Differential suite of the tracing reads behind the Tracing screens: the thread list (Tracing › Threads), the
 * sessions list's agent search (Tracing › Sessions) and the dashboard's model and tool lists (Tracing › Overview).
 * MongoDB is the reference (see differential.helper.ts): it lists threads from the rollup it keeps up to date on every
 * session write; SQLite and Postgres derive the same list from the sessions on read (provider/tracingThreads.ts).
 *
 * Sessions are written with the Date clock fixed at their start (`at`), so createdAt and startedAt agree.
 */

import { afterEach, expect, vi } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import { describeDifferential } from './differential.helper';

afterEach(() => {
  vi.useRealTimers();
});

/** Runs `fn` with the Date clock fixed at `iso`. */
async function at<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

const session = (
  db: DatabaseProvider,
  tenantId: string,
  id: string,
  startedAt: string,
  over: Record<string, unknown> = {},
) => at(startedAt, () => db.createAgentTracingSession({
  sessionId: id, tenantId, projectId: 'p1', source: 'custom', agentName: 'support', agentModel: 'gpt-a', status: 'success',
  startedAt: new Date(startedAt), endedAt: new Date(Date.parse(startedAt) + 5000),
  durationMs: 5000, totalEvents: 4, totalInputTokens: 100, totalOutputTokens: 20, modelsUsed: ['gpt-a'], toolsUsed: [], ...over,
} as never));

/**
 * Threads in three projects:
 * - thread-alpha (p1): support then billing; the newest session failed; models gpt-a, gpt-b;
 * - thread-beta (p1): one support session, tagged with a flow;
 * - thread-gamma (p1): the newest session has no status, the earlier one succeeded;
 * - thread-delta (p2): another project;
 * plus a session without a thread.
 */
async function seedThreads(db: DatabaseProvider, tenantId: string): Promise<void> {
  await session(db, tenantId, 'a1', '2026-03-10T10:00:00.000Z', { threadId: 'thread-alpha', modelsUsed: ['gpt-a'] });
  await session(db, tenantId, 'a2', '2026-03-10T12:00:00.000Z', {
    threadId: 'thread-alpha', agentName: 'billing', status: 'error', modelsUsed: ['gpt-b', 'gpt-a'],
    totalInputTokens: 7, totalOutputTokens: 3, totalEvents: 2, durationMs: 1000,
  });
  await session(db, tenantId, 'b1', '2026-03-11T09:00:00.000Z', {
    threadId: 'thread-beta', modelsUsed: [], metadata: { flowId: 'flow-1' },
  });
  await session(db, tenantId, 'g1', '2026-03-09T08:00:00.000Z', { threadId: 'thread-gamma', agentName: 'Research Bot' });
  await session(db, tenantId, 'g2', '2026-03-09T09:00:00.000Z', {
    threadId: 'thread-gamma', agentName: 'Research Bot', status: undefined, endedAt: undefined,
  });
  await session(db, tenantId, 'd1', '2026-03-12T07:00:00.000Z', { threadId: 'thread-delta', projectId: 'p2', agentName: 'other' });
  await session(db, tenantId, 'n1', '2026-03-12T08:00:00.000Z');
}

/** The listed threads with their set-valued fields sorted (MongoDB's $addToSet keeps no order). */
async function threads(db: DatabaseProvider, filters: Record<string, unknown>, projectId?: string) {
  const out = await db.listAgentTracingThreads(filters, projectId);
  const sort = (value: unknown) => (Array.isArray(value) ? [...value].sort() : value);
  return {
    total: out.total,
    threads: out.threads.map((thread) => ({
      ...thread,
      agents: sort(thread.agents),
      statuses: sort(thread.statuses),
      modelsUsed: sort(thread.modelsUsed),
    })),
  };
}

describeDifferential('Tracing reads: thread list', (scenario) => {
  scenario('one entry per thread with its counters, newest first', async (db, { tenantId }) => {
    await seedThreads(db, tenantId);
    return {
      p1: await threads(db, {}, 'p1'),
      p2: await threads(db, {}, 'p2'),
    };
  }, { keepDates: true });

  scenario('filters: a part of the agent or thread name in any case, the latest status, the thread start', async (db, { tenantId }) => {
    await seedThreads(db, tenantId);
    const ids = async (filters: Record<string, unknown>) => {
      const out = await db.listAgentTracingThreads(filters, 'p1');
      return { total: out.total, ids: out.threads.map((thread) => thread.threadId) };
    };
    return {
      agentPart: await ids({ agentName: 'BILL' }),
      agentAnyCase: await ids({ agentName: 'research' }),
      agentNone: await ids({ agentName: 'nobody' }),
      agentWildcardIsLiteral: await ids({ agentName: '%' }),
      threadPart: await ids({ threadId: 'ALP' }),
      latestError: await ids({ status: 'error' }),
      latestSuccess: await ids({ status: 'success' }),
      // thread-alpha started at 10:00: a window from 11:00 leaves it out, although its second session is inside.
      fromThreadStart: await ids({ from: '2026-03-10T11:00:00.000Z' }),
      toThreadStart: await ids({ to: '2026-03-10T10:00:00.000Z' }),
      flowTag: await ids({ metadataKey: 'flowId', metadataValue: 'flow-1' }),
    };
  });

  scenario('paging: limit and skip as the routes pass them, the total of every match', async (db, { tenantId }) => {
    await seedThreads(db, tenantId);
    const page = async (limit: string, skip: string) => {
      const out = await db.listAgentTracingThreads({ limit, skip }, 'p1');
      return { total: out.total, ids: out.threads.map((thread) => thread.threadId) };
    };
    return {
      first: await page('2', '0'),
      second: await page('2', '2'),
      pastTheEnd: await page('2', '10'),
    };
  });

  scenario('a thread with a flow-tagged session keeps the counters of all its sessions', async (db, { tenantId }) => {
    await seedThreads(db, tenantId);
    await session(db, tenantId, 'b2', '2026-03-11T10:00:00.000Z', { threadId: 'thread-beta', totalInputTokens: 50 });
    return threads(db, { metadataKey: 'flowId', metadataValue: 'flow-1' }, 'p1');
  }, { keepDates: true });
});

describeDifferential('Tracing reads: sessions list agent search', (scenario) => {
  scenario('a part of the agent name matches, in any case; % and _ are literal', async (db, { tenantId }) => {
    await session(db, tenantId, 's1', '2026-03-10T10:00:00.000Z', { agentName: 'Support Desk' });
    await session(db, tenantId, 's2', '2026-03-10T11:00:00.000Z', { agentName: 'billing_bot' });
    await session(db, tenantId, 's3', '2026-03-10T12:00:00.000Z', { agentName: 'billingXbot' });
    const ids = async (filters: Record<string, unknown>) => {
      const out = await db.listAgentTracingSessions(filters, 'p1');
      return { total: out.total, ids: out.sessions.map((s) => s.sessionId) };
    };
    return {
      part: await ids({ agentName: 'desk' }),
      anyCase: await ids({ agentName: 'SUPPORT' }),
      underscoreIsLiteral: await ids({ agentName: 'g_b' }),
      percentIsLiteral: await ids({ agentName: '%' }),
      trimmed: await ids({ agentName: '  billing ' }),
      exactStillExact: await ids({ agentNameExact: 'support desk' }),
    };
  });
});

/**
 * Stores a session's modelsUsed / toolsUsed exactly as given, past the writers (the SQL writers drop '', null and
 * numbers before storing). This is the shape of rows copied from MongoDB or written by older versions.
 */
async function storeRawLists(
  db: DatabaseProvider,
  kind: string,
  sessionId: string,
  lists: { modelsUsed: unknown[]; toolsUsed: unknown[] },
): Promise<void> {
  if (kind === 'mongodb') {
    const tenantDb = (db as unknown as { getTenantDb(): import('mongodb').Db }).getTenantDb();
    const out = await tenantDb.collection('agent_tracing_sessions').updateOne({ sessionId }, { $set: lists });
    expect(out.modifiedCount).toBe(1);
    return;
  }
  const sql = (db as unknown as {
    getTenantDb(): { prepare(text: string): { run(params: Record<string, unknown>): { changes: number } | Promise<{ changes: number }> } };
  }).getTenantDb();
  const out = await sql
    .prepare('UPDATE agent_tracing_sessions SET modelsUsed = @models, toolsUsed = @tools WHERE sessionId = @sessionId')
    .run({ models: JSON.stringify(lists.modelsUsed), tools: JSON.stringify(lists.toolsUsed), sessionId });
  expect(out.changes).toBe(1);
}

describeDifferential('Tracing reads: dashboard model and tool lists', (scenario) => {
  scenario('only non-empty text elements of stored modelsUsed / toolsUsed are counted', async (db, { tenantId, kind }) => {
    await session(db, tenantId, 's1', '2026-03-10T10:00:00.000Z');
    await session(db, tenantId, 's2', '2026-03-10T11:00:00.000Z', { status: 'error' });
    await storeRawLists(db, kind, 's1', { modelsUsed: ['gpt-a', '', null, 5], toolsUsed: ['search', '', null, 7] });
    await storeRawLists(db, kind, 's2', { modelsUsed: ['gpt-a', null, ''], toolsUsed: ['search', 'calc', '', 0] });
    const dash = await db.aggregateAgentTracingDashboard({ from: '2026-03-10T00:00:00.000Z', to: '2026-03-10T23:59:59.999Z' });
    const byName = <T extends Record<string, unknown>>(rows: T[], key: keyof T) =>
      [...rows].sort((x, y) => String(x[key]).localeCompare(String(y[key])));
    const models = byName(dash.analytics.models, 'model');
    const tools = byName(dash.analytics.tools.items, 'toolName');
    // Asserted on every provider, MongoDB included, so the stored malformed elements cannot pass unnoticed.
    expect(models.map((row) => row.model)).toEqual(['gpt-a']);
    expect(tools.map((row) => row.toolName)).toEqual(['calc', 'search']);
    return { models, tools, toolTotals: dash.analytics.tools.totals };
  });
});
