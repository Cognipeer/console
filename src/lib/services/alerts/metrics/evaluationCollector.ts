/**
 * Evaluation metric collector.
 *
 * Averages aggregate fields of completed `evaluation_runs` over a rolling
 * window:
 *   - evaluation_pass_rate  ← aggregate.passRate
 *   - evaluation_avg_score  ← aggregate.avgScore
 *   - evaluation_error_rate ← aggregate.errorRate (runs stored before the field
 *     existed derive it from failed / total)
 * All returned as 0–100 percentages. The query lives in the database provider.
 */

import { getTenantDatabase } from '@/lib/database';
import type { AlertMetric } from '@/lib/database';
import type { EvaluationRunAggregateField } from '@/lib/database/provider/alertMetrics';
import type { IMetricCollector, MetricQuery, MetricResult } from './types';

const FIELD_BY_METRIC: Partial<Record<AlertMetric, EvaluationRunAggregateField>> = {
  evaluation_pass_rate: 'passRate',
  evaluation_avg_score: 'avgScore',
  evaluation_error_rate: 'errorRate',
};

export class EvaluationCollector implements IMetricCollector {
  readonly supportedMetrics: AlertMetric[] = [
    'evaluation_pass_rate',
    'evaluation_avg_score',
    'evaluation_error_rate',
  ];

  async collect(query: MetricQuery): Promise<MetricResult> {
    const field = FIELD_BY_METRIC[query.metric];
    if (!field) return { value: 0, sampleCount: 0 };

    const db = await getTenantDatabase(query.tenantDbName);
    const to = new Date();
    const from = new Date(to.getTime() - query.windowMinutes * 60 * 1000);
    const { avg, count } = await db.averageEvaluationRunAggregate(field, {
      tenantId: query.tenantId,
      from,
      to,
      projectId: query.scope?.projectId,
    });
    return { value: (avg ?? 0) * 100, sampleCount: count };
  }
}
