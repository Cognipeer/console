/**
 * The one comparison every plan-limit check goes through. Pure: no I/O, no clock.
 */
import type { PlanLimitDecision, PlanLimitKind, PlanLimitsMode } from './types';

export interface DecideLimitInput {
  kind: PlanLimitKind;
  dimension?: string;
  mode: PlanLimitsMode;
  /** undefined = no limit. 0 = none allowed. */
  limit?: number;
  used: number;
  /** What this request adds (default 1). */
  amount?: number;
  retryAfterMs?: number;
  resetAt?: Date;
  /**
   * A soft dimension is not refused at its limit: passing the limit is an `overage` (allowed, reported) until the
   * `ceiling` is reached. With no ceiling it is never refused. A hard dimension (the default) is refused at its limit
   * and has no ceiling.
   */
  soft?: boolean;
  /** Only for a soft dimension: the most it may reach. undefined = none. */
  ceiling?: number;
}

export function decideLimit(input: DecideLimitInput): PlanLimitDecision {
  const amount = input.amount ?? 1;
  const reached = input.used + amount;
  const over = input.limit !== undefined && reached > input.limit;
  const decision: PlanLimitDecision = {
    allowed: true,
    outcome: 'allowed',
    kind: input.kind,
    dimension: input.dimension,
    limit: input.limit,
    used: input.used,
  };
  if (input.mode === 'off' || !over) return decision;
  if (input.soft) {
    // (a ceiling below the limit would refuse inside the limit: it is read as the limit itself)
    const beyondCeiling = input.ceiling !== undefined && reached > Math.max(input.ceiling, input.limit as number);
    if (!beyondCeiling) {
      decision.outcome = 'overage';
      return decision;
    }
  }
  decision.retryAfterMs = input.retryAfterMs;
  decision.resetAt = input.resetAt;
  decision.allowed = false;
  decision.outcome = 'refused';
  return decision;
}
