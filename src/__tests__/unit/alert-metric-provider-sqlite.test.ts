/**
 * The alert metric reads of the SQLite provider against a REAL in-memory
 * database: window bounds, tenant and scope filters, grouping, and the shapes the
 * collectors consume.
 */
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/database/sqlite/base', () => ({
  SQLiteProviderBase: class {},
  TABLES: {
    analysisRuns: 'analysis_runs',
    evaluationRuns: 'evaluation_runs',
    ragDocuments: 'rag_documents',
    guardrailEvalLogs: 'guardrail_evaluation_logs',
    inferenceServerMetrics: 'inference_server_metrics',
    redTeamRuns: 'redteam_runs',
  },
}));

import { AnalysisMixin } from '@/lib/database/sqlite/analysis.mixin';
import { EvaluationMixin } from '@/lib/database/sqlite/evaluation.mixin';
import { RagMixin } from '@/lib/database/sqlite/rag.mixin';
import { GuardrailMixin } from '@/lib/database/sqlite/guardrail.mixin';
import { InferenceMixin } from '@/lib/database/sqlite/inference.mixin';
import { RedTeamMixin } from '@/lib/database/sqlite/redteam.mixin';

class FakeBase {
  constructor(public readonly db: Database.Database) {}
  protected getTenantDb() { return this.db; }
  protected parseJson<T>(v: unknown, fallback: T): T { try { return JSON.parse(String(v)) as T; } catch { return fallback; } }
}

const Mixed = [AnalysisMixin, EvaluationMixin, RagMixin, GuardrailMixin, InferenceMixin, RedTeamMixin]
  .reduce((base, mixin) => (mixin as (b: unknown) => unknown)(base), FakeBase as unknown) as new (db: Database.Database) => any;

const NOW = new Date('2026-11-01T12:00:00.000Z');
const FROM = new Date(NOW.getTime() - 60 * 60 * 1000);
const inWindow = new Date(NOW.getTime() - 10 * 60 * 1000).toISOString();
const before = new Date(NOW.getTime() - 3 * 60 * 60 * 1000).toISOString();
const window = { tenantId: 't1', from: FROM, to: NOW };

let raw: Database.Database;
let db: any;
let seq = 0;

beforeEach(() => {
  raw = new Database(':memory:');
  raw.exec(`
    CREATE TABLE analysis_runs (id TEXT PRIMARY KEY, tenantId TEXT, projectId TEXT, status TEXT, aggregate TEXT, createdAt TEXT);
    CREATE TABLE evaluation_runs (id TEXT PRIMARY KEY, tenantId TEXT, projectId TEXT, status TEXT, aggregate TEXT, createdAt TEXT);
    CREATE TABLE rag_documents (id TEXT PRIMARY KEY, tenantId TEXT, projectId TEXT, ragModuleKey TEXT, status TEXT, updatedAt TEXT);
    CREATE TABLE guardrail_evaluation_logs (id TEXT PRIMARY KEY, tenantId TEXT, projectId TEXT, guardrailKey TEXT, passed INTEGER, latencyMs REAL, decision TEXT, riskScore REAL, createdAt TEXT);
    CREATE TABLE inference_server_metrics (id TEXT PRIMARY KEY, tenantId TEXT, serverKey TEXT, gpuCacheUsagePercent REAL, numRequestsWaiting REAL, timestamp TEXT);
    CREATE TABLE redteam_runs (id TEXT PRIMARY KEY, tenantId TEXT, projectId TEXT, status TEXT, aggregate TEXT, finishedAt TEXT, createdAt TEXT);
  `);
  db = new Mixed(raw);
});

const id = () => `id-${++seq}`;

describe('run aggregate averages', () => {
  const run = (table: string, o: { tenantId?: string; projectId?: string | null; status?: string; aggregate?: unknown; createdAt?: string }) =>
    raw.prepare(`INSERT INTO ${table} (id, tenantId, projectId, status, aggregate, createdAt) VALUES (?,?,?,?,?,?)`)
      .run(id(), o.tenantId ?? 't1', o.projectId ?? null, o.status ?? 'completed', JSON.stringify(o.aggregate ?? {}), o.createdAt ?? inWindow);

  it('averages a field over completed runs of the tenant inside the window only', async () => {
    run('analysis_runs', { aggregate: { passRate: 0.5 } });
    run('analysis_runs', { aggregate: { passRate: 1 } });
    run('analysis_runs', { aggregate: { passRate: 0 }, status: 'failed' });
    run('analysis_runs', { aggregate: { passRate: 0 }, tenantId: 't2' });
    run('analysis_runs', { aggregate: { passRate: 0 }, createdAt: before });
    run('analysis_runs', { aggregate: { avgJudgeScore: 3 } }); // no passRate: not sampled
    expect(await db.averageAnalysisRunAggregate('passRate', window)).toEqual({ avg: 0.75, count: 2 });
    expect(await db.averageAnalysisRunAggregate('avgExtractionAccuracy', window)).toEqual({ avg: null, count: 0 });
  });

  it('narrows to a project', async () => {
    run('evaluation_runs', { projectId: 'p1', aggregate: { passRate: 1 } });
    run('evaluation_runs', { projectId: 'p2', aggregate: { passRate: 0 } });
    expect(await db.averageEvaluationRunAggregate('passRate', { ...window, projectId: 'p1' })).toEqual({ avg: 1, count: 1 });
  });

  it('derives the error rate from failed / total for runs stored without it, and skips runs with no items', async () => {
    run('evaluation_runs', { aggregate: { errorRate: 0.5 } });
    run('evaluation_runs', { aggregate: { total: 10, failed: 1 } });
    run('evaluation_runs', { aggregate: { total: 0, failed: 0 } });
    const { avg, count } = await db.averageEvaluationRunAggregate('errorRate', window);
    expect(count).toBe(2);
    expect(avg).toBeCloseTo(0.3, 9);
  });
});

describe('countFailedRagDocuments', () => {
  const doc = (o: { status?: string; tenantId?: string; projectId?: string; ragModuleKey?: string; updatedAt?: string }) =>
    raw.prepare('INSERT INTO rag_documents (id, tenantId, projectId, ragModuleKey, status, updatedAt) VALUES (?,?,?,?,?,?)')
      .run(id(), o.tenantId ?? 't1', o.projectId ?? 'p1', o.ragModuleKey ?? 'kb', o.status ?? 'failed', o.updatedAt ?? inWindow);

  it('counts failed documents updated inside the window, with tenant, project and module filters', async () => {
    doc({}); doc({}); doc({ ragModuleKey: 'other' }); doc({ projectId: 'p2' });
    doc({ status: 'indexed' }); doc({ tenantId: 't2' }); doc({ updatedAt: before });
    expect(await db.countFailedRagDocuments(window)).toBe(4);
    expect(await db.countFailedRagDocuments({ ...window, projectId: 'p1' })).toBe(3);
    expect(await db.countFailedRagDocuments({ ...window, projectId: 'p1', ragModuleKey: 'kb' })).toBe(2);
  });
});

describe('guardrail evaluation reads', () => {
  const log = (o: { passed?: number; latencyMs?: number | null; decision?: string | null; riskScore?: number | null; key?: string; tenantId?: string; createdAt?: string }) =>
    raw.prepare('INSERT INTO guardrail_evaluation_logs (id, tenantId, projectId, guardrailKey, passed, latencyMs, decision, riskScore, createdAt) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id(), o.tenantId ?? 't1', 'p1', o.key ?? 'g1', o.passed ?? 1, o.latencyMs ?? null, o.decision ?? null, o.riskScore ?? null, o.createdAt ?? inWindow);

  it('totals pass/fail and averages latency over the rows that recorded one', async () => {
    log({ passed: 1, latencyMs: 10 }); log({ passed: 0, latencyMs: 30 }); log({ passed: 0 });
    log({ tenantId: 't2' }); log({ createdAt: before }); log({ key: 'g2', passed: 0 });
    expect(await db.getGuardrailEvaluationMetrics({ ...window, guardrailKey: 'g1' }))
      .toEqual({ total: 3, failed: 2, avgLatencyMs: 20, latencyCount: 2 });
    expect(await db.getGuardrailEvaluationMetrics({ ...window, tenantId: 'none' }))
      .toEqual({ total: 0, failed: 0, avgLatencyMs: null, latencyCount: 0 });
  });

  it('totals only the rows that carry a decision', async () => {
    log({ decision: 'block', riskScore: 80 }); log({ decision: 'allow', riskScore: 10 });
    log({ decision: 'require_approval' }); log({ decision: null, riskScore: 99 });
    expect(await db.getGuardrailDecisionTotals(window)).toEqual({ total: 3, blocked: 1, approvals: 1, riskSum: 90 });
  });

  it('reads a tenant DB without the decision column as no decisions', async () => {
    raw.exec('DROP TABLE guardrail_evaluation_logs; CREATE TABLE guardrail_evaluation_logs (id TEXT, tenantId TEXT, createdAt TEXT)');
    expect(await db.getGuardrailDecisionTotals(window)).toEqual({ total: 0, blocked: 0, approvals: 0, riskSum: 0 });
  });
});

describe('getInferenceServerMetricAverages', () => {
  const point = (o: { gpu?: number | null; queue?: number | null; serverKey?: string; timestamp?: string; tenantId?: string }) =>
    raw.prepare('INSERT INTO inference_server_metrics (id, tenantId, serverKey, gpuCacheUsagePercent, numRequestsWaiting, timestamp) VALUES (?,?,?,?,?,?)')
      .run(id(), o.tenantId ?? 't1', o.serverKey ?? 's1', o.gpu ?? null, o.queue ?? null, o.timestamp ?? inWindow);

  it('averages each series over the rows that carry it', async () => {
    point({ gpu: 40, queue: 2 }); point({ gpu: 60 }); point({ queue: 4 });
    point({ gpu: 99, serverKey: 's2' }); point({ gpu: 99, timestamp: before }); point({ gpu: 99, tenantId: 't2' });
    expect(await db.getInferenceServerMetricAverages({ ...window, serverKey: 's1' })).toEqual({
      gpuCacheUsage: { avg: 50, count: 2 },
      requestsWaiting: { avg: 3, count: 2 },
    });
    expect((await db.getInferenceServerMetricAverages(window)).gpuCacheUsage.count).toBe(3);
  });
});

describe('listRedTeamRunAggregates', () => {
  const run = (o: { status?: string; aggregate?: unknown; finishedAt?: string | null; createdAt?: string; projectId?: string; tenantId?: string }) =>
    raw.prepare('INSERT INTO redteam_runs (id, tenantId, projectId, status, aggregate, finishedAt, createdAt) VALUES (?,?,?,?,?,?,?)')
      .run(id(), o.tenantId ?? 't1', o.projectId ?? 'p1', o.status ?? 'completed',
        o.aggregate === null ? null : JSON.stringify(o.aggregate ?? { completed: 1 }), o.finishedAt === undefined ? inWindow : o.finishedAt, o.createdAt ?? before);

  it('returns the aggregates of completed runs by finish time, falling back to creation time', async () => {
    run({ aggregate: { n: 1 } });
    run({ aggregate: { n: 2 }, finishedAt: null, createdAt: inWindow });
    run({ aggregate: { n: 3 }, finishedAt: before });
    run({ aggregate: { n: 4 }, finishedAt: null });
    run({ status: 'running' }); run({ aggregate: null }); run({ tenantId: 't2' }); run({ projectId: 'p2', aggregate: { n: 5 } });
    const all = (await db.listRedTeamRunAggregates(window)) as Array<{ n: number }>;
    expect(all.map((a) => a.n).sort()).toEqual([1, 2, 5]);
    expect(await db.listRedTeamRunAggregates({ ...window, projectId: 'p2' })).toEqual([{ n: 5 }]);
  });
});
