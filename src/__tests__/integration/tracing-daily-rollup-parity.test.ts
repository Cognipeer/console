/**
 * Agent tracing reports past the trace retention, on every database.
 *
 * Sessions are written on chosen days (the Date clock is fixed while they are
 * created, so their `createdAt` is that instant), the days are compacted into
 * agent_tracing_daily, and the same range is read three ways by moving `now`:
 * with nothing compacted (raw sessions only), with the history line inside the
 * range (raw from the line on, the rollup before it) and after it (rollup
 * only). Every figure the rollup carries must come out equal: the dashboard's
 * totals, statuses, models, tools, agents and daily series, the agent and
 * model overviews, and the agent directory. They must stay equal once the
 * sessions before the line are deleted, and a range that starts at the line
 * reads the raw sessions only.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';

const hoisted = vi.hoisted(() => ({ getDatabase: vi.fn() }));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    runWithTenantScope: async (_tenantDbName: string, fn: (db: DatabaseProvider) => unknown) => fn(await hoisted.getDatabase()),
  };
});

import { describeForEachProvider } from './db-parity.helper';
import { classActs, planWorkForTenant, runWork } from '@/lib/retention/engine';
import { emptyPolicy } from '@/lib/retention/policy';
import { AgentTracingService } from '@/lib/services/agentTracing';
import { compactTracingDaily, compactTracingDay } from '@/lib/services/tracing/tracingDailyRollup';

const rand = () => Math.random().toString(36).slice(2, 8);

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

/** The range read: five whole UTC days in May 2026. */
const FROM = '2026-05-10T00:00:00.000Z';
const TO = '2026-05-14T23:59:59.999Z';
/** Nothing compacted yet: every read is raw. */
const NOW_RAW = '2026-05-15T06:00:00.000Z';
/** Compaction clock: every day from 05-10 to 06-09 is settled. */
const NOW_COMPACT = '2026-06-11T12:00:00.000Z';
/** 30-day trace retention: cutoff 05-12 12:00, history line 05-13 (05-10..05-12 from the rollup). */
const NOW_MIXED = '2026-06-11T12:00:00.000Z';
/** Cutoff 05-21: line 05-22, the whole range from the rollup. */
const NOW_ROLLUP = '2026-06-20T12:00:00.000Z';
const MIXED_LINE = '2026-05-13T00:00:00.000Z';

interface Seed {
  created: string;
  started?: string | null;
  agent?: string;
  version?: string;
  models?: string[];
  tools?: string[];
  status?: string;
  events?: number;
  input?: number;
  output?: number;
  cached?: number;
  duration?: number;
  flowOwned?: true;
  otherProject?: true;
}

/**
 * The sessions: several agents, versions, models and tools; every status kind,
 * a session without a status, an agent name or a duration; a session created
 * after midnight that started before it; one created exactly on the mixed
 * line; a backdated start outside the range; a hidden agent a flow owns; and
 * another project's session.
 */
const SEEDS: Seed[] = [
  { created: '2026-05-10T08:00:00.000Z', agent: 'A', version: 'v1', models: ['m1'], tools: ['t1'], status: 'completed', events: 5, input: 100, output: 20, cached: 10, duration: 1000 },
  { created: '2026-05-10T09:00:00.000Z', agent: 'A', version: 'v2', models: ['m1', 'm2'], tools: ['t1', 't2'], status: 'error', events: 3, input: 50, output: 5, duration: 250 },
  { created: '2026-05-11T10:00:00.000Z', agent: 'B', models: ['m2'], status: 'completed', events: 2, input: 7, output: 3 },
  { created: '2026-05-11T12:00:00.000Z', started: '2026-05-01T12:00:00.000Z', agent: 'A', version: 'v1', models: ['m1'], status: 'completed', events: 1, input: 1, output: 1, duration: 10 },
  { created: '2026-05-11T23:00:00.000Z', agent: 'A', version: 'v2', models: ['m1'], tools: ['t2'], status: 'success', events: 4, input: 30, output: 30, duration: 5000 },
  { created: '2026-05-12T00:00:30.000Z', started: '2026-05-11T23:59:50.000Z', agent: 'B', version: 'b1', models: ['m1'], status: 'completed', events: 6, input: 60, output: 6, duration: 40000 },
  { created: '2026-05-12T08:00:00.000Z', agent: 'A', version: 'v2', models: ['m1'], status: 'completed', events: 1, input: 1000, output: 1000, duration: 1, otherProject: true },
  { created: '2026-05-12T12:00:00.000Z', agent: 'Hidden', models: ['m2'], status: 'completed', events: 2, input: 20, output: 2, duration: 300, flowOwned: true },
  { created: MIXED_LINE, agent: 'A', version: 'v3', models: ['m1'], tools: ['t2'], status: 'error', events: 7, input: 70, output: 7, duration: 0 },
  // No agent name and no status. (It has a start: MongoDB filters a range by `startedAt` alone, SQLite and
  // PostgreSQL by `startedAt` else `createdAt`, so a session without one is in the range on two of them only.)
  { created: '2026-05-13T15:00:00.000Z', events: 1, input: 3, output: 1, duration: 90 },
  { created: '2026-05-14T09:00:00.000Z', agent: 'B', version: 'b1', models: ['m2'], tools: ['t1'], status: 'completed', events: 2, input: 11, output: 4, cached: 2, duration: 700 },
];

/** Created the day before the mixed line, started just after it (a producer clock ahead). */
const STARTED_AHEAD: Seed = {
  created: '2026-05-12T08:00:00.000Z', started: '2026-05-13T00:00:10.000Z', agent: 'B', version: 'b2', models: ['m2'],
  tools: ['t1'], status: 'completed', events: 3, input: 9, output: 9, duration: 120,
};

describeForEachProvider('Agent tracing reports past retention: the daily rollup reads like the sessions', (getDb) => {
  let tenantId: string;
  let tenantDbName: string;
  let projectId: string;
  let otherProjectId: string;

  beforeEach(async () => {
    const db = getDb();
    hoisted.getDatabase.mockImplementation(async () => db);
    const slug = `tracing-daily-${Date.now()}-${rand()}`;
    tenantDbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'Tracing Daily', slug, dbName: tenantDbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    projectId = `proj-${rand()}`;
    otherProjectId = `proj-other-${rand()}`;
    await db.switchToTenant(tenantDbName);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function seed(seeds: Seed[] = SEEDS): Promise<void> {
    const db = getDb();
    for (const [n, s] of seeds.entries()) {
      await at(s.created, () => db.createAgentTracingSession({
        sessionId: `s${n}-${rand()}`,
        tenantId,
        projectId: s.otherProject ? otherProjectId : projectId,
        ...(s.agent ? { agentName: s.agent } : {}),
        ...(s.version ? { agentVersion: s.version } : {}),
        ...(s.status ? { status: s.status } : {}),
        ...(s.started === null ? {} : { startedAt: new Date(s.started ?? s.created) }),
        ...(s.duration !== undefined ? { durationMs: s.duration } : {}),
        ...(s.flowOwned ? { metadata: { flowOwned: 'true', flowId: 'flow-1' } } : {}),
        errors: [],
        modelsUsed: s.models ?? [],
        toolsUsed: s.tools ?? [],
        eventCounts: {},
        totalEvents: s.events ?? 0,
        totalInputTokens: s.input ?? 0,
        totalOutputTokens: s.output ?? 0,
        totalCachedInputTokens: s.cached ?? 0,
      } as never));
    }
  }

  async function compact(now = NOW_COMPACT) {
    return at(now, () => compactTracingDaily(getDb(), { tenantId, now: new Date(now), maxDays: 60 }));
  }

  const range = { from: FROM, to: TO };
  const dashboard = (now: string, filters: { from?: string; to?: string } = range) =>
    at(now, () => AgentTracingService.getDashboardOverview(tenantDbName, projectId, filters));
  const agentOverview = (now: string, agent: string, filters: { from?: string; to?: string } = range) =>
    at(now, () => AgentTracingService.getAgentOverview(tenantDbName, projectId, agent, filters));
  const modelOverview = (now: string, model: string, filters: { from?: string; to?: string } = range) =>
    at(now, () => AgentTracingService.getModelOverview(tenantDbName, projectId, model, filters));
  const directory = (now: string, filters: { from?: string; to?: string } = range) =>
    at(now, () => AgentTracingService.listRecentAgents(tenantDbName, projectId, filters));

  const iso = (value: unknown) => (value ? new Date(value as string).toISOString() : null);
  const by = <T>(key: keyof T) => (rows: T[]) => [...rows].sort((a, b) => String(a[key]).localeCompare(String(b[key])));
  const dailyFigures = (rows: Array<{ date: string; sessionsCount: number; totalEvents: number; totalTokens: number; averageDurationMs: number }>) =>
    rows.map(({ date, sessionsCount, totalEvents, totalTokens, averageDurationMs }) => ({ date, sessionsCount, totalEvents, totalTokens, averageDurationMs }));

  /** Every dashboard figure the rollup carries (recent sessions are raw only). */
  const dashboardFigures = (d: Awaited<ReturnType<typeof dashboard>>) => ({
    totals: d.analytics.totals,
    statuses: by<{ status: string; count: number }>('status')(d.analytics.statuses),
    models: by<{ model: string; sessionsCount: number }>('model')(d.analytics.models),
    tools: { totals: d.analytics.tools.totals, items: by<{ toolName: string }>('toolName')(d.analytics.tools.items) },
    agents: d.analytics.agents
      .map((a) => ({
        name: a.name, sessionsCount: a.sessionsCount, totalEvents: a.totalEvents, totalInputTokens: a.totalInputTokens,
        totalOutputTokens: a.totalOutputTokens, totalCachedInputTokens: a.totalCachedInputTokens, totalTokens: a.totalTokens,
        averageDurationMs: a.averageDurationMs, latestSessionAt: iso(a.latestSessionAt),
      }))
      .sort((x, y) => x.name.localeCompare(y.name)),
    recentAgents: d.recentAgents.map((a) => a.name),
    recentAgentsTotal: d.recentAgentsTotal,
    daily: dailyFigures(d.analytics.daily),
  });

  const agentFigures = (o: Awaited<ReturnType<typeof agentOverview>>) => ({
    agent: { ...o.agent, latestSessionAt: iso(o.agent.latestSessionAt), versions: [...o.agent.versions].sort() },
    totals: o.analytics.totals,
    statuses: by<{ status: string }>('status')(o.analytics.statuses),
    versions: by<{ version: string | null }>('version')(o.analytics.versions),
    models: by<{ model: string }>('model')(o.analytics.models),
    tools: { totals: o.analytics.tools.totals, items: by<{ toolName: string }>('toolName')(o.analytics.tools.items) },
    daily: dailyFigures(o.analytics.daily),
  });

  const modelFigures = (o: Awaited<ReturnType<typeof modelOverview>>) => ({
    model: { ...o.model, latestSessionAt: iso(o.model.latestSessionAt) },
    totals: o.analytics.totals,
    statuses: by<{ status: string }>('status')(o.analytics.statuses),
    agents: by<{ name: string }>('name')(o.analytics.agents),
  });

  const directoryFigures = (r: Awaited<ReturnType<typeof directory>>) => ({
    total: r.total,
    agents: by<{ name: string }>('name')(r.agents),
  });

  it('every dashboard figure is equal from the sessions, from both, and from the rollup', async () => {
    await seed();
    const raw = await dashboard(NOW_RAW);
    expect(raw.rolledUpBefore).toBeUndefined();
    // The fixture really is varied: guard against a vacuous comparison.
    expect(raw.analytics.totals.sessionsCount).toBe(9);
    expect(raw.analytics.statuses.length).toBeGreaterThanOrEqual(4);
    expect(raw.analytics.tools.items.length).toBe(2);
    expect(raw.analytics.daily.map((d) => d.date)).toEqual(['2026-05-10', '2026-05-11', '2026-05-12', '2026-05-13', '2026-05-14']);

    const result = await compact();
    expect(result.days[0]).toBe('2026-05-10');

    const mixed = await dashboard(NOW_MIXED);
    expect(mixed.rolledUpBefore).toBe('2026-05-13');
    expect(dashboardFigures(mixed)).toEqual(dashboardFigures(raw));

    const rollup = await dashboard(NOW_ROLLUP);
    expect(rollup.rolledUpBefore).toBe('2026-05-22');
    expect(rollup.recentSessions).toEqual([]);
    expect(dashboardFigures(rollup)).toEqual(dashboardFigures(raw));
  });

  it('the agent and model overviews and the agent directory are equal too', async () => {
    await seed();
    const rawA = agentFigures(await agentOverview(NOW_RAW, 'A'));
    const rawB = agentFigures(await agentOverview(NOW_RAW, 'B'));
    const rawM1 = modelFigures(await modelOverview(NOW_RAW, 'm1'));
    const rawM2 = modelFigures(await modelOverview(NOW_RAW, 'm2'));
    const rawDir = directoryFigures(await directory(NOW_RAW));
    expect(rawA.totals.sessionsCount).toBe(4);
    expect(rawM1.model.sessionsCount).toBe(5);
    // The hidden agent a flow owns is not in the directory.
    expect(rawDir.agents.map((a) => a.name)).toEqual(['A', 'B']);

    await compact();
    for (const now of [NOW_MIXED, NOW_ROLLUP]) {
      expect(agentFigures(await agentOverview(now, 'A')), now).toEqual(rawA);
      expect(agentFigures(await agentOverview(now, 'B')), now).toEqual(rawB);
      expect(modelFigures(await modelOverview(now, 'm1')), now).toEqual(rawM1);
      expect(modelFigures(await modelOverview(now, 'm2')), now).toEqual(rawM2);
      expect(directoryFigures(await directory(now)), now).toEqual(rawDir);
    }
    expect((await agentOverview(NOW_ROLLUP, 'A')).rolledUpBefore).toBe('2026-05-22');
  });

  it('after retention deleted the sessions before the line, the reports still say what the sessions said', async () => {
    await seed();
    const raw = dashboardFigures(await dashboard(NOW_RAW));
    const rawA = agentFigures(await agentOverview(NOW_RAW, 'A'));
    await compact();
    const db = getDb();
    const deleted = await db.retentionDeleteBatch('agent_tracing_sessions', { timeField: 'createdAt', before: new Date(MIXED_LINE) }, 1000);
    expect(deleted).toBe(8);
    // The sessions alone lost them.
    expect((await dashboard(NOW_RAW)).analytics.totals.sessionsCount).toBe(3);
    expect(dashboardFigures(await dashboard(NOW_MIXED))).toEqual(raw);
    expect(agentFigures(await agentOverview(NOW_MIXED, 'A'))).toEqual(rawA);
  });

  it('a range that starts at the line counts a session created before it that started in the range, after retention too', async () => {
    // The line splits by creation, the range is by start: STARTED_AHEAD is before the line by one, in the range by the other.
    await seed([...SEEDS, STARTED_AHEAD]);
    const recent = { from: MIXED_LINE, to: TO };
    // Sorted: MongoDB's $group hands rows that tie in count back in any order.
    const raw = dashboardFigures(await dashboard(NOW_RAW, recent));
    const rawB = agentFigures(await agentOverview(NOW_RAW, 'B', recent));
    const rawM2 = modelFigures(await modelOverview(NOW_RAW, 'm2', recent));
    const rawDir = directoryFigures(await directory(NOW_RAW, recent));
    expect(raw.totals.sessionsCount).toBe(4);
    expect(rawM2.model.sessionsCount).toBe(2);
    await compact();

    const expectSame = async (when: string) => {
      const mixed = await dashboard(NOW_MIXED, recent);
      expect(mixed.rolledUpBefore, when).toBe('2026-05-13');
      expect(dashboardFigures(mixed), when).toEqual(raw);
      expect(agentFigures(await agentOverview(NOW_MIXED, 'B', recent)), when).toEqual(rawB);
      expect(modelFigures(await modelOverview(NOW_MIXED, 'm2', recent)), when).toEqual(rawM2);
      expect(directoryFigures(await directory(NOW_MIXED, recent)), when).toEqual(rawDir);
    };
    await expectSame('sessions still stored');

    const deleted = await getDb().retentionDeleteBatch('agent_tracing_sessions', { timeField: 'createdAt', before: new Date(MIXED_LINE) }, 1000);
    expect(deleted).toBe(9);
    // The sessions alone lost the early start.
    expect((await dashboard(NOW_RAW, recent)).analytics.totals.sessionsCount).toBe(3);
    await expectSame('sessions before the line deleted');
  });

  /**
   * One scheduled sweep as retention/scheduler.ts runs it, with the default policy: the compactor (31 days at most),
   * then the plan with the coverage the database holds now, then the deletes of every class, the usage class's
   * deletes of the rollup's own totals among them.
   */
  const sweep = (nowIso: string) => at(nowIso, async () => {
    const db = getDb();
    const now = new Date(nowIso);
    const compaction = await compactTracingDaily(db, { tenantId, now });
    const items = await planWorkForTenant(db, emptyPolicy(), { mode: { kind: 'policy' }, now, acts: classActs(false) });
    const run = await runWork(db, items, { dryRun: false, batchSize: 1000, deadline: Date.now() + 600_000, tenant: { tenantDbName, tenantId } });
    return { compaction, run };
  });
  const sessionsLeft = () => getDb().retentionCount('agent_tracing_sessions', { timeField: 'createdAt', before: new Date('2030-01-01') });
  const rollupRows = (kind: 'day' | 'totals', before: string) => getDb().retentionCount('agent_tracing_daily', {
    timeField: 'dayDate', before: new Date(before), where: [{ field: 'kind', ...(kind === 'day' ? { in: ['day'] } : { notIn: ['day'] }) }],
  });

  it('a history older than the usage duration plus a run of days compacts forward, sweep after sweep, and its sessions go', async () => {
    // The oldest day is older than the usage duration (760 days at the first sweep: 2024-05-12 12:00) by more than the
    // 31 days the first run compacts, so the usage class deletes the totals of every day that run compacts.
    await seed([
      { created: '2024-04-01T10:00:00.000Z', agent: 'A', status: 'completed', events: 1 },
      { created: '2024-04-20T10:00:00.000Z', agent: 'A', status: 'completed', events: 1 },
      { created: '2024-06-15T10:00:00.000Z', agent: 'B', status: 'completed', events: 1 },
      { created: '2026-05-20T10:00:00.000Z', agent: 'B', status: 'completed', events: 1 },
    ]);
    const first = await sweep('2026-06-11T12:00:00.000Z');
    expect(first.compaction.days).toHaveLength(31);
    expect(first.compaction.days[0]).toBe('2024-04-01');
    expect(first.run.errors).toBe(0);
    // The totals went with the usage class; the markers stay, so the coverage holds.
    expect(await rollupRows('totals', '2024-05-02')).toBe(0);
    expect(await rollupRows('day', '2024-05-02')).toBe(31);
    expect(await getDb().getAgentTracingDailyCoverage()).toEqual(new Date('2024-05-02T00:00:00.000Z'));
    // The markers just written have not settled: no session is deleted yet.
    expect(await sessionsLeft()).toBe(4);

    // An hour later: compaction goes on from the coverage, and the sessions of the settled days go.
    const second = await sweep('2026-06-11T13:00:00.000Z');
    expect(second.compaction.days[0]).toBe('2024-05-02');
    expect(second.run.errors).toBe(0);
    expect(await sessionsLeft()).toBe(2);

    // Every later sweep starts where the one before stopped, until every settled day is compacted.
    let coverage = second.compaction.coverage;
    let hour = 14;
    let caughtUp = second.compaction.caughtUp;
    while (!caughtUp) {
      expect(hour, 'sweeps until caught up').toBeLessThan(14 + 40);
      const next = await sweep(new Date(Date.parse('2026-06-11T00:00:00.000Z') + hour * 3_600_000).toISOString());
      expect(next.run.errors).toBe(0);
      expect(next.compaction.days[0]).toBe(coverage?.toISOString().slice(0, 10));
      ({ coverage, caughtUp } = next.compaction);
      hour += 1;
    }
    // 801 days in 26 runs, the last ones on 06-12 (day 06-10 settled).
    expect(hour).toBe(14 + 24);
    expect(coverage).toEqual(new Date('2026-06-11T00:00:00.000Z'));
    // Only the session inside the trace duration is left.
    expect(await sessionsLeft()).toBe(1);

    // A manual purge of the usage class keeps the markers too: nothing is compacted again.
    const purgeAt = new Date(Date.parse('2026-06-11T00:00:00.000Z') + (hour + 1) * 3_600_000);
    await at(purgeAt.toISOString(), async () => {
      const items = await planWorkForTenant(getDb(), emptyPolicy(), {
        mode: { kind: 'olderThan', days: 400 }, classes: ['usage'], now: purgeAt, acts: classActs(false),
      });
      expect((await runWork(getDb(), items, { dryRun: false, batchSize: 1000, deadline: Date.now() + 600_000, tenant: { tenantDbName, tenantId } })).errors).toBe(0);
    });
    expect(await getDb().getAgentTracingDailyCoverage()).toEqual(coverage);
    expect((await sweep(new Date(purgeAt.getTime() + 3_600_000).toISOString())).compaction.days).toEqual([]);
  }, 180_000);

  it('without a compacted day every read is raw, whatever the retention line', async () => {
    await seed();
    const raw = await dashboard(NOW_RAW);
    const late = await dashboard(NOW_ROLLUP);
    expect(late.rolledUpBefore).toBeUndefined();
    expect(dashboardFigures(late)).toEqual(dashboardFigures(raw));
    expect(late.recentSessions).toEqual(raw.recentSessions);
  });

  it('a day compacted again (a crash before its marker, or a re-run) is counted once', async () => {
    await seed();
    const raw = dashboardFigures(await dashboard(NOW_RAW));
    await compact();
    // Run the compactor again over the same days: each day's rows are replaced, not added to.
    const db = getDb();
    await db.replaceAgentTracingDailyDay('2026-05-11', []);
    await at(NOW_COMPACT, async () => {
      await compactTracingDay(db, tenantId, Date.parse('2026-05-11T00:00:00.000Z'));
      await compactTracingDay(db, tenantId, Date.parse('2026-05-11T00:00:00.000Z'));
    });
    expect(dashboardFigures(await dashboard(NOW_ROLLUP))).toEqual(raw);
  });
});
