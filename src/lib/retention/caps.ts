/**
 * Retention caps: the longest each data class may be kept, for one tenant.
 *
 *   cap(c) = max(floor(c), min(class ceiling, RETENTION_<C>_MAX_DAYS, plan cap(c)))
 *
 * - The class ceiling: on a hosted (SaaS) deployment the class maximum (classes.ts); on-prem no class maximum
 *   applies, only the top of the valid range (RETENTION_MAX_DAYS).
 * - The operator cap (`RETENTION_<C>_MAX_DAYS`, optional, unset by default) lowers it on this deployment.
 * - The plan cap comes from the tenant's license plan (`limits.retention`, hosted deployments only).
 * - A floor (the class minimum, and the audit floor) beats every cap.
 *
 * A cap bounds what a policy or a per-entity setting (a gateway's request and content days, an agent's attachment
 * days) may be saved with, and the sweeps clamp every duration to it (values saved before the cap, or above a lower
 * one). Saves are checked against the plan cap the license carries now. The sweeps honour the caps IN FORCE: a lower
 * cap is in force only after RETENTION_PLAN_DOWNGRADE_GRACE_DAYS, and the retention page shows it as coming. For a
 * policy that is a lower plan cap (a downgrade, or a cap a plan gains); for a per-entity setting it is any lower cap,
 * the first one included, since those settings had none. A higher cap (an upgrade) is in force at once; it never
 * raises a tenant's own lower choice. The caps in force are kept per tenant (./planCaps.ts); this module is the
 * arithmetic.
 */

import { getConfig } from '@/lib/core/config';
import { planLimitsActive } from '@/lib/limits/mode';
import { RETENTION_CLASS_IDS, RETENTION_CLASSES, RETENTION_MAX_DAYS, isRetentionClassId, type RetentionClassId } from './classes';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Days per class; a missing class has no cap of that kind. */
export type PlanCaps = Partial<Record<RetentionClassId, number>>;

/** Which bound decides a class's cap. */
export type CapSource = 'class' | 'operator' | 'plan' | 'floor';

export interface ClassCap {
  days: number;
  source: CapSource;
}

/** A lower plan cap waiting out the grace: the cap, and when it is in force. */
export type PendingPlanCaps = Partial<Record<RetentionClassId, { days: number; effectiveAt: string }>>;

export interface PlanCapsState {
  /** The plan caps the sweep honours now. */
  caps: PlanCaps;
  pending: PendingPlanCaps;
}

/** The shortest a class may be: its own minimum, and the deployment floor for `audit`. */
export function classMinDays(id: RetentionClassId): number {
  const min = RETENTION_CLASSES[id].minDays;
  return id === 'audit' ? Math.max(min, getConfig().retention.auditMinDays) : min;
}

/**
 * The class's own ceiling on this deployment: its maximum on a hosted (SaaS) deployment, where plan limits apply;
 * on-prem none, so the top of the valid range.
 */
export function classCeiling(id: RetentionClassId): number {
  return planLimitsActive() ? RETENTION_CLASSES[id].maxDays : RETENTION_MAX_DAYS;
}

/** The longest a class may be for a tenant with these plan caps, and the bound that decides it. */
export function classCap(id: RetentionClassId, planCaps?: PlanCaps | null): ClassCap {
  let cap: ClassCap = { days: classCeiling(id), source: 'class' };
  // A cap someone set keeps its source when it equals the class ceiling: "until deleted" is bounded only without one
  // (./policy.ts). Between the two set caps, the deployment's still wins a tie.
  const operator = (getConfig().retention.classMaxDays as PlanCaps)[id];
  if (operator !== undefined && operator <= cap.days) cap = { days: operator, source: 'operator' };
  const plan = planCaps?.[id];
  if (plan !== undefined && (plan < cap.days || (plan === cap.days && cap.source === 'class'))) cap = { days: plan, source: 'plan' };
  const floor = classMinDays(id);
  return cap.days < floor ? { days: floor, source: 'floor' } : cap;
}

/** Why a duration above the cap is refused, worded for the person who set it. */
export function capMessage(id: RetentionClassId, cap: ClassCap): string {
  if (cap.source === 'plan') return `your plan allows up to ${cap.days} days`;
  if (cap.source === 'operator') return `this deployment allows up to ${cap.days} days`;
  return `must be between ${classMinDays(id)} and ${cap.days} days`;
}

/**
 * The classes whose cap also bounds a per-entity setting: a gateway's content days (`content`) and request days
 * (`telemetry`), an agent's attachment days (`jobs`).
 */
export const ENTITY_CAP_CLASSES = ['content', 'telemetry', 'jobs'] as const satisfies readonly RetentionClassId[];

/**
 * The caps per-entity settings are cut to, before any grace: each entity class's cap with these plan caps. These
 * settings had no cap before, so every one of them goes through the grace the first time it is seen (./planCaps.ts).
 */
export function entityCapsOf(planCaps?: PlanCaps | null): PlanCaps {
  const caps: PlanCaps = {};
  for (const id of ENTITY_CAP_CLASSES) caps[id] = classCap(id, planCaps).days;
  return caps;
}

/** A per-entity duration cut to the cap in force (none in force: the setting as it is). */
export function clampEntityDays(days: number, capInForce: number | undefined): number {
  return capInForce !== undefined && days > capInForce ? capInForce : days;
}

/**
 * Checks a per-entity duration (not a policy) against the class cap: the message when it is above, else null. The
 * entity's own lower bound stays its own (a gateway may keep requests a single day). A save that does not raise the
 * stored value (`stored`) is never refused for it: a gateway or agent saved before the cap (or before a lower one)
 * stays editable, and the sweep cuts what it keeps to the cap in force.
 */
export function entityDaysAboveCap(
  id: RetentionClassId,
  days: unknown,
  planCaps?: PlanCaps | null,
  stored?: unknown,
): string | null {
  if (typeof days !== 'number' || !Number.isFinite(days)) return null;
  if (typeof stored === 'number' && Number.isFinite(stored) && days <= stored) return null;
  const cap = classCap(id, planCaps);
  if (days <= cap.days) return null;
  if (cap.source === 'plan') return `your plan keeps ${id} data up to ${cap.days} days`;
  if (cap.source === 'operator') return `this deployment keeps ${id} data up to ${cap.days} days`;
  return `${id} data is kept at most ${cap.days} days`;
}

/**
 * The next caps in force, given the ones in force and what the license carries now. A raise applies at once; a
 * lower cap waits `graceDays` from the first time it is seen. A further cut during a grace keeps that grace's date.
 * A pending cap whose grace is already over is in force first: a lower cap seen after that is a new downgrade and
 * waits a grace of its own (it never inherits the expired date).
 */
export function reconcilePlanCaps(state: PlanCapsState | null, licensed: PlanCaps, now: Date, graceDays: number): PlanCapsState {
  const prev = state ?? { caps: {}, pending: {} };
  const next: PlanCapsState = { caps: {}, pending: {} };
  for (const id of RETENTION_CLASS_IDS) {
    const target = licensed[id];
    if (target === undefined) continue;
    const pending = prev.pending[id];
    const due = pending !== undefined && Date.parse(pending.effectiveAt) <= now.getTime();
    // The cap in force now: an overdue pending one counts as in force before anything new is compared with it.
    const inForce = due ? pending.days : prev.caps[id];
    const running = due ? undefined : pending;
    if (inForce !== undefined && target >= inForce) {
      next.caps[id] = target;
      continue;
    }
    const effectiveAt = running?.effectiveAt ?? new Date(now.getTime() + graceDays * DAY_MS).toISOString();
    if (Date.parse(effectiveAt) <= now.getTime()) {
      next.caps[id] = target;
      continue;
    }
    if (inForce !== undefined) next.caps[id] = inForce;
    next.pending[id] = { days: target, effectiveAt };
  }
  return next;
}

/**
 * The caps a state is heading to: each pending cap, else the one in force. Reconciling a state against its own targets
 * only lets time pass (a due cap comes into force), for when what the license carries is not known.
 */
export function capTargets(state: PlanCapsState | null): PlanCaps {
  const targets: PlanCaps = { ...(state?.caps ?? {}) };
  for (const [id, item] of Object.entries(state?.pending ?? {})) {
    if (item) targets[id as RetentionClassId] = item.days;
  }
  return targets;
}

/** A stored state, read defensively. */
export function readPlanCapsState(data: Record<string, unknown> | undefined): PlanCapsState | null {
  if (!data) return null;
  const caps: PlanCaps = {};
  const pending: PendingPlanCaps = {};
  for (const [id, days] of Object.entries((data.caps ?? {}) as Record<string, unknown>)) {
    if (isRetentionClassId(id) && typeof days === 'number') caps[id] = days;
  }
  for (const [id, item] of Object.entries((data.pending ?? {}) as Record<string, unknown>)) {
    const value = item as { days?: unknown; effectiveAt?: unknown } | null;
    if (isRetentionClassId(id) && typeof value?.days === 'number' && typeof value.effectiveAt === 'string') {
      pending[id] = { days: value.days, effectiveAt: value.effectiveAt };
    }
  }
  return { caps, pending };
}

/** Whether two states hold the same caps (a missing state = none). */
export function samePlanCapsState(a: PlanCapsState | null, b: PlanCapsState): boolean {
  return JSON.stringify(a ?? { caps: {}, pending: {} }) === JSON.stringify(b);
}
