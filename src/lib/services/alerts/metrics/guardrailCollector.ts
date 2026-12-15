/**
 * Guardrail metric collector.
 *
 * Reads `guardrail_evaluation_logs` through the database provider to compute
 * fail rate, latency, and evaluation count metrics over a rolling time window.
 */

import { getTenantDatabase } from '@/lib/database';
import type { AlertMetric } from '@/lib/database';
import type { IMetricCollector, MetricQuery, MetricResult } from './types';

export class GuardrailCollector implements IMetricCollector {
  readonly supportedMetrics: AlertMetric[] = [
    'guardrail_fail_rate',
    'guardrail_avg_latency_ms',
    'guardrail_total_evaluations',
  ];

  async collect(query: MetricQuery): Promise<MetricResult> {
    if (!this.supportedMetrics.includes(query.metric)) return { value: 0, sampleCount: 0 };

    const db = await getTenantDatabase(query.tenantDbName);
    const to = new Date();
    const from = new Date(to.getTime() - query.windowMinutes * 60 * 1000);
    const totals = await db.getGuardrailEvaluationMetrics({
      tenantId: query.tenantId,
      from,
      to,
      projectId: query.scope?.projectId,
      guardrailKey: query.scope?.guardrailKey,
    });

    switch (query.metric) {
      case 'guardrail_fail_rate':
        return { value: totals.total > 0 ? (totals.failed / totals.total) * 100 : 0, sampleCount: totals.total };
      case 'guardrail_avg_latency_ms':
        return { value: totals.avgLatencyMs || 0, sampleCount: totals.latencyCount };
      default:
        return { value: totals.total, sampleCount: totals.total };
    }
  }
}
