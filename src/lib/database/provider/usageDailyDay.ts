/**
 * Shared by the providers' `aggregateUsageDailyByDay`: the counters summed per
 * day and the unit names that may be read (they end up in a JSON path or a
 * field path, so only plain names pass).
 */

import type { IUsageDailyDayTotals } from './types.base';

export const USAGE_DAY_COUNTERS = [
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

const UNIT_NAME = /^[A-Za-z0-9_]{1,64}$/;

/** The requested unit names that are safe to read, without duplicates. */
export function usageDayUnitNames(units: string[] | undefined): string[] {
  return [...new Set((units ?? []).filter((u) => UNIT_NAME.test(u)))];
}

/** A day row from the provider's per-counter and per-unit sums (keys `u0`, `u1`… in `unitNames` order). */
export function toUsageDayTotals(day: string, sums: Record<string, unknown>, unitNames: string[]): IUsageDailyDayTotals {
  const num = (v: unknown) => {
    const n = Number(v ?? 0);
    return Number.isFinite(n) ? n : 0;
  };
  const totals = { day } as IUsageDailyDayTotals;
  for (const field of USAGE_DAY_COUNTERS) totals[field] = num(sums[field]);
  totals.units = Object.fromEntries(unitNames.map((name, i) => [name, num(sums[`u${i}`])]));
  return totals;
}
