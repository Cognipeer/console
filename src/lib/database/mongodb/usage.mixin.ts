/**
 * MongoDB Provider – Cross-service usage rollup mixin
 *
 * `usage_daily` holds one row per (dimension tuple, UTC day) with additive
 * counters. Writes are $inc upserts so concurrent flushers (multi-instance)
 * never conflict; the unique dimension index only backstops the upsert filter.
 */

import { ObjectId, type Filter } from 'mongodb';
import type { IUsageDaily, IUsageDailyDayTotals, IUsageDailyIncrement, UsageDailyDayQuery } from '../provider.interface';
import { USAGE_DAY_COUNTERS, toUsageDayTotals, usageDayUnitNames } from '../provider/usageDailyDay';
import type { Constructor } from './types';
import { MongoDBProviderBase, COLLECTIONS } from './base';
import { ensureTenantCollectionIndexes } from './indexManifest';
import { isValidMongoId } from '../ids';

const COUNTER_FIELDS = [
  'requests',
  'errors',
  'inputTokens',
  'outputTokens',
  'cachedInputTokens',
  'cachedWriteTokens',
  'reasoningTokens',
  'totalTokens',
  'costUsd',
  'latencyMsSum',
  'latencyCount',
] as const;

export function UsageRollupMixin<TBase extends Constructor<MongoDBProviderBase>>(
  Base: TBase,
) {
  return class UsageRollupOps extends Base {
    async incrementUsageDaily(rows: IUsageDailyIncrement[]): Promise<void> {
      if (rows.length === 0) return;
      const db = this.getTenantDb();
      await ensureTenantCollectionIndexes(db, COLLECTIONS.usageDaily);

      const ops = rows.map((row) => {
        // Every counter is always $inc'd (0 when omitted) so first-insert rows
        // carry the full counter set and readers never see missing fields.
        const inc: Record<string, number> = Object.fromEntries(
          COUNTER_FIELDS.map((field) => [field, row[field] ?? 0]),
        );
        for (const [unit, value] of Object.entries(row.units ?? {})) {
          if (typeof value === 'number' && value !== 0) {
            inc[`units.${unit}`] = value;
          }
        }

        return {
          updateOne: {
            filter: {
              tenantId: row.tenantId,
              projectId: row.projectId,
              userId: row.userId,
              apiTokenId: row.apiTokenId,
              source: row.source,
              service: row.service,
              refKey: row.refKey,
              agentKey: row.agentKey ?? '',
              metadataKey: row.metadataKey ?? '',
              day: row.day,
            },
            update: {
              $inc: inc,
              // Same metadataKey ⇒ same metadata object by construction
              // (metadataKey is its canonical serialization), so overwriting
              // on every increment is safe and keeps a stale object from
              // lingering if the shape changed upstream.
              $set: { updatedAt: new Date(), metadata: row.metadata ?? {} },
              $setOnInsert: {
                actorType: row.actorType,
                // Real Date for the reports engine's range filters/bucketing.
                dayDate: new Date(`${row.day}T00:00:00.000Z`),
              },
            },
            upsert: true,
          },
        };
      });

      await db
        .collection(COLLECTIONS.usageDaily)
        .bulkWrite(ops, { ordered: false });
    }

    async setUsageDailyCost(
      updates: Array<{ id: string; costUsd: number }>,
    ): Promise<number> {
      // A malformed id names no row (SQLite updates nothing for it); it must not fail the whole batch.
      const valid = updates.filter((row) => isValidMongoId(row.id));
      if (valid.length === 0) return 0;
      const db = this.getTenantDb();
      const result = await db.collection(COLLECTIONS.usageDaily).bulkWrite(
        valid.map((row) => ({
          updateOne: {
            filter: { _id: new ObjectId(row.id) },
            update: { $set: { costUsd: row.costUsd, updatedAt: new Date() } },
          },
        })),
        { ordered: false },
      );
      return result.modifiedCount;
    }

    async listUsageDaily(filter: {
      projectId?: string;
      userId?: string;
      apiTokenId?: string;
      service?: string;
      refKey?: string;
      agentKey?: string;
      source?: string;
      fromDay?: string;
      toDay?: string;
      limit?: number;
    }): Promise<IUsageDaily[]> {
      const db = this.getTenantDb();
      const query: Filter<IUsageDaily> = {};
      if (filter.projectId !== undefined) query.projectId = filter.projectId;
      if (filter.userId !== undefined) query.userId = filter.userId;
      if (filter.apiTokenId !== undefined) query.apiTokenId = filter.apiTokenId;
      if (filter.service !== undefined) query.service = filter.service;
      if (filter.refKey !== undefined) query.refKey = filter.refKey;
      if (filter.agentKey !== undefined) query.agentKey = filter.agentKey;
      if (filter.source !== undefined) query.source = filter.source;
      if (filter.fromDay || filter.toDay) {
        query.day = {
          ...(filter.fromDay ? { $gte: filter.fromDay } : {}),
          ...(filter.toDay ? { $lte: filter.toDay } : {}),
        };
      }

      const rows = await db
        .collection<IUsageDaily>(COLLECTIONS.usageDaily)
        .find(query)
        .sort({ day: -1 })
        .limit(filter.limit ?? 1000)
        .toArray();

      return rows.map((row) => ({ ...row, _id: row._id?.toString() }));
    }

    async aggregateUsageDailyByDay(q: UsageDailyDayQuery): Promise<IUsageDailyDayTotals[]> {
      const db = this.getTenantDb();
      const match: Filter<IUsageDaily> = { service: q.service };
      if (q.refKey !== undefined) match.refKey = q.refKey;
      if (q.projectId !== undefined) match.projectId = q.projectId;
      if (q.excludeSources && q.excludeSources.length > 0) match.source = { $nin: q.excludeSources };
      if (q.fromDay || q.toDay) {
        match.day = {
          ...(q.fromDay ? { $gte: q.fromDay } : {}),
          ...(q.toDay ? { $lte: q.toDay } : {}),
        };
      }
      const unitNames = usageDayUnitNames(q.units);
      const group: Record<string, unknown> = { _id: '$day' };
      for (const field of USAGE_DAY_COUNTERS) group[field] = { $sum: { $ifNull: [`$${field}`, 0] } };
      unitNames.forEach((name, i) => {
        group[`u${i}`] = { $sum: { $ifNull: [`$units.${name}`, 0] } };
      });

      const days = await db
        .collection<IUsageDaily>(COLLECTIONS.usageDaily)
        .aggregate<Record<string, unknown>>([{ $match: match }, { $group: group }, { $sort: { _id: 1 } }])
        .toArray();
      return days.map((d) => toUsageDayTotals(String(d._id), d, unitNames));
    }

    async forEachUsageDaily(
      filter: {
        service: string;
        refKeys?: string[];
        projectId?: string;
        userId?: string;
        agentKey?: string;
        fromDay: string;
        toDay: string;
        limit: number;
      },
      visit: (row: IUsageDaily) => void,
    ): Promise<{ truncated: boolean }> {
      if (filter.refKeys && filter.refKeys.length === 0) return { truncated: false };
      const query: Filter<IUsageDaily> = {
        service: filter.service,
        day: { $gte: filter.fromDay, $lte: filter.toDay },
      };
      if (filter.refKeys) query.refKey = { $in: filter.refKeys };
      if (filter.projectId !== undefined) query.projectId = filter.projectId;
      if (filter.userId !== undefined) query.userId = filter.userId;
      if (filter.agentKey !== undefined) query.agentKey = filter.agentKey;

      // A cursor, so the range is never held in memory. No index orders the
      // service's rows by day alone, so the sort may spill on a large range.
      const cursor = this.getTenantDb()
        .collection<IUsageDaily>(COLLECTIONS.usageDaily)
        .find(query)
        .sort({ day: -1 })
        .limit(filter.limit)
        .allowDiskUse(true);
      let count = 0;
      for await (const row of cursor) {
        visit({ ...row, _id: row._id?.toString() });
        count += 1;
      }
      return { truncated: count >= filter.limit };
    }
  };
}
