/**
 * MongoDB: averages over the embedded `aggregate` of completed runs, shared by
 * the analysis and evaluation alert queries. Same semantics as the SQLite twin.
 */
import type { Db } from 'mongodb';
import type { AlertAverage, AlertMetricWindow } from '../provider/alertMetrics';

export async function mongoRunAggregateAverage(
  db: Db,
  collection: string,
  field: string,
  window: AlertMetricWindow,
): Promise<AlertAverage> {
  const filter: Record<string, unknown> = {
    tenantId: window.tenantId,
    createdAt: { $gte: window.from, $lte: window.to },
    status: 'completed',
  };
  if (window.projectId) filter.projectId = window.projectId;
  const ref: unknown = field === 'errorRate' && collection === 'evaluation_runs'
    ? {
        $ifNull: [
          '$aggregate.errorRate',
          {
            $cond: [
              { $gt: ['$aggregate.total', 0] },
              { $divide: [{ $ifNull: ['$aggregate.failed', 0] }, '$aggregate.total'] },
              null,
            ],
          },
        ],
      }
    : `$aggregate.${field}`;
  const [result] = await db.collection(collection).aggregate([
    { $match: filter },
    { $project: { v: ref } },
    {
      $group: {
        _id: null,
        avgVal: { $avg: '$v' },
        cnt: { $sum: { $cond: [{ $gt: ['$v', null] }, 1, 0] } },
      },
    },
  ]).toArray();
  return { avg: (result?.avgVal as number | null) ?? null, count: (result?.cnt as number) ?? 0 };
}
