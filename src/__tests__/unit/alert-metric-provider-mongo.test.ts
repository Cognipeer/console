/**
 * The alert metric reads of the MongoDB provider against a REAL mongod
 * (mongodb-memory-server), with the same fixtures as the SQLite twin test: window
 * bounds, tenant and project filters, the errorRate fallback, the `finishedAt`
 * null fallback and the sample counts the collectors consume.
 */
import { createRequire } from 'node:module';
import { MongoClient, type Db } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/database/mongodb/base', () => ({
  MongoDBProviderBase: class {},
  escapeRegex: (s: string) => s,
  COLLECTIONS: {
    analysisRuns: 'analysis_runs',
    evaluationRuns: 'evaluation_runs',
    ragDocuments: 'rag_documents',
    guardrailEvalLogs: 'guardrail_evaluation_logs',
    inferenceServerMetrics: 'inference_server_metrics',
    redTeamRuns: 'redteam_runs',
  },
}));

import { AnalysisMixin } from '@/lib/database/mongodb/analysis.mixin';
import { EvaluationMixin } from '@/lib/database/mongodb/evaluation.mixin';
import { RagMixin } from '@/lib/database/mongodb/rag.mixin';
import { GuardrailMixin } from '@/lib/database/mongodb/guardrail.mixin';
import { InferenceMixin } from '@/lib/database/mongodb/inference.mixin';
import { RedTeamMixin } from '@/lib/database/mongodb/redteam.mixin';

const MONGO_AVAILABLE: boolean = (() => {
  try {
    createRequire(import.meta.url).resolve('mongodb-memory-server');
    return true;
  } catch {
    return false;
  }
})();

const NOW = new Date('2026-11-01T12:00:00.000Z');
const FROM = new Date(NOW.getTime() - 60 * 60 * 1000);
const inWindow = new Date(NOW.getTime() - 10 * 60 * 1000);
const before = new Date(NOW.getTime() - 3 * 60 * 60 * 1000);
const window = { tenantId: 't1', from: FROM, to: NOW };

describe.runIf(MONGO_AVAILABLE)('MongoDB alert metric reads', () => {
  let server: { getUri(): string; stop(): Promise<boolean> };
  let client: MongoClient;
  let db: Db;
  let p: any;

  beforeAll(async () => {
    const { MongoMemoryServer } = await import('mongodb-memory-server');
    server = await MongoMemoryServer.create();
    client = await MongoClient.connect(server.getUri());
  }, 120_000);

  afterAll(async () => {
    await client?.close();
    await server?.stop();
  });

  beforeEach(() => {
    db = client.db(`tenant_${Math.random().toString(36).slice(2)}`);
    class FakeBase { protected getTenantDb() { return db; } }
    const Mixed = [AnalysisMixin, EvaluationMixin, RagMixin, GuardrailMixin, InferenceMixin, RedTeamMixin]
      .reduce((base, mixin) => (mixin as (b: unknown) => unknown)(base), FakeBase as unknown) as new () => any;
    p = new Mixed();
  });

  describe('run aggregate averages', () => {
    const run = (col: string, o: { tenantId?: string; projectId?: string | null; status?: string; aggregate?: unknown; createdAt?: Date }) =>
      db.collection(col).insertOne({ tenantId: o.tenantId ?? 't1', projectId: o.projectId ?? null, status: o.status ?? 'completed', aggregate: o.aggregate ?? {}, createdAt: o.createdAt ?? inWindow });

    it('averages a field over completed runs of the tenant inside the window only', async () => {
      await run('analysis_runs', { aggregate: { passRate: 0.5 } });
      await run('analysis_runs', { aggregate: { passRate: 1 } });
      await run('analysis_runs', { aggregate: { passRate: 0 }, status: 'failed' });
      await run('analysis_runs', { aggregate: { passRate: 0 }, tenantId: 't2' });
      await run('analysis_runs', { aggregate: { passRate: 0 }, createdAt: before });
      await run('analysis_runs', { aggregate: { avgJudgeScore: 3 } });
      expect(await p.averageAnalysisRunAggregate('passRate', window)).toEqual({ avg: 0.75, count: 2 });
      expect(await p.averageAnalysisRunAggregate('avgExtractionAccuracy', window)).toEqual({ avg: null, count: 0 });
    });

    it('narrows to a project', async () => {
      await run('evaluation_runs', { projectId: 'p1', aggregate: { passRate: 1 } });
      await run('evaluation_runs', { projectId: 'p2', aggregate: { passRate: 0 } });
      expect(await p.averageEvaluationRunAggregate('passRate', { ...window, projectId: 'p1' })).toEqual({ avg: 1, count: 1 });
    });

    it('derives the error rate from failed / total for runs stored without it, and skips runs with no items', async () => {
      await run('evaluation_runs', { aggregate: { errorRate: 0.5 } });
      await run('evaluation_runs', { aggregate: { total: 10, failed: 1 } });
      await run('evaluation_runs', { aggregate: { total: 0, failed: 0 } });
      const { avg, count } = await p.averageEvaluationRunAggregate('errorRate', window);
      expect(count).toBe(2);
      expect(avg).toBeCloseTo(0.3, 9);
    });
  });

  it('counts failed RAG documents with tenant, project and module filters', async () => {
    const doc = (o: { status?: string; tenantId?: string; projectId?: string; ragModuleKey?: string; updatedAt?: Date }) =>
      db.collection('rag_documents').insertOne({ tenantId: o.tenantId ?? 't1', projectId: o.projectId ?? 'p1', ragModuleKey: o.ragModuleKey ?? 'kb', status: o.status ?? 'failed', updatedAt: o.updatedAt ?? inWindow });
    await doc({}); await doc({}); await doc({ ragModuleKey: 'other' }); await doc({ projectId: 'p2' });
    await doc({ status: 'indexed' }); await doc({ tenantId: 't2' }); await doc({ updatedAt: before });
    expect(await p.countFailedRagDocuments(window)).toBe(4);
    expect(await p.countFailedRagDocuments({ ...window, projectId: 'p1' })).toBe(3);
    expect(await p.countFailedRagDocuments({ ...window, projectId: 'p1', ragModuleKey: 'kb' })).toBe(2);
  });

  describe('guardrail decision totals', () => {
    const log = (o: Record<string, unknown>) =>
      db.collection('guardrail_evaluation_logs').insertOne({ tenantId: 't1', projectId: 'p1', guardrailKey: 'g1', passed: true, createdAt: inWindow, ...o });

    it('totals only the rows that carry a decision', async () => {
      await log({ decision: 'block', riskScore: 80 }); await log({ decision: 'allow', riskScore: 10 });
      await log({ decision: 'require_approval' }); await log({ decision: null, riskScore: 99 }); await log({ riskScore: 99 });
      await log({ decision: 'block', createdAt: before }); await log({ decision: 'block', tenantId: 't2' });
      expect(await p.getGuardrailDecisionTotals(window)).toEqual({ total: 3, blocked: 1, approvals: 1, riskSum: 90 });
    });
  });

  describe('getInferenceServerMetricAverages', () => {
    const point = (o: { gpu?: number | null; queue?: number | null; serverKey?: string; timestamp?: Date; tenantId?: string }) =>
      db.collection('inference_server_metrics').insertOne({ tenantId: o.tenantId ?? 't1', serverKey: o.serverKey ?? 's1', gpuCacheUsagePercent: o.gpu ?? null, numRequestsWaiting: o.queue ?? null, timestamp: o.timestamp ?? inWindow });

    it('averages each series over the rows that carry it; the sample count is every row in the window', async () => {
      await point({ gpu: 40, queue: 2 }); await point({ gpu: 60 }); await point({ queue: 4 });
      await point({ gpu: 99, serverKey: 's2' }); await point({ gpu: 99, timestamp: before }); await point({ gpu: 99, tenantId: 't2' });
      expect(await p.getInferenceServerMetricAverages({ ...window, serverKey: 's1' })).toEqual({
        gpuCacheUsage: { avg: 50, count: 3 },
        requestsWaiting: { avg: 3, count: 3 },
      });
      expect((await p.getInferenceServerMetricAverages(window)).gpuCacheUsage.count).toBe(4);
    });
  });

  describe('listRedTeamRunAggregates', () => {
    const run = (o: { status?: string; aggregate?: unknown; finishedAt?: Date | null; createdAt?: Date; projectId?: string; tenantId?: string }) =>
      db.collection('redteam_runs').insertOne({
        tenantId: o.tenantId ?? 't1', projectId: o.projectId ?? 'p1', status: o.status ?? 'completed',
        aggregate: o.aggregate === null ? null : (o.aggregate ?? { completed: 1 }),
        finishedAt: o.finishedAt === undefined ? inWindow : o.finishedAt, createdAt: o.createdAt ?? before,
      });

    it('returns the aggregates of completed runs by finish time, falling back to creation time', async () => {
      await run({ aggregate: { n: 1 } });
      await run({ aggregate: { n: 2 }, finishedAt: null, createdAt: inWindow });
      await run({ aggregate: { n: 3 }, finishedAt: before });
      await run({ aggregate: { n: 4 }, finishedAt: null });
      await run({ status: 'running' }); await run({ tenantId: 't2' }); await run({ projectId: 'p2', aggregate: { n: 5 } });
      const all = ((await p.listRedTeamRunAggregates(window)) as Array<{ n: number }>).map((a) => a.n).sort();
      expect(all).toEqual([1, 2, 5]);
      expect(await p.listRedTeamRunAggregates({ ...window, projectId: 'p2' })).toEqual([{ n: 5 }]);
    });
  });
});
