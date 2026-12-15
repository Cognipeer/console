/**
 * Analysis metric collector.
 *
 * Averages aggregate fields of completed `analysis_runs` over a rolling window:
 *   - analysis_pass_rate        ← aggregate.passRate
 *   - analysis_avg_judge_score  ← aggregate.avgJudgeScore
 *   - analysis_avg_accuracy     ← aggregate.avgExtractionAccuracy
 * All returned as 0–100 percentages. The query lives in the database provider.
 */

import { getTenantDatabase } from '@/lib/database';
import type { AlertMetric } from '@/lib/database';
import type { AnalysisRunAggregateField } from '@/lib/database/provider/alertMetrics';
import type { IMetricCollector, MetricQuery, MetricResult } from './types';

const FIELD_BY_METRIC: Partial<Record<AlertMetric, AnalysisRunAggregateField>> = {
  analysis_pass_rate: 'passRate',
  analysis_avg_judge_score: 'avgJudgeScore',
  analysis_avg_accuracy: 'avgExtractionAccuracy',
};

export class AnalysisCollector implements IMetricCollector {
  readonly supportedMetrics: AlertMetric[] = [
    'analysis_pass_rate',
    'analysis_avg_judge_score',
    'analysis_avg_accuracy',
  ];

  async collect(query: MetricQuery): Promise<MetricResult> {
    const field = FIELD_BY_METRIC[query.metric];
    if (!field) return { value: 0, sampleCount: 0 };

    const db = await getTenantDatabase(query.tenantDbName);
    const to = new Date();
    const from = new Date(to.getTime() - query.windowMinutes * 60 * 1000);
    const { avg, count } = await db.averageAnalysisRunAggregate(field, {
      tenantId: query.tenantId,
      from,
      to,
      projectId: query.scope?.projectId,
    });
    return { value: (avg ?? 0) * 100, sampleCount: count };
  }
}
