/**
 * The usage_daily units a model call adds besides its toolCalls / media units,
 * so the model usage report can be built from usage_daily for the days whose
 * log rows retention has deleted (usageHistory.ts). The usage logger writes
 * them; the report reads them. A unit is written only when non-zero.
 */

/** The cost split of the call's pricing snapshot (the total is `costUsd`). */
export const MODEL_COST_PARTS = ['inputCost', 'outputCost', 'cachedCost', 'cacheWriteCost'] as const;
export type ModelCostPart = typeof MODEL_COST_PARTS[number];

/**
 * Every unit the report reads: tool calls; a semantic-cache hit; a successful
 * call that was not a cache hit; a cancelled call (counted in `requests`, in
 * neither `errors` nor the report's successful calls); the cost split.
 */
export const MODEL_REPORT_UNITS = ['toolCalls', 'cacheHit', 'cacheMiss', 'cancelled', ...MODEL_COST_PARTS] as const;
export type ModelReportUnit = typeof MODEL_REPORT_UNITS[number];

/**
 * The units of one logged call that only its log row held so far (toolCalls is written with the other media
 * units): what the report counts from a row, as `aggregateModelUsage` counts it.
 */
export function modelReportUnits(call: {
  status: string;
  cacheHit?: boolean;
  costs?: Partial<Record<ModelCostPart, unknown>>;
}): Record<string, number> {
  const units: Record<string, number> = {};
  if (call.cacheHit) units.cacheHit = 1;
  if (call.status === 'success' && !call.cacheHit) units.cacheMiss = 1;
  if (call.status === 'cancelled') units.cancelled = 1;
  for (const part of MODEL_COST_PARTS) {
    const value = call.costs?.[part];
    if (typeof value === 'number' && Number.isFinite(value) && value !== 0) units[part] = value;
  }
  return units;
}
