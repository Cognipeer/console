/**
 * Differential suite of the agent page's Overview (Activity chart, tiles, tools, models, statuses, insights) at the
 * scale of a busy hosted agent: ~650 sessions of one agent over 30 days next to other agents, read through the real
 * service (AgentTracingService.getAgentOverview, which pages listAgentTracingSessions and groups in JS) on every
 * provider. MongoDB is the reference (see differential.helper.ts).
 */

import { afterEach, vi } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import { describeDifferential } from './differential.helper';

let currentDb: DatabaseProvider | null = null;

vi.mock('@/lib/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/database')>()),
  getTenantDatabase: vi.fn(async () => currentDb),
  runWithTenantScope: async (_tenant: string, fn: (db: unknown) => unknown) => fn(currentDb),
}));

import { AgentTracingService } from '@/lib/services/agentTracing';

afterEach(() => {
  vi.useRealTimers();
});

const AGENT = 'Github Pull Request Master';
const DAY_MS = 86_400_000;
const START = Date.parse('2026-10-16T00:00:00.000Z');

/** A deterministic spread: `n` sessions of `agentName` over 30 days, a few per hour of the day. */
async function seedAgent(db: DatabaseProvider, tenantId: string, agentName: string, n: number, over: Record<string, unknown> = {}) {
  for (let i = 0; i < n; i += 1) {
    const startedAt = new Date(START + Math.floor((i * 30 * DAY_MS) / n) + (i % 7) * 60_000);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(startedAt);
    try {
      await db.createAgentTracingSession({
        sessionId: `${String(over.projectId ?? 'p1')}-${agentName.replace(/\W+/g, '-').toLowerCase()}-${i}`,
        tenantId,
        projectId: 'p1',
        source: 'custom',
        threadId: `thread-${agentName.length}-${Math.floor(i / 3)}`,
        agentName,
        agentVersion: String(1 + (i % 3)),
        agentModel: i % 4 === 0 ? 'claude-b' : 'gpt-a',
        status: i % 11 === 0 ? 'error' : 'success',
        startedAt,
        endedAt: new Date(startedAt.getTime() + 30_000 + (i % 5) * 1000),
        durationMs: 30_000 + (i % 5) * 1000,
        totalEvents: 6 + (i % 4),
        totalInputTokens: 1000 + i,
        totalOutputTokens: 200 + (i % 9),
        totalCachedInputTokens: i % 2 === 0 ? 500 : 0,
        modelsUsed: i % 4 === 0 ? ['claude-b', 'gpt-a'] : ['gpt-a'],
        toolsUsed: i % 3 === 0 ? ['github.get_diff', 'github.comment'] : ['github.get_diff'],
        errors: [],
        metadata: { agentKey: 'pr-master' },
        ...over,
      } as never);
    } finally {
      vi.useRealTimers();
    }
  }
}

describeDifferential('Agent overview at scale', (scenario) => {
  scenario('650 sessions of one agent over 30 days: the overview of the last 30 days and of the last 7', async (db, { tenantId, tenantDbName }) => {
    currentDb = db;
    await seedAgent(db, tenantId, AGENT, 650);
    await seedAgent(db, tenantId, 'Pulse Main Agent', 120);
    await seedAgent(db, tenantId, `${AGENT} (old)`, 15);
    await seedAgent(db, tenantId, AGENT, 20, { projectId: 'p2' });
    const to = new Date(START + 30 * DAY_MS).toISOString();
    const overview = async (days: number) => AgentTracingService.getAgentOverview(tenantDbName, 'p1', AGENT, {
      from: new Date(START + (30 - days) * DAY_MS).toISOString(),
      to,
    });
    const last30 = await overview(30);
    const last7 = await overview(7);
    const shape = (o: Awaited<ReturnType<typeof overview>>) => ({
      sessionsCount: o.agent.sessionsCount,
      latestStatus: o.agent.latestStatus,
      latestVersion: o.agent.latestVersion,
      versions: [...(o.agent.versions as string[])].sort(),
      totals: o.analytics.totals,
      daily: o.analytics.daily,
      statuses: o.analytics.statuses,
      models: o.analytics.models,
      tools: o.analytics.tools,
      recent: o.recentSessions.map((s) => s.sessionId),
    });
    return { last30: shape(last30), last7: shape(last7) };
  }, { timeout: 240_000 });
});
