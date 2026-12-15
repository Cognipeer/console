/**
 * A tenant's retention caps in force (./caps.ts for the arithmetic), kept in the IAM document store
 * (`retention_policies`, document `plan-caps`) next to the policy:
 *
 *   { caps, pending,                 // plan caps over the policy
 *     entity: { caps, pending } }    // caps over per-entity settings (gateway request/content days, agent attachment days)
 *
 * Both go through the same grace. The policy part tracks plan caps only: the class ceiling (./caps.ts: the class
 * maximum on SaaS, the valid range on-prem) always bounded a policy, and an operator cap is the deployment's own choice.
 * The entity part tracks the whole cap (class ceiling, operator and plan), since those settings had no cap at all: the first sweep after an upgrade records each one as coming,
 * and nothing is cut below what an entity keeps until the grace is over.
 */

import { getConfig } from '@/lib/core/config';
import type { DatabaseProvider } from '@/lib/database';
import { planLimitsActive } from '@/lib/limits/mode';
import { resolveTenantPlan } from '@/lib/limits/tenantLimits';
import {
  capTargets,
  entityCapsOf,
  readPlanCapsState,
  reconcilePlanCaps,
  samePlanCapsState,
  type PendingPlanCaps,
  type PlanCaps,
} from './caps';
import { isRetentionClassId } from './classes';

const COLLECTION = 'retention_policies' as const;
const DOC_ID = 'plan-caps';

/**
 * The plan caps the tenant's license carries now. `{}` where plan limits are off (on-prem) or the plan caps nothing;
 * null when the plan could not be resolved (callers keep what they had, or treat it as no cap).
 */
export async function licensedPlanCaps(tenantId: string): Promise<PlanCaps | null> {
  if (!planLimitsActive()) return {};
  const plan = await resolveTenantPlan(tenantId);
  if (!plan.limits) return null;
  const caps: PlanCaps = {};
  for (const [id, days] of Object.entries(plan.limits.retention ?? {})) {
    if (isRetentionClassId(id) && typeof days === 'number') caps[id] = days;
  }
  return caps;
}

/**
 * The caps a sweep may be deleting under now, without a license lookup: the caps in force as the last sweep or purge
 * saved them (tenantPlanCaps saves them before anything is deleted), lowered by any pending cap already due (the next
 * sweep brings it into force first). `part`: the caps over the policy, or over per-entity settings. For readers that
 * need the cut-off before which rows may already be gone.
 */
export async function capsDeletingUnder(
  db: Pick<DatabaseProvider, 'iamDocGet'>,
  now: Date,
  part: 'policy' | 'entity' = 'policy',
): Promise<PlanCaps> {
  const data = (await db.iamDocGet(COLLECTION, DOC_ID))?.data;
  const state = readPlanCapsState(part === 'entity' ? (data?.entity as Record<string, unknown> | undefined) : data);
  const caps: PlanCaps = { ...(state?.caps ?? {}) };
  for (const [id, item] of Object.entries(state?.pending ?? {})) {
    if (!item || !isRetentionClassId(id) || !(Date.parse(item.effectiveAt) <= now.getTime())) continue;
    caps[id] = Math.min(caps[id] ?? Number.POSITIVE_INFINITY, item.days);
  }
  return caps;
}

export interface CapsInForce {
  /** What the sweeps honour now (a lower cap in its grace not yet). */
  inForce: PlanCaps;
  /** What applies once every grace is over: what a save is checked against. */
  licensed: PlanCaps;
  /** Lower caps waiting out the grace. */
  pending: PendingPlanCaps;
}

export interface TenantPlanCaps extends CapsInForce {
  /** The caps over per-entity settings (`content`, `telemetry`, `jobs`): a class with none in force is not cut yet. */
  entity: CapsInForce;
}

/**
 * The tenant's caps, with the ones in force brought up to date (and saved, unless `persist` is false). The caller has
 * already bound the tenant. When the plan cannot be resolved the stored caps stand, and a cap already in its grace
 * still comes into force when due (a tenant with no entity caps stored yet still gets the class and operator caps,
 * through the grace).
 */
export async function tenantPlanCaps(
  db: Pick<DatabaseProvider, 'iamDocGet' | 'iamDocPut'>,
  tenantId: string,
  options: { now?: Date; persist?: boolean } = {},
): Promise<TenantPlanCaps> {
  const now = options.now ?? new Date();
  const data = (await db.iamDocGet(COLLECTION, DOC_ID))?.data;
  const stored = readPlanCapsState(data);
  const storedEntity = readPlanCapsState(data?.entity as Record<string, unknown> | undefined);
  const licensed = await licensedPlanCaps(tenantId);
  const grace = getConfig().retention.planDowngradeGraceDays;
  // Plan unknown: the stored caps head where they were heading (a due cap still comes into force, nothing new starts).
  const target = licensed ?? capTargets(stored);
  const next = reconcilePlanCaps(stored, target, now, grace);
  // The same for the entity caps; with none stored yet, the caps that do not depend on the plan (class ceiling,
  // operator) still start their grace.
  const entityTarget = licensed === null && storedEntity ? capTargets(storedEntity) : entityCapsOf(licensed ?? next.caps);
  const nextEntity = reconcilePlanCaps(storedEntity, entityTarget, now, grace);
  if (options.persist !== false && (!samePlanCapsState(stored, next) || !samePlanCapsState(storedEntity, nextEntity))) {
    await db.iamDocPut(COLLECTION, DOC_ID, { ...next, entity: { ...nextEntity }, updatedAt: now.toISOString() });
  }
  return {
    inForce: next.caps,
    licensed: target,
    pending: next.pending,
    entity: { inForce: nextEntity.caps, licensed: entityTarget, pending: nextEntity.pending },
  };
}
