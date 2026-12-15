/**
 * Repeating reminders ("every day at 09:00"). A series is one row of `agent_reminder_series`
 * (provider/agentReminderSeriesRow.ts); each occurrence is an ordinary reminder run carrying the series id
 * (`REMINDER_META.series`). The row says what the series is (`state`), which run is its current occurrence
 * (`data.runId`) and which hand-over is in progress (`data.pending`). Every change of the row is a compare-and-set on
 * its `version`: of two concurrent changes one applies, the other reads the row again.
 *
 * Fence. A run of a series is an occurrence only while the series is `active` and names it (`data.runId`). Any other
 * (one a hand-over made after the series was stopped or paused, say) never starts: the reconciler and "fire now" read
 * the row before the promotion and again after it (a stray that got promoted is canceled before it is published), and
 * no list shows it. An occurrence always runs in the immediate (default) class, published right after its promotion.
 *
 * Let through. Whether an occurrence was let through is decided in one place, `occurrencePhase`: `waiting` (scheduled,
 * or promoted with no publication committed), `published` or `over`. A publication is committed on the row
 * (`data.published`) by a compare-and-set on a read made after the promotion (`confirmPromotedReminderOccurrence`),
 * and only then is its job queued. A stop, a pause or a hand-over claim that wrote the row first makes that commit
 * fail, and the occurrence is canceled instead; one that writes it after sees the commit. So a stop, pause or end
 * cancels exactly the occurrences that were not let through (scheduled or queued), and one let through runs like a
 * started turn. Crash recovery hands over only from one let through (or over); a promoted one whose publication was
 * never committed is the requeue sweep's, which checks it, publishes it, and then hands over.
 *
 * Hand-over. Moving to the next occurrence is a claim, `data.pending = { kind, seq }`, written by a compare-and-set.
 * Every claim takes a new `seq`; its holder creates the run with the idempotency key `rsr:<series>:<seq>` (one run per
 * claim, however many times it is tried) and links it in a second compare-and-set (`data.runId`, claim cleared). A
 * link that fails because the series changed meanwhile cancels the run it made. The holder decides from what happened
 * to the current occurrence: it started (the next keeps the minimum gap after it), it was skipped or expired (the
 * slot after it), or, for a resume, it was canceled by the pause (its own slot again). Where the next occurrence goes
 * is fixed in the claim (`pending.place`, a compare-and-set) before its run is made: a holder that takes the claim
 * over makes (or finds) that same occurrence, and the link takes the slot, number and time from the run itself. An
 * occurrence whose time passed by more than AGENT_DEFERRED_MAX_WAIT_MS (every process was down) never starts late:
 * it expires, and the series goes on at the slot after it.
 *
 * Cap. An active series holds a place `capSlot` in 1..maxActiveSeriesPerUser; a unique key over (tenant, project,
 * person, agent, capSlot) makes taking one atomic, for a new series and a resume alike. Pause, stop and every end free it.
 *
 * Crash recovery. A claim older than SERIES_CLAIM_STALE_MS was left by a process that stopped: the sweep
 * (`sweepReminderSeries`, every reconciler tick) takes it over, and the key gives it the same run. It also hands over
 * from a current occurrence that was let through or ended with nobody handing over. A `create` claim that went stale is a turn
 * that never finished: that series is ended instead, never started late.
 *
 * Before an occurrence starts: a series whose agent no longer allows repeating reminders ends; one whose last 3
 * occurrences since the last resume failed pauses; one that fired `maxPerMonth` times in 30 days skips this occurrence.
 * Then the minimum interval since the last one's actual start. What these gates read lives in the row (`data.failures`,
 * `data.fired`, `data.lastStartAt`), and the last started occurrence's run is named (`lastFired`, `lastStarted`) only
 * until its outcome and start are folded in (`foldReminderSeriesBeforeRetention`, before run retention): run retention
 * removing old occurrences never lowers the counts or the bound. A named run missing anyway counts as a failure.
 *
 * Retention. A series that is paused or over keeps its row as long as runs are retained (`AGENT_RUN_RETENTION_DAYS`,
 * `expiresAt`); an active one has no expiry. The delete checks the state and the expiry in the same write, so a resume
 * that lands between the sweep's selection and its delete keeps the row. Run retention never removes a waiting or
 * running run, so the current occurrence of an active series is never removed; a paused series whose current
 * occurrence was removed resumes as if it had fired. Run retention waits a pass when a series could not be folded. A
 * deleted session ends its series.
 *
 * Every occurrence is an agent run as the person who set the series, so the run quotas, spend limits and owner checks
 * of every run apply to it.
 */

import { randomUUID } from 'node:crypto';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import type { RequestVia } from '@/lib/core/requestContext';
import type { AgentReminderSeriesPatch, DatabaseProvider, IAgentReminderSeries, IAgentRun } from '@/lib/database';
import { AGENT_REMINDER_SERIES_SLOT_TAKEN } from '@/lib/database';
import { resolveEffectiveLimits } from '@/lib/quota/quotaGuard';
import { agentDefaultCallback } from './agentCallbackConfig';
import { decodeRecurrence, describeRecurrence, followingOccurrence, nextOccurrence, occurrenceGapMs } from './agentReminderRecurrence';
import {
  auditReminderSeries,
  REMINDER_META,
  reminderSeriesRunKey,
  reminderSeriesStampOf,
  seriesMetadata,
  startReminderRun,
  type CancelReminderOutcome,
  type ReminderActor,
  type ReminderCreator,
  type ReminderScope,
  type ReminderSeriesAuditSubject,
  type ReminderSeriesStamp,
  type ScheduleReminderOutcome,
  type StartReminderRunOutcome,
} from './agentReminders';
import { resolveRemindersConfig, type ResolvedRemindersConfig } from './agentRemindersConfig';
import {
  agentRunRetainedUntil,
  fireAgentRunCallback,
  publicAgentRunId,
  reminderAgentConfigForRun,
  reminderSettingsForRun,
  runWithTenantDb,
} from './agentRunService';

const logger = createLogger('agent-reminder-series');

/** Failed occurrences in a row after which a series pauses. */
export const SERIES_FAILURES_BEFORE_PAUSE = 3;
/** A hand-over claimed longer ago than this was left by a process that stopped: the sweep takes it over. */
export const SERIES_CLAIM_STALE_MS = 10 * 60_000;
/** Tries of one hand-over (a store or queue error each) before the series gives up: ended, or paused again for a resume. */
export const SERIES_HANDOVER_ATTEMPTS = 5;
/**
 * An occurrence due less than this before the minimum interval since the last one's actual start is held until then
 * (the reconciler lets a due run through up to a tick late, so a series exactly at its minimum, hourly at 60 minutes,
 * would otherwise lose every other slot); one due earlier than that is skipped.
 */
export const MIN_INTERVAL_HOLD_MS = 5 * 60_000;

const DAY_MS = 86_400_000;
const SWEEP_BATCH = 100;
const PRUNE_EVERY_MS = 10 * 60_000;
const ACTIVE: ReadonlySet<IAgentRun['status']> = new Set(['scheduled', 'queued', 'running', 'requires_action']);
const STATE = REMINDER_META.seriesState;
const REASON = REMINDER_META.seriesStateReason;
const PUBLISHED = REMINDER_META.published;

export type ReminderSeriesStatus = IAgentReminderSeries['state'];
/** Why a series paused, skipped or ended (`data.reason`; `REMINDER_META.seriesStateReason` on the occurrence). */
export type ReminderSeriesStateReason =
  | 'person' | 'failures' | 'disabled' | 'monthly_limit' | 'min_interval' | 'busy' | 'missed' | 'session_gone' | 'finished' | 'schedule_failed';
type SkipReason = 'person' | 'monthly_limit' | 'min_interval' | 'busy' | 'missed';
/** What `REMINDER_META.seriesState` says on an occurrence the series canceled. */
type OccurrenceMark = 'skipped' | 'paused' | 'stopped' | 'ended' | 'orphaned';

export function newReminderSeriesId(): string {
  return `rsr_${randomUUID().replace(/-/g, '')}`;
}

// ── The row ────────────────────────────────────────────────────────────────

/** Who every occurrence runs as, and what it carries (copied from the turn that set the series). */
interface SeriesTemplate {
  userId: string;
  tokenId?: string | null;
  accountableUserId?: string | null;
  accountableTokenId?: string | null;
  via?: RequestVia | null;
  kbReader?: 'anonymous' | null;
  /** The portal the series was set in (`ReminderCreator.portalId`). */
  portalId?: string | null;
  version?: number | null;
  usePublished?: boolean | null;
  /** Run metadata every occurrence carries: reason, chain, set_by_run. */
  metadata: Record<string, string>;
}

type PendingKind = 'create' | 'next' | 'resume';

/** What happened to the occurrence a hand-over moves on from. */
type HandoverFrom = 'fired' | 'skipped' | 'retake';

/** Where a hand-over's occurrence goes, fixed in the claim before its run is made (ISO times). */
interface FixedPlace {
  index: number;
  slot: string;
  fireAt: string;
  from: HandoverFrom | 'created';
}

/** A hand-over in progress. */
interface SeriesPending {
  kind: PendingKind;
  /** Its run's key is `rsr:<series>:<seq>`. */
  seq: number;
  /** When it was claimed or last taken over (ISO). */
  at: string;
  attempts: number;
  /** Cancel the waiting occurrence as skipped (unless it started first). */
  skip?: SkipReason | null;
  /** A resume: why the series was paused (it is paused for that again when the resume is refused). */
  resumedFrom?: ReminderSeriesStateReason | null;
  /** Set once the holder knows where the occurrence goes: every later holder of the claim makes that one. */
  place?: FixedPlace | null;
  /** The next occurrence fires no sooner than this (ISO): the minimum interval after the last one that started. */
  notBefore?: string | null;
}

interface SeriesData {
  tenantDbName: string;
  /** `encodeRecurrence` output. */
  repeat: string;
  message: string;
  template: SeriesTemplate;
  /** The current occurrence (internal run id); null until the first one is made. */
  runId: string | null;
  /** The hand-over the current occurrence was made in. */
  seq: number;
  /** The last hand-over claimed: every claim takes the next number, so a run key is never used twice. */
  lastSeq: number;
  occurrence: number;
  slot: string;
  fireAt: string;
  pending: SeriesPending | null;
  /** Why the series is paused or over. */
  reason: ReminderSeriesStateReason | null;
  /**
   * The last occurrence that started (since the creation or the last resume) while its outcome is not in `failures`
   * yet. Cleared once it ended and its outcome was folded in (`foldEnded`), before run retention may remove its run.
   */
  lastFired: string | null;
  /** Failed occurrences in a row, `lastFired` not included (an expired one is not a failure; a success resets it). */
  failures: number;
  /**
   * The last occurrence that was let through, while its actual start may still move (it has not ended). Cleared once
   * it ended and its start was folded into `lastStartAt`. Kept across a resume.
   */
  lastStarted: string | null;
  /**
   * When the last occurrence let through started: its admission, raised to its actual start when that came later.
   * The minimum interval counts from it; it never goes away with the run (kept across a resume).
   */
  lastStartAt: string | null;
  /** Occurrences that started, by UTC day (`YYYY-MM-DD`), for the last 31 days: the monthly cap. */
  fired: Record<string, number>;
  /** The occurrence before the current one, and what happened to it. */
  previous: { runId: string; from: HandoverFrom } | null;
  /**
   * The last occurrence whose publication was committed (`commitPublication`): from then on it was let through. Only
   * a compare-and-set writes it, after a read of the row made once the occurrence was promoted, so a stop, pause or
   * hand-over claim that changed the row first makes that write fail. Never cleared: the next commit replaces it, and
   * that needs the session's run slot, which this one holds until it starts or ends.
   */
  published: string | null;
}

function dataOf(row: IAgentReminderSeries): SeriesData {
  const d = (row.data ?? {}) as Partial<SeriesData>;
  const epoch = new Date(0).toISOString();
  return {
    tenantDbName: String(d.tenantDbName ?? ''),
    repeat: String(d.repeat ?? ''),
    message: String(d.message ?? ''),
    template: d.template ?? { userId: row.userId, metadata: {} },
    runId: d.runId ?? null,
    seq: Number(d.seq ?? 0),
    lastSeq: Number(d.lastSeq ?? d.seq ?? 0),
    occurrence: Number(d.occurrence ?? 1),
    slot: String(d.slot ?? epoch),
    fireAt: String(d.fireAt ?? d.slot ?? epoch),
    pending: d.pending ?? null,
    reason: d.reason ?? null,
    lastFired: d.lastFired ?? null,
    failures: Number(d.failures ?? 0),
    lastStarted: d.lastStarted ?? null,
    lastStartAt: d.lastStartAt ?? null,
    fired: d.fired && typeof d.fired === 'object' ? d.fired : {},
    previous: d.previous ?? null,
    published: d.published ?? null,
  };
}

const dayOf = (at: Date) => at.toISOString().slice(0, 10);

/** A run's terminal statuses: from then on run retention may remove it. */
const ENDED_RUN: ReadonlySet<IAgentRun['status']> = new Set(['succeeded', 'failed', 'canceled']);

/**
 * Where an occurrence is, as its series sees it. The one place that says whether it was let through: every stop,
 * pause, end, skip, hand-over, crash recovery, fold and publication judges a run of a series by it.
 * - `waiting`: not let through. Scheduled, or promoted (queued) with no publication committed: it has no job, so no
 *   worker can take it. A stop, pause, end or skip cancels it; it is published only after its check commits the
 *   publication (`commitPublication`).
 * - `published`: let through. Its publication was committed: marked on the run itself (`REMINDER_META.published`),
 *   or it was published or started (`lastPublishedAt`, `startedAt`, running). It runs like a started turn: a later
 *   stop or pause does not take it back, and the series hands over from it.
 * - `over`: succeeded, failed or canceled.
 * Judged on the run document alone (round 11): the publication mark and every cancel are compare-and-sets on that one
 * document, each requiring the other absent, so whichever comes first wins whatever any holder of the row believes.
 */
export type OccurrencePhase = 'waiting' | 'published' | 'over';

export function occurrencePhase(run: Pick<IAgentRun, 'status' | 'startedAt' | 'lastPublishedAt' | 'metadata'>): OccurrencePhase {
  if (ENDED_RUN.has(run.status)) return 'over';
  if (run.status === 'scheduled') return 'waiting';
  if (run.status !== 'queued' || run.startedAt || run.lastPublishedAt) return 'published';
  return run.metadata?.[PUBLISHED] ? 'published' : 'waiting';
}

/** When `run` started, as far as the series is concerned: its admission (`notBefore`) or its actual start, the later. */
function startOf(run: Pick<IAgentRun, 'notBefore' | 'startedAt'> | null): number {
  return Math.max(Date.parse(String(run?.notBefore ?? '')) || 0, Date.parse(String(run?.startedAt ?? '')) || 0);
}

/**
 * The failures in a row with the outcome of `lastFired` (read as `run`) in. A run that is gone before its outcome was
 * folded in counts as a failure: removing runs never shortens the streak.
 */
function failuresWith(failures: number, lastFired: string | null, run: IAgentRun | null): number {
  if (!lastFired) return failures;
  if (!run) return failures + 1;
  if (run.status === 'succeeded') return 0;
  if (run.status === 'failed' && run.errorReason !== 'expired') return failures + 1;
  return failures;
}

/**
 * The counts after occurrence `started` started (written by the hand-over from it): the outcome of the one before it
 * goes into `failures`, `started` into its day, and its admission into `lastStartAt`. Unchanged when it is counted
 * already.
 */
async function countStarted(
  db: DatabaseProvider,
  row: IAgentReminderSeries,
  started: IAgentRun,
  now: Date,
): Promise<Pick<SeriesData, 'lastFired' | 'failures' | 'fired' | 'lastStarted' | 'lastStartAt'>> {
  const data = dataOf(row);
  const id = String(started._id);
  const lastStartAt = new Date(startOf(started) || now.getTime()).toISOString();
  if (data.lastFired === id) return { lastFired: id, failures: data.failures, fired: data.fired, lastStarted: id, lastStartAt };
  // (a store error reads as gone: counted as a failure, never as nothing)
  const before = data.lastFired ? await db.getAgentRunById(data.lastFired, row.tenantId, row.projectId).catch(() => null) : null;
  const day = dayOf(new Date(started.startedAt ?? started.notBefore ?? now));
  const oldest = dayOf(new Date(now.getTime() - 31 * DAY_MS));
  const fired: Record<string, number> = { [day]: 1 };
  for (const [key, count] of Object.entries(data.fired)) {
    if (key >= oldest) fired[key] = (key === day ? count + 1 : count);
  }
  return { lastFired: id, failures: failuresWith(data.failures, data.lastFired, before), fired, lastStarted: id, lastStartAt };
}

/**
 * Writes into the row what its gates read from the last occurrence that started, once that has ended (from then on
 * run retention may remove its run): its outcome into `failures` (`lastFired` cleared) and its actual start into
 * `lastStartAt` (`lastStarted` cleared). A compare-and-set on the version, never while a hand-over is in progress
 * (that one reads them itself); idempotent. True when nothing is left that retention could take from it.
 */
async function foldEnded(db: DatabaseProvider, first: IAgentReminderSeries): Promise<boolean> {
  let row = first;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const data = dataOf(row);
    const read = (id: string | null) => (id ? db.getAgentRunById(id, row.tenantId, row.projectId) : Promise.resolve(null));
    const fired = await read(data.lastFired);
    const started = data.lastStarted === data.lastFired ? fired : await read(data.lastStarted);
    const patch: Partial<SeriesData> = {};
    if (data.lastFired && (!fired || occurrencePhase(fired) === 'over')) {
      patch.failures = failuresWith(data.failures, data.lastFired, fired);
      patch.lastFired = null;
    }
    if (data.lastStarted && (!started || occurrencePhase(started) === 'over')) {
      const at = Math.max(Date.parse(data.lastStartAt ?? '') || 0, startOf(started));
      patch.lastStartAt = at ? new Date(at).toISOString() : data.lastStartAt;
      patch.lastStarted = null;
    }
    // What it still names has not ended: retention cannot remove it.
    if (Object.keys(patch).length === 0) return true;
    if (data.pending) return false;
    if (await cas(db, row, { data: { ...data, ...patch } })) return true;
    const again = await db.getAgentReminderSeries(row._id, row.tenantId, row.projectId);
    if (!again || (again.state !== 'active' && again.state !== 'paused')) return true;
    row = again;
  }
  return false;
}

/** Rows one page of the fold reads. */
const FOLD_BATCH = 1000;
/** Pages one retention pass folds at most; past that run retention waits for the next pass (logged). */
const FOLD_MAX_PAGES = 100;

/**
 * Before run retention: every active or paused series that still names a run folds what its gates need from it
 * (`foldEnded`), so retention never removes a run whose outcome or start a gate still reads. It pages through them by
 * id until a page comes back short (each row is visited once, though folding changes the rows), so a full page never
 * means "not done". False when that is not certain this time (a row could not be folded, a store error, or more than
 * FOLD_MAX_PAGES pages): the caller skips run retention until the next pass. Never throws.
 */
export async function foldReminderSeriesBeforeRetention(db: DatabaseProvider, tenantId: string): Promise<boolean> {
  try {
    let complete = true;
    let afterId = '';
    for (let page = 0; page < FOLD_MAX_PAGES; page += 1) {
      const rows = await db.listAgentReminderSeries({ tenantId, states: ['active', 'paused'], namingRun: true, afterId, limit: FOLD_BATCH });
      for (const row of rows) {
        if (!(await foldEnded(db, row))) complete = false;
      }
      // A short page is the last one: every row naming a run was read in this pass.
      if (rows.length < FOLD_BATCH) return complete;
      afterId = rows[rows.length - 1]._id;
    }
    logger.warn('Reminder series fold did not finish this pass', { tenantId, pages: FOLD_MAX_PAGES });
    return false;
  } catch (error) {
    logger.warn('Could not fold reminder series before run retention', { tenantId, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

function scopeOfRow(row: IAgentReminderSeries): ReminderScope {
  return { tenantDbName: dataOf(row).tenantDbName, tenantId: row.tenantId, projectId: row.projectId };
}

function subjectOf(row: IAgentReminderSeries, run?: IAgentRun | null): ReminderSeriesAuditSubject {
  const data = dataOf(row);
  const stamp = run ? reminderSeriesStampOf(run) : null;
  return {
    seriesId: row._id,
    agentKey: row.agentKey,
    conversationId: row.conversationId,
    userId: row.userId,
    runId: run ? String(run._id) : data.runId,
    occurrence: stamp?.occurrence ?? data.occurrence,
  };
}

/** One compare-and-set on the row (no cap place asked for, so a lost place cannot come back). */
async function cas(db: DatabaseProvider, row: IAgentReminderSeries, patch: AgentReminderSeriesPatch): Promise<IAgentReminderSeries | null> {
  const changed = await db.updateAgentReminderSeriesIf(row._id, row.tenantId, row.projectId, row.version, patch);
  return changed === AGENT_REMINDER_SERIES_SLOT_TAKEN ? null : changed;
}

/** The row as a series that is paused or over: its place freed, any hand-over dropped, removed after retention. */
function overPatch(
  row: IAgentReminderSeries,
  state: 'paused' | 'ended' | 'canceled',
  reason: ReminderSeriesStateReason,
  now: Date,
): AgentReminderSeriesPatch {
  return { state, capSlot: null, pendingAt: null, expiresAt: agentRunRetainedUntil(now), data: { ...dataOf(row), pending: null, reason } };
}

/** A series as the portal (and any other API) returns it. */
export function serializeReminderSeries(row: IAgentReminderSeries) {
  const data = dataOf(row);
  const recurrence = decodeRecurrence(data.repeat);
  const seconds = (value: Date | string | null | undefined) => (value ? Math.floor(new Date(value).getTime() / 1000) : null);
  return {
    id: row._id,
    object: 'agent.reminder.series' as const,
    agent: row.agentKey,
    session_id: row.conversationId,
    status: row.state,
    paused_reason: row.state === 'paused' && (data.reason === 'person' || data.reason === 'failures') ? data.reason : null,
    schedule: recurrence ? describeRecurrence(recurrence) : null,
    label: recurrence?.label ?? null,
    cron: recurrence?.cron ?? null,
    timezone: recurrence?.timezone ?? null,
    until: seconds(recurrence?.until),
    count: recurrence?.count ?? null,
    quiet_hours: recurrence?.quiet ?? null,
    message: data.message,
    reason: data.template.metadata?.[REMINDER_META.reason] ?? null,
    /** When the waiting occurrence fires (null unless the series is active and not changing right now). */
    next_fire_at: row.state === 'active' && !data.pending ? seconds(data.fireAt) : null,
    occurrence: data.occurrence,
    /** The series' current occurrence: a reminder id. */
    reminder_id: data.runId ? publicAgentRunId({ _id: data.runId }) : null,
    updated_at: seconds(row.updatedAt),
  };
}

export type SerializedReminderSeries = ReturnType<typeof serializeReminderSeries>;

// ── Occurrences ────────────────────────────────────────────────────────────

/**
 * Cancels `run`, an occurrence that is `waiting` (never let through), with what happened to its series at it: one
 * compare-and-set on the run, on its status (scheduled, or queued: that frees the session's run slot it holds) and on
 * the absence of the publication mark. It cannot cancel a run whose publication was committed, whatever the caller
 * read: a cancel that comes second is a no-op (null), never tried again blindly. Null when it is not waiting any more.
 */
async function cancelUnpublished(
  db: DatabaseProvider,
  run: IAgentRun,
  mark: OccurrenceMark,
  reason: ReminderSeriesStateReason | null,
): Promise<IAgentRun | null> {
  if (run.status !== 'scheduled' && run.status !== 'queued') return null;
  const id = String(run._id);
  const canceled = await db.updateAgentRunMetadataIf(
    id, run.tenantId, run.projectId,
    { status: [run.status], metadata: { [PUBLISHED]: null } },
    { [STATE]: mark, [REASON]: reason },
    { cancel: true },
  );
  if (!canceled) logger.info('Reminder occurrence not canceled: let through or changed first', { runId: id, mark });
  return canceled;
}

/**
 * Cancels an occurrence of the series that was not let through (`occurrencePhase` says `waiting`: scheduled, or
 * promoted with no publication committed), with what happened to the series at it. One that was let through (or
 * started, or is over) is not touched. `row` is the version the caller wrote (a stop, a pause, a claim): no publication
 * can be committed after it, so what it says stays true.
 */
async function cancelWaiting(
  db: DatabaseProvider,
  row: IAgentReminderSeries,
  runId: string,
  mark: OccurrenceMark,
  reason: ReminderSeriesStateReason | null,
  options: { callback?: boolean } = {},
): Promise<IAgentRun | null> {
  try {
    let canceled: IAgentRun | null = null;
    // Twice: a scheduled one may be promoted between the read and the cancel.
    for (let attempt = 0; attempt < 2 && !canceled; attempt += 1) {
      const run = await db.getAgentRunById(runId, row.tenantId, row.projectId);
      if (!run || occurrencePhase(run) !== 'waiting') return null;
      canceled = await cancelUnpublished(db, run, mark, reason);
    }
    if (canceled && options.callback !== false) {
      await fireAgentRunCallback(canceled, 'canceled', {}).catch((error) => {
        logger.warn('Could not queue the canceled callback', { runId, error: error instanceof Error ? error.message : String(error) });
      });
    }
    return canceled;
  } catch (error) {
    logger.warn('Could not cancel a reminder series occurrence', { seriesId: row._id, runId, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/**
 * Cancels the occurrence `run`, if it was not let through, behind its series row: the fence the publication commit
 * shares. `row` is the version the caller decided on. It is written first (a compare-and-set on that version, which
 * makes any commit on it or an older one fail), then the cancel re-checks the publication on the version it wrote (a
 * commit that came first is kept: the occurrence was let through, I8). Null, nothing canceled, when that write lost to
 * another one (the caller reads again) or when the row would still let the run be committed (active, naming it, no
 * change half-way: only a hand-over claim or a halt takes it back). Without a row (the series is gone) nothing can
 * commit it any more. Every cancel of an occurrence goes through here or through a claim or a halt, which write the
 * row first the same way.
 */
async function cancelBehindRow(
  db: DatabaseProvider,
  row: IAgentReminderSeries | null,
  run: IAgentRun,
  mark: OccurrenceMark,
  reason: ReminderSeriesStateReason | null,
  options: { callback?: boolean } = {},
): Promise<IAgentRun | null> {
  const id = String(run._id);
  if (!row) {
    const canceled = occurrencePhase(run) === 'waiting' ? await cancelUnpublished(db, run, mark, reason) : null;
    if (canceled && options.callback !== false) await fireAgentRunCallback(canceled, 'canceled', {}).catch(() => undefined);
    return canceled;
  }
  const data = dataOf(row);
  if (row.state === 'active' && data.runId === id && !data.pending) return null;
  const fenced = await cas(db, row, { pendingAt: row.pendingAt });
  return fenced ? cancelWaiting(db, fenced, id, mark, reason, options) : null;
}

/** The run a hand-over made (or is making), if it exists. */
async function runOfClaim(db: DatabaseProvider, row: IAgentReminderSeries, seq: number): Promise<IAgentRun | null> {
  return db.getAgentRunByIdempotencyKey(row.tenantId, row.projectId, reminderSeriesRunKey(row._id, seq)).catch(() => null);
}

/** The reminder settings of the config the series' turns run on (null when the agent is gone). */
async function settingsOf(db: DatabaseProvider, row: IAgentReminderSeries) {
  const template = dataOf(row).template;
  const found = await reminderAgentConfigForRun(db, {
    agentKey: row.agentKey,
    projectId: row.projectId,
    version: template.version ?? null,
    usePublished: template.usePublished ?? undefined,
  });
  if (!found) return null;
  return { config: found.config, settings: resolveRemindersConfig(found.config?.reminders, getConfig().agent.reminders) };
}

type KnownSettings = NonNullable<Awaited<ReturnType<typeof settingsOf>>>;
type Placement = { index: number; slot: Date; fireAt: Date };

/** Occurrence `place` of the series, made by hand-over `seq` (the run that hand-over already made, if any). */
async function createOccurrence(
  db: DatabaseProvider,
  row: IAgentReminderSeries,
  place: Placement,
  seq: number,
  known: KnownSettings,
  licenseType: string | undefined,
): Promise<StartReminderRunOutcome> {
  const existing = await runOfClaim(db, row, seq);
  if (existing) return { ok: true, run: existing };
  const data = dataOf(row);
  const t = data.template;
  const callback = agentDefaultCallback(known.config);
  return startReminderRun({
    scope: scopeOfRow(row),
    agentKey: row.agentKey,
    conversationId: row.conversationId,
    message: data.message,
    creator: {
      userId: t.userId,
      ...(t.tokenId ? { tokenId: t.tokenId } : {}),
      ...(t.accountableUserId ? { accountableUserId: t.accountableUserId } : {}),
      ...(t.accountableTokenId ? { accountableTokenId: t.accountableTokenId } : {}),
      ...(t.via ? { via: t.via } : {}),
      ...(t.kbReader ? { kbReader: t.kbReader } : {}),
      ...(t.portalId ? { portalId: t.portalId } : {}),
      ...(t.version != null ? { version: t.version } : {}),
      ...(t.usePublished != null ? { usePublished: t.usePublished } : {}),
    },
    // Always the immediate class, whatever the agent's reminders use: an occurrence that is let through is published
    // at once (capacity is checked before its promotion), so it never waits, let through but unsent, while its series
    // changes.
    runClass: 'default',
    metadata: {
      ...(t.metadata ?? {}),
      ...seriesMetadata({ id: row._id, repeat: data.repeat, occurrence: place.index, slot: place.slot, seq }),
    },
    callback: callback.url ? { url: callback.url, ...(callback.secret ? { secret: callback.secret } : {}) } : null,
    fireAt: place.fireAt,
    ...(licenseType ? { licenseType } : {}),
    idempotencyKey: reminderSeriesRunKey(row._id, seq),
  });
}

// ── The hand-over ──────────────────────────────────────────────────────────

type Handover =
  /** The new occurrence is the current one. `from`: what happened to the one before. */
  | { kind: 'linked'; row: IAgentReminderSeries; run: IAgentRun; from: HandoverFrom | 'created' }
  /** The series is paused or over now (no occurrence left, turned off, refused, an occurrence canceled by hand). */
  | { kind: 'over'; row: IAgentReminderSeries; reason: ReminderSeriesStateReason; message: string }
  /** Nothing to hand over: the occurrence is still waiting and nobody asked to skip it (the claim is dropped). */
  | { kind: 'released' }
  /** A store or queue error: the claim stays and the sweep tries again. */
  | { kind: 'kept'; message: string }
  /** The series changed meanwhile (stopped, paused): what this hand-over made is canceled. */
  | { kind: 'lost' };

const FIRING = 'This reminder is changing right now. Try again in a moment.';

/** What happened to the current occurrence, for the hand-over that holds `pending`. */
async function currentOutcome(
  db: DatabaseProvider,
  row: IAgentReminderSeries,
  pending: SeriesPending,
): Promise<{ from: HandoverFrom; run: IAgentRun | null } | 'release' | 'stop' | 'missing'> {
  const data = dataOf(row);
  let run = data.runId ? await db.getAgentRunById(data.runId, row.tenantId, row.projectId) : null;
  if (!run) return pending.kind === 'resume' ? { from: 'fired', run: null } : 'missing';
  // Not let through (scheduled, or promoted with no publication committed; this claim keeps one from being committed).
  if (occurrencePhase(run) === 'waiting') {
    if (pending.kind === 'resume') {
      // Left waiting by a pause that stopped half-way: canceled now, and its slot taken again.
      if (await cancelWaiting(db, row, String(run._id), 'paused', 'person')) return { from: 'retake', run };
    } else if (pending.skip) {
      if (await cancelWaiting(db, row, String(run._id), 'skipped', pending.skip)) return { from: 'skipped', run };
    } else {
      return 'release';
    }
    // It was promoted, or canceled, between the read and the cancel: decide on what it is now.
    run = (await db.getAgentRunById(String(run._id), row.tenantId, row.projectId)) ?? run;
    if (occurrencePhase(run) === 'waiting') return pending.kind === 'resume' ? { from: 'retake', run } : 'release';
  }
  if (run.status === 'failed') return { from: run.errorReason === 'expired' ? 'skipped' : 'fired', run };
  if (run.status === 'canceled') {
    const mark = run.metadata?.[STATE];
    if (mark === 'skipped') return { from: 'skipped', run };
    // Canceled by a pause (or after its promotion, as a stray): it never ran, so a resume takes its slot again.
    if (pending.kind === 'resume' || mark === 'paused' || mark === 'orphaned') return { from: 'retake', run };
    // Canceled by hand (the run API): that stops the series, as canceling it by its reminder id does.
    return 'stop';
  }
  return { from: 'fired', run };
}

/**
 * Ends (or, for a resume, pauses again) a series whose hand-over cannot go on. The occurrence it moves on from was
 * published already (occurrences run in the immediate class: published before their hand-over), so it goes out.
 */
async function giveUp(
  db: DatabaseProvider,
  row: IAgentReminderSeries,
  pending: SeriesPending,
  reason: ReminderSeriesStateReason,
  message: string,
  now: Date,
): Promise<Handover> {
  // A resume that cannot go on is paused again (the person may try later), unless no occurrence is left at all.
  const patch = pending.kind === 'resume' && reason !== 'finished'
    ? overPatch(row, 'paused', pending.resumedFrom ?? 'person', now)
    : pending.kind === 'create'
      // Never made: nothing to keep.
      ? { ...overPatch(row, 'ended', reason, now), expiresAt: now }
      : reason === 'person'
        ? overPatch(row, 'canceled', reason, now)
        : overPatch(row, 'ended', reason, now);
  const over = await cas(db, row, patch);
  if (!over) return { kind: 'lost' };
  // A run this hand-over made before it gave up is not the series' any more.
  const made = await runOfClaim(db, row, pending.seq);
  if (made) await cancelWaiting(db, over, String(made._id), 'orphaned', null, { callback: false });
  return { kind: 'over', row: over, reason, message };
}

/**
 * Completes the hand-over `claimed` holds (`data.pending`): makes the next occurrence and links it, or ends the series.
 * Throws only for a store error before anything changed.
 */
async function completeHandover(
  db: DatabaseProvider,
  claimed: IAgentReminderSeries,
  options: { licenseType?: string; now?: Date },
): Promise<Handover> {
  const row = claimed;
  const data = dataOf(row);
  const pending = data.pending;
  if (!pending) return { kind: 'released' };
  const now = options.now ?? new Date();
  const result = await handOver(db, row, data, pending, now, options.licenseType);
  if (result.kind === 'over' && pending.kind === 'next') {
    if (result.reason === 'finished') {
      logger.info('Reminder series ended', { seriesId: row._id });
    } else {
      logger.warn('Reminder series ended at a hand-over', { seriesId: row._id, reason: result.reason, detail: result.message });
      auditReminderSeries(scopeOfRow(row), { via: 'system' }, 'agent.reminder.series.cancelled', subjectOf(result.row), { reason: result.reason, detail: result.message });
    }
  }
  return result;
}

/** Where the occurrence a run is goes: its own slot, number and time (as the link records them). */
function placeOfRun(run: IAgentRun, fallback: Placement): Placement {
  const stamp = reminderSeriesStampOf(run);
  if (!stamp) return fallback;
  return { index: stamp.occurrence, slot: stamp.slot, fireAt: run.notBefore ? new Date(run.notBefore) : fallback.fireAt };
}

async function handOver(
  db: DatabaseProvider,
  claimed: IAgentReminderSeries,
  claimedData: SeriesData,
  claim: SeriesPending,
  now: Date,
  licenseType: string | undefined,
): Promise<Handover> {
  let row = claimed;
  let data = claimedData;
  let pending = claim;
  const recurrence = decodeRecurrence(data.repeat);
  if (!recurrence) return giveUp(db, row, pending, 'schedule_failed', 'The schedule of this repeating reminder cannot be read.', now);

  let from: HandoverFrom | 'created' = 'created';
  let current: IAgentRun | null = null;
  if (pending.place) {
    // An earlier holder of this claim settled the occurrence it moves on from and fixed where the next one goes.
    from = pending.place.from;
    current = from === 'fired' && data.runId ? await db.getAgentRunById(data.runId, row.tenantId, row.projectId) : null;
  } else if (pending.kind !== 'create') {
    const outcome = await currentOutcome(db, row, pending);
    if (outcome === 'release') {
      await cas(db, row, { pendingAt: new Date(Math.max(now.getTime(), Date.parse(data.fireAt) || 0)), data: { ...data, pending: null } });
      return { kind: 'released' };
    }
    if (outcome === 'stop') return giveUp(db, row, pending, 'person', 'An occurrence of this repeating reminder was canceled.', now);
    if (outcome === 'missing') return giveUp(db, row, pending, 'schedule_failed', 'The current occurrence of this repeating reminder is gone.', now);
    from = outcome.from;
    current = outcome.run;
  }
  const known = await settingsOf(db, row);
  if (!known?.settings.recurring.available) {
    return giveUp(db, row, pending, 'disabled', 'Repeating reminders are turned off for this agent.', now);
  }

  let place: Placement | null;
  if (pending.place) {
    place = { index: pending.place.index, slot: new Date(pending.place.slot), fireAt: new Date(pending.place.fireAt) };
    // Its time passed by more than the longest wait before anyone made its run (every process was down): the missed
    // occurrence is skipped, not made late, and the series goes on at the slot after it from now (fixed in the claim
    // like any place). A run that exists already is linked as it is (the reconciler expires it when it is missed).
    if (place.fireAt.getTime() < now.getTime() - getConfig().agent.deferredMaxWaitMs && !(await runOfClaim(db, row, pending.seq))) {
      const at = nextOccurrence(recurrence, place.slot, place.index + 1, now);
      if (!at) return giveUp(db, row, pending, 'finished', 'This repeating reminder has no occurrence left.', now);
      place = { index: place.index + 1, ...at };
      const fixed: FixedPlace = { index: place.index, slot: place.slot.toISOString(), fireAt: place.fireAt.toISOString(), from: pending.place.from };
      const moved = await cas(db, row, { data: { ...data, pending: { ...pending, place: fixed } } });
      if (!moved) return settleLost(db, row, pending, null, from);
      row = moved;
      data = dataOf(moved);
      pending = data.pending!;
    }
  } else {
    // Where it goes on. A resume never before now + the reminders' minimum delay; a skip for the minimum interval never
    // before the bound it was given.
    const earliest = new Date(Math.max(
      pending.kind === 'resume' ? now.getTime() + known.settings.minDelaySeconds * 1000 : now.getTime(),
      pending.notBefore ? Date.parse(pending.notBefore) || 0 : 0,
    ));
    const slot = new Date(data.slot);
    if (from === 'created') {
      place = { index: 1, slot, fireAt: new Date(data.fireAt) };
    } else if (from === 'fired') {
      // The gap counts from when it was let through or started (whichever is later), never from its scheduled time. A
      // slot at most MIN_INTERVAL_HOLD_MS short of that bound is still its next one: the gate holds its start until
      // the bound (reminderSeriesGate). One shorter than that is passed over.
      const firedAt = Math.max(Date.parse(String(current?.notBefore ?? '')) || 0, Date.parse(String(current?.startedAt ?? '')) || 0);
      const base = firedAt ? new Date(firedAt - MIN_INTERVAL_HOLD_MS) : slot;
      const at = followingOccurrence(recurrence, { slot, firedAt: base }, data.occurrence + 1, earliest);
      place = at ? { index: data.occurrence + 1, ...at } : null;
    } else if (from === 'skipped') {
      const at = nextOccurrence(recurrence, slot, data.occurrence + 1, earliest);
      place = at ? { index: data.occurrence + 1, ...at } : null;
    } else {
      const at = nextOccurrence(recurrence, new Date(slot.getTime() - 1), data.occurrence, earliest);
      place = at ? { index: data.occurrence, ...at } : null;
    }
    if (!place) return giveUp(db, row, pending, 'finished', 'This repeating reminder has no occurrence left.', now);
    // Fixed in the claim before the run is made: a holder that takes it over makes (or finds) this same occurrence,
    // never one placed from its own later clock.
    const fixed: FixedPlace = { index: place.index, slot: place.slot.toISOString(), fireAt: place.fireAt.toISOString(), from };
    const placed = await cas(db, row, { data: { ...data, pending: { ...pending, place: fixed } } });
    if (!placed) return settleLost(db, row, pending, null, from);
    row = placed;
    data = dataOf(placed);
    pending = data.pending!;
  }

  let made: StartReminderRunOutcome;
  try {
    made = await createOccurrence(db, row, place, pending.seq, known, licenseType);
  } catch (error) {
    made = { ok: false, reason: error instanceof Error ? error.message : String(error), transient: true };
  }
  if (!made.ok) {
    if (made.transient && pending.kind !== 'create' && pending.attempts + 1 < SERIES_HANDOVER_ATTEMPTS) {
      const kept = await cas(db, row, { pendingAt: now, data: { ...data, pending: { ...pending, attempts: pending.attempts + 1 } } });
      return kept ? { kind: 'kept', message: made.reason } : settleLost(db, row, pending, null);
    }
    return giveUp(db, row, pending, 'schedule_failed', made.reason, now);
  }

  // The run says where it is (one made by an earlier holder of the claim included): the row records exactly that.
  const at = placeOfRun(made.run, place);
  // A regular hand-over from an occurrence that started counts it (a resume starts a fresh count).
  const counts = from === 'fired' && pending.kind === 'next' && current ? await countStarted(db, row, current, now) : {};
  const linked = await cas(db, row, {
    pendingAt: at.fireAt,
    data: {
      ...data,
      ...counts,
      runId: String(made.run._id),
      seq: pending.seq,
      occurrence: at.index,
      slot: at.slot.toISOString(),
      fireAt: at.fireAt.toISOString(),
      pending: null,
      previous: data.runId && from !== 'created' ? { runId: data.runId, from } : data.previous,
    },
  });
  if (linked) return { kind: 'linked', row: linked, run: made.run, from };
  return settleLost(db, row, pending, made.run, from);
}

/** The link lost to another change: the run is the series' only if a later holder of the same claim linked it. */
async function settleLost(
  db: DatabaseProvider,
  row: IAgentReminderSeries,
  pending: SeriesPending,
  run: IAgentRun | null,
  from: HandoverFrom | 'created' = 'created',
): Promise<Handover> {
  const now = await db.getAgentReminderSeries(row._id, row.tenantId, row.projectId).catch(() => undefined);
  // Unreadable: nothing is canceled now. A run left scheduled that is not the series' is dropped when it comes due.
  if (now === undefined) return { kind: 'lost' };
  const data = now ? dataOf(now) : null;
  // Linked by the sweep that took this claim over (the same key gave it the same run), and still running.
  if (now?.state === 'active' && run && data?.runId === String(run._id)) return { kind: 'linked', row: now, run, from };
  // Taken over by the sweep and not linked yet: the new holder makes (or finds) the same run and links it.
  if (now?.state === 'active' && data?.pending?.seq === pending.seq) return { kind: 'kept', message: FIRING };
  // Paused, stopped or ended meanwhile: the run never starts.
  if (run) await cancelBehindRow(db, now, run, 'orphaned', null, { callback: false });
  return { kind: 'lost' };
}

/** Claims the hand-over from the current occurrence `runId`: only while the series is active, at it, and not changing. */
async function claimNext(
  db: DatabaseProvider,
  row: IAgentReminderSeries,
  runId: string,
  skip: SkipReason | null,
  now = new Date(),
  notBefore: Date | null = null,
): Promise<IAgentReminderSeries | null> {
  const data = dataOf(row);
  if (row.state !== 'active' || data.runId !== runId || data.pending) return null;
  const seq = data.lastSeq + 1;
  const pending: SeriesPending = {
    kind: 'next', seq, at: now.toISOString(), attempts: 0, ...(skip ? { skip } : {}), ...(notBefore ? { notBefore: notBefore.toISOString() } : {}),
  };
  return cas(db, row, { pendingAt: now, data: { ...data, lastSeq: seq, pending } });
}

/** Reads the series of `run` and claims the hand-over from it, again when a concurrent write moved the row on. */
async function claimNextFrom(
  db: DatabaseProvider,
  run: IAgentRun,
  skip: SkipReason | null,
  notBefore: Date | null = null,
): Promise<IAgentReminderSeries | null> {
  const stamp = reminderSeriesStampOf(run);
  if (!stamp) return null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const row = await db.getAgentReminderSeries(stamp.id, run.tenantId, run.projectId);
    if (!row) return null;
    const data = dataOf(row);
    if (row.state !== 'active' || data.runId !== String(run._id) || data.pending) return null;
    const claimed = await claimNext(db, row, String(run._id), skip, new Date(), notBefore);
    if (claimed) return claimed;
  }
  return null;
}

/**
 * Pauses or ends a series: the row first (its place freed, any hand-over dropped), then its waiting occurrence is
 * canceled, and so is a run a dropped hand-over already made. A running occurrence finishes; none follows it.
 */
async function halt(
  db: DatabaseProvider,
  row: IAgentReminderSeries,
  state: 'paused' | 'ended' | 'canceled',
  reason: ReminderSeriesStateReason,
): Promise<IAgentReminderSeries | null> {
  const data = dataOf(row);
  const halted = await cas(db, row, overPatch(row, state, reason, new Date()));
  if (!halted) return null;
  const mark: OccurrenceMark = state === 'paused' ? 'paused' : state === 'canceled' ? 'stopped' : 'ended';
  if (data.runId) await cancelWaiting(db, halted, data.runId, mark, reason);
  if (data.pending) {
    const made = await runOfClaim(db, row, data.pending.seq);
    if (made && String(made._id) !== data.runId) await cancelWaiting(db, halted, String(made._id), 'orphaned', null, { callback: false });
  }
  return halted;
}

// ── The cap ────────────────────────────────────────────────────────────────

/** The person's series with the agent that hold a place under the cap. */
async function placesTaken(db: DatabaseProvider, who: { tenantId: string; projectId: string; userId: string; agentKey: string }): Promise<number> {
  return (await db.listAgentReminderSeries({
    tenantId: who.tenantId,
    projectId: who.projectId,
    userId: who.userId,
    agentKey: who.agentKey,
    holdingCapSlot: true,
    limit: 1000,
  })).length;
}

/**
 * The tenant limit `maxActiveReminderSeries`: whether the workspace already runs that many repeating reminders (every
 * project counts). Applies when a series is created or resumed only; a series that is running is never touched. A
 * value that is not above 0 is no limit (like the other reminder limits). Counting stops once the limit is reached.
 */
export async function seriesQuotaRefusal(
  db: DatabaseProvider,
  tenantId: string,
  limit: number | undefined,
): Promise<string | null> {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return null;
  let running = 0;
  let afterId = '';
  for (;;) {
    const page = await db.listAgentReminderSeries({ tenantId, states: ['active'], afterId, limit: 1000 });
    running += page.length;
    if (running >= limit) return 'The workspace has reached its limit of repeating reminders. Try again later.';
    if (page.length < 1000) return null;
    afterId = String(page[page.length - 1]._id);
  }
}

/** The tenant's `maxActiveReminderSeries` for this person; undefined (no limit) when it cannot be read. */
async function seriesQuotaLimit(scope: ReminderScope, row: IAgentReminderSeries, licenseType?: string): Promise<number | undefined> {
  const template = dataOf(row).template;
  const tokenId = template.accountableUserId ? template.accountableTokenId : template.tokenId;
  try {
    const limits = await resolveEffectiveLimits({
      ...scope,
      ...(licenseType ? { licenseType: licenseType as never } : {}),
      userId: template.accountableUserId ?? row.userId,
      ...(tokenId ? { tokenId } : {}),
      domain: 'global',
    });
    return limits.quotas?.maxActiveReminderSeries;
  } catch (error) {
    logger.warn('Could not resolve tenant quota for repeating reminders; only the agent limits apply', {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

// ── Create ─────────────────────────────────────────────────────────────────

export interface CreateReminderSeriesInput {
  scope: ReminderScope;
  agentKey: string;
  conversationId: string;
  message: string;
  creator: ReminderCreator;
  /** Run metadata every occurrence carries (reason, chain, set_by_run). */
  carried: Record<string, string>;
  /** The series id, its schedule and its first slot. */
  stamp: ReminderSeriesStamp;
  fireAt: Date;
  maxActiveSeriesPerUser: number;
  licenseType?: string;
}

/** Creates a series (taking one of the person's places under the cap) and its first occurrence. */
export async function createReminderSeries(input: CreateReminderSeriesInput): Promise<ScheduleReminderOutcome> {
  const { scope, creator } = input;
  const max = Math.max(0, Math.floor(input.maxActiveSeriesPerUser));
  const full = (taken: number) =>
    `Not set: this person already has ${taken} repeating reminder(s) with this agent (the limit is ${max}). They can stop one first.`;
  return runWithTenantDb(scope.tenantDbName, async (db): Promise<ScheduleReminderOutcome> => {
    const who = { tenantId: scope.tenantId, projectId: scope.projectId, userId: creator.userId, agentKey: input.agentKey };
    const taken = await placesTaken(db, who);
    if (taken >= max) return { ok: false, reason: full(taken) };
    const now = new Date();
    const data: SeriesData = {
      tenantDbName: scope.tenantDbName,
      repeat: input.stamp.repeat,
      message: input.message,
      template: {
        userId: creator.userId,
        ...(creator.tokenId ? { tokenId: creator.tokenId } : {}),
        ...(creator.accountableUserId ? { accountableUserId: creator.accountableUserId } : {}),
        ...(creator.accountableTokenId ? { accountableTokenId: creator.accountableTokenId } : {}),
        ...(creator.via ? { via: creator.via } : {}),
        ...(creator.kbReader ? { kbReader: creator.kbReader } : {}),
        ...(creator.portalId ? { portalId: creator.portalId } : {}),
        ...(creator.version != null ? { version: creator.version } : {}),
        ...(creator.usePublished !== undefined ? { usePublished: creator.usePublished } : {}),
        metadata: { ...input.carried },
      },
      runId: null,
      seq: 0,
      lastSeq: 1,
      occurrence: 1,
      slot: input.stamp.slot.toISOString(),
      fireAt: input.fireAt.toISOString(),
      pending: { kind: 'create', seq: 1, at: now.toISOString(), attempts: 0 },
      reason: null,
      lastFired: null,
      failures: 0,
      lastStarted: null,
      lastStartAt: null,
      fired: {},
      previous: null,
      published: null,
    };
    let row: IAgentReminderSeries | null = null;
    for (let slot = 1; slot <= max && !row; slot += 1) {
      const inserted = await db.createAgentReminderSeries({
        _id: input.stamp.id,
        ...who,
        conversationId: input.conversationId,
        state: 'active',
        capSlot: slot,
        pendingAt: now,
        expiresAt: null,
        data: { ...data },
      });
      if (inserted !== AGENT_REMINDER_SERIES_SLOT_TAKEN) row = inserted;
    }
    if (!row) return { ok: false, reason: full(max) };
    const result = await completeHandover(db, row, { ...(input.licenseType ? { licenseType: input.licenseType } : {}), now });
    if (result.kind === 'linked') return { ok: true, run: result.run };
    if (result.kind === 'over') return { ok: false, reason: result.message };
    return { ok: false, reason: 'The reminder could not be set right now.' };
  });
}

// ── The reconciler and "fire now" ─────────────────────────────────────────

export type ReminderSeriesGate =
  | 'go'
  /** A change of the series is in progress on it: tried again next tick. */
  | 'wait'
  | { action: 'drop' }
  /** `notBefore`: a skip for the minimum interval; the next occurrence is the first slot at or after it. */
  | { action: 'end' | 'pause' | 'skip'; reason: ReminderSeriesStateReason; notBefore?: Date };

/** Occurrences of the series that started in the last 30 days (whole UTC days, today included), from the row. */
function firedInLast30Days(row: IAgentReminderSeries, now: Date): number {
  const since = dayOf(new Date(now.getTime() - 30 * DAY_MS));
  return Object.entries(dataOf(row).fired).reduce((sum, [day, count]) => (day >= since ? sum + Number(count) : sum), 0);
}

/**
 * When the next occurrence may start (epoch ms; 0 = any time): the last occurrence let through (`data.lastStarted`,
 * unless that is `self`, whose own hand-over moved it on) + the minimum interval, from its admission or its actual
 * start, whichever is later.
 */
async function intervalBound(db: DatabaseProvider, row: IAgentReminderSeries, self?: string): Promise<number> {
  const data = dataOf(row);
  const recurrence = decodeRecurrence(data.repeat);
  if (!recurrence || (self !== undefined && data.lastStarted === self)) return 0;
  // The stored start (its admission, raised to its actual start once it ended) stays when the run is gone: a removed
  // run never means no bound. While it has not ended its run is there, and its actual start may be later.
  let started = Date.parse(data.lastStartAt ?? '') || 0;
  if (data.lastStarted) started = Math.max(started, startOf(await db.getAgentRunById(data.lastStarted, row.tenantId, row.projectId)));
  return started ? started + occurrenceGapMs(recurrence) : 0;
}

/**
 * The promotion of a due run: an occurrence of a series records when it was let through as its start time
 * (`notBefore`), so the minimum interval to the next one counts from then, not from its slot.
 */
export function reminderPromotionOptions(run: IAgentRun, now: Date): { notBefore?: Date } {
  return reminderSeriesStampOf(run) ? { notBefore: now } : {};
}

/**
 * The admission of an occurrence that would start now: the one gate of a repeating reminder, for the reconciler
 * (`due`) and for fire now (`manual`), so the two cannot drift (a one-time reminder is always `go`). In order: the
 * fence (the current occurrence of an active series with no change in progress), a missed time, the agent's switch
 * (`settings`: the agent's current reminder settings), the failure streak, the monthly cap, and the minimum interval
 * since the last one's actual start. The modes differ only in the interval: due, an occurrence at most
 * MIN_INTERVAL_HOLD_MS short of the bound is held (`wait`) and an earlier one skipped; manual, anything before the
 * bound is `skip` with the bound (fire now refuses it). Quiet hours are not a gate: they place the scheduled times,
 * and fire now is a start the person asked for at that moment.
 */
export async function reminderSeriesGate(
  db: DatabaseProvider,
  run: IAgentRun,
  settings: ResolvedRemindersConfig | null,
  now = new Date(),
  mode: 'due' | 'manual' = 'due',
): Promise<ReminderSeriesGate> {
  const stamp = reminderSeriesStampOf(run);
  if (!stamp) return 'go';
  const row = await db.getAgentReminderSeries(stamp.id, run.tenantId, run.projectId);
  const decision = await admit(db, row, run, settings, now, mode === 'due');
  if ('admitted' in decision) return 'go';
  if ('wait' in decision) return 'wait';
  return decision;
}

/** Only `admit` makes an `Admission`: the publication commit (`commitPublication`) cannot be reached without one. */
const ADMITTED: unique symbol = Symbol('reminder occurrence admitted');

/** The admission controls let the occurrence `runId` through on this read of its series row (`row`). */
type Admission = { readonly [ADMITTED]: true; readonly row: IAgentReminderSeries; readonly runId: string };

/**
 * What the admission controls decide on one read of the series row: `admitted`, or held (`wait`: a change half-way, a
 * missed time, a bound a few minutes off), or what to do with the occurrence instead.
 */
type AdmissionDecision =
  | { admitted: Admission }
  | { wait: 'change' | 'missed' | 'near_bound' }
  | Exclude<ReminderSeriesGate, 'go' | 'wait'>;

/**
 * The admission controls of a repeating reminder's occurrence `run` on `row`, its series row as the caller read it (see
 * `reminderSeriesGate`). `holdNearBound`: an occurrence at most MIN_INTERVAL_HOLD_MS short of the interval's bound is
 * held (the reconciler before a promotion) instead of skipped.
 */
async function admit(
  db: DatabaseProvider,
  row: IAgentReminderSeries | null,
  run: IAgentRun,
  settings: ResolvedRemindersConfig | null,
  now: Date,
  holdNearBound: boolean,
): Promise<AdmissionDecision> {
  const stamp = reminderSeriesStampOf(run);
  if (!row || row.state !== 'active' || !stamp) return { action: 'drop' };
  const data = dataOf(row);
  const id = String(run._id);
  if (data.runId !== id) {
    // Made by a hand-over that has not linked it yet: it may become the current one.
    return data.pending && stamp.seq === data.pending.seq ? { wait: 'change' } : { action: 'drop' };
  }
  if (data.pending) return { wait: 'change' };
  // Missed by more than the longest wait (every process was down): it never starts late. The reconciler's expiry
  // fails a scheduled one as expired in the same pass, and the series goes on at the slot after it. Measured from the
  // occurrence's own time as its series linked it (`data.fireAt`, where quiet hours put it), which nothing changes
  // while it is the current one: a promotion stamps its admission on the run's `notBefore` (the interval counts from
  // it), and the deadline does not start again there.
  const dueAt = Date.parse(data.fireAt) || (run.notBefore ? new Date(run.notBefore).getTime() : now.getTime());
  if (dueAt < now.getTime() - getConfig().agent.deferredMaxWaitMs) return { wait: 'missed' };
  if (!settings?.recurring.available) return { action: 'end', reason: 'disabled' };
  const runOf = async (runId: string | null) => (runId ? db.getAgentRunById(runId, row.tenantId, row.projectId) : null);
  // Failed occurrences in a row before this one (since the creation or the last resume): the row's count and the last
  // one's outcome, unless that is folded in already. An expired one is not a failure. A last one whose run is gone
  // before it was folded counts as a failure, so run retention never lowers the streak.
  if (failuresWith(data.failures, data.lastFired, await runOf(data.lastFired)) >= SERIES_FAILURES_BEFORE_PAUSE) return { action: 'pause', reason: 'failures' };
  if (firedInLast30Days(row, now) >= settings.recurring.maxPerMonth) return { action: 'skip', reason: 'monthly_limit' };
  // The minimum interval counts from when the last one let through actually started (its admission, or its start when
  // a worker took it later; a resume does not reset it, and a removed run leaves its stored start). Due before that
  // bound: held until it when the bound is at most MIN_INTERVAL_HOLD_MS after this one's time (the last one was let
  // through a tick late), otherwise skipped, and the series goes on at the first slot at or after the bound.
  const bound = await intervalBound(db, row, id);
  if (now.getTime() < bound) {
    if (holdNearBound && bound - dueAt <= MIN_INTERVAL_HOLD_MS && bound < dueAt + getConfig().agent.deferredMaxWaitMs) return { wait: 'near_bound' };
    return { action: 'skip', reason: 'min_interval', notBefore: new Date(bound) };
  }
  return { admitted: { [ADMITTED]: true, row, runId: id } };
}

/**
 * The publication commit of an occurrence, in two compare-and-sets, the only writes of `data.published` and of the run's
 * publication mark. First the row, on the very version the admission read, so it lands only while the row still says
 * what the admission controls decided on. Then the run: the mark, only while it is queued and unmarked, so never on a
 * run a cancel reached first (a cancel requires the mark absent; the two exclude each other on the run document). Its
 * job is published only once both landed. False: read again (the row moved on, the run was canceled or marked by
 * another check, or the store failed).
 */
async function commitPublication(db: DatabaseProvider, admission: Admission): Promise<boolean> {
  if (admission[ADMITTED] !== true) return false;
  const { row, runId } = admission;
  if (!(await cas(db, row, { data: { ...dataOf(row), published: runId } }).catch(() => null))) return false;
  const marked = await db.updateAgentRunMetadataIf(
    runId, row.tenantId, row.projectId,
    { status: ['queued'], metadata: { [PUBLISHED]: null } },
    { [PUBLISHED]: new Date().toISOString() },
  ).catch(() => null);
  return Boolean(marked);
}

/**
 * Fire now: null when the occurrence `run` may start now, else why not. The same gate as the reconciler's
 * (`reminderSeriesGate`, manual mode), with the agent's current reminder settings. It never changes the series: a
 * decision the gate would apply (end, pause, skip) is applied by the reconciler when the occurrence comes due.
 */
export async function reminderManualStartRefusal(
  db: DatabaseProvider,
  run: IAgentRun,
  now = new Date(),
): Promise<{ kind: 'not_scheduled' } | { kind: 'busy'; message: string } | null> {
  if (!reminderSeriesStampOf(run)) return null;
  const settings = await reminderSettingsForRun(db, run).catch(() => null);
  const gate = await reminderSeriesGate(db, run, settings, now, 'manual');
  if (gate === 'go') return null;
  // Not the current occurrence of an active series, a change half-way, or its time missed.
  if (gate === 'wait' || gate.action === 'drop') return { kind: 'not_scheduled' };
  switch (gate.reason) {
    case 'disabled':
      return { kind: 'busy', message: 'Repeating reminders are turned off for this agent. This series ends at its next occurrence.' };
    case 'failures':
      return { kind: 'busy', message: `The last ${SERIES_FAILURES_BEFORE_PAUSE} occurrences of this repeating reminder failed. It pauses at its next occurrence; resume it to start again.` };
    case 'monthly_limit':
      return { kind: 'busy', message: `This repeating reminder already ran ${settings?.recurring.maxPerMonth ?? 0} time(s) in the last 30 days, its limit.` };
    case 'min_interval':
      return { kind: 'busy', message: `The last occurrence of this repeating reminder started less than its minimum interval ago. It can start again from ${(gate.notBefore ?? now).toISOString()}.` };
    default:
      return { kind: 'busy', message: 'This repeating reminder cannot start now.' };
  }
}

/** Skips the current occurrence `run` for `reason` (the person, the monthly cap, the minimum interval, a busy session). */
async function skipOccurrence(
  db: DatabaseProvider,
  run: IAgentRun,
  reason: SkipReason,
  actor: ReminderActor | { via: 'system' },
  options: { licenseType?: string },
  notBefore: Date | null = null,
): Promise<Handover | null> {
  const claimed = await claimNextFrom(db, run, reason, notBefore);
  if (!claimed) return null;
  const result = await completeHandover(db, claimed, options);
  if ((result.kind === 'linked' && result.from === 'skipped') || (result.kind === 'over' && result.reason === 'finished')) {
    auditReminderSeries(scopeOfRow(claimed), actor, 'agent.reminder.series.skipped', subjectOf(claimed, run), { reason });
  }
  return result;
}

/** Pauses or ends the series at its current occurrence `run`, by the reconciler. */
async function haltAt(
  db: DatabaseProvider,
  run: IAgentRun,
  state: 'paused' | 'ended',
  reason: ReminderSeriesStateReason,
): Promise<void> {
  const stamp = reminderSeriesStampOf(run);
  if (!stamp) return;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const row = await db.getAgentReminderSeries(stamp.id, run.tenantId, run.projectId);
    if (!row || row.state !== 'active' || dataOf(row).runId !== String(run._id)) return;
    const halted = await halt(db, row, state, reason);
    if (!halted) continue;
    auditReminderSeries(scopeOfRow(row), { via: 'system' }, state === 'paused' ? 'agent.reminder.series.paused' : 'agent.reminder.series.cancelled', subjectOf(row, run), { reason });
    return;
  }
}

/** Applies a gate that is not `go` or `wait` to the due occurrence. Never throws. */
export async function applyReminderSeriesGate(
  db: DatabaseProvider,
  run: IAgentRun,
  gate: Exclude<ReminderSeriesGate, 'go' | 'wait'>,
  options: { licenseType?: string } = {},
): Promise<void> {
  try {
    if (gate.action === 'drop') {
      const row = await db.getAgentReminderSeries(reminderSeriesStampOf(run)?.id ?? '', run.tenantId, run.projectId);
      if (await cancelBehindRow(db, row, run, 'orphaned', null, { callback: false })) {
        logger.info('Run of a reminder series that is not its current occurrence canceled', { runId: String(run._id) });
      }
      return;
    }
    if (gate.action === 'skip') {
      const reason: SkipReason = gate.reason === 'busy' || gate.reason === 'min_interval' || gate.reason === 'missed' ? gate.reason : 'monthly_limit';
      await skipOccurrence(db, run, reason, { via: 'system' }, options, gate.notBefore ?? null);
      return;
    }
    await haltAt(db, run, gate.action === 'pause' ? 'paused' : 'ended', gate.reason);
  } catch (error) {
    logger.warn('Could not apply the reminder series gate', { runId: String(run._id), error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * A due occurrence is dropped before it starts: a busy session skips it (the series goes on), a session that is gone
 * ends the series. False when `run` is not an occurrence of a series (the caller drops it as a one-time reminder).
 */
export async function dropReminderOccurrence(
  db: DatabaseProvider,
  run: IAgentRun,
  reason: 'busy' | 'session_gone',
  options: { licenseType?: string } = {},
): Promise<boolean> {
  const stamp = reminderSeriesStampOf(run);
  if (!stamp) return false;
  try {
    const row = await db.getAgentReminderSeries(stamp.id, run.tenantId, run.projectId);
    const data = row ? dataOf(row) : null;
    if (row?.state !== 'active' || data?.runId !== String(run._id)) {
      // Not the current occurrence: it never runs (unless a hand-over in progress is about to make it the current one).
      if (!(row?.state === 'active' && data?.pending && data.pending.seq === stamp.seq)) {
        await applyReminderSeriesGate(db, run, { action: 'drop' }, options);
      }
      return true;
    }
    if (reason === 'busy') await skipOccurrence(db, run, 'busy', { via: 'system' }, options);
    else await haltAt(db, run, 'ended', 'session_gone');
  } catch (error) {
    logger.warn('Could not drop a reminder series occurrence', { runId: String(run._id), error: error instanceof Error ? error.message : String(error) });
  }
  return true;
}

/**
 * Whether a promoted occurrence may be published: `publish` (let through: its publication is committed on the row);
 * `canceled` (its series is not running it: canceled here, never published); `hold` (the series could not be read, a
 * change of it is half-way, or the cancel did not go through: it stays queued, unpublished, and the requeue sweep asks
 * again before it publishes it).
 */
export type ReminderOccurrenceCheck = 'publish' | 'hold' | 'canceled';

/** Tries of the publication commit when another write moved the row on between its read and its compare-and-set. */
const COMMIT_ATTEMPTS = 3;

/**
 * Before an occurrence is published (the reconciler right after its promotion, fire now, and the requeue sweep for
 * every queued occurrence that has not started, the recovery of a promotion whose process was lost). The publication
 * of an occurrence that is `waiting` is committed on the row (`data.published`) by a compare-and-set on the version
 * read here, after the promotion, and only with an admission (`admit`) made on that same version with the agent's
 * current settings: the series is active, names it and has no change half-way, repeating reminders are on for the
 * agent, the failure streak and the monthly cap allow it, and it is not too close to the last one's start. Not
 * admitted, it is never published: canceled (its run slot freed) and the decision applied to the series (ended,
 * paused, skipped). A stop, pause or hand-over claim that wrote the row after that read makes the commit fail; the row
 * is read again and decided on again. One whose publication was committed already (a crash before its job was queued)
 * or that was published is let through again, with no new admission. Fails closed. Never throws.
 */
export async function confirmPromotedReminderOccurrence(
  db: DatabaseProvider,
  promoted: IAgentRun,
  options: { licenseType?: string } = {},
): Promise<ReminderOccurrenceCheck> {
  const stamp = reminderSeriesStampOf(promoted);
  if (!stamp) return 'publish';
  const id = String(promoted._id);
  // Published already (its job was queued): only its job again.
  if (occurrencePhase(promoted) === 'published') return 'publish';
  for (let attempt = 0; attempt < COMMIT_ATTEMPTS; attempt += 1) {
    let row: IAgentReminderSeries | null;
    let run: IAgentRun | null;
    try {
      row = await db.getAgentReminderSeries(stamp.id, promoted.tenantId, promoted.projectId);
      run = await db.getAgentRunById(id, promoted.tenantId, promoted.projectId);
    } catch (error) {
      // Unknown: not published now (a stop may have come); asked again before the next publication.
      logger.warn('Could not read the series of a promoted reminder; held', { runId: id, error: error instanceof Error ? error.message : String(error) });
      return 'hold';
    }
    if (!run) return 'canceled';
    const data = row ? dataOf(row) : null;
    const phase = occurrencePhase(run);
    if (phase === 'over') return 'canceled';
    if (phase === 'published') return 'publish';
    if (row && data && row.state === 'active' && data.runId === id) {
      // A hand-over (a skip, say) holds the row: it decides about this one. Asked again before a publication.
      if (data.pending) return 'hold';
      let decision: AdmissionDecision;
      try {
        // The admission controls, again, on this read of the row and with the agent's current reminder settings: the
        // switch, the failure streak, the monthly cap and the minimum interval (read now that this one holds the
        // session's run slot, so the start of the one before can no longer move). A promotion whose process was lost
        // before this check is admitted here, by the requeue sweep, on what holds now, not on what held at it.
        decision = await admit(db, row, run, await reminderSettingsForRun(db, run), new Date(), false);
      } catch (error) {
        logger.warn('Could not check a promoted reminder occurrence; held', { runId: id, error: error instanceof Error ? error.message : String(error) });
        return 'hold';
      }
      if ('admitted' in decision) {
        if (await commitPublication(db, decision.admitted)) return 'publish';
        // Another write came first (a stop, a pause, a claim, a fold): read again and decide on what the row is now.
        continue;
      }
      if ('wait' in decision && decision.wait !== 'missed') return 'hold';
      // Not admitted: ended (repeating reminders turned off), paused (failures in a row) or skipped (the monthly cap,
      // too close to the last one's start, or missed: promoted, then every process was down past the longest wait). The
      // series row is written first, by the halt or the hand-over claim, a compare-and-set on the version it read: the
      // fence the commit shares. A skip is not claimed over a committed publication, and the cancel re-checks it on the
      // version written; only then is this one canceled (never published, its session's run slot freed) and its
      // callback sent. Read again: it is over now, or let through by a commit that came first, or the write lost.
      await applyReminderSeriesGate(db, run, 'wait' in decision ? { action: 'skip', reason: 'missed' } : decision, options);
      continue;
    }
    if (row && data?.pending && data.pending.seq === stamp.seq) {
      // Made by a hand-over that has not linked it yet: decided once it has.
      return 'hold';
    }
    // Its series is not running it (stopped, paused or over, or it is not the current occurrence): never published.
    const mark: OccurrenceMark = row && data?.runId === id ? (row.state === 'paused' ? 'paused' : row.state === 'canceled' ? 'stopped' : 'ended') : 'orphaned';
    try {
      // Behind the row as read (its write first): a commit that landed before it is kept, one after it fails.
      const canceled = await cancelBehindRow(db, row, run, mark, row ? data?.reason ?? null : null, { callback: mark !== 'orphaned' });
      if (!canceled) continue;
      logger.info('Promoted reminder occurrence canceled: its series is not running it', { runId: id, seriesId: stamp.id, mark });
      return 'canceled';
    } catch (error) {
      logger.warn('Could not cancel a promoted reminder occurrence; held', { runId: id, error: error instanceof Error ? error.message : String(error) });
      return 'hold';
    }
  }
  return 'hold';
}

/** An occurrence started (promoted by the reconciler or fired now): the series hands over to the next one. Never throws. */
export async function afterReminderOccurrenceStarted(
  db: DatabaseProvider,
  promoted: IAgentRun,
  options: { licenseType?: string; actor?: ReminderActor } = {},
): Promise<void> {
  const stamp = reminderSeriesStampOf(promoted);
  if (!stamp) return;
  try {
    const claimed = await claimNextFrom(db, promoted, null);
    if (!claimed) return;
    auditReminderSeries(scopeOfRow(claimed), options.actor ?? { via: 'system' }, 'agent.reminder.series.fired', subjectOf(claimed, promoted));
    await completeHandover(db, claimed, options);
  } catch (error) {
    logger.warn('Could not hand a reminder series over after a start', { runId: String(promoted._id), error: error instanceof Error ? error.message : String(error) });
  }
}

/** An occurrence expired waiting for a busy session: it counts as skipped and the series goes on. Never throws. */
export async function afterReminderOccurrenceExpired(
  db: DatabaseProvider,
  expired: IAgentRun,
  options: { licenseType?: string } = {},
): Promise<void> {
  if (!reminderSeriesStampOf(expired)) return;
  try {
    const claimed = await claimNextFrom(db, expired, null);
    if (claimed) await completeHandover(db, claimed, options);
  } catch (error) {
    logger.warn('Could not hand a reminder series over after an expiry', { runId: String(expired._id), error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * A person (or the agent) cancels an occurrence by its reminder id. The current occurrence stops its series (the series
 * first, then the run); any other run of the series is only canceled.
 */
export async function cancelReminderSeriesOccurrence(
  db: DatabaseProvider,
  scope: ReminderScope,
  run: IAgentRun,
  actor: ReminderActor,
): Promise<CancelReminderOutcome> {
  const stamp = reminderSeriesStampOf(run);
  const id = String(run._id);
  for (let attempt = 0; stamp && attempt < 3; attempt += 1) {
    const row = await db.getAgentReminderSeries(stamp.id, run.tenantId, run.projectId);
    const data = row ? dataOf(row) : null;
    const current = row && data && (row.state === 'active' || row.state === 'paused')
      && (data.runId === id || data.pending?.seq === stamp.seq);
    if (!current) break;
    const stopped = await halt(db, row, 'canceled', 'person');
    if (!stopped) continue;
    auditReminderSeries(scope, actor, 'agent.reminder.series.cancelled', subjectOf(row, run), { reason: 'person' });
    break;
  }
  // Not the current one, or its series stopped above: canceled behind the row, unless it was let through.
  const row = stamp ? await db.getAgentReminderSeries(stamp.id, run.tenantId, run.projectId).catch(() => undefined) : null;
  const fresh = row === undefined ? null : await db.getAgentRunById(id, run.tenantId, run.projectId);
  if (fresh) {
    await cancelBehindRow(db, row ?? null, fresh, row?.state === 'canceled' ? 'stopped' : 'orphaned', row?.state === 'canceled' ? 'person' : null, { callback: Boolean(row) });
  }
  const after = await db.getAgentRunById(id, run.tenantId, run.projectId);
  if (!after) return { kind: 'not_found' };
  return after.status === 'canceled' ? { kind: 'canceled', run: after } : { kind: 'not_scheduled', run: after };
}

/**
 * A session is being deleted: its series that are active or paused end (`session_gone`), their places under the cap
 * freed and their waiting occurrences canceled, so none holds a place the person can no longer see. Never throws.
 */
export async function endReminderSeriesOfSession(
  db: DatabaseProvider,
  session: { _id?: unknown; tenantId: string; projectId?: string | null },
): Promise<number> {
  if (!session._id || !session.projectId) return 0;
  let ended = 0;
  try {
    const rows = await db.listAgentReminderSeries({
      tenantId: session.tenantId,
      projectId: session.projectId,
      conversationId: String(session._id),
      states: ['active', 'paused'],
      limit: 1000,
    });
    for (const first of rows) {
      let row: IAgentReminderSeries | null = first;
      for (let attempt = 0; row && (row.state === 'active' || row.state === 'paused') && attempt < 3; attempt += 1) {
        const halted = await halt(db, row, 'ended', 'session_gone');
        if (halted) {
          ended += 1;
          auditReminderSeries(scopeOfRow(row), { via: 'system' }, 'agent.reminder.series.cancelled', subjectOf(row), { reason: 'session_gone' });
          break;
        }
        row = await db.getAgentReminderSeries(row._id, row.tenantId, row.projectId);
      }
    }
  } catch (error) {
    logger.warn('Could not end the repeating reminders of a deleted session', {
      conversationId: String(session._id),
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return ended;
}

// ── Crash recovery ─────────────────────────────────────────────────────────

const lastPrune = new Map<string, number>();

/** Recovers one series whose check time passed. True when it changed. */
async function recover(db: DatabaseProvider, row: IAgentReminderSeries, options: { licenseType?: string; now: Date }): Promise<boolean> {
  const { now } = options;
  const data = dataOf(row);
  const pending = data.pending;
  if (pending?.kind === 'create') {
    // The turn that set it never finished: it is not started late.
    return (await giveUp(db, row, pending, 'schedule_failed', 'The reminder was not set.', now)).kind === 'over';
  }
  if (pending) {
    // Taken over: the claim is this sweep's now (the same `seq`, so the same run if the first holder made it).
    const taken = await cas(db, row, { pendingAt: now, data: { ...data, pending: { ...pending, at: now.toISOString() } } });
    if (!taken) return false;
    if (pending.attempts >= SERIES_HANDOVER_ATTEMPTS) {
      await giveUp(db, taken, pending, 'schedule_failed', 'The next occurrence could not be made.', now);
      return true;
    }
    const result = await completeHandover(db, taken, options);
    logger.info('Reminder series hand-over taken over', { seriesId: row._id, kind: pending.kind, result: result.kind });
    return true;
  }
  if (!data.runId) {
    // Active with no occurrence and nothing in progress: nothing can move it on.
    return Boolean(await cas(db, row, overPatch(row, 'ended', 'schedule_failed', now)));
  }
  const current = await db.getAgentRunById(data.runId, row.tenantId, row.projectId);
  if (current && occurrencePhase(current) === 'waiting') {
    // Not let through: still scheduled (a busy session), or promoted by a process that stopped before it committed its
    // publication. That one is the requeue sweep's: it checks it, publishes it, then hands over from it. Looked at
    // again later.
    await cas(db, row, { pendingAt: now });
    return false;
  }
  // It was let through, expired or was canceled, and nobody handed over (a process stopped in between).
  const claimed = await claimNext(db, row, data.runId, null, now);
  if (!claimed) return false;
  const result = await completeHandover(db, claimed, options);
  logger.info('Reminder series handed over by the sweep', { seriesId: row._id, result: result.kind });
  return true;
}

/**
 * The reconciler's pass over a tenant's series: takes over hand-overs claimed more than SERIES_CLAIM_STALE_MS ago and
 * hands over from current occurrences nobody handed over from (`recover`), then removes rows past retention. Never throws.
 */
export async function sweepReminderSeries(
  db: DatabaseProvider,
  tenantId: string,
  options: { licenseType?: string; now?: Date; recover?: boolean } = {},
): Promise<{ recovered: number; pruned: number }> {
  const now = options.now ?? new Date();
  let recovered = 0;
  let pruned = 0;
  try {
    if (options.recover !== false) {
      const stale = await db.listAgentReminderSeries({
        tenantId,
        states: ['active'],
        pendingBefore: new Date(now.getTime() - SERIES_CLAIM_STALE_MS),
        limit: SWEEP_BATCH,
      });
      for (const row of stale) {
        try {
          if (await recover(db, row, { ...(options.licenseType ? { licenseType: options.licenseType } : {}), now })) recovered += 1;
        } catch (error) {
          logger.warn('Could not recover a reminder series', { seriesId: row._id, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    if (now.getTime() - (lastPrune.get(tenantId) ?? 0) >= PRUNE_EVERY_MS) {
      lastPrune.set(tenantId, now.getTime());
      pruned = await db.deleteExpiredAgentReminderSeries(tenantId, now, 500);
    }
  } catch (error) {
    logger.warn('Reminder series sweep failed', { tenantId, error: error instanceof Error ? error.message : String(error) });
  }
  return { recovered, pruned };
}

// ── The person's own series (portal) ──────────────────────────────────────

export interface ReminderSeriesFilter {
  /** Only this person's series. */
  userId?: string;
  agentKey?: string;
  /** Only the series of these agents (a portal's). */
  agentKeys?: ReadonlySet<string>;
  conversationId?: string;
  limit?: number;
}

/** Series (a series whose first occurrence was never made is not one): active ones first, soonest first. */
export async function listReminderSeries(scope: ReminderScope, filter: ReminderSeriesFilter = {}): Promise<IAgentReminderSeries[]> {
  const rows = await runWithTenantDb(scope.tenantDbName, (db) => db.listAgentReminderSeries({
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    ...(filter.userId ? { userId: filter.userId } : {}),
    ...(filter.agentKey ? { agentKey: filter.agentKey } : {}),
    ...(filter.conversationId ? { conversationId: filter.conversationId } : {}),
    limit: 1000,
  }));
  const order: Record<IAgentReminderSeries['state'], number> = { active: 0, paused: 1, ended: 2, canceled: 3 };
  const rank = (row: IAgentReminderSeries) => order[row.state] ?? 4;
  return rows
    .filter((row) => dataOf(row).runId && (!filter.agentKeys || filter.agentKeys.has(row.agentKey)))
    .sort((a, b) => rank(a) - rank(b) || Date.parse(dataOf(a).fireAt) - Date.parse(dataOf(b).fireAt))
    .slice(0, Math.min(Math.max(filter.limit ?? 100, 1), 1000));
}

/** Who may act on a series: its owner, within an agent or a set of agents. */
export interface ReminderSeriesWithin {
  userId?: string;
  agentKey?: string;
  agentKeys?: ReadonlySet<string>;
}

function isWithin(row: IAgentReminderSeries, within: ReminderSeriesWithin): boolean {
  if (within.userId && row.userId !== within.userId) return false;
  if (within.agentKey && row.agentKey !== within.agentKey) return false;
  if (within.agentKeys && !within.agentKeys.has(row.agentKey)) return false;
  return Boolean(dataOf(row).runId);
}

/** A series, or null (none, or not within). */
export async function findReminderSeries(scope: ReminderScope, seriesId: string, within: ReminderSeriesWithin = {}): Promise<IAgentReminderSeries | null> {
  if (!/^rsr_[a-f0-9]{8,64}$/.test(seriesId)) return null;
  const row = await runWithTenantDb(scope.tenantDbName, (db) => db.getAgentReminderSeries(seriesId, scope.tenantId, scope.projectId));
  return row && isWithin(row, within) ? row : null;
}

export type ReminderSeriesActionOutcome =
  | { kind: 'not_found' }
  /** The series cannot do that now; `message` says why in words a person can read. */
  | { kind: 'conflict'; code: 'series_firing' | 'series_not_active' | 'series_not_paused' | 'series_refused'; message: string }
  | { kind: 'ok'; series: IAgentReminderSeries };

const NOT_ACTIVE = 'This repeating reminder is not running any more.';
const NOT_PAUSED = 'This repeating reminder is not paused.';

/** Waits before reading the series again after a concurrent change got there first: about 0.6 s in all. */
const RETRY_DELAYS_MS = [0, 40, 80, 160, 320];
const RETRY = Symbol('retry');
type Step = ReminderSeriesActionOutcome | typeof RETRY;

/** Runs `step` on the series, reading it again (a few times) when a concurrent change got there first. */
async function onSeries(
  scope: ReminderScope,
  seriesId: string,
  within: ReminderSeriesWithin | undefined,
  step: (db: DatabaseProvider, row: IAgentReminderSeries) => Promise<Step>,
): Promise<ReminderSeriesActionOutcome> {
  if (!/^rsr_[a-f0-9]{8,64}$/.test(seriesId)) return { kind: 'not_found' };
  for (const delay of RETRY_DELAYS_MS) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const outcome = await runWithTenantDb(scope.tenantDbName, async (db): Promise<Step> => {
      const row = await db.getAgentReminderSeries(seriesId, scope.tenantId, scope.projectId);
      if (!row || !isWithin(row, within ?? {})) return { kind: 'not_found' };
      return step(db, row);
    });
    if (outcome !== RETRY) return outcome;
  }
  return { kind: 'conflict', code: 'series_firing', message: FIRING };
}

/** Pauses a series: its place under the cap is freed and its waiting occurrence canceled (a running one finishes). */
export async function pauseReminderSeries(
  scope: ReminderScope,
  seriesId: string,
  options: { within?: ReminderSeriesWithin; actor: ReminderActor },
): Promise<ReminderSeriesActionOutcome> {
  return onSeries(scope, seriesId, options.within, async (db, row) => {
    if (row.state === 'paused') return { kind: 'ok', series: row };
    if (row.state !== 'active') return { kind: 'conflict', code: 'series_not_active', message: NOT_ACTIVE };
    const paused = await halt(db, row, 'paused', 'person');
    if (!paused) return RETRY;
    auditReminderSeries(scope, options.actor, 'agent.reminder.series.paused', subjectOf(row), { reason: 'person' });
    return { kind: 'ok', series: paused };
  });
}

/**
 * Resumes a paused series at its next slot from now: one compare-and-set takes it back to active, with a place under
 * the per-person cap and the hand-over claimed; then its occurrence is made. A resume that loses to a stop reports so.
 */
export async function resumeReminderSeries(
  scope: ReminderScope,
  seriesId: string,
  options: { within?: ReminderSeriesWithin; actor: ReminderActor; licenseType?: string },
): Promise<ReminderSeriesActionOutcome> {
  return onSeries(scope, seriesId, options.within, async (db, row) => {
    // Resumed by another call: ok only once its occurrence is linked; while that hand-over is still going, asked again
    // (a few times, then `series_firing`), never acknowledged early.
    if (row.state === 'active') return dataOf(row).pending || !dataOf(row).runId ? RETRY : { kind: 'ok', series: row };
    if (row.state !== 'paused') return { kind: 'conflict', code: 'series_not_paused', message: NOT_PAUSED };
    const known = await settingsOf(db, row);
    if (!known?.settings.recurring.available) {
      return { kind: 'conflict', code: 'series_refused', message: 'Repeating reminders are turned off for this agent.' };
    }
    const max = known.settings.recurring.maxActiveSeriesPerUser;
    const full = (taken: number): Step => ({
      kind: 'conflict',
      code: 'series_refused',
      message: `You already have ${taken} repeating reminder(s) running with this assistant (the limit is ${max}). Stop one first.`,
    });
    const taken = await placesTaken(db, row);
    if (taken >= max) return full(taken);
    const quotaRefusal = await seriesQuotaRefusal(db, row.tenantId, await seriesQuotaLimit(scope, row, options.licenseType));
    if (quotaRefusal) return { kind: 'conflict', code: 'series_refused', message: quotaRefusal };
    const now = new Date();
    const data = dataOf(row);
    const seq = data.lastSeq + 1;
    let claimed: IAgentReminderSeries | null = null;
    for (let slot = 1; slot <= max && !claimed; slot += 1) {
      const changed = await db.updateAgentReminderSeriesIf(row._id, row.tenantId, row.projectId, row.version, {
        state: 'active',
        capSlot: slot,
        pendingAt: now,
        expiresAt: null,
        data: {
          ...data,
          lastSeq: seq,
          pending: { kind: 'resume', seq, at: now.toISOString(), attempts: 0, resumedFrom: data.reason ?? 'person' },
          reason: null,
          // A fresh failure count (the monthly count goes on).
          lastFired: null,
          failures: 0,
        },
      });
      if (changed === AGENT_REMINDER_SERIES_SLOT_TAKEN) continue;
      if (!changed) return RETRY;
      claimed = changed;
    }
    if (!claimed) return full(max);
    const result = await completeHandover(db, claimed, { ...(options.licenseType ? { licenseType: options.licenseType } : {}), now });
    if (result.kind === 'linked') {
      auditReminderSeries(scope, options.actor, 'agent.reminder.series.resumed', subjectOf(result.row, result.run));
      return { kind: 'ok', series: result.row };
    }
    if (result.kind === 'over') return { kind: 'conflict', code: 'series_refused', message: result.message };
    // Lost to a stop or a pause, or left to the sweep: not resumed by this call.
    return { kind: 'conflict', code: 'series_firing', message: FIRING };
  });
}

/**
 * Skips the waiting occurrence: the series goes on at the slot after it. Skips the occurrence that was waiting when
 * the call came: a second skip sent at the same time (a double click) does not skip the next one too.
 */
export async function skipReminderOccurrence(
  scope: ReminderScope,
  seriesId: string,
  options: { within?: ReminderSeriesWithin; actor: ReminderActor; licenseType?: string },
): Promise<ReminderSeriesActionOutcome> {
  let target: string | null | undefined;
  return onSeries(scope, seriesId, options.within, async (db, row) => {
    const data = dataOf(row);
    if (target === undefined) {
      target = data.runId;
    } else {
      // Read again: the occurrence this call came for was skipped (by it, or by a concurrent skip): done.
      const was = target ? await db.getAgentRunById(target, row.tenantId, row.projectId) : null;
      if (was?.metadata?.[STATE] === 'skipped') return { kind: 'ok', series: row };
      // The series moved on while this call waited: that occurrence fired.
      if (data.runId !== target) return { kind: 'conflict', code: 'series_firing', message: FIRING };
    }
    if (row.state !== 'active') return { kind: 'conflict', code: 'series_not_active', message: NOT_ACTIVE };
    if (data.pending) return RETRY;
    const current = data.runId ? await db.getAgentRunById(data.runId, row.tenantId, row.projectId) : null;
    if (!current) return { kind: 'conflict', code: 'series_not_active', message: NOT_ACTIVE };
    // Let through (published or running): nothing is waiting to skip.
    if (occurrencePhase(current) !== 'waiting') {
      return ACTIVE.has(current.status)
        ? { kind: 'conflict', code: 'series_firing', message: FIRING }
        : { kind: 'conflict', code: 'series_not_active', message: NOT_ACTIVE };
    }
    const result = await skipOccurrence(db, current, 'person', options.actor, options);
    if (!result || result.kind === 'lost' || result.kind === 'released') return RETRY;
    if (result.kind === 'kept') return { kind: 'conflict', code: 'series_firing', message: FIRING };
    if (result.kind === 'linked' && result.from !== 'skipped') return { kind: 'conflict', code: 'series_firing', message: FIRING };
    return { kind: 'ok', series: result.row };
  });
}

/** Stops a series for good (an active or a paused one). A running occurrence finishes; none follows it. */
export async function cancelReminderSeries(
  scope: ReminderScope,
  seriesId: string,
  options: { within?: ReminderSeriesWithin; actor: ReminderActor },
): Promise<ReminderSeriesActionOutcome> {
  return onSeries(scope, seriesId, options.within, async (db, row) => {
    // Over already: its last occurrence was published before the series ended, so it goes out like a running one.
    if (row.state === 'ended' || row.state === 'canceled') return { kind: 'ok', series: row };
    const stopped = await halt(db, row, 'canceled', 'person');
    if (!stopped) return RETRY;
    auditReminderSeries(scope, options.actor, 'agent.reminder.series.cancelled', subjectOf(row), { reason: 'person' });
    return { kind: 'ok', series: stopped };
  });
}
