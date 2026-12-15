/**
 * Inference server metric collector.
 *
 * Reads `inference_server_metrics` through the database provider to compute GPU
 * cache usage and request queue depth over a rolling time window.
 */

import { getTenantDatabase } from '@/lib/database';
import type { AlertMetric } from '@/lib/database';
import type { IMetricCollector, MetricQuery, MetricResult } from './types';

export class InferenceServerCollector implements IMetricCollector {
  readonly supportedMetrics: AlertMetric[] = [
    'gpu_cache_usage',
    'request_queue_depth',
  ];

  async collect(query: MetricQuery): Promise<MetricResult> {
    if (!this.supportedMetrics.includes(query.metric)) return { value: 0, sampleCount: 0 };

    const db = await getTenantDatabase(query.tenantDbName);
    const to = new Date();
    const from = new Date(to.getTime() - query.windowMinutes * 60 * 1000);
    const averages = await db.getInferenceServerMetricAverages({
      tenantId: query.tenantId,
      from,
      to,
      serverKey: query.scope?.serverKey,
    });
    const picked = query.metric === 'gpu_cache_usage' ? averages.gpuCacheUsage : averages.requestsWaiting;
    return { value: picked.avg || 0, sampleCount: picked.count };
  }
}
