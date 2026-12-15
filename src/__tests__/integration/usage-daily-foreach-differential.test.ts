/**
 * `forEachUsageDaily` answers like MongoDB on every provider: the service and
 * day range, any of several `refKeys` (none for an empty list), exact matches
 * on project ('' included), user and agent, newest day first, and `truncated`
 * at the limit. Rows of one day have no defined order, so each day's rows are
 * compared sorted.
 */
import type { DatabaseProvider, IUsageDaily, IUsageDailyIncrement } from '@/lib/database';
import { describeDifferential } from './differential.helper';

function row(tenantId: string, over: Partial<IUsageDailyIncrement>): IUsageDailyIncrement {
  return {
    tenantId, projectId: '', userId: '', apiTokenId: '', actorType: 'api_token', source: 'api',
    service: 'appgw', refKey: 'gw-1', agentKey: 'claude-code', metadata: { model: 'm' }, metadataKey: '[["model","m"]]',
    day: '2026-05-10', requests: 1, errors: 0, inputTokens: 10, outputTokens: 2, cachedInputTokens: 0,
    cachedWriteTokens: 0, reasoningTokens: 0, totalTokens: 12, costUsd: 0.5, latencyMsSum: 100, latencyCount: 1,
    units: { turns: 1, outcomes: 1 },
    ...over,
  };
}

async function seed(db: DatabaseProvider, tenantId: string): Promise<void> {
  await db.incrementUsageDaily([
    row(tenantId, { day: '2026-05-12', userId: 'u1', projectId: 'p1', units: { outcomes: 1, failed: 1 } }),
    row(tenantId, { day: '2026-05-12', userId: 'u2', refKey: 'gw-2' }),
    row(tenantId, { day: '2026-05-11', userId: 'u1', agentKey: 'codex-cli' }),
    row(tenantId, { day: '2026-05-10', userId: 'u3', refKey: 'gw-old', projectId: 'p1' }),
    row(tenantId, { day: '2026-05-09', userId: 'u1' }),
    row(tenantId, { day: '2026-05-11', service: 'models', refKey: 'gw-1' }),
  ]);
}

async function collect(
  db: DatabaseProvider,
  filter: Parameters<DatabaseProvider['forEachUsageDaily']>[0],
) {
  const rows: IUsageDaily[] = [];
  const { truncated } = await db.forEachUsageDaily(filter, (r) => rows.push(r));
  const days = rows.map((r) => r.day);
  const sorted = [...rows].sort((a, b) =>
    b.day.localeCompare(a.day) || `${a.refKey}|${a.userId}|${a.agentKey}`.localeCompare(`${b.refKey}|${b.userId}|${b.agentKey}`));
  return {
    truncated,
    days,
    rows: sorted.map((r) => ({
      day: r.day, refKey: r.refKey, userId: r.userId, agentKey: r.agentKey, projectId: r.projectId,
      requests: r.requests, totalTokens: r.totalTokens, costUsd: r.costUsd, units: r.units,
    })),
  };
}

const RANGE = { service: 'appgw', fromDay: '2026-05-10', toDay: '2026-05-12', limit: 100 };

describeDifferential('usage_daily: forEachUsageDaily', (scenario) => {
  scenario('one service over a day range, newest day first', async (db, { tenantId }) => {
    await seed(db, tenantId);
    return collect(db, RANGE);
  });

  scenario('any of several refKeys; an empty list matches nothing', async (db, { tenantId }) => {
    await seed(db, tenantId);
    return {
      two: await collect(db, { ...RANGE, refKeys: ['gw-1', 'gw-old'] }),
      none: await collect(db, { ...RANGE, refKeys: [] }),
    };
  });

  scenario('exact project (including tenant-wide ""), user and agent', async (db, { tenantId }) => {
    await seed(db, tenantId);
    return {
      project: await collect(db, { ...RANGE, projectId: 'p1' }),
      tenantWide: await collect(db, { ...RANGE, projectId: '' }),
      user: await collect(db, { ...RANGE, userId: 'u1' }),
      agent: await collect(db, { ...RANGE, agentKey: 'codex-cli' }),
    };
  });

  scenario('the limit keeps the newest rows and says truncated', async (db, { tenantId }) => {
    await seed(db, tenantId);
    return {
      cut: await collect(db, { ...RANGE, limit: 3 }),
      exact: await collect(db, { ...RANGE, limit: 4 }),
    };
  });

  // PostgreSQL reads in pages of 10,000 rows (its results are read at once):
  // every row once across pages, newest day first, and a limit inside a later page.
  scenario('past one page: every row once, newest day first, a limit inside the second page', async (db, { tenantId }) => {
    const perDay: Record<string, number> = { '2026-05-12': 6_000, '2026-05-11': 6_000, '2026-05-10': 500 };
    for (const [day, n] of Object.entries(perDay)) {
      for (let start = 0; start < n; start += 2_000) {
        await db.incrementUsageDaily(Array.from(
          { length: Math.min(2_000, n - start) },
          (_, k) => row(tenantId, { day, userId: `u-${start + k}` }),
        ));
      }
    }
    const summary = async (limit: number) => {
      const rows: IUsageDaily[] = [];
      const { truncated } = await db.forEachUsageDaily({ ...RANGE, limit }, (r) => rows.push(r));
      const byDay: Record<string, number> = {};
      for (const r of rows) byDay[r.day] = (byDay[r.day] ?? 0) + 1;
      return {
        truncated,
        visited: rows.length,
        distinct: new Set(rows.map((r) => `${r.day}|${r.userId}`)).size,
        newestFirst: rows.every((r, i) => i === 0 || rows[i - 1].day >= r.day),
        byDay,
      };
    };
    return { all: await summary(20_000), cut: await summary(10_300) };
  });
});
