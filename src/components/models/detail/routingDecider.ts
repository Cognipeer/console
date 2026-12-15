/**
 * Decider figures of a routed request, for the Dynamic LLM page. A rule-based route has none: the log omits them on
 * SQLite and holds them as null on MongoDB (which stores an unset field as null), so both must read as "none".
 */
export interface DeciderFigures {
  deciderLatencyMs?: number | null;
  deciderProbability?: number | null;
  deciderConfidence?: number | null;
  deciderMargin?: number | null;
}

/**
 * Share of a router row's end-to-end latency spent in the decider. The decider
 * runs before the child call, so on the router row (latency = decider + child)
 * the ratio is meaningful; on a child row it is not, so callers pass the router row only.
 */
export function deciderLatencyShare(deciderMs: number | null | undefined, totalMs: number | undefined): number | null {
  if (typeof deciderMs !== 'number' || !totalMs || totalMs <= 0) return null;
  return Math.min(100, Math.round((deciderMs / totalMs) * 100));
}

/** Probability, confidence and margin of the decider's winning answer, for tooltips. */
export function describeDeciderAnswer(routing: DeciderFigures): string {
  const parts: string[] = [];
  if (typeof routing.deciderProbability === 'number') parts.push(`p ${routing.deciderProbability.toFixed(2)}`);
  if (typeof routing.deciderConfidence === 'number') parts.push(`confidence ${routing.deciderConfidence.toFixed(2)}`);
  if (typeof routing.deciderMargin === 'number') parts.push(`margin ${routing.deciderMargin.toFixed(2)}`);
  return parts.join(' · ');
}
