/**
 * The analysis, evaluation, RAG, guardrail and inference collectors turn the
 * provider's window aggregates into metric values; the queries themselves are
 * covered by alert-metric-provider-sqlite.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  db: {} as Record<string, ReturnType<typeof vi.fn>>,
}));

vi.mock('@/lib/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/database')>()),
  getTenantDatabase: vi.fn(async () => h.db),
}));

import { AnalysisCollector } from '@/lib/services/alerts/metrics/analysisCollector';
import { EvaluationCollector } from '@/lib/services/alerts/metrics/evaluationCollector';
import { RagCollector } from '@/lib/services/alerts/metrics/ragCollector';
import { GuardrailCollector } from '@/lib/services/alerts/metrics/guardrailCollector';
import { GuardrailDecisionCollector } from '@/lib/services/alerts/metrics/guardrailDecisionCollector';
import { InferenceServerCollector } from '@/lib/services/alerts/metrics/inferenceServerCollector';
import type { AlertMetric } from '@/lib/database';

const q = (metric: string, scope?: Record<string, string>) => ({
  tenantDbName: 'tenant_db', tenantId: 't1', metric: metric as AlertMetric, windowMinutes: 30, scope,
});

beforeEach(() => { h.db = {}; });

describe('run aggregate collectors', () => {
  it('turn the average into a percentage and pass the window, tenant and project through', async () => {
    h.db.averageAnalysisRunAggregate = vi.fn(async () => ({ avg: 0.42, count: 5 }));
    const result = await new AnalysisCollector().collect(q('analysis_avg_judge_score', { projectId: 'p1' }));
    expect(result.value).toBeCloseTo(42, 9);
    expect(result.sampleCount).toBe(5);
    const [field, window] = h.db.averageAnalysisRunAggregate.mock.calls[0] as unknown as [string, { tenantId: string; projectId: string; from: Date; to: Date }];
    expect(field).toBe('avgJudgeScore');
    expect(window).toMatchObject({ tenantId: 't1', projectId: 'p1' });
    expect(window.to.getTime() - window.from.getTime()).toBe(30 * 60 * 1000);
  });

  it('read an empty window as no data', async () => {
    h.db.averageEvaluationRunAggregate = vi.fn(async () => ({ avg: null, count: 0 }));
    expect(await new EvaluationCollector().collect(q('evaluation_error_rate'))).toEqual({ value: 0, sampleCount: 0 });
    expect(h.db.averageEvaluationRunAggregate.mock.calls[0][0]).toBe('errorRate');
  });

  it('ignore a metric they do not own', async () => {
    expect(await new AnalysisCollector().collect(q('rag_failed_documents'))).toEqual({ value: 0, sampleCount: 0 });
    expect(await new EvaluationCollector().collect(q('rag_failed_documents'))).toEqual({ value: 0, sampleCount: 0 });
  });
});

describe('RagCollector', () => {
  it('reports the failed document count with its scope', async () => {
    h.db.countFailedRagDocuments = vi.fn(async () => 7);
    expect(await new RagCollector().collect(q('rag_failed_documents', { ragModuleKey: 'kb' }))).toEqual({ value: 7, sampleCount: 7 });
    expect(h.db.countFailedRagDocuments.mock.calls[0][0]).toMatchObject({ tenantId: 't1', ragModuleKey: 'kb' });
  });
});

describe('GuardrailCollector', () => {
  beforeEach(() => {
    h.db.getGuardrailEvaluationMetrics = vi.fn(async () => ({ total: 8, failed: 2, avgLatencyMs: 120, latencyCount: 6 }));
  });

  it('derives fail rate, latency and count from one aggregate', async () => {
    const c = new GuardrailCollector();
    expect(await c.collect(q('guardrail_fail_rate'))).toEqual({ value: 25, sampleCount: 8 });
    expect(await c.collect(q('guardrail_avg_latency_ms'))).toEqual({ value: 120, sampleCount: 6 });
    expect(await c.collect(q('guardrail_total_evaluations'))).toEqual({ value: 8, sampleCount: 8 });
  });

  it('is 0 without evaluations', async () => {
    h.db.getGuardrailEvaluationMetrics = vi.fn(async () => ({ total: 0, failed: 0, avgLatencyMs: null, latencyCount: 0 }));
    expect(await new GuardrailCollector().collect(q('guardrail_fail_rate'))).toEqual({ value: 0, sampleCount: 0 });
    expect(await new GuardrailCollector().collect(q('guardrail_avg_latency_ms'))).toEqual({ value: 0, sampleCount: 0 });
  });
});

describe('GuardrailDecisionCollector', () => {
  it('computes rates and the average risk over decided rows', async () => {
    h.db.getGuardrailDecisionTotals = vi.fn(async () => ({ total: 4, blocked: 1, approvals: 0, riskSum: 100 }));
    const c = new GuardrailDecisionCollector();
    expect(await c.collect(q('guardrail_block_rate', { guardrailKey: 'g1' }))).toEqual({ value: 25, sampleCount: 4 });
    expect(await c.collect(q('guardrail_avg_risk_score'))).toEqual({ value: 25, sampleCount: 4 });
    expect(await c.collect(q('guardrail_total_decisions'))).toEqual({ value: 4, sampleCount: 4 });
    expect(h.db.getGuardrailDecisionTotals.mock.calls[0][0]).toMatchObject({ guardrailKey: 'g1' });
  });
});

describe('InferenceServerCollector', () => {
  it('picks the series of the metric', async () => {
    h.db.getInferenceServerMetricAverages = vi.fn(async () => ({
      gpuCacheUsage: { avg: 55, count: 3 },
      requestsWaiting: { avg: null, count: 0 },
    }));
    const c = new InferenceServerCollector();
    expect(await c.collect(q('gpu_cache_usage', { serverKey: 's1' }))).toEqual({ value: 55, sampleCount: 3 });
    expect(await c.collect(q('request_queue_depth'))).toEqual({ value: 0, sampleCount: 0 });
    expect(h.db.getInferenceServerMetricAverages.mock.calls[0][0]).toMatchObject({ serverKey: 's1' });
  });
});
