/**
 * Differential suite of the analytics core (community edition): the usage daily rollup, cost repricing, the entity
 * metrics rollup, alert metric reads, tracing dashboard aggregates, model usage logs and the agent turn ledger,
 * external model pricing, and the vector query log. MongoDB is the reference (see differential.helper.ts).
 *
 * Log writers stamp `createdAt` with the clock, so rows are written with the Date clock fixed (`at`).
 */

import { afterEach, expect, it, vi } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import { describeForEachProvider } from './db-parity.helper';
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every number's JS type. */
function typesOf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(typesOf);
  if (value instanceof Date) return 'date';
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, typesOf(v)]));
  return value === null ? 'null' : typeof value;
}

// ── Usage daily rollup ───────────────────────────────────────────────────────

const usageBase = (tenantId: string) => ({
  tenantId, projectId: 'p1', userId: 'u1', apiTokenId: '', actorType: 'user', source: 'gateway', service: 'models', refKey: 'gpt-a',
});

/** The listed rows without the provider's ids, in a comparable order. */
const key = (r: { day: string; tenantId: string; projectId: string; service: string; refKey: string; userId: string; apiTokenId: string; actorType: string; source: string; agentKey: string; metadataKey: string }) =>
  [r.day, r.tenantId, r.projectId, r.service, r.refKey, r.userId, r.apiTokenId, r.actorType, r.source, r.agentKey, r.metadataKey].join('|');

const usageRows = async (db: DatabaseProvider, filter: Parameters<DatabaseProvider['listUsageDaily']>[0] = {}) => {
  const rows = await db.listUsageDaily({ limit: 500, ...filter });
  return rows
    .map((row) => ({ ...row, _id: undefined }))
    .sort((a, b) => key(a).localeCompare(key(b)));
};

describeDifferential('Usage daily rollup: additive upserts', (scenario) => {
  scenario('20 parallel upserts of one key lose no update', async (db, { tenantId }) => {
    await Promise.all(Array.from({ length: 20 }, () => db.incrementUsageDaily([{
      ...usageBase(tenantId), day: '2026-03-10', requests: 1, errors: 0, inputTokens: 100, outputTokens: 10, totalTokens: 110, costUsd: 0.1, latencyMsSum: 5, latencyCount: 1,
    }])));
    const rows = await usageRows(db);
    return { rows: rows.length, row: rows[0], cost: String(rows[0]?.costUsd) };
  });

  scenario('20 parallel bulk upserts of several keys (each bulk touches the same 3 keys) lose no update', async (db, { tenantId }) => {
    await Promise.all(Array.from({ length: 20 }, () => db.incrementUsageDaily(['gpt-a', 'gpt-b', 'gpt-c'].map((refKey) => ({
      ...usageBase(tenantId), refKey, day: '2026-03-10', requests: 2, errors: 1, totalTokens: 7, costUsd: 0.25,
    })))));
    return usageRows(db);
  });

  scenario('the same key twice inside one call is added twice', async (db, { tenantId }) => {
    const row = { ...usageBase(tenantId), day: '2026-03-10', requests: 3, totalTokens: 5, costUsd: 0.5 };
    await db.incrementUsageDaily([row, row, { ...row, requests: 1 }]);
    return usageRows(db);
  });

  scenario('every dimension makes a row of its own: user, token, agent, source, project, service, ref, day, actor', async (db, { tenantId }) => {
    const base = { ...usageBase(tenantId), day: '2026-03-10', requests: 1 };
    await db.incrementUsageDaily([
      base,
      { ...base, userId: 'u2' },
      { ...base, apiTokenId: 'tok-1' },
      { ...base, agentKey: 'bot' },
      { ...base, source: 'tracing' },
      { ...base, projectId: 'p2' },
      { ...base, service: 'tools' },
      { ...base, refKey: 'gpt-b' },
      { ...base, day: '2026-03-11' },
      { ...base, actorType: 'api_token' },
      { ...base, metadata: { complexity: 'complex' }, metadataKey: '{"complexity":"complex"}' },
    ]);
    // a second pass adds onto every one of them
    await db.incrementUsageDaily([base, { ...base, userId: 'u2' }, { ...base, metadata: { complexity: 'complex' }, metadataKey: '{"complexity":"complex"}' }]);
    return usageRows(db);
  });

  scenario('omitted counters default to 0, agentKey to "", metadata to {}; dayDate is the UTC midnight of day', async (db, { tenantId }) => {
    await db.incrementUsageDaily([{ ...usageBase(tenantId), day: '2026-03-10', requests: 1 }]);
    const [row] = await usageRows(db);
    return { ...row, dayDateIso: row.dayDate instanceof Date ? row.dayDate.toISOString() : row.dayDate };
  }, { strictNull: true, keepDates: true, ignoreKeys: ['updatedAt', 'createdAt'] });

  scenario('decimal costs add up like doubles (0.1 ten times, then 0.2)', async (db, { tenantId }) => {
    for (let i = 0; i < 10; i += 1) await db.incrementUsageDaily([{ ...usageBase(tenantId), day: '2026-03-10', requests: 1, costUsd: 0.1 }]);
    await db.incrementUsageDaily([{ ...usageBase(tenantId), day: '2026-03-10', costUsd: 0.2 }]);
    const [row] = await usageRows(db);
    return { cost: String(row.costUsd), requests: row.requests };
  });

  scenario('token counts beyond 2^31 stay exact and numeric', async (db, { tenantId }) => {
    await db.incrementUsageDaily([{ ...usageBase(tenantId), day: '2026-03-10', totalTokens: 3_000_000_000, inputTokens: 2_147_483_647 }]);
    await db.incrementUsageDaily([{ ...usageBase(tenantId), day: '2026-03-10', totalTokens: 3_000_000_000, inputTokens: 1 }]);
    const [row] = await usageRows(db);
    return { totalTokens: row.totalTokens, inputTokens: row.inputTokens, types: typesOf({ t: row.totalTokens, i: row.inputTokens, r: row.requests, c: row.costUsd }) };
  });

  scenario('units are a per-key additive map', async (db, { tenantId }) => {
    await db.incrementUsageDaily([{ ...usageBase(tenantId), service: 'tools', day: '2026-03-10', units: { images: 2, pages: 1 } }]);
    await db.incrementUsageDaily([{ ...usageBase(tenantId), service: 'tools', day: '2026-03-10', units: { images: 3, seconds: 0.5 } }]);
    const [row] = await usageRows(db);
    return { units: (row as { units?: unknown }).units };
  }, { strictNull: true });

  scenario('listUsageDaily does not filter by tenantId (the tenant database is the boundary): a foreign tenantId row is listed', async (db, { tenantId }) => {
    await db.incrementUsageDaily([
      { ...usageBase(tenantId), day: '2026-03-10', requests: 1 },
      { ...usageBase('some-other-tenant'), day: '2026-03-10', requests: 500 },
    ]);
    return (await usageRows(db)).map((row) => ({ tenantIsOurs: row.tenantId === tenantId, requests: row.requests }));
  });

  scenario('an empty bulk is a no-op', async (db, { tenantId }) => {
    await db.incrementUsageDaily([]);
    await db.incrementUsageDaily([{ ...usageBase(tenantId), day: '2026-03-10', requests: 1 }]);
    return (await usageRows(db)).length;
  });
});

describeDifferential('Usage daily rollup: listing', (scenario) => {
  const seed = async (db: DatabaseProvider, tenantId: string) => {
    const base = { ...usageBase(tenantId), requests: 1, costUsd: 0.5 };
    await db.incrementUsageDaily([
      { ...base, day: '2026-03-08' },
      { ...base, day: '2026-03-09', userId: 'u2', agentKey: 'bot' },
      { ...base, day: '2026-03-10', apiTokenId: 'tok-1', source: 'tracing' },
      { ...base, day: '2026-03-07', refKey: 'gpt-b', projectId: 'p2' },
      { ...base, day: '2026-03-11', service: 'tools', refKey: 'tool-1' },
      { ...base, day: '2026-03-12' },
    ]);
  };

  scenario('each filter on its own', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const days = async (filter: Parameters<DatabaseProvider['listUsageDaily']>[0]) => (await usageRows(db, filter)).map((r) => `${r.day}/${r.refKey}/${r.userId}`);
    return {
      project: await days({ projectId: 'p1' }),
      user: await days({ userId: 'u2' }),
      token: await days({ apiTokenId: 'tok-1' }),
      service: await days({ service: 'tools' }),
      ref: await days({ refKey: 'gpt-b' }),
      agent: await days({ agentKey: 'bot' }),
      source: await days({ source: 'tracing' }),
    };
  });

  scenario('fromDay / toDay are inclusive; combined with a filter', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const days = async (filter: Parameters<DatabaseProvider['listUsageDaily']>[0]) => (await usageRows(db, filter)).map((r) => r.day);
    return {
      from: await days({ fromDay: '2026-03-10' }),
      to: await days({ toDay: '2026-03-09' }),
      both: await days({ fromDay: '2026-03-09', toDay: '2026-03-10' }),
      single: await days({ fromDay: '2026-03-11', toDay: '2026-03-11' }),
      withFilter: await days({ fromDay: '2026-03-09', toDay: '2026-03-11', projectId: 'p1' }),
      empty: await days({ fromDay: '2027-01-01' }),
    };
  });

  scenario('limit keeps the first rows in listing order', async (db, { tenantId }) => {
    await seed(db, tenantId);
    return (await db.listUsageDaily({ limit: 3 })).map((r) => `${r.day}/${r.refKey}/${r.service}`);
  });

  scenario('default listing order (no limit)', async (db, { tenantId }) => {
    await seed(db, tenantId);
    return (await db.listUsageDaily({})).map((r) => `${r.day}/${r.refKey}/${r.service}/${r.projectId}`);
  }, { unordered: true });
});

describeDifferential('Usage daily rollup: cost repricing', (scenario) => {
  scenario('setUsageDailyCost overwrites the cost by id and reports how many rows changed', async (db, { tenantId }) => {
    await db.incrementUsageDaily([
      { ...usageBase(tenantId), day: '2026-03-10', requests: 1, costUsd: 1 },
      { ...usageBase(tenantId), day: '2026-03-11', requests: 1, costUsd: 2 },
      { ...usageBase(tenantId), day: '2026-03-12', requests: 1, costUsd: 3 },
    ]);
    const rows = await db.listUsageDaily({ limit: 10 });
    const byDay = new Map(rows.map((row) => [row.day, String(row._id)]));
    const updated = await db.setUsageDailyCost([
      { id: byDay.get('2026-03-10')!, costUsd: 0.3 },
      { id: byDay.get('2026-03-11')!, costUsd: 0 },
    ]);
    return { updated, rows: (await usageRows(db)).map((r) => ({ day: r.day, cost: r.costUsd, requests: r.requests })) };
  });

  scenario('an unknown id changes nothing; an empty list is a no-op', async (db, { tenantId }) => {
    await db.incrementUsageDaily([{ ...usageBase(tenantId), day: '2026-03-10', costUsd: 1 }]);
    return {
      unknown: await db.setUsageDailyCost([{ id: '507f1f77bcf86cd799439011', costUsd: 9 }]),
      emptyList: await db.setUsageDailyCost([]),
      cost: (await usageRows(db))[0].costUsd,
    };
  });

  scenario('a malformed id: does the repricing throw or change nothing?', async (db, { tenantId }) => {
    await db.incrementUsageDaily([{ ...usageBase(tenantId), day: '2026-03-10', costUsd: 1 }]);
    const out: Record<string, unknown> = {};
    for (const [name, id] of [['malformed', 'not-an-id'], ['empty', '']] as const) {
      out[name] = await db.setUsageDailyCost([{ id, costUsd: 9 }]).catch((e: Error) => `threw:${e.name}`);
    }
    out.cost = (await usageRows(db))[0].costUsd;
    return out;
  });

  scenario('an increment after a repricing adds onto the repriced cost', async (db, { tenantId }) => {
    await db.incrementUsageDaily([{ ...usageBase(tenantId), day: '2026-03-10', costUsd: 1 }]);
    const [row] = await db.listUsageDaily({});
    await db.setUsageDailyCost([{ id: String(row._id), costUsd: 0.1 }]);
    await db.incrementUsageDaily([{ ...usageBase(tenantId), day: '2026-03-10', costUsd: 0.2 }]);
    return { cost: String((await usageRows(db))[0].costUsd) };
  });

  scenario('a 400 row repricing batch', async (db, { tenantId }) => {
    await db.incrementUsageDaily(Array.from({ length: 400 }, (_, i) => ({ ...usageBase(tenantId), refKey: `m-${i}`, day: '2026-03-10', costUsd: 1 })));
    const rows = await db.listUsageDaily({ limit: 1000 });
    const updated = await db.setUsageDailyCost(rows.map((r) => ({ id: String(r._id), costUsd: 0.5 })));
    const after = await db.listUsageDaily({ limit: 1000 });
    return { updated, rows: after.length, allRepriced: after.every((r) => r.costUsd === 0.5) };
  }, { timeout: 60_000 });
});

// ── Entity metrics rollup ────────────────────────────────────────────────────

const BUCKET = 300_000;
const bucketOf = (iso: string) => Math.floor(Date.parse(iso) / BUCKET) * BUCKET;

const em = (tenantId: string, over: Record<string, unknown> = {}) => ({
  tenantId, projectId: 'p1', entityType: 'agent' as const, entityKey: 'bot', source: 'tracing' as const, bucketMs: bucketOf('2026-03-10T09:00:00Z'), ...over,
});

/** Aggregate rows in a comparable order. */
async function emAggregate(db: DatabaseProvider, q: Parameters<DatabaseProvider['aggregateEntityMetrics']>[0]) {
  return db.aggregateEntityMetrics(q);
}

const EM_RANGE = { fromMs: bucketOf('2026-03-10T00:00:00Z'), toMs: bucketOf('2026-03-13T00:00:00Z') };

async function seedEntityMetrics(db: DatabaseProvider, tenantId: string) {
  await db.incrementEntityMetrics([
    em(tenantId, { requests: 10, errors: 1, latencyMsSum: 1000, latencyCount: 10, latencyMsMax: 400, lat0: 5, lat1: 3, lat2: 2, inputTokens: 100, outputTokens: 50, costUsd: 0.1 }),
    em(tenantId, { bucketMs: bucketOf('2026-03-10T09:05:00Z'), requests: 5, errors: 0, latencyMsSum: 700, latencyCount: 5, latencyMsMax: 900, lat3: 5, costUsd: 0.2 }),
    em(tenantId, { entityKey: 'helper', bucketMs: bucketOf('2026-03-11T22:30:00Z'), requests: 8, errors: 2, latencyMsMax: 20, costUsd: 0.3 }),
    em(tenantId, { source: 'hosted', bucketMs: bucketOf('2026-03-11T22:30:00Z'), requests: 3, errors: 3, cancelled: 1 }),
    em(tenantId, { entityType: 'model', entityKey: 'm-a', source: 'gateway', bucketMs: bucketOf('2026-03-11T08:00:00Z'), requests: 9 }),
    em(tenantId, { projectId: 'p2', entityKey: 'bot', bucketMs: bucketOf('2026-03-12T08:00:00Z'), requests: 50 }),
    em(tenantId, { projectId: '', entityKey: 'bot', bucketMs: bucketOf('2026-03-12T09:00:00Z'), requests: 4 }),
    em('another-tenant', { requests: 700, bucketMs: bucketOf('2026-03-11T08:00:00Z') }),
  ] as never);
}

describeDifferential('Entity metrics: rollup', (scenario) => {
  scenario('20 parallel increments of one bucket lose no update; max is the max, not the sum', async (db, { tenantId }) => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => db.incrementEntityMetrics([em(tenantId, { requests: 1, errors: i % 2, latencyMsSum: 10, latencyCount: 1, latencyMsMax: 100 + i, lat1: 1, costUsd: 0.1, inputTokens: 1_000_000_000 }) as never])));
    return emAggregate(db, { tenantId, ...EM_RANGE, groupBy: ['entityKey'] });
  });

  scenario('the same bucket twice inside one bulk adds twice', async (db, { tenantId }) => {
    await db.incrementEntityMetrics([em(tenantId, { requests: 2, latencyMsMax: 5 }), em(tenantId, { requests: 3, latencyMsMax: 9 }), em(tenantId, { requests: 1, latencyMsMax: 7 })] as never);
    return emAggregate(db, { tenantId, ...EM_RANGE, groupBy: ['entityKey'] });
  });

  scenario('a bulk beyond the chunk size (1200 buckets) is written completely', async (db, { tenantId }) => {
    const start = bucketOf('2026-03-10T00:00:00Z');
    await db.incrementEntityMetrics(Array.from({ length: 1200 }, (_, i) => em(tenantId, { bucketMs: start + i * BUCKET, requests: 1 })) as never);
    const [row] = await emAggregate(db, { tenantId, fromMs: start, toMs: start + 1200 * BUCKET, groupBy: ['entityKey'] });
    return row;
  }, { timeout: 60_000 });

  scenario('range sums are half-open [from, to): a bucket on from counts, a bucket on to does not', async (db, { tenantId }) => {
    const b = (iso: string) => bucketOf(iso);
    await db.incrementEntityMetrics([
      em(tenantId, { bucketMs: b('2026-03-10T09:00:00Z'), requests: 1 }),
      em(tenantId, { bucketMs: b('2026-03-10T09:05:00Z'), requests: 10 }),
      em(tenantId, { bucketMs: b('2026-03-10T09:10:00Z'), requests: 100 }),
    ] as never);
    const sum = async (fromMs: number, toMs: number) => (await emAggregate(db, { tenantId, fromMs, toMs, groupBy: ['entityKey'] }))[0]?.requests ?? 0;
    return {
      onFrom: await sum(b('2026-03-10T09:05:00Z'), b('2026-03-10T09:10:00Z')),
      onTo: await sum(b('2026-03-10T09:00:00Z'), b('2026-03-10T09:10:00Z')),
      all: await sum(b('2026-03-10T09:00:00Z'), b('2026-03-10T09:15:00Z')),
      empty: await sum(b('2026-03-10T09:05:00Z'), b('2026-03-10T09:05:00Z')),
    };
  });

  scenario('groupBy each field and combinations', async (db, { tenantId }) => {
    await seedEntityMetrics(db, tenantId);
    const out: Record<string, unknown> = {};
    for (const groupBy of [['entityType'], ['entityKey'], ['source'], ['projectId'], ['entityType', 'entityKey'], ['entityKey', 'source', 'projectId'], []] as const) {
      out[groupBy.join('+') || 'none'] = await emAggregate(db, { tenantId, ...EM_RANGE, groupBy: [...groupBy] });
    }
    return out;
  }, { unordered: true });

  scenario('filters: project, entity type, entity keys, sources', async (db, { tenantId }) => {
    await seedEntityMetrics(db, tenantId);
    const g = (over: object) => emAggregate(db, { tenantId, ...EM_RANGE, groupBy: ['entityKey', 'source'], ...over } as never);
    return {
      project: await g({ projectId: 'p1' }),
      emptyProject: await g({ projectId: '' }),
      type: await g({ entityType: 'model' }),
      keys: await g({ entityKeys: ['helper'] }),
      sources: await g({ sources: ['hosted'] }),
      sourcesTwo: await g({ sources: ['hosted', 'gateway'] }),
      none: await g({ entityKeys: ['nobody'] }),
    };
  }, { unordered: true });

  scenario('time grouping: hourly and daily buckets (floor to the bucket size), sorted by bucket then requests desc', async (db, { tenantId }) => {
    await seedEntityMetrics(db, tenantId);
    return {
      hour: await emAggregate(db, { tenantId, ...EM_RANGE, groupBy: ['entityKey'], bucketMs: 3_600_000, projectId: 'p1', entityType: 'agent' }),
      day: await emAggregate(db, { tenantId, ...EM_RANGE, groupBy: [], bucketMs: 86_400_000 }),
      fiveMinutes: await emAggregate(db, { tenantId, ...EM_RANGE, groupBy: ['entityKey'], bucketMs: BUCKET, projectId: 'p1', entityType: 'agent' }),
    };
  });

  scenario('limit cuts the sorted result', async (db, { tenantId }) => {
    await seedEntityMetrics(db, tenantId);
    return emAggregate(db, { tenantId, ...EM_RANGE, groupBy: ['entityKey'], bucketMs: BUCKET, limit: 3 });
  });

  scenario('every aggregate value is a number; sums keep decimals', async (db, { tenantId }) => {
    await seedEntityMetrics(db, tenantId);
    const rows = await emAggregate(db, { tenantId, ...EM_RANGE, groupBy: ['entityKey'], projectId: 'p1', entityType: 'agent', sources: ['tracing'] });
    return { types: typesOf(rows[0]), cost: rows.map((r) => String(r.costUsd)) };
  });

  scenario('tenant isolation: the other tenant has 700 requests we never see', async (db, { tenantId }) => {
    await seedEntityMetrics(db, tenantId);
    return emAggregate(db, { tenantId, ...EM_RANGE, groupBy: [] });
  });

  scenario('purge deletes buckets older than the cut, in batches, and returns the count', async (db, { tenantId }) => {
    const start = bucketOf('2026-03-10T00:00:00Z');
    await db.incrementEntityMetrics(Array.from({ length: 12 }, (_, i) => em(tenantId, { entityKey: `k${i}`, bucketMs: start + i * BUCKET, requests: 1 })) as never);
    const deleted = await db.purgeEntityMetrics({ olderThanMs: start + 5 * BUCKET, batchSize: 2 });
    const left = await emAggregate(db, { tenantId, fromMs: start, toMs: start + 20 * BUCKET, groupBy: ['entityKey'], limit: 100 });
    const none = await db.purgeEntityMetrics({ olderThanMs: start });
    return { deleted, left: left.map((r) => r.entityKey).sort(), none };
  });

  scenario('purge also removes other tenants rows (the sweep is tenant-database wide) but only older ones', async (db, { tenantId }) => {
    const start = bucketOf('2026-03-10T00:00:00Z');
    await db.incrementEntityMetrics([em(tenantId, { bucketMs: start, requests: 1 }), em('another-tenant', { bucketMs: start, requests: 1 }), em(tenantId, { entityKey: 'new', bucketMs: start + 10 * BUCKET, requests: 1 })] as never);
    const deleted = await db.purgeEntityMetrics({ olderThanMs: start + BUCKET });
    return { deleted, left: (await emAggregate(db, { tenantId, fromMs: start, toMs: start + 20 * BUCKET, groupBy: ['entityKey'] })).map((r) => r.entityKey) };
  });
});

// ── Alert metric reads ───────────────────────────────────────────────────────

describeDifferential('Alert metric reads: guardrail evaluations', (scenario) => {
  const log = (db: DatabaseProvider, tenantId: string, iso: string, over: Record<string, unknown> = {}) => at(iso, () => db.createGuardrailEvaluationLog({
    tenantId, projectId: 'p1', guardrailId: 'g1', guardrailKey: 'pii', guardrailName: 'PII', guardrailType: 'preset', target: 'input', action: 'allow', passed: true, findings: [], ...over,
  } as never));

  const seed = async (db: DatabaseProvider, tenantId: string) => {
    await log(db, tenantId, '2026-03-10T10:00:00.000Z', { latencyMs: 10, decision: 'allow', riskScore: 0.1 });
    await log(db, tenantId, '2026-03-10T11:00:00.000Z', { latencyMs: 30, passed: false, action: 'block', decision: 'block', riskScore: 0.7 });
    await log(db, tenantId, '2026-03-10T12:00:00.000Z', { passed: false, decision: 'require_approval', riskScore: 0.2 });
    await log(db, tenantId, '2026-03-10T13:00:00.000Z', { guardrailKey: 'toxicity', passed: false, latencyMs: 50 });
    await log(db, tenantId, '2026-03-10T14:00:00.000Z', { projectId: 'p2', passed: false, latencyMs: 1000, decision: 'block', riskScore: 1 });
    await log(db, 'other-tenant', '2026-03-10T11:00:00.000Z', { passed: false, latencyMs: 9999, decision: 'block', riskScore: 5 });
  };
  const win = (tenantId: string, over: object = {}) => ({ tenantId, from: new Date('2026-03-10T10:00:00.000Z'), to: new Date('2026-03-10T14:00:00.000Z'), ...over });

  scenario('evaluation metrics: total, failed, average latency over the rows that have one', async (db, { tenantId }) => {
    await seed(db, tenantId);
    return {
      all: await db.getGuardrailEvaluationMetrics(win(tenantId)),
      p1: await db.getGuardrailEvaluationMetrics(win(tenantId, { projectId: 'p1' })),
      key: await db.getGuardrailEvaluationMetrics(win(tenantId, { guardrailKey: 'toxicity' })),
      none: await db.getGuardrailEvaluationMetrics(win(tenantId, { guardrailKey: 'nope' })),
    };
  }, { strictNull: true });

  scenario('the window is inclusive on both ends', async (db, { tenantId }) => {
    await seed(db, tenantId);
    return {
      onBoth: (await db.getGuardrailEvaluationMetrics(win(tenantId))).total,
      oneMsLater: (await db.getGuardrailEvaluationMetrics(win(tenantId, { from: new Date('2026-03-10T10:00:00.001Z') }))).total,
      oneMsEarlier: (await db.getGuardrailEvaluationMetrics(win(tenantId, { to: new Date('2026-03-10T13:59:59.999Z') }))).total,
    };
  });

  scenario('decision totals count only rows with a decision; riskSum adds the scores', async (db, { tenantId }) => {
    await seed(db, tenantId);
    return {
      all: await db.getGuardrailDecisionTotals(win(tenantId)),
      p1: await db.getGuardrailDecisionTotals(win(tenantId, { projectId: 'p1' })),
      types: typesOf(await db.getGuardrailDecisionTotals(win(tenantId))),
      riskSum: String((await db.getGuardrailDecisionTotals(win(tenantId))).riskSum),
    };
  });

  scenario('an empty window answers zeros / null', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const empty = win(tenantId, { from: new Date('2030-01-01T00:00:00Z'), to: new Date('2030-01-02T00:00:00Z') });
    return { metrics: await db.getGuardrailEvaluationMetrics(empty), totals: await db.getGuardrailDecisionTotals(empty) };
  }, { strictNull: true });
});

// ── Tracing dashboard aggregates ─────────────────────────────────────────────

describeDifferential('Tracing: dashboard aggregates', (scenario) => {
  const session = (db: DatabaseProvider, tenantId: string, id: string, startedAt: string, over: Record<string, unknown> = {}) => at(startedAt, () => db.createAgentTracingSession({
    sessionId: id, tenantId, projectId: 'p1', source: 'custom', agentName: 'support', agentModel: 'gpt-a', status: 'success', startedAt: new Date(startedAt), endedAt: new Date(Date.parse(startedAt) + 5000),
    durationMs: 5000, totalEvents: 4, totalInputTokens: 100, totalOutputTokens: 20, modelsUsed: ['gpt-a'], toolsUsed: [], ...over,
  } as never));

  const seed = async (db: DatabaseProvider, tenantId: string) => {
    await session(db, tenantId, 's1', '2026-03-10T21:30:00.000Z', { toolsUsed: ['search', 'calc'], modelsUsed: ['gpt-a', 'gpt-b'] });
    await session(db, tenantId, 's2', '2026-03-10T23:59:59.999Z', { status: 'error', agentName: 'billing', durationMs: 1000, totalInputTokens: 7, toolsUsed: ['search'] });
    await session(db, tenantId, 's3', '2026-03-11T00:00:00.000Z', { agentName: 'support', durationMs: 3000, totalOutputTokens: 3_000_000_000 });
    await session(db, tenantId, 's4', '2026-03-11T05:00:00.000Z', { projectId: 'p2', agentName: 'other-project' });
    await session(db, tenantId, 's5', '2026-03-12T05:00:00.000Z', { status: undefined, agentName: undefined, modelsUsed: undefined, durationMs: undefined, totalEvents: undefined, totalInputTokens: undefined, totalOutputTokens: undefined });
    await session(db, 'another-tenant', 's6', '2026-03-11T05:00:00.000Z', { agentName: 'foreign' });
  };

  const sorted = (v: unknown) => v;
  for (const tz of ['UTC', 'Europe/Istanbul', 'America/New_York', undefined]) {
    scenario(`dashboard aggregate over the whole range, timezone ${tz ?? 'default'}`, async (db, { tenantId }) => {
      await seed(db, tenantId);
      return sorted(await db.aggregateAgentTracingDashboard({ from: '2026-03-10T00:00:00.000Z', to: '2026-03-12T23:59:59.999Z', ...(tz ? { timezone: tz } : {}) }));
    }, { unordered: true, ignoreKeys: ['latestStatus'] });
  }

  scenario('dashboard aggregate in one project', async (db, { tenantId }) => {
    await seed(db, tenantId);
    return db.aggregateAgentTracingDashboard({ from: '2026-03-10T00:00:00.000Z', to: '2026-03-12T23:59:59.999Z', timezone: 'Europe/Istanbul' }, 'p1');
  }, { unordered: true, ignoreKeys: ['latestStatus'] });

  scenario('each recent agent carries the status of its latest session', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const dash = await db.aggregateAgentTracingDashboard({ from: '2026-03-10T00:00:00.000Z', to: '2026-03-12T23:59:59.999Z' });
    return [...dash.recentAgents, ...dash.analytics.agents].map((a) => ({ name: a.name, latestStatus: a.latestStatus ?? 'none' })).sort((x, y) => x.name.localeCompare(y.name));
  }, { knownDiff: { sqlite: 'the SQLite dashboard aggregate never fills IAgentTracingAgentAggregate.latestStatus (tracing.mixin.ts sets it to undefined); MongoDB returns the status of the newest session of each agent' } });

  scenario('recent sessions come newest first and at most 10', async (db, { tenantId }) => {
    for (let i = 0; i < 12; i += 1) await session(db, tenantId, `r${i}`, `2026-03-10T${String(i).padStart(2, '0')}:00:00.000Z`);
    const dash = await db.aggregateAgentTracingDashboard({ from: '2026-03-10T00:00:00.000Z', to: '2026-03-11T00:00:00.000Z' });
    return dash.recentSessions.map((s) => s.sessionId);
  });

  scenario('window bounds are inclusive on from and to', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const total = async (from: string, to: string) => (await db.aggregateAgentTracingDashboard({ from, to })).analytics.totals.sessionsCount;
    return {
      both: await total('2026-03-11T00:00:00.000Z', '2026-03-11T05:00:00.000Z'),
      justAfter: await total('2026-03-11T00:00:00.001Z', '2026-03-11T05:00:00.000Z'),
      justBefore: await total('2026-03-11T00:00:00.000Z', '2026-03-11T04:59:59.999Z'),
    };
  });

  scenario('an empty range answers an empty dashboard', async (db, { tenantId }) => {
    await seed(db, tenantId);
    return db.aggregateAgentTracingDashboard({ from: '2031-01-01T00:00:00.000Z', to: '2031-01-02T00:00:00.000Z' });
  });

  scenario('list sessions: filters and total', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const ids = async (filters: Record<string, unknown>, projectId?: string) => {
      const out = await db.listAgentTracingSessions(filters, projectId);
      return { total: out.total, ids: out.sessions.map((s) => s.sessionId) };
    };
    return {
      all: await ids({}),
      p1: await ids({}, 'p1'),
      status: await ids({ status: 'error' }),
      agent: await ids({ agentName: 'support' }),
      limit: await ids({ limit: 2 }),
    };
  });
});

// ── Model usage logs and the agent turn ledger ───────────────────────────────

describeDifferential('Model usage logs: analytics', (scenario) => {
  interface Spec { at: string; modelKey?: string; status?: 'success' | 'error'; latencyMs?: number; cost?: number; cached?: number; tokens?: number; cacheHit?: boolean; projectId?: string; tenantId?: string; turn?: [string, string]; route?: string; routerKey?: string }

  const log = (db: DatabaseProvider, tenantId: string, spec: Spec) => at(spec.at, () => db.createModelUsageLog({
    tenantId: spec.tenantId ?? tenantId, projectId: spec.projectId ?? 'p1', modelKey: spec.modelKey ?? 'm-a', requestId: `r-${spec.at}`, route: spec.route ?? 'chat.completions',
    status: spec.status ?? 'success', providerRequest: {}, providerResponse: {}, inputTokens: 10, outputTokens: 5, totalTokens: spec.tokens ?? 15,
    ...(spec.cached !== undefined ? { cachedInputTokens: spec.cached } : {}),
    ...(spec.latencyMs !== undefined ? { latencyMs: spec.latencyMs } : {}),
    ...(spec.cacheHit !== undefined ? { cacheHit: spec.cacheHit } : {}),
    ...(spec.cost !== undefined ? { pricingSnapshot: { currency: 'USD', inputTokenPer1M: 1, outputTokenPer1M: 2, totalCost: spec.cost, inputCost: spec.cost / 2, outputCost: spec.cost / 2 } } : {}),
    ...(spec.turn ? { conversationId: spec.turn[0], turnId: spec.turn[1] } : {}),
    ...(spec.routerKey ? { routing: { routerKey: spec.routerKey, role: 'child' } } : {}),
  } as never));

  const seed = async (db: DatabaseProvider, tenantId: string) => {
    for (const spec of [
      { at: '2026-03-10T21:30:00.000Z', latencyMs: 100, cost: 0.1, cacheHit: true, cached: 4 },
      { at: '2026-03-10T23:59:59.999Z', status: 'error' as const, latencyMs: 200, cost: 0.2, cacheHit: false },
      { at: '2026-03-11T00:00:00.000Z', cost: 0.3 },
      { at: '2026-03-11T02:15:00.000Z', latencyMs: 300, cost: 0.1, tokens: 3_000_000_000 },
      { at: '2026-03-11T23:59:59.999Z', latencyMs: 400 },
      { at: '2026-03-12T00:00:00.000Z', status: 'error' as const, latencyMs: 500, cost: 0.7 },
      { at: '2026-03-12T05:00:00.000Z', projectId: 'p2', latencyMs: 50, cost: 0.2 },
      { at: '2026-03-11T10:00:00.000Z', modelKey: 'm-b', latencyMs: 10, cost: 5 },
      { at: '2026-03-11T10:00:00.000Z', tenantId: 'other-tenant', latencyMs: 9999, cost: 99 },
    ] satisfies Spec[]) await log(db, tenantId, spec);
  };

  const RANGE = { from: new Date('2026-03-10T00:00:00.000Z'), to: new Date('2026-03-12T23:59:59.999Z') };

  scenario('aggregate: totals, success/error, tokens, cache hits, average latency over rows that have one', async (db, { tenantId }) => {
    await seed(db, tenantId);
    return db.aggregateModelUsage('m-a', { ...RANGE, groupBy: 'day' });
  }, { strictNull: true });

  scenario('aggregate without groupBy: does it answer a daily timeseries?', async (db, { tenantId }) => {
    await seed(db, tenantId);
    return (await db.aggregateModelUsage('m-a', RANGE)).timeseries ?? 'none';
  }, { strictNull: true, knownDiff: { sqlite: 'without groupBy MongoDB defaults to a daily timeseries (unit = options.groupBy ?? "day"), SQLite answers no timeseries' } });

  scenario('aggregate: cost summary adds decimal costs', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const agg = await db.aggregateModelUsage('m-a', { ...RANGE, groupBy: 'day' });
    return { cost: JSON.stringify(agg.costSummary), types: typesOf(agg) };
  });

  scenario('aggregate in project p1 / p2 / unknown model', async (db, { tenantId }) => {
    await seed(db, tenantId);
    return {
      p1: await db.aggregateModelUsage('m-a', { ...RANGE, groupBy: 'day' }, 'p1'),
      p2: await db.aggregateModelUsage('m-a', { ...RANGE, groupBy: 'day' }, 'p2'),
      ghost: await db.aggregateModelUsage('ghost', { ...RANGE, groupBy: 'day' }),
    };
  }, { strictNull: true });

  for (const groupBy of ['hour', 'day', 'month'] as const) {
    scenario(`aggregate timeseries by ${groupBy}`, async (db, { tenantId }) => {
      await seed(db, tenantId);
      const agg = await db.aggregateModelUsage('m-a', { ...RANGE, groupBy });
      return agg.timeseries;
    }, { strictNull: true });
  }

  scenario('aggregate window is inclusive on both ends', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const n = async (from: string, to: string) => (await db.aggregateModelUsage('m-a', { from: new Date(from), to: new Date(to) })).totalCalls;
    return {
      both: await n('2026-03-11T00:00:00.000Z', '2026-03-11T23:59:59.999Z'),
      afterOneMs: await n('2026-03-11T00:00:00.001Z', '2026-03-11T23:59:59.999Z'),
      beforeOneMs: await n('2026-03-11T00:00:00.000Z', '2026-03-11T23:59:59.998Z'),
      noWindow: (await db.aggregateModelUsage('m-a')).totalCalls,
    };
  });

  scenario('list logs: newest first, skip / limit, window, project', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const key = async (opts: Parameters<DatabaseProvider['listModelUsageLogs']>[1], project?: string) => (await db.listModelUsageLogs('m-a', opts, project)).map((l) => l.createdAt?.toISOString());
    return {
      all: await key({}),
      page2: await key({ skip: 2, limit: 2 }),
      window: await key({ from: new Date('2026-03-11T00:00:00.000Z'), to: new Date('2026-03-11T23:59:59.999Z') }),
      p2: await key({}, 'p2'),
    };
  });

  scenario('the agent turn ledger sums its calls, in decimals, and ignores other turns', async (db, { tenantId }) => {
    const turn: [string, string] = ['conv-1', 'turn-1'];
    await log(db, tenantId, { at: '2026-03-10T10:00:00.000Z', cost: 0.1, turn, cached: 4, latencyMs: 5 });
    await log(db, tenantId, { at: '2026-03-10T10:00:01.000Z', cost: 0.2, turn, status: 'error' });
    await log(db, tenantId, { at: '2026-03-10T10:00:02.000Z', turn, tokens: 3_000_000_000 });
    await log(db, tenantId, { at: '2026-03-10T10:00:03.000Z', cost: 7, turn: ['conv-1', 'turn-2'] });
    await log(db, tenantId, { at: '2026-03-10T10:00:04.000Z', cost: 8, turn: ['conv-2', 'turn-1'] });
    await log(db, tenantId, { at: '2026-03-10T10:00:05.000Z', cost: 9, turn, projectId: 'p2' });
    const summary = await db.summarizeModelUsageForTurn('conv-1', 'turn-1');
    return {
      all: summary,
      cost: String(summary.costUsd),
      p1: await db.summarizeModelUsageForTurn('conv-1', 'turn-1', 'p1'),
      p2: await db.summarizeModelUsageForTurn('conv-1', 'turn-1', 'p2'),
      none: await db.summarizeModelUsageForTurn('conv-x', 'turn-x'),
      types: typesOf(summary),
    };
  }, { keepDates: true });

  scenario('routed usage rows: only the router, newest first, no payloads', async (db, { tenantId }) => {
    await log(db, tenantId, { at: '2026-03-10T10:00:00.000Z', routerKey: 'r1', route: 'chat.completions.router', cost: 0.1 });
    await log(db, tenantId, { at: '2026-03-10T11:00:00.000Z', routerKey: 'r1', route: 'chat.completions.router', cost: 0.2 });
    await log(db, tenantId, { at: '2026-03-10T12:00:00.000Z', routerKey: 'r2', route: 'chat.completions.router' });
    const rows = await db.listRoutedUsageLogs('r1', { from: new Date('2026-03-10T00:00:00Z'), to: new Date('2026-03-11T00:00:00Z') });
    return rows.map((r) => ({ at: r.createdAt?.toISOString(), request: r.providerRequest, response: r.providerResponse, cost: r.pricingSnapshot?.totalCost }));
  }, { strictNull: true });
});

// ── External model pricing ───────────────────────────────────────────────────

describeDifferential('External model pricing', (scenario) => {
  const price = (input: number) => ({ currency: 'USD', inputTokenPer1M: input, outputTokenPer1M: input * 4 });

  scenario('upsert is case-insensitive: one row, the latest spelling is kept for display', async (db, { tenantId }) => {
    await db.upsertExternalModelPricing({ tenantId, modelName: 'GPT-4o', pricing: price(1) });
    await db.upsertExternalModelPricing({ tenantId, modelName: 'gpt-4O', pricing: price(2) });
    await db.upsertExternalModelPricing({ tenantId, modelName: ' gpt-4o ', pricing: price(3) });
    return (await db.listExternalModelPricing()).map((e) => ({ name: e.modelName, normalized: e.normalizedName, input: e.pricing.inputTokenPer1M, project: e.projectId }));
  });

  scenario('the same name in two projects and tenant-wide are three rows; a project list includes tenant-wide', async (db, { tenantId }) => {
    await db.upsertExternalModelPricing({ tenantId, modelName: 'Llama', pricing: price(1) });
    await db.upsertExternalModelPricing({ tenantId, projectId: 'p1', modelName: 'llama', pricing: price(2) });
    await db.upsertExternalModelPricing({ tenantId, projectId: 'p2', modelName: 'LLAMA', pricing: price(3) });
    const names = (rows: Awaited<ReturnType<DatabaseProvider['listExternalModelPricing']>>) => rows.map((e) => `${e.projectId ?? ''}:${e.pricing.inputTokenPer1M}`).sort();
    return { all: names(await db.listExternalModelPricing()), p1: names(await db.listExternalModelPricing('p1')), p3: names(await db.listExternalModelPricing('p3')) };
  });

  scenario('versions and updatedBy round-trip; an update without versions keeps them', async (db, { tenantId }) => {
    const versions = [{ effectiveFrom: '2026-01-01', pricing: price(1) }, { effectiveFrom: '2026-03-01', pricing: price(2) }];
    await db.upsertExternalModelPricing({ tenantId, modelName: 'Claude', pricing: price(2), versions: versions as never, updatedBy: 'u1' });
    await db.upsertExternalModelPricing({ tenantId, modelName: 'claude', pricing: price(5), updatedBy: 'u2' });
    return (await db.listExternalModelPricing()).map((e) => ({ versions: e.versions ?? 'cleared', input: e.pricing.inputTokenPer1M, updatedBy: (e as { updatedBy?: string }).updatedBy }));
  }, { strictNull: true });

  scenario('delete is case-insensitive and scoped to the project; answers whether it deleted', async (db, { tenantId }) => {
    await db.upsertExternalModelPricing({ tenantId, modelName: 'Mixtral', pricing: price(1) });
    await db.upsertExternalModelPricing({ tenantId, projectId: 'p1', modelName: 'Mixtral', pricing: price(2) });
    const out = {
      wrongProject: await db.deleteExternalModelPricing('mixtral', 'p9'),
      project: await db.deleteExternalModelPricing('MIXTRAL', 'p1'),
      again: await db.deleteExternalModelPricing('mixtral', 'p1'),
      tenantWide: await db.deleteExternalModelPricing('MiXtRaL'),
      left: (await db.listExternalModelPricing()).length,
    };
    return out;
  });

  scenario('Turkish and accented names fold the same way on every provider', async (db, { tenantId }) => {
    await db.upsertExternalModelPricing({ tenantId, modelName: 'İSTANBUL-Model', pricing: price(1) });
    await db.upsertExternalModelPricing({ tenantId, modelName: 'i̇stanbul-model', pricing: price(2) });
    await db.upsertExternalModelPricing({ tenantId, modelName: 'ÉCOLE', pricing: price(3) });
    await db.upsertExternalModelPricing({ tenantId, modelName: 'école', pricing: price(4) });
    return (await db.listExternalModelPricing()).map((e) => ({ normalized: e.normalizedName, input: e.pricing.inputTokenPer1M })).sort((a, b) => a.normalized.localeCompare(b.normalized));
  });

  scenario('20 parallel upserts of one name leave one row', async (db, { tenantId }) => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => db.upsertExternalModelPricing({ tenantId, modelName: i % 2 ? 'RACE' : 'race', pricing: price(i + 1) })));
    return (await db.listExternalModelPricing()).length;
  });
});

// ── Vector query log ─────────────────────────────────────────────────────────

describeDifferential('Vector query log analytics', (scenario) => {
  const log = (db: DatabaseProvider, tenantId: string, iso: string, over: Record<string, unknown> = {}) => db.createVectorQueryLog({
    tenantId, projectId: 'p1', providerKey: 'prov', indexKey: 'idx', topK: 5, matchCount: 3, latencyMs: 10, filterApplied: false, timestamp: new Date(iso), ...over,
  } as never);

  const seed = async (db: DatabaseProvider, tenantId: string) => {
    await log(db, tenantId, '2026-03-10T21:30:00.000Z', { latencyMs: 10, avgScore: 0.5 });
    await log(db, tenantId, '2026-03-10T23:59:59.999Z', { latencyMs: 20, avgScore: 0.75, filterApplied: true, topK: 10 });
    await log(db, tenantId, '2026-03-11T00:00:00.000Z', { latencyMs: 31, topK: 10 });
    await log(db, tenantId, '2026-03-11T12:00:00.000Z', { latencyMs: 40, avgScore: 0.25, topK: 3, filterApplied: true });
    await log(db, tenantId, '2026-03-12T05:00:00.000Z', { latencyMs: 1000, indexKey: 'other-index' });
    await log(db, 'other-tenant', '2026-03-11T12:00:00.000Z', { latencyMs: 9999 });
  };

  scenario('daily rows, totals and top-k distribution of one index', async (db, { tenantId }) => {
    await seed(db, tenantId);
    return db.aggregateVectorQueryStats({ indexKey: 'idx', from: new Date('2026-03-10T00:00:00Z'), to: new Date('2026-03-12T23:59:59.999Z') });
  }, { strictNull: true });

  scenario('the window is inclusive on both ends', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const total = async (from: string, to: string) => (await db.aggregateVectorQueryStats({ indexKey: 'idx', from: new Date(from), to: new Date(to) })).totals.totalQueries;
    return {
      both: await total('2026-03-11T00:00:00.000Z', '2026-03-11T12:00:00.000Z'),
      afterOneMs: await total('2026-03-11T00:00:00.001Z', '2026-03-11T12:00:00.000Z'),
      beforeOneMs: await total('2026-03-11T00:00:00.000Z', '2026-03-11T11:59:59.999Z'),
    };
  });

  scenario('averages are numbers; an index with no queries answers zeros and null', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const stats = await db.aggregateVectorQueryStats({ indexKey: 'idx', from: new Date('2026-03-10T00:00:00Z'), to: new Date('2026-03-12T23:59:59.999Z') });
    const none = await db.aggregateVectorQueryStats({ indexKey: 'ghost', from: new Date('2026-03-10T00:00:00Z'), to: new Date('2026-03-12T23:59:59.999Z') });
    return { types: typesOf(stats), none };
  }, { strictNull: true });

  scenario('the day of a query is its UTC day', async (db, { tenantId }) => {
    await log(db, tenantId, '2026-03-10T23:59:59.999Z');
    await log(db, tenantId, '2026-03-11T00:00:00.000Z');
    const stats = await db.aggregateVectorQueryStats({ indexKey: 'idx', from: new Date('2026-03-10T00:00:00Z'), to: new Date('2026-03-12T00:00:00Z') });
    return stats.daily.map((d) => ({ date: d.date, queries: d.queryCount }));
  });
});

// ── Invariants that are not comparisons ──────────────────────────────────────

describeForEachProvider('Analytics: concurrency invariants', (getDb) => {
  async function fresh() {
    const db = getDb();
    const slug = `an-${Math.random().toString(36).slice(2, 8)}`;
    const dbName = `tenant_${slug.replace(/-/g, '_')}`;
    const tenant = await db.createTenant({ companyName: 'An', slug, dbName, licenseType: 'FREE', ownerId: 'o' });
    await db.switchToTenant(dbName);
    return { db, tenantId: String(tenant._id) };
  }

  it('usage daily: 50 concurrent upserts of one key sum exactly and leave one row', async () => {
    const { db, tenantId } = await fresh();
    await Promise.all(Array.from({ length: 50 }, () => db.incrementUsageDaily([{ ...usageBase(tenantId), day: '2026-03-10', requests: 1, totalTokens: 1_000_000_000, costUsd: 0.5 }])));
    const rows = await db.listUsageDaily({ limit: 10 });
    expect(rows).toHaveLength(1);
    expect(rows[0].requests).toBe(50);
    expect(rows[0].totalTokens).toBe(50_000_000_000);
    expect(rows[0].costUsd).toBe(25);
  });

  it('entity metrics: 50 concurrent increments sum exactly; the max counter is the largest value', async () => {
    const { db, tenantId } = await fresh();
    await Promise.all(Array.from({ length: 50 }, (_, i) => db.incrementEntityMetrics([em(tenantId, { requests: 2, latencyMsMax: i }) as never])));
    const [row] = await db.aggregateEntityMetrics({ tenantId, ...EM_RANGE, groupBy: ['entityKey'] });
    expect(row.requests).toBe(100);
    expect(row.latencyMsMax).toBe(49);
  });

  it('external pricing: concurrent upserts under different cases leave exactly one row', async () => {
    const { db, tenantId } = await fresh();
    await Promise.all(Array.from({ length: 30 }, (_, i) => db.upsertExternalModelPricing({ tenantId, modelName: i % 3 ? 'Race' : 'RACE', pricing: { inputTokenPer1M: i, outputTokenPer1M: i } })));
    expect(await db.listExternalModelPricing()).toHaveLength(1);
  });
});

void sleep;
