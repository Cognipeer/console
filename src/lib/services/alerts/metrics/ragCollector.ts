/**
 * RAG metric collector.
 *
 * Counts failed `rag_documents` over a rolling window. The query lives in the
 * database provider.
 */

import { getTenantDatabase } from '@/lib/database';
import type { AlertMetric } from '@/lib/database';
import type { IMetricCollector, MetricQuery, MetricResult } from './types';

export class RagCollector implements IMetricCollector {
  readonly supportedMetrics: AlertMetric[] = [
    'rag_failed_documents',
  ];

  async collect(query: MetricQuery): Promise<MetricResult> {
    if (query.metric !== 'rag_failed_documents') return { value: 0, sampleCount: 0 };

    const db = await getTenantDatabase(query.tenantDbName);
    const to = new Date();
    const from = new Date(to.getTime() - query.windowMinutes * 60 * 1000);
    const count = await db.countFailedRagDocuments({
      tenantId: query.tenantId,
      from,
      to,
      projectId: query.scope?.projectId,
      ragModuleKey: query.scope?.ragModuleKey,
    });
    return { value: count, sampleCount: count };
  }
}
