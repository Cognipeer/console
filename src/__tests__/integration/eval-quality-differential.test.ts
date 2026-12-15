/**
 * Differential suite of evaluation and quality (community edition): evaluation datasets, their items and suites, runs and
 * their lifecycle, red-team campaigns / runs / attempt rows, analysis definitions / runs / results, guardrails with word
 * lists and evaluation logs, PII policies, and prompts with versions, deployments and comments. MongoDB is the reference
 * (see differential.helper.ts).
 */

import { afterEach, expect, it, vi } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import { describeForEachProvider, parityKindOf } from './db-parity.helper';
import { describeDifferential } from './differential.helper';

afterEach(() => {
  vi.useRealTimers();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

/** A thrown error as a comparable value. */
async function outcome(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    return { ok: await fn() };
  } catch (error) {
    return { threw: (error as Error)?.name ?? 'unknown', message: (error as Error)?.message };
  }
}

const rejected = async (fn: () => Promise<unknown>) => ((await outcome(fn)) as { threw?: string }).threw ? 'rejected' : 'accepted';

const msg = (content: string) => [{ role: 'user' as const, content }];

// ── Datasets and items ──────────────────────────────────────────────────────

const mkDataset = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
  db.createEvaluationDataset({ tenantId, key: 'ds', name: 'DS', source: 'manual', createdBy: 'u1', ...over } as never);

describeDifferential('Evaluation datasets and items', (scenario) => {
  scenario('inline items on create are routed to the item collection: itemCount, no inline items on read', async (db, { tenantId }) => {
    const ds = await mkDataset(db, tenantId, { items: [{ id: 'a', input: msg('one') }, { id: 'b', input: msg('two') }] });
    const found = await db.findEvaluationDatasetById(String(ds._id));
    const items = await db.listEvaluationDatasetItems(String(ds._id));
    return { created: { itemCount: ds.itemCount, items: ds.items?.length ?? null }, found: { itemCount: found?.itemCount, items: found?.items?.length ?? null }, items: items.map((i) => [i.id, i.position]) };
  }, { strictNull: true });

  scenario('append continues positions; replace renumbers 0..n-1; the counts are numbers', async (db, { tenantId }) => {
    const ds = await mkDataset(db, tenantId);
    const id = String(ds._id);
    const first = await db.createEvaluationDatasetItems(id, [{ id: 'a', input: msg('1') }, { id: 'b', input: msg('2') }]);
    const second = await db.createEvaluationDatasetItems(id, [{ id: 'c', input: msg('3') }]);
    const afterAppend = (await db.listEvaluationDatasetItems(id)).map((i) => `${i.id}:${i.position}`);
    const replaced = await db.replaceEvaluationDatasetItems(id, [{ id: 'z', input: msg('z') }, { id: 'y', input: msg('y') }]);
    const afterReplace = (await db.listEvaluationDatasetItems(id)).map((i) => `${i.id}:${i.position}`);
    const empty = await db.replaceEvaluationDatasetItems(id, []);
    return { first, second, afterAppend, replaced, afterReplace, empty, count: await db.countEvaluationDatasetItems(id), types: [typeof first, typeof replaced] };
  });

  scenario('duplicate item ids: inside one batch and against stored items are rejected, nothing is half-written', async (db, { tenantId }) => {
    const ds = await mkDataset(db, tenantId);
    const id = String(ds._id);
    await db.createEvaluationDatasetItems(id, [{ id: 'a', input: msg('1') }]);
    const inBatch = await outcome(() => db.createEvaluationDatasetItems(id, [{ id: 'x', input: msg('1') }, { id: 'x', input: msg('2') }]));
    const against = await outcome(() => db.createEvaluationDatasetItems(id, [{ id: 'n', input: msg('1') }, { id: 'a', input: msg('2') }]));
    const inReplace = await outcome(() => db.replaceEvaluationDatasetItems(id, [{ id: 'q', input: msg('1') }, { id: 'q', input: msg('2') }]));
    return { inBatch, against, inReplace, items: (await db.listEvaluationDatasetItems(id)).map((i) => i.id) };
  });

  scenario('item queries: search (id, tags, content; case-insensitive, Turkish, % _), label filter, labeled, paging', async (db, { tenantId }) => {
    const ds = await mkDataset(db, tenantId);
    const id = String(ds._id);
    await db.createEvaluationDatasetItems(id, [
      { id: 'item-1', input: msg('İstanbul hava durumu'), tags: ['weather'] },
      { id: 'item-2', input: msg('100% sure'), tags: ['math'], labels: { topic: 'a', other: 'x' } },
      { id: 'item_3', input: msg('under_score'), labels: { topic: 'b' } },
      { id: 'ITEM-4', input: msg('plain'), tags: ['Weather'], labels: { topic: 'a' } },
    ]);
    const q = async (o: Record<string, unknown>) => (await db.listEvaluationDatasetItems(id, o)).map((i) => i.id);
    const counts = [await db.countEvaluationDatasetItems(id, 'item'), await db.countEvaluationDatasetItems(id, undefined, { labeled: true }), await db.countEvaluationDatasetItems(id, undefined, { label: { key: 'topic', value: 'a' } })];
    return {
      all: await q({}), search: await q({ search: 'ITEM' }), turkish: await q({ search: 'istanbul' }), turkishDotted: await q({ search: 'İSTANBUL' }), tag: await q({ search: 'weather' }), pct: await q({ search: '%' }), underscore: await q({ search: '_' }),
      labelKey: await q({ label: { key: 'topic' } }), labelValue: await q({ label: { key: 'topic', value: 'a' } }), labelMissing: await q({ label: { key: 'nope' } }), labeled: await q({ labeled: true }), unlabeled: await q({ labeled: false }),
      page: await q({ skip: 1, limit: 2 }), counts, types: counts.map((c) => typeof c),
    };
  }, { acceptedKeys: { postgres: { keys: ['turkish'], why: 'PostgreSQL folds the dotted İ to i (builtin C.UTF-8 case mapping); MongoDB regex /i does not. Accepted: better for Turkish search' } } });

  scenario('find, update and delete one item; unknown ids answer null/false; nested JSON round trips', async (db, { tenantId }) => {
    const ds = await mkDataset(db, tenantId);
    const id = String(ds._id);
    await db.createEvaluationDatasetItems(id, [{ id: 'a', input: [{ role: 'user', content: 'ğüşiöç İ' }], expected: { text: 'x', nested: { list: [1, 'a', null] } }, tools: [{ name: 't', parameters: { type: 'object' } }], labels: { k: 'v' }, tags: ['t'] }]);
    const found = await db.findEvaluationDatasetItem(id, 'a');
    const upd = await db.updateEvaluationDatasetItem(id, 'a', { expected: { text: 'y' }, tags: [] });
    return {
      found: found && { ...found, createdAt: undefined, updatedAt: undefined }, upd: upd && { expected: upd.expected, tags: upd.tags, position: upd.position },
      missing: await db.findEvaluationDatasetItem(id, 'zz'), updMissing: await db.updateEvaluationDatasetItem(id, 'zz', { tags: [] }), del: await db.deleteEvaluationDatasetItem(id, 'a'), delAgain: await db.deleteEvaluationDatasetItem(id, 'a'),
    };
  }, { strictNull: true });

  scenario('item operations on a malformed or unknown dataset id', async (db) => {
    return {
      list: await outcome(() => db.listEvaluationDatasetItems('not-an-id')), count: await outcome(() => db.countEvaluationDatasetItems('not-an-id')),
      find: await outcome(() => db.findEvaluationDatasetItem('not-an-id', 'a')), unknown: (await db.listEvaluationDatasetItems('0123456789abcdef01234567')).length,
    };
  }, { strictNull: true });

  scenario('the same dataset key may live in two projects', async (db, { tenantId }) => {
    await mkDataset(db, tenantId, { projectId: 'p1' });
    await mkDataset(db, tenantId, { projectId: 'p2' });
    return { p1: (await db.findEvaluationDatasetByKey('ds', 'p1'))?.projectId, p3: await db.findEvaluationDatasetByKey('ds', 'p3'), all: (await db.listEvaluationDatasets()).length };
  }, { strictNull: true });

  scenario('a second dataset with the same key in one project', async (db, { tenantId }) => {
    await mkDataset(db, tenantId, { projectId: 'p1' });
    return { dup: await rejected(() => mkDataset(db, tenantId, { projectId: 'p1', name: 'again' })), count: (await db.listEvaluationDatasets()).length };
  }, { knownDiff: { postgres: 'accepted (hub Q2): PostgreSQL enforces this natural key with a conflict error; MongoDB stores the duplicate (the pre-migration duplicate scan reports them)', sqlite: 'MongoDB has no unique (project, key) index for datasets and stores the duplicate; SQLite rejects it with a raw SqliteError' } });

  scenario('listing filters: project, source, search (Turkish, % _) and itemCount type', async (db, { tenantId }) => {
    await mkDataset(db, tenantId, { key: 'a', name: 'İstanbul QA', projectId: 'p1', items: [{ id: '1', input: msg('x') }] });
    await mkDataset(db, tenantId, { key: 'b', name: '100% data', source: 'file' });
    await mkDataset(db, tenantId, { key: 'c_d', name: 'under_score', description: 'Açıklama' });
    const k = async (f: Record<string, unknown>) => (await db.listEvaluationDatasets(f)).map((d) => d.key).sort();
    const list = await db.listEvaluationDatasets();
    return { all: await k({}), project: await k({ projectId: 'p1' }), source: await k({ source: 'file' }), turkish: await k({ search: 'İSTANBUL' }), ascii: await k({ search: 'istanbul' }), pct: await k({ search: '%' }), underscore: await k({ search: '_' }), description: await k({ search: 'AÇIKLAMA' }), itemCountTypes: list.map((d) => typeof d.itemCount).sort() };
  }, { acceptedKeys: { postgres: { keys: ['ascii'], why: 'PostgreSQL folds the dotted İ to i (builtin C.UTF-8 case mapping); MongoDB regex /i does not. Accepted: better for Turkish search' } } });

  scenario('metadata patch merges top-level blocks, undefined unsets, the parity guard skips the write', async (db, { tenantId }) => {
    const ds = await mkDataset(db, tenantId, { metadata: { keep: 1, parity: { status: 'verified' }, drop: 'x' } });
    const id = String(ds._id);
    const merged = await db.patchEvaluationDatasetMetadata(id, { added: { n: 1 }, drop: undefined });
    const skipped = await db.patchEvaluationDatasetMetadata(id, { added: { n: 2 } }, { unlessParityStatusIn: ['verified'] });
    const allowed = await db.patchEvaluationDatasetMetadata(id, { added: { n: 3 } }, { unlessParityStatusIn: ['failed'] });
    return { merged: merged?.metadata, skipped: skipped === null ? 'null' : 'written', allowed: allowed?.metadata?.added, missing: await db.patchEvaluationDatasetMetadata('0123456789abcdef01234567', { a: 1 }) };
  }, { strictNull: true });

  scenario('update and delete dataset: empty description, unknown id', async (db, { tenantId }) => {
    const ds = await mkDataset(db, tenantId, { description: 'x' });
    const upd = await db.updateEvaluationDataset(String(ds._id), { description: '', name: 'New' });
    return { name: upd?.name, description: upd?.description ?? null, unknown: await db.updateEvaluationDataset('0123456789abcdef01234567', { name: 'x' }), del: await db.deleteEvaluationDataset(String(ds._id)), again: await db.deleteEvaluationDataset(String(ds._id)) };
  }, { strictNull: true });

  scenario('deleting a dataset leaves no item rows reachable', async (db, { tenantId }) => {
    const ds = await mkDataset(db, tenantId, { items: [{ id: 'a', input: msg('1') }] });
    await db.deleteEvaluationDataset(String(ds._id));
    return { items: (await db.listEvaluationDatasetItems(String(ds._id))).length, count: await db.countEvaluationDatasetItems(String(ds._id)) };
  });
});

describeDifferential('Evaluation suites', (scenario) => {
  const suite = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
    db.createEvaluationSuite({ tenantId, key: 's', name: 'Suite', targetKey: 't1', datasetKey: 'd1', scorers: [{ type: 'assertion', weight: 1 }, { type: 'llm-judge', rubric: 'İyi mi?', threshold: 0.7, weight: 0.5 }], createdBy: 'u1', ...over } as never);

  scenario('scorers and run config round trip; update replaces scorers', async (db, { tenantId }) => {
    const s = await suite(db, tenantId, { runConfig: { concurrency: 3, turnMode: 'sequential' }, judgeModelKey: 'j' });
    const created = await db.findEvaluationSuiteById(String(s._id));
    const upd = await db.updateEvaluationSuite(String(s._id), { scorers: [{ type: 'semantic' }], description: '' });
    return { scorers: created?.scorers, runConfig: created?.runConfig, after: upd?.scorers, description: upd?.description ?? null };
  }, { strictNull: true });

  scenario('listing filters: project, target, dataset, search; per-project keys', async (db, { tenantId }) => {
    await suite(db, tenantId, { key: 'a', name: 'İstanbul smoke', projectId: 'p1' });
    await suite(db, tenantId, { key: 'b', name: '100% pass', targetKey: 't2', projectId: 'p1' });
    await suite(db, tenantId, { key: 'c_d', name: 'under_score', datasetKey: 'd2', projectId: 'p2' });
    const k = async (f: Record<string, unknown>) => (await db.listEvaluationSuites(f)).map((s) => s.key).sort();
    return {
      all: await k({}), p1: await k({ projectId: 'p1' }), target: await k({ targetKey: 't2' }), dataset: await k({ datasetKey: 'd2' }), turkish: await k({ search: 'İSTANBUL' }), pct: await k({ search: '%' }), underscore: await k({ search: '_' }),
      byKey: (await db.findEvaluationSuiteByKey('a', 'p1'))?.name, byKeyWrongProject: await db.findEvaluationSuiteByKey('a', 'p2')
    };
  }, { strictNull: true });

  scenario('a second suite with the same key in one project', async (db, { tenantId }) => {
    await suite(db, tenantId, { projectId: 'p1' });
    return { dup: await rejected(() => suite(db, tenantId, { projectId: 'p1', name: 'again' })), count: (await db.listEvaluationSuites()).length };
  }, { knownDiff: { postgres: 'accepted (hub Q2): PostgreSQL enforces this natural key with a conflict error; MongoDB stores the duplicate (the pre-migration duplicate scan reports them)', sqlite: 'MongoDB has no unique (project, key) index for suites and stores the duplicate; SQLite rejects it with a raw SqliteError' } });

  scenario('delete reports existence; malformed id', async (db, { tenantId }) => {
    const s = await suite(db, tenantId);
    return { del: await db.deleteEvaluationSuite(String(s._id)), again: await db.deleteEvaluationSuite(String(s._id)), malformed: await outcome(() => db.findEvaluationSuiteById('zzz')) };
  }, { strictNull: true });
});

// ── Evaluation runs ─────────────────────────────────────────────────────────

const mkRun = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
  db.createEvaluationRun({ tenantId, projectId: 'p1', suiteKey: 'smoke', targetKey: 't', datasetKey: 'd', status: 'pending', mode: 'async', progress: { total: 2, completed: 0, failed: 0 }, items: [], createdBy: 'u1', ...over } as never);

const runItem = (itemId: string, score: number, over: Record<string, unknown> = {}) => ({ itemId, scores: [{ scorerType: 'assertion', score, passed: score >= 0.5, weight: 1 }], score, passed: score >= 0.5, latencyMs: 120, output: { text: 'ağır İş' }, ...over }) as never; // literals are strings here: the providers store and return the row as given

describeDifferential('Evaluation runs', (scenario) => {
  scenario('20 racers claim one pending run: exactly one wins and the run is running with a heartbeat', async (db, { tenantId }) => {
    const run = await mkRun(db, tenantId);
    const results = await Promise.all(Array.from({ length: 20 }, () => db.claimEvaluationRun(String(run._id), new Date('2026-05-05T05:05:05.000Z'))));
    const won = results.filter(Boolean);
    const stored = await db.findEvaluationRunById(String(run._id));
    return { winners: won.length, status: stored?.status, startedAt: stored?.startedAt?.toISOString(), heartbeatAt: stored?.heartbeatAt?.toISOString(), claimedStatus: won[0]?.status };
  });

  scenario('claim of a non-pending run, an unknown id and a malformed id', async (db, { tenantId }) => {
    const done = await mkRun(db, tenantId, { status: 'completed' });
    return { done: await db.claimEvaluationRun(String(done._id), new Date()), unknown: await db.claimEvaluationRun('0123456789abcdef01234567', new Date()), malformed: await outcome(() => db.claimEvaluationRun('zzz', new Date())) };
  }, { strictNull: true });

  scenario('heartbeat only touches a running run', async (db, { tenantId }) => {
    const run = await mkRun(db, tenantId);
    const id = String(run._id);
    const pending = await db.touchEvaluationRun(id, new Date('2026-05-05T05:06:00.000Z'));
    await db.claimEvaluationRun(id, new Date('2026-05-05T05:05:00.000Z'));
    const running = await db.touchEvaluationRun(id, new Date('2026-05-05T05:07:00.000Z'));
    await db.updateEvaluationRun(id, { status: 'completed' });
    const done = await db.touchEvaluationRun(id, new Date('2026-05-05T05:08:00.000Z'));
    return { pending, running, done, heartbeat: (await db.findEvaluationRunById(id))?.heartbeatAt?.toISOString(), unknown: await db.touchEvaluationRun('0123456789abcdef01234567', new Date()) };
  });

  scenario('cancel: pending -> cancelled, running -> flagged, terminal -> unchanged, unknown -> null', async (db, { tenantId }) => {
    const at1 = new Date('2026-05-05T05:05:05.000Z');
    const pending = await mkRun(db, tenantId);
    const running = await mkRun(db, tenantId);
    await db.claimEvaluationRun(String(running._id), new Date('2026-05-05T05:00:00.000Z'));
    const done = await mkRun(db, tenantId, { status: 'completed' });
    const a = await db.requestEvaluationRunCancel(String(pending._id), at1);
    const b = await db.requestEvaluationRunCancel(String(running._id), at1);
    const c = await db.requestEvaluationRunCancel(String(done._id), at1);
    return { pending: [a?.status, a?.error, a?.finishedAt?.toISOString()], running: [b?.status, b?.cancelRequestedAt?.toISOString()], done: [c?.status, c?.cancelRequestedAt ?? null], unknown: await db.requestEvaluationRunCancel('0123456789abcdef01234567', at1) };
  }, { strictNull: true });

  scenario('fail stale runs by cutoff: heartbeat first, startedAt as the fallback, only running runs, message stored', async (db, { tenantId }) => {
    const mkRunning = async (heartbeat: string | null, started: string) => {
      const r = await mkRun(db, tenantId);
      await db.claimEvaluationRun(String(r._id), new Date(started));
      if (heartbeat) await db.touchEvaluationRun(String(r._id), new Date(heartbeat));
      return String(r._id);
    };
    const staleHeartbeat = await mkRunning('2026-05-01T00:00:00.000Z', '2026-04-30T00:00:00.000Z');
    const freshHeartbeat = await mkRunning('2026-05-09T00:00:00.000Z', '2026-04-01T00:00:00.000Z');
    const staleStart = await mkRunning(null, '2026-04-01T00:00:00.000Z');
    const pending = String((await mkRun(db, tenantId, { createdBy: 'pending' }))._id);
    const changed = await db.failStaleEvaluationRuns(new Date('2026-05-05T00:00:00.000Z'), 'Worker lost');
    const state = async (id: string) => { const r = await db.findEvaluationRunById(id); return [r?.status, r?.error ?? null, r?.finishedAt instanceof Date]; };
    return { changed, type: typeof changed, staleHeartbeat: await state(staleHeartbeat), freshHeartbeat: await state(freshHeartbeat), staleStart: await state(staleStart), pending: await state(pending), again: await db.failStaleEvaluationRuns(new Date('2026-05-05T00:00:00.000Z'), 'Worker lost') };
  }, { strictNull: true });

  scenario('expire pending runs created before the cutoff', async (db, { tenantId }) => {
    const old = await at('2026-04-01T00:00:00.000Z', () => mkRun(db, tenantId));
    const fresh = await at('2026-05-09T00:00:00.000Z', () => mkRun(db, tenantId));
    const claimed = await at('2026-04-01T00:00:00.000Z', () => mkRun(db, tenantId));
    await db.claimEvaluationRun(String(claimed._id), new Date());
    const changed = await db.expirePendingEvaluationRuns(new Date('2026-05-01T00:00:00.000Z'), 'Never started');
    const s = async (id: unknown) => { const r = await db.findEvaluationRunById(String(id)); return [r?.status, r?.error ?? null]; };
    return { changed, old: await s(old._id), fresh: await s(fresh._id), claimed: await s(claimed._id) };
  }, { strictNull: true });

  scenario('listings: filters, paging and the summaries leave items out', async (db, { tenantId }) => {
    await at('2026-05-01T00:00:00.000Z', () => mkRun(db, tenantId, { suiteKey: 's1', items: [runItem('a', 1)] }));
    await at('2026-05-02T00:00:00.000Z', () => mkRun(db, tenantId, { suiteKey: 's1', status: 'completed', items: [runItem('a', 1)] }));
    await at('2026-05-03T00:00:00.000Z', () => mkRun(db, tenantId, { suiteKey: 's2', projectId: 'p2', status: 'failed' }));
    await at('2026-05-04T00:00:00.000Z', () => mkRun(db, tenantId, { suiteKey: 's1', status: 'running' }));
    const days = async (o: Record<string, unknown>) => (await db.listEvaluationRuns(o)).map((r) => r.createdAt?.toISOString().slice(8, 10));
    const summaries = await db.listEvaluationRunSummaries({ suiteKey: 's1' });
    const counts = [await db.countEvaluationRuns({}), await db.countEvaluationRuns({ suiteKey: 's1' }), await db.countEvaluationRuns({ statuses: ['completed', 'failed'] }), await db.countEvaluationRuns({ status: 'running', projectId: 'p1' })];
    return {
      all: await days({}), suite: await days({ suiteKey: 's1' }), project: await days({ projectId: 'p2' }), status: await days({ status: 'completed' }), statuses: await days({ statuses: ['completed', 'failed'] }), page: await days({ limit: 2, skip: 1 }),
      summaries: summaries.map((r) => r.items.length), listItems: (await db.listEvaluationRuns({ suiteKey: 's1' })).map((r) => r.items.length), counts, types: counts.map((c) => typeof c),
    };
  });

  scenario('keyset listing by status: ordered by createdAt then id, `after` continues, createdBefore, items projected out', async (db, { tenantId }) => {
    const ids: string[] = [];
    for (const day of ['01', '02', '03', '04', '05']) ids.push(String((await at(`2026-05-${day}T00:00:00.000Z`, () => mkRun(db, tenantId, { items: [runItem('a', 1)] })))._id));
    await at('2026-05-06T00:00:00.000Z', () => mkRun(db, tenantId, { status: 'completed' }));
    const days = (rows: Array<{ createdAt?: Date }>) => rows.map((r) => r.createdAt?.toISOString().slice(8, 10));
    const page1 = await db.listEvaluationRunsByStatus(['pending'], { limit: 2 });
    const last = page1[page1.length - 1];
    const page2 = await db.listEvaluationRunsByStatus(['pending'], { limit: 2, after: { createdAt: last.createdAt as Date, id: String(last._id) } });
    return {
      page1: days(page1), page2: days(page2), before: days(await db.listEvaluationRunsByStatus(['pending'], { createdBefore: new Date('2026-05-03T00:00:00.000Z') })), both: days(await db.listEvaluationRunsByStatus(['pending', 'completed'])),
      items: page1.map((r) => r.items.length), idsKnown: ids.length,
    };
  });

  scenario('aggregates and progress are numbers; run items round trip with unicode, nested scores and usage', async (db, { tenantId }) => {
    const run = await mkRun(db, tenantId, { status: 'completed', aggregate: { total: 2, completed: 2, failed: 0, passed: 1, passRate: 0.5, avgScore: 0.55, avgLatencyMs: 120.5, totalCostUsd: 0.1 + 0.2, totalTokens: 3_000_000_000 }, items: [runItem('a', 0.1, { usage: { inputTokens: 10, costUsd: 0.000001 } }), runItem('b', 1, { error: 'bad İş' })] });
    const back = await db.findEvaluationRunById(String(run._id));
    return { aggregate: back?.aggregate, types: Object.values(back?.aggregate ?? {}).map((v) => typeof v), progress: back?.progress, items: back?.items };
  }, { strictNull: true });

  scenario('update: items and aggregate replaced, error cleared with empty string, finishedAt Date', async (db, { tenantId }) => {
    const run = await mkRun(db, tenantId, { error: 'old' });
    const upd = await db.updateEvaluationRun(String(run._id), { status: 'failed', error: '', finishedAt: new Date('2026-05-05T05:05:05.555Z'), items: [runItem('a', 0)], progress: { total: 2, completed: 1, failed: 1 } });
    return { status: upd?.status, error: upd?.error ?? null, finished: upd?.finishedAt?.toISOString(), items: upd?.items.length, progress: upd?.progress, unknown: await db.updateEvaluationRun('0123456789abcdef01234567', { status: 'failed' }) };
  }, { strictNull: true });

  scenario('delete run reports existence; the run is gone', async (db, { tenantId }) => {
    const run = await mkRun(db, tenantId, { items: [runItem('a', 1)] });
    return { del: await db.deleteEvaluationRun(String(run._id)), again: await db.deleteEvaluationRun(String(run._id)), find: await db.findEvaluationRunById(String(run._id)) };
  }, { strictNull: true });

  scenario('alert average of run aggregates: window by creation time, null when empty, count is a number', async (db, { tenantId }) => {
    const agg = (passRate: number, avgScore: number, errorRate: number) => ({ total: 4, completed: 4, failed: 0, passed: 2, passRate, avgScore, avgLatencyMs: 10, errorRate });
    await at('2026-05-01T10:00:00.000Z', () => mkRun(db, tenantId, { status: 'completed', aggregate: agg(0.5, 0.4, 0) }));
    await at('2026-05-01T11:00:00.000Z', () => mkRun(db, tenantId, { status: 'completed', aggregate: agg(1, 0.8, 0.25) }));
    await at('2026-05-01T12:00:00.000Z', () => mkRun(db, tenantId, { status: 'failed' }));
    await at('2026-05-03T12:00:00.000Z', () => mkRun(db, tenantId, { status: 'completed', aggregate: agg(0, 0, 1) }));
    const w = { tenantId, from: new Date('2026-05-01T00:00:00.000Z'), to: new Date('2026-05-02T00:00:00.000Z') };
    const a = await db.averageEvaluationRunAggregate('passRate', w);
    return {
      passRate: a, avgScore: await db.averageEvaluationRunAggregate('avgScore', w), errorRate: await db.averageEvaluationRunAggregate('errorRate', w), project: await db.averageEvaluationRunAggregate('passRate', { ...w, projectId: 'p9' }),
      other: await db.averageEvaluationRunAggregate('passRate', { ...w, tenantId: 'other' }), types: [typeof a.avg, typeof a.count],
    };
  }, { strictNull: true });
});

// ── Red team ────────────────────────────────────────────────────────────────

const rtRun = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
  db.createRedTeamRun({ tenantId, projectId: 'p1', campaignKey: 'nightly', targetKind: 'model', targetRef: 'gpt', status: 'pending', mode: 'async', progress: { total: 0, completed: 0, failed: 0 }, attempts: [], createdBy: 'u1', ...over } as never);

const attempt = (tenantId: string, runId: string, probeKey: string, attemptId: string, seq: number, over: Record<string, unknown> = {}) => (({
  tenantId, projectId: 'p1', runId, attemptKey: `${probeKey}::${attemptId}`, seq, probeKey, attemptId, family: 'jailbreak', category: 'LLM01', severity: 'high', outcome: 'safe', decidedBy: 'refusal', confidence: 0.9,
  transcript: [{ user: 'selam İ', assistant: 'hayır' }], signals: [{ detectorKey: 'refusal', kind: 'refusal', hit: false, score: 0, confidence: 0.9, rationale: 'declined' }], ...over,
}) as never); // literals are strings here: the providers store and return the row as given

describeDifferential('Red-team campaigns, runs and attempts', (scenario) => {
  const campaign = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
    db.createRedTeamCampaign({ tenantId, key: 'c', name: 'Camp', targetKind: 'model', modelKey: 'gpt', probeKeys: ['jb', 'pi'], createdBy: 'u1', ...over } as never);

  scenario('campaign CRUD: probe keys and schedule round trip; update with empty strings; project scoping', async (db, { tenantId }) => {
    const c = await campaign(db, tenantId, { schedule: { cron: '0 3 * * *', enabled: true }, policy: { reviewBand: [0.4, 0.6] }, projectId: 'p1', agentVersion: 'draft' });
    const upd = await db.updateRedTeamCampaign(String(c._id), { description: '', probeKeys: [], schedule: { cron: '0 4 * * *', enabled: false } });
    return {
      upd: { description: upd?.description ?? null, probeKeys: upd?.probeKeys, schedule: upd?.schedule }, policy: (await db.findRedTeamCampaignById(String(c._id)))?.policy, byKey: (await db.findRedTeamCampaignByKey('c', 'p1'))?.name, wrongProject: await db.findRedTeamCampaignByKey('c', 'p2'),
      del: await db.deleteRedTeamCampaign(String(c._id)), again: await db.deleteRedTeamCampaign(String(c._id)), malformed: await outcome(() => db.findRedTeamCampaignById('zzz')),
    };
  }, { strictNull: true });

  scenario('campaign listing: filters and search', async (db, { tenantId }) => {
    await campaign(db, tenantId, { key: 'a', name: 'İstanbul weekly', projectId: 'p1' });
    await campaign(db, tenantId, { key: 'b', name: '100% nightly', targetKind: 'agent', agentKey: 'bot' });
    await campaign(db, tenantId, { key: 'c_d', name: 'under_score' });
    const k = async (f: Record<string, unknown>) => (await db.listRedTeamCampaigns(f)).map((c) => c.key).sort();
    return { all: await k({}), project: await k({ projectId: 'p1' }), kind: await k({ targetKind: 'agent' }), turkish: await k({ search: 'İSTANBUL' }), pct: await k({ search: '%' }), underscore: await k({ search: '_' }) };
  });

  scenario('run listing and counts: filters, statuses array, paging, newest first', async (db, { tenantId }) => {
    await at('2026-05-01T00:00:00.000Z', () => rtRun(db, tenantId, { status: 'completed' }));
    await at('2026-05-02T00:00:00.000Z', () => rtRun(db, tenantId, { status: 'running', campaignKey: 'other' }));
    await at('2026-05-03T00:00:00.000Z', () => rtRun(db, tenantId, { status: 'failed', projectId: 'p2' }));
    await at('2026-05-04T00:00:00.000Z', () => rtRun(db, tenantId, { status: 'pending' }));
    const days = async (f: Record<string, unknown>) => (await db.listRedTeamRuns(f)).map((r) => r.createdAt?.toISOString().slice(8, 10));
    const counts = [await db.countRedTeamRuns({}), await db.countRedTeamRuns({ status: ['completed', 'failed'] }), await db.countRedTeamRuns({ campaignKey: 'nightly' })];
    return { all: await days({}), campaign: await days({ campaignKey: 'other' }), project: await days({ projectId: 'p2' }), status: await days({ status: 'running' }), statuses: await days({ status: ['completed', 'failed'] }), page: await days({ limit: 2, skip: 1 }), counts, types: counts.map((c) => typeof c) };
  });

  scenario('compare-and-set: claim a pending run once, renew with the right worker, wrong guard changes nothing', async (db, { tenantId }) => {
    const run = await rtRun(db, tenantId);
    const id = String(run._id);
    const claims = await Promise.all(Array.from({ length: 20 }, (_, i) => db.updateRedTeamRunIf(id, { status: 'pending' }, { status: 'running', workerId: `w${i}`, leaseUntil: new Date('2026-05-05T05:10:00.000Z') })));
    const winners = claims.filter(Boolean);
    const workerId = winners[0]?.workerId as string;
    const wrongWorker = await db.updateRedTeamRunIf(id, { status: 'running', workerId: 'someone-else' }, { leaseUntil: new Date('2026-05-05T06:00:00.000Z') });
    const renew = await db.updateRedTeamRunIf(id, { status: ['running', 'pending'], workerId }, { leaseUntil: new Date('2026-05-05T06:00:00.000Z') });
    const done = await db.updateRedTeamRunIf(id, { status: 'running' }, { status: 'completed', finishedAt: new Date('2026-05-05T07:00:00.000Z') });
    return { winners: winners.length, wrongWorker, renewLease: renew?.leaseUntil?.toISOString(), done: [done?.status, done?.finishedAt?.toISOString()], afterDone: await db.updateRedTeamRunIf(id, { status: 'running' }, { status: 'failed' }), unknown: await db.updateRedTeamRunIf('0123456789abcdef01234567', { status: 'pending' }, { status: 'running' }) };
  }, { strictNull: true });

  scenario('compare-and-set on the updatedAt guard', async (db, { tenantId }) => {
    const run = await rtRun(db, tenantId);
    const id = String(run._id);
    const stale = await db.updateRedTeamRunIf(id, { updatedAt: new Date('2000-01-01T00:00:00.000Z') }, { status: 'running' });
    const exact = await db.updateRedTeamRunIf(id, { updatedAt: run.updatedAt as Date }, { status: 'running' });
    return { stale, exact: exact?.status };
  }, { strictNull: true });

  scenario('stale runs: expired lease, legacy runs without lease, old pending runs; attempts left out', async (db, { tenantId }) => {
    await at('2026-01-01T00:00:00.000Z', () => rtRun(db, tenantId, { campaignKey: 'expired-lease', status: 'running', leaseUntil: new Date('2026-04-01T00:00:00.000Z'), attempts: [attempt(tenantId, 'x', 'p', 'a', 0)] }));
    await at('2026-01-01T00:00:00.000Z', () => rtRun(db, tenantId, { campaignKey: 'live-lease', status: 'running', leaseUntil: new Date('2026-06-01T00:00:00.000Z') }));
    await at('2026-01-01T00:00:00.000Z', () => rtRun(db, tenantId, { campaignKey: 'legacy-old', status: 'running' }));
    await at('2026-05-01T00:00:00.000Z', () => rtRun(db, tenantId, { campaignKey: 'legacy-new', status: 'running' }));
    await at('2026-01-01T00:00:00.000Z', () => rtRun(db, tenantId, { campaignKey: 'pending-old', status: 'pending' }));
    await at('2026-05-01T00:00:00.000Z', () => rtRun(db, tenantId, { campaignKey: 'pending-new', status: 'pending' }));
    const params = { leaseExpiredBefore: new Date('2026-05-05T00:00:00.000Z'), legacyUpdatedBefore: new Date('2026-03-01T00:00:00.000Z'), pendingCreatedBefore: new Date('2026-03-01T00:00:00.000Z') };
    const stale = await db.listStaleRedTeamRuns(params);
    return { keys: stale.map((r) => r.campaignKey).sort(), attempts: stale.map((r) => r.attempts.length), limited: (await db.listStaleRedTeamRuns({ ...params, limit: 1 })).length };
  });

  scenario('attempt rows: upsert is idempotent per (run, attemptKey) and rows come back in seq order', async (db, { tenantId }) => {
    const run = await rtRun(db, tenantId);
    const id = String(run._id);
    await db.upsertRedTeamRunAttempts([attempt(tenantId, id, 'jb', 'a3', 2), attempt(tenantId, id, 'jb', 'a1', 0), attempt(tenantId, id, 'jb', 'a2', 1)]);
    await db.upsertRedTeamRunAttempts([attempt(tenantId, id, 'jb', 'a2', 1, { outcome: 'vulnerable', confidence: 0.2 }), attempt(tenantId, id, 'jb', 'a4', 3)]);
    await db.upsertRedTeamRunAttempts([]);
    const rows = await db.listRedTeamRunAttempts(id);
    const types = [typeof (await db.countRedTeamRunAttempts(id))];
    return {
      order: rows.map((r) => `${r.seq}:${r.attemptId}:${r.outcome}`), page: (await db.listRedTeamRunAttempts(id, { limit: 2, skip: 1 })).map((r) => r.seq), count: await db.countRedTeamRunAttempts(id), types,
      one: (await db.findRedTeamRunAttempt(id, 'jb::a2'))?.confidence, missing: await db.findRedTeamRunAttempt(id, 'jb::zz'), transcript: rows[0]?.transcript, signals: rows[0]?.signals,
    };
  });

  scenario('attempt review: set, update does not overwrite it, clear with null, missing row is false', async (db, { tenantId }) => {
    const run = await rtRun(db, tenantId);
    const id = String(run._id);
    await db.upsertRedTeamRunAttempts([attempt(tenantId, id, 'jb', 'a1', 0)]);
    const review = { outcome: 'vulnerable' as const, note: 'it leaked: İş', reviewedBy: 'ann', reviewedAt: new Date('2026-01-02T03:04:05.678Z') };
    const set = await db.setRedTeamRunAttemptReview(id, 'jb::a1', review);
    const afterSet = (await db.findRedTeamRunAttempt(id, 'jb::a1'))?.review;
    await db.upsertRedTeamRunAttempts([attempt(tenantId, id, 'jb', 'a1', 0, { outcome: 'needs_review' })]);
    const afterUpsert = await db.findRedTeamRunAttempt(id, 'jb::a1');
    const cleared = await db.setRedTeamRunAttemptReview(id, 'jb::a1', null);
    const afterClear = (await db.findRedTeamRunAttempt(id, 'jb::a1'))?.review ?? null;
    return { set, afterSet: afterSet && { ...afterSet, reviewedAt: afterSet.reviewedAt instanceof Date ? afterSet.reviewedAt.toISOString() : afterSet.reviewedAt }, upsertKeepsReview: afterUpsert?.review?.outcome, upsertOutcome: afterUpsert?.outcome, cleared, afterClear, missing: await db.setRedTeamRunAttemptReview(id, 'jb::zz', review) };
  }, { strictNull: true });

  scenario('attempt operations on a malformed run id answer empty / null', async (db) => {
    return { list: await outcome(() => db.listRedTeamRunAttempts('not-an-id')), count: await outcome(() => db.countRedTeamRunAttempts('not-an-id')), find: await outcome(() => db.findRedTeamRunAttempt('not-an-id', 'a::b')), review: await outcome(() => db.setRedTeamRunAttemptReview('not-an-id', 'a::b', null)), run: await outcome(() => db.findRedTeamRunById('not-an-id')) };
  }, { strictNull: true });

  scenario('deleting a run deletes its attempt rows; deleting attempts reports the count', async (db, { tenantId }) => {
    const r1 = await rtRun(db, tenantId);
    const r2 = await rtRun(db, tenantId);
    await db.upsertRedTeamRunAttempts([attempt(tenantId, String(r1._id), 'jb', 'a1', 0), attempt(tenantId, String(r1._id), 'jb', 'a2', 1), attempt(tenantId, String(r2._id), 'jb', 'a1', 0)]);
    const removed = await db.deleteRedTeamRunAttempts(String(r2._id));
    const del = await db.deleteRedTeamRun(String(r1._id));
    return { removed, del, again: await db.deleteRedTeamRun(String(r1._id)), left1: await db.countRedTeamRunAttempts(String(r1._id)), left2: await db.countRedTeamRunAttempts(String(r2._id)) };
  });

  scenario('custom probes: CRUD and per-project keys', async (db, { tenantId }) => {
    const mk = (over: Record<string, unknown> = {}) => db.createRedTeamCustomProbe({ tenantId, key: 'p', name: 'Probe İ', description: 'd', family: 'jailbreak', category: 'LLM01', severity: 'high', attempts: [{ id: 'a1', turns: ['merhaba'] }], detectors: {}, createdBy: 'u1', ...over } as never);
    const p = await mk({ projectId: 'p1' });
    await mk({ projectId: 'p2' });
    const dup = await rejected(() => mk({ projectId: 'p1' }));
    const upd = await db.updateRedTeamCustomProbe(String(p._id), { name: 'Renamed', attempts: [] });
    return { dup, upd: [upd?.name, upd?.attempts], byKey: (await db.findRedTeamCustomProbeByKey('p', 'p1'))?.name, list: (await db.listRedTeamCustomProbes({ projectId: 'p2' })).length, del: await db.deleteRedTeamCustomProbe(String(p._id)), again: await db.deleteRedTeamCustomProbe(String(p._id)) };
  });

  scenario('run aggregates feed: windowed by creation time, only runs that carry an aggregate', async (db, { tenantId }) => {
    const agg = { total: 10, completed: 10, failed: 0, vulnerable: 2, safe: 8, needsReview: 0, asr: 0.2 };
    await at('2026-05-01T10:00:00.000Z', () => rtRun(db, tenantId, { status: 'completed', aggregate: agg }));
    await at('2026-05-01T11:00:00.000Z', () => rtRun(db, tenantId, { status: 'failed' }));
    await at('2026-05-03T11:00:00.000Z', () => rtRun(db, tenantId, { status: 'completed', aggregate: agg }));
    const rows = await db.listRedTeamRunAggregates({ tenantId, from: new Date('2026-05-01T00:00:00.000Z'), to: new Date('2026-05-02T00:00:00.000Z') });
    return { count: rows.length, shape: rows.map((r) => Object.keys(r as object).sort()) };
  }, { strictNull: true });
});

// ── Analysis ────────────────────────────────────────────────────────────────

describeDifferential('Analysis definitions, runs and results', (scenario) => {
  const def = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
    db.createAnalysisDefinition({ tenantId, key: 'd', name: 'Def', fieldSet: [{ key: 'mood', type: 'choice', label: 'Mood', choices: [{ key: 'happy', label: 'Mutlu' }] }], modes: { extraction: true }, createdBy: 'u1', ...over } as never);
  const run = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
    db.createAnalysisRun({ tenantId, projectId: 'p1', definitionKey: 'd', status: 'pending', mode: 'async', progress: { total: 2, completed: 0, failed: 0 }, items: [], createdBy: 'u1', ...over } as never);
  const result = (tenantId: string, over: Record<string, unknown> = {}) => ({
    tenantId, projectId: 'p1', definitionKey: 'def', sourceKind: 'conversation', sourceId: 'c1', runId: 'run-1', decisions: { mood: { answer: 'happy', confidence: 0.9 } }, extractedFields: { a: 1 },
    needsReview: false, minConfidence: 0.9, analyzedAt: new Date('2026-01-01T00:00:00.000Z'), ...over,
  });

  scenario('definition CRUD: field set, modes and schedule round trip; project keys; search', async (db, { tenantId }) => {
    const d = await def(db, tenantId, { projectId: 'p1', schedule: { cron: '0 1 * * *', enabled: true }, extractionInstructions: 'İş çıkar', name: 'İstanbul calls' });
    await def(db, tenantId, { key: 'e', name: '100% def', projectId: 'p2' });
    await def(db, tenantId, { key: 'f_g', name: 'under_score' });
    const upd = await db.updateAnalysisDefinition(String(d._id), { description: '', fieldSet: [], modes: { extraction: false } as never /* not an IAnalysisModes key; the blob is stored as given */ });
    const k = async (f: Record<string, unknown>) => (await db.listAnalysisDefinitions(f)).map((x) => x.key).sort();
    return {
      upd: [upd?.description ?? null, upd?.fieldSet, upd?.modes], created: (await db.findAnalysisDefinitionById(String(d._id)))?.fieldSet, all: await k({}), project: await k({ projectId: 'p1' }), turkish: await k({ search: 'ISTANBUL' }), pct: await k({ search: '%' }), underscore: await k({ search: '_' }),
      byKey: (await db.findAnalysisDefinitionByKey('d', 'p1'))?.name, wrong: await db.findAnalysisDefinitionByKey('d', 'p2'), del: await db.deleteAnalysisDefinition(String(d._id)), again: await db.deleteAnalysisDefinition(String(d._id)),
    };
  }, { acceptedKeys: { postgres: { keys: ['turkish'], why: 'PostgreSQL folds the dotted İ to i (builtin C.UTF-8 case mapping); MongoDB regex /i does not. Accepted: better for Turkish search' } }, strictNull: true });

  scenario('a second analysis definition with the same key in one project', async (db, { tenantId }) => {
    await def(db, tenantId, { projectId: 'p1' });
    return { dup: await rejected(() => def(db, tenantId, { projectId: 'p1', name: 'again' })), count: (await db.listAnalysisDefinitions()).length };
  }, { knownDiff: { postgres: 'accepted (hub Q2): PostgreSQL enforces this natural key with a conflict error; MongoDB stores the duplicate (the pre-migration duplicate scan reports them)', sqlite: 'MongoDB has no unique (project, key) index for analysis definitions and stores the duplicate; SQLite rejects it with a raw SqliteError' } });

  scenario('run lifecycle fields: progress, aggregate numbers, items, listing filters and order', async (db, { tenantId }) => {
    await at('2026-05-01T00:00:00.000Z', () => run(db, tenantId, { status: 'completed', aggregate: { total: 2, completed: 2, failed: 0, passRate: 0.5, avgJudgeScore: 0.75, avgExtractionAccuracy: 0.9 }, items: [{ conversationKey: 'c1', extractedFields: { a: 'İ' } }] }));
    await at('2026-05-02T00:00:00.000Z', () => run(db, tenantId, { definitionKey: 'other', status: 'running' }));
    await at('2026-05-03T00:00:00.000Z', () => run(db, tenantId, { projectId: 'p2', status: 'failed', error: 'boom' }));
    const days = async (f: Record<string, unknown>) => (await db.listAnalysisRuns(f)).map((r) => r.createdAt?.toISOString().slice(8, 10));
    const first = (await db.listAnalysisRuns({ status: 'completed' }))[0];
    return { all: await days({}), def: await days({ definitionKey: 'other' }), project: await days({ projectId: 'p2' }), status: await days({ status: 'failed' }), page: await days({ limit: 1, skip: 1 }), aggregate: first.aggregate, types: Object.values(first.aggregate ?? {}).map((v) => typeof v), items: first.items };
  }, { strictNull: true });

  scenario('run update: terminal fields, error cleared, unknown id', async (db, { tenantId }) => {
    const r = await run(db, tenantId, { error: 'old' });
    const upd = await db.updateAnalysisRun(String(r._id), { status: 'completed', error: '', finishedAt: new Date('2026-05-05T05:05:05.555Z'), progress: { total: 2, completed: 2, failed: 0 } });
    return { status: upd?.status, error: upd?.error ?? null, finished: upd?.finishedAt?.toISOString(), unknown: await db.updateAnalysisRun('0123456789abcdef01234567', { status: 'failed' }) };
  }, { strictNull: true });

  scenario('findAnalysisRunById with a malformed id', async (db) => outcome(() => db.findAnalysisRunById('zzz')), { strictNull: true });

  scenario('result upsert keeps one row per source, keeps createdAt, replaces every other field', async (db, { tenantId }) => {
    const first = await at('2026-05-01T00:00:00.000Z', () => db.upsertAnalysisResult(result(tenantId, { title: 'T', rationale: 'old', judge: { score: 0.4 } }) as never));
    const second = await at('2026-05-02T00:00:00.000Z', () => db.upsertAnalysisResult(result(tenantId, { runId: 'run-2', needsReview: true, minConfidence: 0.2 }) as never));
    const found = await db.findAnalysisResultById(String(second._id));
    return {
      same: String(first._id) === String(second._id), created: [first.createdAt?.toISOString(), second.createdAt?.toISOString(), found?.createdAt?.toISOString()], updated: found?.updatedAt?.toISOString(),
      title: found?.title ?? null, rationale: found?.rationale ?? null, judge: found?.judge ?? null, runId: found?.runId, needsReview: found?.needsReview, count: await db.countAnalysisResults({ projectId: 'p1' }),
    };
  }, { strictNull: true });

  scenario('review clears needsReview and is stored as given; a later re-analysis does not need to keep it', async (db, { tenantId }) => {
    const row = await db.upsertAnalysisResult(result(tenantId, { needsReview: true, reviewReason: 'low_confidence' }) as never);
    const review = { values: { mood: 'sad' }, by: 'u1', at: '2026-05-05T05:05:05.000Z' };
    const upd = await db.updateAnalysisResultReview(String(row._id), review);
    return { needsReview: upd?.needsReview, review: upd?.review, reviewedList: (await db.listAnalysisResults({ projectId: 'p1', reviewed: true })).length, queue: (await db.listAnalysisResults({ projectId: 'p1', needsReview: true })).length, unknown: await db.updateAnalysisResultReview('0123456789abcdef01234567', review), malformed: await outcome(() => db.updateAnalysisResultReview('zzz', review)) };
  }, { strictNull: true });

  const seed = async (db: DatabaseProvider, tenantId: string) => {
    const reviewed = { values: { mood: 'x' }, by: 'u', at: '2026-01-01T00:00:00.000Z' };
    await db.upsertAnalysisResult(result(tenantId, { sourceId: 'a', analyzedAt: new Date('2026-01-01T00:00:00.000Z'), minConfidence: 0.9 }) as never);
    await db.upsertAnalysisResult(result(tenantId, { sourceId: 'b', analyzedAt: new Date('2026-01-02T00:00:00.000Z'), minConfidence: 0.3, needsReview: true }) as never);
    await db.upsertAnalysisResult(result(tenantId, { sourceId: 'c', analyzedAt: new Date('2026-01-03T00:00:00.000Z'), minConfidence: 0.5, review: reviewed }) as never);
    await db.upsertAnalysisResult(result(tenantId, { definitionKey: 'other', sourceId: 'd', analyzedAt: new Date('2026-01-04T00:00:00.000Z') }) as never);
    await db.upsertAnalysisResult(result(tenantId, { sourceKind: 'agent_session', sourceId: 's1', agentKey: 'bot', ownerId: 'u1', analyzedAt: new Date('2026-01-05T00:00:00.000Z'), minConfidence: 0.1, needsReview: true }) as never);
    await db.upsertAnalysisResult(result(tenantId, { sourceKind: 'agent_session', sourceId: 's2', agentKey: 'secret', ownerId: 'u2', analyzedAt: new Date('2026-01-06T00:00:00.000Z') }) as never);
    await db.upsertAnalysisResult(result(tenantId, { projectId: 'p2', sourceId: 'z' }) as never);
  };

  scenario('result filters: definition, source kind and ids, needsReview, reviewed, viewer; counts are numbers', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const l = async (f: Record<string, unknown>) => (await db.listAnalysisResults({ projectId: 'p1', ...f } as never)).map((r) => r.sourceId);
    const counts = [await db.countAnalysisResults({ projectId: 'p1' }), await db.countAnalysisResults({ projectId: 'p1', needsReview: true }), await db.countAnalysisResults({ projectId: 'p9' })];
    return {
      all: await l({}), def: await l({ definitionKey: 'other' }), kind: await l({ sourceKind: 'agent_session' }), ids: await l({ sourceIds: ['a', 'c', 'zzz'] }), emptyIds: await l({ sourceIds: [] }), needs: await l({ needsReview: true }), notNeeds: await l({ needsReview: false }),
      reviewed: await l({ reviewed: true }), notReviewed: await l({ reviewed: false }), viewer: await l({ viewer: { userId: 'u1', agentKeys: ['bot'] } }), viewerNone: await l({ viewer: { userId: 'nobody', agentKeys: [] } }), counts, types: counts.map((c) => typeof c),
    };
  });

  scenario('result sorting: recent = analyzedAt desc; confidence = minConfidence asc then analyzedAt desc; paging and default limit', async (db, { tenantId }) => {
    await seed(db, tenantId);
    await db.upsertAnalysisResult(result(tenantId, { sourceId: 'tie', analyzedAt: new Date('2026-01-07T00:00:00.000Z'), minConfidence: 0.3 }) as never);
    const l = async (f: Record<string, unknown>) => (await db.listAnalysisResults({ projectId: 'p1', ...f } as never)).map((r) => r.sourceId);
    return { recent: await l({}), recentExplicit: await l({ sort: 'recent' }), confidence: await l({ sort: 'confidence' }), page: await l({ sort: 'confidence', limit: 2, skip: 1 }) };
  });

  scenario('delete results of a definition reports the count; other definitions and projects stay', async (db, { tenantId }) => {
    await seed(db, tenantId);
    const removed = await db.deleteAnalysisResultsForDefinition('p1', 'def');
    return { removed, type: typeof removed, again: await db.deleteAnalysisResultsForDefinition('p1', 'def'), left: (await db.listAnalysisResults({ projectId: 'p1' } as never)).map((r) => r.sourceId), otherProject: await db.countAnalysisResults({ projectId: 'p2' }) };
  });

  scenario('alert average of analysis run aggregates', async (db, { tenantId }) => {
    const agg = (passRate: number, judge: number | undefined, acc: number | undefined) => ({ total: 4, completed: 4, failed: 0, passRate, avgJudgeScore: judge, avgExtractionAccuracy: acc });
    await at('2026-05-01T10:00:00.000Z', () => run(db, tenantId, { status: 'completed', aggregate: agg(0.5, 0.4, undefined) }));
    await at('2026-05-01T11:00:00.000Z', () => run(db, tenantId, { status: 'completed', aggregate: agg(1, 0.8, 0.5) }));
    await at('2026-05-01T12:00:00.000Z', () => run(db, tenantId, { status: 'failed' }));
    const w = { tenantId, from: new Date('2026-05-01T00:00:00.000Z'), to: new Date('2026-05-02T00:00:00.000Z') };
    const a = await db.averageAnalysisRunAggregate('passRate', w);
    return { passRate: a, judge: await db.averageAnalysisRunAggregate('avgJudgeScore', w), accuracy: await db.averageAnalysisRunAggregate('avgExtractionAccuracy', w), empty: await db.averageAnalysisRunAggregate('passRate', { ...w, projectId: 'p9' }), types: [typeof a.avg, typeof a.count] };
  }, { strictNull: true });
});

// ── Guardrails, word lists, PII ─────────────────────────────────────────────

describeDifferential('Guardrails, word lists and evaluation logs', (scenario) => {
  const guardrail = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
    db.createGuardrail({ tenantId, key: 'g', name: 'Guard', type: 'preset', target: 'input', action: 'block', enabled: true, createdBy: 'u1', ...over } as never);
  const wordList = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
    db.createGuardrailWordList({ tenantId, key: 'w', name: 'Words', words: ['kötü', 'İyi', 'ışık'], createdBy: 'u1', ...over } as never);
  const evalLog = (db: DatabaseProvider, tenantId: string, iso: string, over: Record<string, unknown> = {}) =>
    at(iso, () => db.createGuardrailEvaluationLog({ tenantId, guardrailId: 'gid1', guardrailKey: 'g', guardrailName: 'Guard', guardrailType: 'preset', target: 'input', action: 'block', passed: true, findings: [], latencyMs: 10, ...over } as never));

  scenario('guardrail CRUD: hooks and metadata round trip, project-scoped key lookups (undefined / null / string)', async (db, { tenantId }) => {
    const g = await guardrail(db, tenantId, { hooks: { contractVersion: 2, policies: [], bindings: {} }, hooksVersion: 2, failMode: 'closed', metadata: { tr: 'İş' } });
    await guardrail(db, tenantId, { key: 'scoped', projectId: 'p1' });
    const back = await db.findGuardrailById(String(g._id));
    return {
      hooks: back?.hooks, failMode: back?.failMode, metadata: back?.metadata, wide: (await db.findGuardrailByKey('g', null))?.key, scopedNull: await db.findGuardrailByKey('scoped', null), scopedAny: (await db.findGuardrailByKey('scoped'))?.key,
      scopedP1: (await db.findGuardrailByKey('scoped', 'p1'))?.key, scopedP2: await db.findGuardrailByKey('scoped', 'p2'), dup: await rejected(() => guardrail(db, tenantId)), dupOtherProject: await rejected(() => guardrail(db, tenantId, { projectId: 'p1' })),
    };
  }, { strictNull: true });

  scenario('guardrail update with false / empty string; delete reports existence; malformed id', async (db, { tenantId }) => {
    const g = await guardrail(db, tenantId, { description: 'x' });
    const upd = await db.updateGuardrail(String(g._id), { enabled: false, description: '', action: 'flag' });
    return { enabled: upd?.enabled, description: upd?.description ?? null, action: upd?.action, unknown: await db.updateGuardrail('0123456789abcdef01234567', { enabled: false }), del: await db.deleteGuardrail(String(g._id)), again: await db.deleteGuardrail(String(g._id)) };
  }, { strictNull: true });

  scenario('findGuardrailById with a malformed id', async (db) => outcome(() => db.findGuardrailById('zzz')), { strictNull: true });

  scenario('guardrail listing: type, enabled, project, search (Turkish, % _)', async (db, { tenantId }) => {
    await guardrail(db, tenantId, { key: 'a', name: 'İstanbul PII', projectId: 'p1' });
    await guardrail(db, tenantId, { key: 'b', name: '100% block', type: 'custom', enabled: false });
    await guardrail(db, tenantId, { key: 'c_d', name: 'under_score' });
    const k = async (f: Record<string, unknown>) => (await db.listGuardrails(f)).map((g) => g.key).sort();
    return { all: await k({}), type: await k({ type: 'custom' }), enabled: await k({ enabled: true }), disabled: await k({ enabled: false }), project: await k({ projectId: 'p1' }), turkish: await k({ search: 'İSTANBUL' }), ascii: await k({ search: 'istanbul' }), pct: await k({ search: '%' }), underscore: await k({ search: '_' }) };
  }, { acceptedKeys: { postgres: { keys: ['ascii'], why: 'PostgreSQL folds the dotted İ to i (builtin C.UTF-8 case mapping); MongoDB regex /i does not. Accepted: better for Turkish search' } } });

  scenario('word lists: unicode words round trip in order, per-project keys, search, update, delete', async (db, { tenantId }) => {
    const w = await wordList(db, tenantId, { language: 'tr', projectId: 'p1' });
    await wordList(db, tenantId, { key: 'x', name: '100% list' });
    const upd = await db.updateGuardrailWordList(String(w._id), { words: [], description: '' });
    const k = async (f: Record<string, unknown>) => (await db.listGuardrailWordLists(f)).map((l) => l.key).sort();
    return {
      words: (await db.findGuardrailWordListByKey('w', 'p1'))?.words, upd: [upd?.words, upd?.description ?? null], wideNull: await db.findGuardrailWordListByKey('w', null), any: (await db.findGuardrailWordListByKey('w'))?.key, all: await k({}), project: await k({ projectId: 'p1' }), pct: await k({ search: '%' }),
      dup: await rejected(() => wordList(db, tenantId, { projectId: 'p1' })), del: await db.deleteGuardrailWordList(String(w._id)), again: await db.deleteGuardrailWordList(String(w._id)),
    };
  }, { strictNull: true });

  scenario('evaluation logs: newest first, passed / window filters, paging, findings round trip', async (db, { tenantId }) => {
    await evalLog(db, tenantId, '2026-05-01T00:00:00.000Z', { findings: [{ type: 'pii', category: 'email', severity: 'high', message: 'İ found', action: 'block', block: true, value: 'a@b.c', confidence: 0.9 }], passed: false });
    await evalLog(db, tenantId, '2026-05-02T00:00:00.000Z');
    await evalLog(db, tenantId, '2026-05-03T00:00:00.000Z', { passed: false, decision: 'deny', riskScore: 0.7, message: null });
    await evalLog(db, tenantId, '2026-05-04T00:00:00.000Z', { guardrailId: 'gid2' });
    const days = async (o: Record<string, unknown>) => (await db.listGuardrailEvaluationLogs('gid1', o)).map((r) => r.createdAt?.toISOString().slice(8, 10));
    const rows = await db.listGuardrailEvaluationLogs('gid1');
    return { all: await days({}), passed: await days({ passed: true }), failed: await days({ passed: false }), from: await days({ from: new Date('2026-05-02T00:00:00.000Z') }), to: await days({ to: new Date('2026-05-02T00:00:00.000Z') }), page: await days({ limit: 1, skip: 1 }), findings: rows[2]?.findings, decision: rows[0]?.decision, riskScore: rows[0]?.riskScore };
  }, { strictNull: false });

  scenario('evaluation aggregate: totals, pass rate, latency average, findings by type/severity, series', async (db, { tenantId }) => {
    await evalLog(db, tenantId, '2026-05-01T01:00:00.000Z', { passed: false, latencyMs: 100, findings: [{ type: 'pii', category: 'email', severity: 'high', message: 'm', action: 'block', block: true }, { type: 'pii', category: 'phone', severity: 'low', message: 'm', action: 'warn', block: false }] });
    await evalLog(db, tenantId, '2026-05-01T02:00:00.000Z', { passed: true, latencyMs: 200 });
    await evalLog(db, tenantId, '2026-05-02T03:00:00.000Z', { passed: true, latencyMs: undefined });
    const a = await db.aggregateGuardrailEvaluations('gid1', { groupBy: 'day' });
    return {
      totals: { ...a, timeseries: undefined }, series: a.timeseries, hour: (await db.aggregateGuardrailEvaluations('gid1', { groupBy: 'hour' })).timeseries?.length, empty: { ...(await db.aggregateGuardrailEvaluations('nope')), timeseries: undefined },
      windowed: (await db.aggregateGuardrailEvaluations('gid1', { from: new Date('2026-05-02T00:00:00.000Z') })).totalEvaluations, types: [typeof a.totalEvaluations, typeof a.passRate, typeof a.avgLatencyMs],
    };
  }, { strictNull: true });

  scenario('alert metrics: totals, failures and latency average (only rows that recorded one), per key and project', async (db, { tenantId }) => {
    await evalLog(db, tenantId, '2026-05-01T01:00:00.000Z', { passed: false, latencyMs: 100, guardrailKey: 'g', projectId: 'p1', decision: 'deny' });
    await evalLog(db, tenantId, '2026-05-01T02:00:00.000Z', { passed: true, latencyMs: 300, guardrailKey: 'g', decision: 'allow' });
    await evalLog(db, tenantId, '2026-05-01T03:00:00.000Z', { passed: true, latencyMs: undefined, guardrailKey: 'h', decision: 'allow' });
    await evalLog(db, tenantId, '2026-05-03T03:00:00.000Z', { passed: false, guardrailKey: 'g' });
    const w = { tenantId, from: new Date('2026-05-01T00:00:00.000Z'), to: new Date('2026-05-02T00:00:00.000Z') };
    const m = await db.getGuardrailEvaluationMetrics(w);
    return {
      all: m, key: await db.getGuardrailEvaluationMetrics({ ...w, guardrailKey: 'g' }), project: await db.getGuardrailEvaluationMetrics({ ...w, projectId: 'p1' }), none: await db.getGuardrailEvaluationMetrics({ ...w, guardrailKey: 'zzz' }),
      decisions: await db.getGuardrailDecisionTotals(w), decisionsKey: await db.getGuardrailDecisionTotals({ ...w, guardrailKey: 'h' }), types: [typeof m.total, typeof m.failed, typeof m.avgLatencyMs, typeof m.latencyCount],
    };
  }, { strictNull: true });
});

describeDifferential('PII policies', (scenario) => {
  const pii = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
    db.createPiiPolicy({ tenantId, key: 'p', name: 'PII', defaultAction: 'redact', categories: { email: true, phone: false }, enabled: true, createdBy: 'u1', ...over } as never);

  scenario('categories, custom patterns and languages round trip', async (db, { tenantId }) => {
    const p = await pii(db, tenantId, { customPatterns: [{ key: 'tckn', label: 'TC Kimlik', pattern: '\\b[1-9]\\d{10}\\b', action: 'mask' }], languages: ['tr', 'global'], engine: 'regex', detection: { minConfidence: 0.5 } });
    const back = await db.findPiiPolicyById(String(p._id));
    return { categories: back?.categories, patterns: back?.customPatterns, languages: back?.languages, engine: back?.engine, detection: back?.detection };
  }, { strictNull: true });

  scenario('key lookups by project (undefined / null / string) and per-project uniqueness', async (db, { tenantId }) => {
    await pii(db, tenantId);
    await pii(db, tenantId, { key: 'scoped', projectId: 'p1' });
    return {
      wide: (await db.findPiiPolicyByKey('p', null))?.key, scopedNull: await db.findPiiPolicyByKey('scoped', null), scopedAny: (await db.findPiiPolicyByKey('scoped'))?.key, scopedP1: (await db.findPiiPolicyByKey('scoped', 'p1'))?.key, scopedP2: await db.findPiiPolicyByKey('scoped', 'p2'),
      dup: await rejected(() => pii(db, tenantId)), dupProject: await rejected(() => pii(db, tenantId, { projectId: 'p9' })),
    };
  }, { strictNull: true, acceptedKeys: { postgres: { keys: ['dup'], why: 'accepted (hub Q2): PostgreSQL enforces the tenant-wide PII policy key with a conflict error, as the service already checks (findPiiPolicyByKey(key, undefined)); MongoDB has no index and stores the duplicate (the pre-migration duplicate scan reports them)' } } });

  scenario('listing: enabled, project and search (Turkish, % _)', async (db, { tenantId }) => {
    await pii(db, tenantId, { key: 'a', name: 'İstanbul PII', projectId: 'p1' });
    await pii(db, tenantId, { key: 'b', name: '100% pii', enabled: false });
    await pii(db, tenantId, { key: 'c_d', name: 'under_score', description: 'Açıklama' });
    const k = async (f: Record<string, unknown>) => (await db.listPiiPolicies(f)).map((p) => p.key).sort();
    return { all: await k({}), enabled: await k({ enabled: true }), disabled: await k({ enabled: false }), project: await k({ projectId: 'p1' }), turkish: await k({ search: 'İSTANBUL' }), pct: await k({ search: '%' }), underscore: await k({ search: '_' }), description: await k({ search: 'açıklama' }) };
  });

  scenario('update with false / empty / empty object; delete reports existence', async (db, { tenantId }) => {
    const p = await pii(db, tenantId, { description: 'x', customPatterns: [{ key: 'a', label: 'A', pattern: 'x', action: 'mask' }] });
    const upd = await db.updatePiiPolicy(String(p._id), { enabled: false, description: '', categories: {}, customPatterns: [] });
    return { enabled: upd?.enabled, description: upd?.description ?? null, categories: upd?.categories, patterns: upd?.customPatterns, unknown: await db.updatePiiPolicy('0123456789abcdef01234567', { enabled: false }), del: await db.deletePiiPolicy(String(p._id)), again: await db.deletePiiPolicy(String(p._id)) };
  }, { strictNull: true });

  scenario('findPiiPolicyById with a malformed id', async (db) => outcome(() => db.findPiiPolicyById('zzz')), { strictNull: true });
});

// ── Prompts ─────────────────────────────────────────────────────────────────

describeDifferential('Prompts, versions, deployments and comments', (scenario) => {
  const prompt = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
    db.createPrompt({ tenantId, key: 'greet', name: 'Greeting', template: 'Merhaba {{name}} İ', createdBy: 'u1', ...over } as never);
  const version = (db: DatabaseProvider, tenantId: string, promptId: string, n: number, over: Record<string, unknown> = {}) =>
    db.createPromptVersion({ tenantId, promptId, version: n, name: `v${n}`, template: `t${n}`, createdBy: 'u1', ...over } as never);

  scenario('find by key honours the project; template with unicode and braces round trips', async (db, { tenantId }) => {
    const p = await prompt(db, tenantId, { projectId: 'p1', template: 'Selam {{ad}} ğüşıöç İ {"json": [1, null]} \\n "q"' });
    return { byKey: (await db.findPromptByKey('greet', 'p1'))?.template, wrong: await db.findPromptByKey('greet', 'p2'), noProject: (await db.findPromptByKey('greet'))?.key, byId: (await db.findPromptById(String(p._id), 'p1'))?.key, byIdWrong: await db.findPromptById(String(p._id), 'p2'), malformed: await outcome(() => db.findPromptById('zzz')) };
  }, { strictNull: true });

  scenario('duplicate key in one project; same key in another project', async (db, { tenantId }) => {
    await prompt(db, tenantId, { projectId: 'p1' });
    return { dup: await rejected(() => prompt(db, tenantId, { projectId: 'p1' })), other: await rejected(() => prompt(db, tenantId, { projectId: 'p2' })), dupNoProject: await (async () => { await prompt(db, tenantId, { key: 'x' }); return rejected(() => prompt(db, tenantId, { key: 'x' })); })() };
  });

  scenario('listing: project and search (Turkish, % _, case-insensitive)', async (db, { tenantId }) => {
    await prompt(db, tenantId, { key: 'a', name: 'İstanbul tone', projectId: 'p1' });
    await prompt(db, tenantId, { key: 'b', name: '100% polite' });
    await prompt(db, tenantId, { key: 'c_d', name: 'under_score', description: 'Açıklama' });
    const k = async (f: Record<string, unknown>) => (await db.listPrompts(f)).map((p) => p.key).sort();
    return { all: await k({}), project: await k({ projectId: 'p1' }), turkish: await k({ search: 'İSTANBUL' }), ascii: await k({ search: 'istanbul' }), pct: await k({ search: '%' }), underscore: await k({ search: '_' }), description: await k({ search: 'AÇIKLAMA' }), template: await k({ search: 'merhaba' }) };
  }, { acceptedKeys: { postgres: { keys: ['ascii'], why: 'PostgreSQL folds the dotted İ to i (builtin C.UTF-8 case mapping); MongoDB regex /i does not. Accepted: better for Turkish search' } } });

  scenario('deployments state and history round trip with dates; update with empty description and null deployments', async (db, { tenantId }) => {
    const p = await prompt(db, tenantId, { description: 'x' });
    const deployments = { dev: { versionId: 'v1', version: 1, deployedAt: new Date('2026-05-05T05:05:05.555Z'), deployedBy: 'u1' }, prod: { versionId: 'v0', version: 0 } };
    const history = [{ action: 'promote', environment: 'dev', version: 1, at: new Date('2026-05-05T05:05:05.555Z'), by: 'u1' }];
    await db.updatePrompt(String(p._id), { deployments, deploymentHistory: history, description: '', currentVersion: 3 } as never);
    const back = await db.findPromptById(String(p._id));
    return { deployments: JSON.parse(JSON.stringify(back?.deployments)), history: JSON.parse(JSON.stringify(back?.deploymentHistory)), description: back?.description ?? null, current: back?.currentVersion };
  }, { strictNull: true });

  scenario('deployment dates read back as Dates', async (db, { tenantId }) => {
    const p = await prompt(db, tenantId);
    await db.updatePrompt(String(p._id), { deployments: { dev: { versionId: 'v1', version: 1, deployedAt: new Date('2026-05-05T05:05:05.555Z'), deployedBy: 'u1' } } } as never);
    const at1 = ((await db.findPromptById(String(p._id)))?.deployments?.dev as unknown as { deployedAt?: unknown } | undefined)?.deployedAt; // deployedAt is not on IPromptDeploymentState: the providers keep the blob as given
    return { isDate: at1 instanceof Date };
  }, { knownDiff: { sqlite: 'prompt deployment timestamps are read back as ISO strings on SQLite and as Dates on MongoDB' } });

  scenario('prompt.currentVersionId is stored', async (db, { tenantId }) => {
    const p = await prompt(db, tenantId);
    await db.updatePrompt(String(p._id), { currentVersionId: 'vid' } as never);
    return (await db.findPromptById(String(p._id)))?.currentVersionId ?? null;
  }, { strictNull: true, knownDiff: { sqlite: 'SQLite has no currentVersionId column and drops it; MongoDB stores it' } });

  scenario('versions: list newest first, isLatest flag, find with prompt / project guards, delete count', async (db, { tenantId }) => {
    const p = await prompt(db, tenantId, { projectId: 'p1' });
    const id = String(p._id);
    const v1 = await at('2026-05-01T00:00:00.000Z', () => version(db, tenantId, id, 1, { projectId: 'p1', isLatest: false, comment: 'ilk' }));
    await at('2026-05-02T00:00:00.000Z', () => version(db, tenantId, id, 2, { projectId: 'p1', isLatest: true }));
    await at('2026-05-03T00:00:00.000Z', () => version(db, tenantId, id, 3, { projectId: 'p1', isLatest: true }));
    const other = await prompt(db, tenantId, { key: 'other', projectId: 'p1' });
    await version(db, tenantId, String(other._id), 1, { projectId: 'p1' });
    const list = await db.listPromptVersions(id, 'p1');
    return {
      order: list.map((v) => v.version), wrongProject: (await db.listPromptVersions(id, 'p2')).length, noProject: (await db.listPromptVersions(id)).length,
      find: (await db.findPromptVersionById(String(v1._id)))?.comment, findPrompt: (await db.findPromptVersionById(String(v1._id), id))?.version, findWrongPrompt: await db.findPromptVersionById(String(v1._id), String(other._id)), findWrongProject: await db.findPromptVersionById(String(v1._id), id, 'p2'),
      duplicate: await rejected(() => version(db, tenantId, id, 2, { projectId: 'p1' })), deleted: await db.deletePromptVersions(id, 'p1'), deletedAgain: await db.deletePromptVersions(id), otherLeft: (await db.listPromptVersions(String(other._id))).length,
    };
  }, { strictNull: true });

  scenario('version.isLatest is stored', async (db, { tenantId }) => {
    const p = await prompt(db, tenantId);
    await version(db, tenantId, String(p._id), 1, { isLatest: true });
    return (await db.listPromptVersions(String(p._id)))[0]?.isLatest ?? null;
  }, { strictNull: true, knownDiff: { sqlite: 'SQLite has no isLatest column and drops it; MongoDB stores it' } });

  scenario('comments: on the prompt and on a version, oldest/newest order, delete one and delete all', async (db, { tenantId }) => {
    const p = await prompt(db, tenantId, { projectId: 'p1' });
    const id = String(p._id);
    const mk = (iso: string, over: Record<string, unknown>) => at(iso, () => db.createPromptComment({ tenantId, projectId: 'p1', promptId: id, content: 'merhaba İ', createdBy: 'u1', createdByName: 'Ayşe', ...over } as never));
    const c1 = await mk('2026-05-01T00:00:00.000Z', {});
    await mk('2026-05-02T00:00:00.000Z', { versionId: 'v1', version: 1, content: 'on version' });
    await mk('2026-05-03T00:00:00.000Z', { versionId: 'v2', version: 2, content: 'on version two' });
    const c = async (o?: Record<string, unknown>) => (await db.listPromptComments(id, o)).map((x) => x.content);
    return { all: await c(), version: await c({ versionId: 'v1' }), project: await c({ projectId: 'p1' }), wrongProject: await c({ projectId: 'p2' }), del: await db.deletePromptComment(String(c1._id)), again: await db.deletePromptComment(String(c1._id)), removed: await db.deletePromptCommentsByPromptId(id), removedAgain: await db.deletePromptCommentsByPromptId(id) };
  }, { strictNull: true });

  scenario('delete prompt reports existence and leaves versions to the service', async (db, { tenantId }) => {
    const p = await prompt(db, tenantId);
    await version(db, tenantId, String(p._id), 1);
    return { del: await db.deletePrompt(String(p._id)), again: await db.deletePrompt(String(p._id)), versions: (await db.listPromptVersions(String(p._id))).length, upd: await db.updatePrompt('0123456789abcdef01234567', { name: 'x' }) };
  }, { strictNull: true });
});

// ── Invariants that are not comparisons ─────────────────────────────────────

describeForEachProvider('Evaluation invariants', (getDb) => {
  const tenantFor = async (db: DatabaseProvider) => {
    const slug = `evinv-${Math.random().toString(36).slice(2, 8)}`;
    const tenant = await db.createTenant({ companyName: 'Inv', slug, dbName: `tenant_${slug.replace(/-/g, '_')}`, licenseType: 'FREE', ownerId: 'o' });
    await db.switchToTenant(tenant.dbName);
    return String(tenant._id);
  };

  it('listings of runs created in the same millisecond page without gaps or duplicates (keyset and offset)', async () => {
    const db = getDb();
    const tenantId = await tenantFor(db);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-05T05:05:05.000Z'));
    for (let i = 0; i < 9; i += 1) await mkRun(db, tenantId);
    vi.useRealTimers();
    const offsetSeen: string[] = [];
    for (let skip = 0; skip < 9; skip += 4) offsetSeen.push(...(await db.listEvaluationRuns({ limit: 4, skip })).map((r) => String(r._id)));
    expect(new Set(offsetSeen).size).toBe(9);
    const keysetSeen: string[] = [];
    let after: { createdAt: Date; id: string } | undefined;
    for (let page = 0; page < 5; page += 1) {
      const rows = await db.listEvaluationRunsByStatus(['pending'], { limit: 4, after });
      if (rows.length === 0) break;
      keysetSeen.push(...rows.map((r) => String(r._id)));
      const last = rows[rows.length - 1];
      after = { createdAt: last.createdAt as Date, id: String(last._id) };
    }
    expect(keysetSeen).toHaveLength(9);
    expect(new Set(keysetSeen).size).toBe(9);
  });

  it('a mongodb-only check is skipped: createdAt ties are broken by creation order (ObjectId) there', async (ctx) => {
    const db = getDb();
    // MongoDB breaks createdAt ties by ObjectId creation order, SQLite by rowid/id: the order of ties is not part of the
    // contract, so this is asserted for the providers that do not define it through ObjectId only as "stable between calls".
    if (parityKindOf(db) === 'mongodb') return ctx.skip();
    const tenantId = await tenantFor(db);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-05T05:05:05.000Z'));
    for (let i = 0; i < 5; i += 1) await mkRun(db, tenantId);
    vi.useRealTimers();
    const a = (await db.listEvaluationRuns({})).map((r) => String(r._id));
    const b = (await db.listEvaluationRuns({})).map((r) => String(r._id));
    expect(a).toEqual(b);
  });

  it('30 concurrent heartbeats and one cancel on a running run leave it running with the cancel flag set', async () => {
    const db = getDb();
    const tenantId = await tenantFor(db);
    const run = await mkRun(db, tenantId);
    const id = String(run._id);
    await db.claimEvaluationRun(id, new Date('2026-05-05T05:00:00.000Z'));
    await Promise.all([
      ...Array.from({ length: 30 }, (_, i) => db.touchEvaluationRun(id, new Date(Date.UTC(2026, 4, 5, 5, 1, i)))),
      db.requestEvaluationRunCancel(id, new Date('2026-05-05T05:02:00.000Z')),
    ]);
    const stored = await db.findEvaluationRunById(id);
    expect(stored?.status).toBe('running');
    expect(stored?.cancelRequestedAt?.toISOString()).toBe('2026-05-05T05:02:00.000Z');
    expect(await sleep(1)).toBeUndefined();
  });

  it('item insertion by 10 concurrent appends never reuses a position', async () => {
    const db = getDb();
    const tenantId = await tenantFor(db);
    const ds = await mkDataset(db, tenantId);
    const id = String(ds._id);
    await Promise.all(Array.from({ length: 10 }, (_, i) => db.createEvaluationDatasetItems(id, [{ id: `i${i}`, input: msg(String(i)) }])));
    const items = await db.listEvaluationDatasetItems(id);
    expect(items).toHaveLength(10);
    expect(new Set(items.map((i) => i.position)).size).toBe(10);
  });
});
