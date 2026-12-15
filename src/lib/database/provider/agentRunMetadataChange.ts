/**
 * `updateAgentRunMetadataIf`: the condition and the merge, shared by the providers so they decide the same way. A
 * provider reads the row, asks {@link planAgentRunMetadataChange}, and writes the result only while the row is still
 * what it read (one atomic compare-and-set; MongoDB expresses the same condition in its filter).
 */

import type { AgentRunStatus } from './types.domain';

/** What the run must look like for the change to apply. */
export interface AgentRunMetadataCondition {
  /** One of these statuses (any when absent). */
  status?: AgentRunStatus[];
  /** Each key has this value; null = the key is absent. */
  metadata?: Record<string, string | null>;
}

export interface AgentRunMetadataChangeOptions {
  /** Also cancel the run in the same write, as `canceled_by_caller`: only one that has not started (`scheduled`, or `queued`, whose conversation slot that frees). */
  cancel?: boolean;
}

/** Keys a change may name: plain words, so they are safe in a JSON path and a MongoDB field path. */
const KEY = /^[A-Za-z0-9_]{1,64}$/;

export function assertAgentRunMetadataKeys(...maps: Array<Record<string, unknown> | undefined>): void {
  for (const map of maps) {
    for (const key of Object.keys(map ?? {})) {
      if (!KEY.test(key)) throw new Error(`Invalid run metadata key: ${key}`);
    }
  }
}

/** The metadata to write, or null when the run does not match the condition. */
export function planAgentRunMetadataChange(
  run: { status: AgentRunStatus; metadata?: Record<string, string> | null },
  when: AgentRunMetadataCondition,
  set: Record<string, string | null>,
  options: AgentRunMetadataChangeOptions = {},
): Record<string, string> | null {
  if (when.status && !when.status.includes(run.status)) return null;
  if (options.cancel && run.status !== 'scheduled' && run.status !== 'queued') return null;
  const current = run.metadata ?? {};
  for (const [key, value] of Object.entries(when.metadata ?? {})) {
    const actual = Object.prototype.hasOwnProperty.call(current, key) ? current[key] : null;
    if ((actual ?? null) !== value) return null;
  }
  const next: Record<string, string> = { ...current };
  for (const [key, value] of Object.entries(set)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}
