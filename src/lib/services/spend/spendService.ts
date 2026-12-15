/**
 * Spend reporting service.
 *
 * Rolls the per-model usage logs up into a tenant/project-level spend report
 * (totals, per-model breakdown, merged timeseries); days whose log rows
 * retention has deleted come from the daily rollup (models/usageHistory.ts).
 * Budget *enforcement*
 * lives in the quota guard (`checkBudget`); this module is the read side:
 * what was spent, and how close each budget window is to its limit.
 */

import { runWithTenantScope } from '@/lib/database';
import type { IModel, IModelUsageAggregate } from '@/lib/database';
import { listModels } from '@/lib/services/models/modelService';
import { aggregateModelUsageWithHistory, modelUsageRetentionLine } from '@/lib/services/models/usageHistory';
import {
  foldEntriesByUserAttribute,
  getUsageBreakdown,
  type AttributeBreakdownBucket,
  type UsageBreakdown,
  type UsageBreakdownGroupBy,
} from '@/lib/services/usage/usageBreakdown';

export interface SpendContext {
  tenantDbName: string;
  tenantId: string;
  projectId?: string;
}

export interface SpendReportOptions {
  from?: Date;
  to?: Date;
  groupBy?: 'hour' | 'day' | 'month';
  /** Restrict the report to a single model key. */
  modelKey?: string;
}

export interface ModelSpendEntry {
  modelKey: string;
  modelName?: string;
  category?: string;
  providerKey?: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cost: number;
  currency: string;
}

export interface SpendTimeseriesPoint {
  period: string;
  calls: number;
  totalTokens: number;
  cost: number;
}

export interface SpendReport {
  from?: Date;
  to?: Date;
  groupBy: 'hour' | 'day' | 'month';
  currency: string;
  totalCost: number;
  totalCalls: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  byModel: ModelSpendEntry[];
  timeseries: SpendTimeseriesPoint[];
}

function toEntry(model: IModel, aggregate: IModelUsageAggregate): ModelSpendEntry {
  return {
    modelKey: model.key,
    modelName: model.name,
    category: model.category,
    providerKey: model.providerKey,
    calls: aggregate.totalCalls,
    inputTokens: aggregate.totalInputTokens,
    outputTokens: aggregate.totalOutputTokens,
    totalTokens: aggregate.totalTokens,
    cost: aggregate.costSummary?.totalCost ?? 0,
    currency: aggregate.costSummary?.currency ?? 'USD',
  };
}

export async function getSpendReport(
  ctx: SpendContext,
  options?: SpendReportOptions,
): Promise<SpendReport> {
  return runWithTenantScope(ctx.tenantDbName, async (db) => {
    const groupBy = options?.groupBy ?? 'day';
    let models = await listModels(ctx.tenantDbName, ctx.projectId ?? '', {});
    if (options?.modelKey) {
      models = models.filter((model) => model.key === options.modelKey);
    }

    const byModel: ModelSpendEntry[] = [];
    const periods = new Map<string, SpendTimeseriesPoint>();
    // Days before the line come from the daily rollup (usageHistory.ts): one line for every model of the report.
    const line = groupBy === 'hour'
      ? undefined
      : await modelUsageRetentionLine(db, ctx.tenantDbName, ctx.projectId).catch(() => undefined);

    for (const model of models) {
      const aggregate = await aggregateModelUsageWithHistory(db, ctx.tenantDbName, model.key, ctx.projectId, {
        from: options?.from,
        to: options?.to,
        groupBy,
        currency: model.pricing?.currency,
        line,
      });
      if (aggregate.totalCalls === 0) continue;
      byModel.push(toEntry(model, aggregate));

      for (const point of aggregate.timeseries ?? []) {
        const existing = periods.get(point.period) ?? {
          period: point.period,
          calls: 0,
          totalTokens: 0,
          cost: 0,
        };
        existing.calls += point.callCount;
        existing.totalTokens += point.totalTokens;
        existing.cost += point.totalCost ?? 0;
        periods.set(point.period, existing);
      }
    }

    byModel.sort((a, b) => b.cost - a.cost);
    const timeseries = [...periods.values()].sort((a, b) => a.period.localeCompare(b.period));

    return {
      from: options?.from,
      to: options?.to,
      groupBy,
      currency: byModel[0]?.currency ?? 'USD',
      totalCost: byModel.reduce((sum, entry) => sum + entry.cost, 0),
      totalCalls: byModel.reduce((sum, entry) => sum + entry.calls, 0),
      totalInputTokens: byModel.reduce((sum, entry) => sum + entry.inputTokens, 0),
      totalOutputTokens: byModel.reduce((sum, entry) => sum + entry.outputTokens, 0),
      totalTokens: byModel.reduce((sum, entry) => sum + entry.totalTokens, 0),
      byModel,
      timeseries,
    };
  });
}

/** Client-facing entity names for the per-user / per-agent spend breakdown. */
/** `metadata.<key>` groups by a free-form attribution tag; see
 *  `parseMetadataGroupByKey` for the key-format contract. */
export type SpendGroupByEntity = 'user' | 'agent' | 'department' | 'costCenter' | `metadata.${string}`;

/** The entities that fold the per-user spend by an attribute of the person (see `foldEntriesByUserAttribute`). */
export type SpendAttributeEntity = Extract<SpendGroupByEntity, 'department' | 'costCenter'>;

export function isSpendAttributeEntity(entity: SpendGroupByEntity): entity is SpendAttributeEntity {
  return entity === 'department' || entity === 'costCenter';
}

export interface SpendEntityBreakdownOptions {
  from?: Date;
  to?: Date;
  /** Restrict the breakdown to a single model key. */
  modelKey?: string;
  entity: SpendGroupByEntity;
}

export interface SpendEntityBreakdown extends UsageBreakdown {
  entity: SpendGroupByEntity;
  /**
   * `department` / `costCenter` only: the per-user spend folded by that attribute (`entries` is then empty - the
   * people are in each bucket's `topUsers`). A person is placed by the value they have now, not on the day they spent.
   */
  buckets?: AttributeBreakdownBucket[];
}

/**
 * Per-user spend breakdown, read from the `usage_daily` rollup (service
 * 'models') — the only aggregate that keeps attribution. Attribution starts
 * at the deploy that introduced the rollup; earlier (backfilled) traffic
 * shows up under the '' (unattributed) entry.
 *
 * `department` / `costCenter` fold the per-user entries by the attribute the person has now (the rollup stores only
 * the userId): spend of no person is the `no_user` bucket, spend of a person with no value the `unassigned` one.
 */
export async function getSpendEntityBreakdown(
  ctx: SpendContext,
  options: SpendEntityBreakdownOptions,
): Promise<SpendEntityBreakdown> {
  const attribute = isSpendAttributeEntity(options.entity) ? options.entity : null;
  const breakdown = await getUsageBreakdown({
    tenantDbName: ctx.tenantDbName,
    tenantId: ctx.tenantId,
    projectId: ctx.projectId,
    service: 'models',
    refKey: options.modelKey,
    groupBy:
      options.entity === 'agent'
        ? 'agent'
        : options.entity.startsWith('metadata.')
          ? (options.entity as UsageBreakdownGroupBy)
          : 'user',
    from: options.from,
    to: options.to,
    // The attribute entities read every person below, so names come from that one read.
    resolveNames: attribute === null,
  });

  if (!attribute) return { ...breakdown, entity: options.entity };

  // One read of the workspace's people (external accounts included: they spend too) gives every attribute at once.
  const people = await runWithTenantScope(ctx.tenantDbName, (db) => db.listUsers({ includeExternal: true }));
  const attributeOf = new Map(people.map((user) => [String(user._id), user[attribute]]));
  const byId = new Map(people.map((user) => [String(user._id), user]));
  for (const entry of breakdown.entries) {
    const user = byId.get(entry.id);
    if (user) {
      entry.name = user.name;
      entry.label = user.email;
    }
  }
  const { totals, buckets } = foldEntriesByUserAttribute(breakdown.entries, (userId) => attributeOf.get(userId));
  return { ...breakdown, groupBy: 'user', totals, entries: [], buckets, entity: options.entity };
}
