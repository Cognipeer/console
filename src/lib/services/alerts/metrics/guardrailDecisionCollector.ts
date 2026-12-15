/**
 * Guardrail DECISION metric collector.
 *
 * Aggregates the hook plane's verdicts over a rolling window:
 *   - guardrail_block_rate       ← % of decisions that were 'block'
 *   - guardrail_approval_rate    ← % that were 'require_approval' (see below)
 *   - guardrail_avg_risk_score   ← average riskScore (0–100)
 *   - guardrail_total_decisions  ← count
 *
 * An alert like `guardrail_block_rate > 20` fires when a guardrail starts
 * blocking a surge of calls — a runaway agent, or a policy change that was
 * broader than its author thought.
 *
 * ── WHY THIS IS SEPARATE FROM GuardrailCollector ───────────────────────────
 * That collector answers "how is the guardrail SERVICE doing" — fail rate,
 * latency, evaluation count — over every row in the table. This one answers
 * "what is the guardrail DECIDING", and its denominator is only the rows a hook
 * wrote. Folding them together would mean one of the two questions silently got
 * the other's population.
 *
 * The numbers come from `guardrail_evaluation_logs.decision` / `.riskScore`,
 * which every guardrail evaluation writes in both editions.
 *
 * ── 'require_approval' ─────────────────────────────────────────────────────
 * A vestigial rung. It has no store and no UI in the hook plane, so nothing
 * writes it and the rate is structurally 0. It is computed honestly rather than
 * hardcoded, so it starts reporting the moment something does emit that
 * decision.
 *
 * The query lives in the database provider (a tenant DB that has not run the hook-plane
 * migration yet reads as no decisions).
 */

import { getTenantDatabase } from '@/lib/database';
import type { AlertMetric } from '@/lib/database';
import type { GuardrailDecisionTotals } from '@/lib/database/provider/alertMetrics';
import type { IMetricCollector, MetricQuery, MetricResult } from './types';

export class GuardrailDecisionCollector implements IMetricCollector {
  readonly supportedMetrics: AlertMetric[] = [
    'guardrail_block_rate',
    'guardrail_approval_rate',
    'guardrail_avg_risk_score',
    'guardrail_total_decisions',
  ];

  async collect(query: MetricQuery): Promise<MetricResult> {
    const db = await getTenantDatabase(query.tenantDbName);
    const to = new Date();
    const from = new Date(to.getTime() - query.windowMinutes * 60 * 1000);
    const totals = await db.getGuardrailDecisionTotals({
      tenantId: query.tenantId,
      from,
      to,
      projectId: query.scope?.projectId,
      guardrailKey: query.scope?.guardrailKey,
    });
    return { value: this.value(query.metric, totals), sampleCount: totals.total };
  }

  private value(metric: AlertMetric, totals: GuardrailDecisionTotals): number {
    if (totals.total === 0) return 0;
    switch (metric) {
      case 'guardrail_block_rate':
        return (totals.blocked / totals.total) * 100;
      case 'guardrail_approval_rate':
        return (totals.approvals / totals.total) * 100;
      case 'guardrail_avg_risk_score':
        return totals.riskSum / totals.total;
      case 'guardrail_total_decisions':
        return totals.total;
      default:
        return 0;
    }
  }
}
