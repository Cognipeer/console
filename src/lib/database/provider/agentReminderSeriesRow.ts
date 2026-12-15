/**
 * The row of a repeating reminder (`agent_reminder_series`; lib/services/agents/agentReminderSeries.ts). One row per
 * series: every change is a compare-and-set on its `version`, and `capSlot` holds one of the person's places under the
 * per-person cap: a unique key over (tenant, project, user, agent, capSlot) makes taking a place atomic.
 *
 * The provider stores `data` as an opaque JSON document; the promoted columns are the ones it filters or keys on.
 */

export type AgentReminderSeriesState = 'active' | 'paused' | 'ended' | 'canceled';

export interface IAgentReminderSeries {
  /** `rsr_…`. */
  _id: string;
  tenantId: string;
  projectId: string;
  /** The person the series belongs to (every occurrence runs as them). */
  userId: string;
  agentKey: string;
  conversationId: string;
  state: AgentReminderSeriesState;
  /** +1 on every change: the compare-and-set token. */
  version: number;
  /** The person's place under the per-person cap (1..max) while the series counts, else null. */
  capSlot: number | null;
  /** When the hand-over in progress was claimed (null when none): the recovery sweep finds the stale ones by it. */
  pendingAt: Date | null;
  /** After this the row may be removed (set once the series is over or paused; null while active). */
  expiresAt: Date | null;
  /** The series' own document (schedule, current occurrence, hand-over in progress, …). */
  data: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export type AgentReminderSeriesInsert = Omit<IAgentReminderSeries, 'version' | 'createdAt' | 'updatedAt'>;

/** What a compare-and-set changes (`data` replaces the stored document). */
export interface AgentReminderSeriesPatch {
  state?: AgentReminderSeriesState;
  capSlot?: number | null;
  pendingAt?: Date | null;
  expiresAt?: Date | null;
  data?: Record<string, unknown>;
}

export interface AgentReminderSeriesFilter {
  tenantId: string;
  projectId?: string;
  userId?: string;
  agentKey?: string;
  conversationId?: string;
  states?: AgentReminderSeriesState[];
  /** Only rows that hold a place under the cap. */
  holdingCapSlot?: boolean;
  /** Only rows with a hand-over claimed before this time. */
  pendingBefore?: Date;
  /** Only rows whose `data` still names a run it reads (`lastFired` or `lastStarted` set): what run retention waits on. */
  namingRun?: boolean;
  /**
   * Pages by id: only rows whose id sorts after this one, in id order (ascending) instead of the default order. A
   * pass that changes the rows it reads (and so their `updatedAt`) still visits each row once. Empty string = from
   * the first.
   */
  afterId?: string;
  /** Most recently changed first (id order with `afterId`); clamped to 1..1000 (default 100). */
  limit?: number;
}

/** The insert or the compare-and-set lost the cap place it asked for to another series: try another place. */
export const AGENT_REMINDER_SERIES_SLOT_TAKEN = 'slot_taken' as const;
export type AgentReminderSeriesSlotTaken = typeof AGENT_REMINDER_SERIES_SLOT_TAKEN;

export function clampAgentReminderSeriesLimit(limit: number | undefined): number {
  return Math.min(Math.max(Math.floor(limit ?? 100), 1), 1000);
}
