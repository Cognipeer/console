/**
 * Read-side shapes of the alert metric collectors.
 *
 * Each query is one rolling window over one tenant's rows. The providers answer
 * with the aggregate itself (counts, sums, averages), never with raw rows, so
 * the collectors hold no SQL or pipeline of their own.
 */

/** Window every alert metric query shares. `from` and `to` are inclusive. */
export interface AlertMetricWindow {
  tenantId: string;
  from: Date;
  to: Date;
  projectId?: string;
}

/** Average of a numeric field and how many rows carried it. `avg` is null when none did. */
export interface AlertAverage {
  avg: number | null;
  count: number;
}

/** Fields of a completed analysis run's `aggregate` that an alert may average. */
export type AnalysisRunAggregateField = 'passRate' | 'avgJudgeScore' | 'avgExtractionAccuracy';

/**
 * Fields of a completed evaluation run's `aggregate` that an alert may average.
 * `errorRate` falls back to failed / total for runs stored before it existed; a
 * run with no items has no rate and is not counted.
 */
export type EvaluationRunAggregateField = 'passRate' | 'avgScore' | 'errorRate';

export interface RagFailedDocumentsQuery extends AlertMetricWindow {
  ragModuleKey?: string;
}

export interface GuardrailEvaluationMetricsQuery extends AlertMetricWindow {
  guardrailKey?: string;
}

export interface GuardrailEvaluationMetrics {
  total: number;
  /** Evaluations with `passed` = false. */
  failed: number;
  /** Average latency over the rows that recorded one; null when none did. */
  avgLatencyMs: number | null;
  latencyCount: number;
}

export interface GuardrailDecisionTotals {
  /** Rows that carry a decision (older rows have none and are not counted). */
  total: number;
  blocked: number;
  approvals: number;
  riskSum: number;
}

export interface InferenceServerMetricAveragesQuery {
  tenantId: string;
  from: Date;
  to: Date;
  serverKey?: string;
}

export interface InferenceServerMetricAverages {
  gpuCacheUsage: AlertAverage;
  requestsWaiting: AlertAverage;
}
