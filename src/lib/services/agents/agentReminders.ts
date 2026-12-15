/**
 * Agent reminders: a note an agent leaves itself to pick a session up again
 * later (`reminder_set`, agentReminderTools.ts).
 *
 * A reminder is not a store of its own. It is a scheduled AgentRun on the same
 * conversation (`channel: 'reminder'`, `notBefore` = when it fires,
 * `userMessage` = the note): the reconciler starts it when it comes due, waits
 * while another run holds the session and expires it after the deferred-wait
 * ceiling, and cancel, retention, callbacks and the owner / token checks are
 * the ones every run has. The reminder id is the run id (`run_<id>`).
 */

import { criticalFireAndForget } from '@/lib/core/asyncTask';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import type { DatabaseProvider, IAgentConfig, IAgentReminderSeries, IAgentRun } from '@/lib/database';
import { AgentRunConflictError } from '@/lib/database';
import { resolveEffectiveLimits } from '@/lib/quota/quotaGuard';
import { recordAuditLog } from '@/lib/services/audit/auditService';
import type { RequestVia } from '@/lib/core/requestContext';
import { agentDefaultCallback } from './agentCallbackConfig';
import { AgentQuotaExceededError } from './agentErrors';
import { decodeRecurrence, describeRecurrence } from './agentReminderRecurrence';
import type { ResolvedRemindersConfig, ReminderPlatformLimits } from './agentRemindersConfig';
import {
  cancelAgentRun,
  dispatchDeferredRuns,
  normalizeAgentRunId,
  publicAgentRunId,
  publishAgentRunJob,
  resolveAgentRunLimits,
  runWithTenantDb,
  startAgentRun,
} from './agentRunService';

const logger = createLogger('agent-reminders');

export const REMINDER_CHANNEL = 'reminder' as const;

/** Run statuses a reminder can be in, in the order they happen. */
const ALL_STATUSES: IAgentRun['status'][] = ['scheduled', 'queued', 'running', 'requires_action', 'succeeded', 'failed', 'canceled'];

/** Run metadata keys of a reminder (strings, like every run's metadata). */
export const REMINDER_META = {
  reason: 'reminder_reason',
  setByRun: 'reminder_set_by_run',
  chain: 'reminder_chain',
  // A repeating reminder (agentReminderSeries.ts): every occurrence is one reminder run carrying these.
  /** `1` on every occurrence of a series (the list filter). */
  recurring: 'reminder_recurring',
  /** The series id (`rsr_…`). */
  series: 'reminder_series',
  /** The schedule (agentReminderRecurrence.ts `encodeRecurrence`). */
  repeat: 'reminder_repeat',
  /** 1-based number of this occurrence. */
  occurrence: 'reminder_occurrence',
  /** The cron slot this occurrence stands for (ISO; it fires later when the slot is in quiet hours). */
  slot: 'reminder_slot',
  /**
   * The series' hand-over this occurrence was made in (agentReminderSeries.ts): its run idempotency key is
   * `rsr:<series>:<seq>`, so one hand-over makes one occurrence whoever completes it.
   */
  seq: 'reminder_series_seq',
  /** What happened to the series at this occurrence: skipped, paused, stopped, ended, orphaned. */
  seriesState: 'reminder_series_state',
  /** Why: person, failures, disabled, monthly_limit, busy, session_gone, finished, schedule_failed. */
  seriesStateReason: 'reminder_series_state_reason',
  /**
   * When the occurrence was let through (its publication committed, agentReminderSeries.ts): set on the queued run by a
   * compare-and-set that a cancel cannot follow, as every cancel of an occurrence requires it absent.
   */
  published: 'reminder_published',
} as const;

/** The series an occurrence belongs to, as stored on it. */
export interface ReminderSeriesStamp {
  id: string;
  /** `encodeRecurrence` output. */
  repeat: string;
  occurrence: number;
  slot: Date;
  /** The hand-over it was made in (absent on a stamp not written yet). */
  seq?: number;
}

/** The series stamp of a reminder run, or null for a one-time reminder. */
export function reminderSeriesStampOf(run: Pick<IAgentRun, 'metadata'> | null | undefined): ReminderSeriesStamp | null {
  const meta = run?.metadata;
  const id = meta?.[REMINDER_META.series];
  const repeat = meta?.[REMINDER_META.repeat];
  if (!id || !repeat) return null;
  const occurrence = Number(meta?.[REMINDER_META.occurrence]);
  const slot = Date.parse(String(meta?.[REMINDER_META.slot] ?? ''));
  const seq = Number(meta?.[REMINDER_META.seq]);
  return {
    id,
    repeat,
    occurrence: Number.isInteger(occurrence) && occurrence >= 1 ? occurrence : 1,
    slot: new Date(Number.isFinite(slot) ? slot : 0),
    ...(Number.isInteger(seq) && seq >= 1 ? { seq } : {}),
  };
}

/** The metadata keys that make a run an occurrence of a series. */
export function seriesMetadata(stamp: ReminderSeriesStamp): Record<string, string> {
  return {
    [REMINDER_META.recurring]: '1',
    [REMINDER_META.series]: stamp.id,
    [REMINDER_META.repeat]: stamp.repeat,
    [REMINDER_META.occurrence]: String(stamp.occurrence),
    [REMINDER_META.slot]: stamp.slot.toISOString(),
    ...(stamp.seq !== undefined ? { [REMINDER_META.seq]: String(stamp.seq) } : {}),
  };
}

/** The run idempotency key of a series' hand-over `seq`: one occurrence per hand-over, whoever completes it. */
export function reminderSeriesRunKey(seriesId: string, seq: number): string {
  return `rsr:${seriesId}:${seq}`;
}

export interface ReminderScope {
  tenantDbName: string;
  tenantId: string;
  projectId: string;
}

/** Who did something to a reminder, for the audit log. */
export interface ReminderActor {
  userId?: string;
  tokenId?: string;
  email?: string;
  /** Where the action came from: the agent itself, the dashboard or the client API. */
  via: 'agent' | 'dashboard' | 'api' | 'portal';
}

/** The platform ceilings from the environment (`AGENT_REMINDER_*`). */
export function reminderPlatformLimits(): ReminderPlatformLimits {
  return { ...getConfig().agent.reminders };
}

export function isReminderRun(run: Pick<IAgentRun, 'channel'> | null | undefined): run is IAgentRun {
  return run?.channel === REMINDER_CHANNEL;
}

/** How many reminders in a row led to this one (1 = set by an ordinary turn). */
export function reminderChain(run: Pick<IAgentRun, 'metadata'>): number {
  const value = Number(run.metadata?.[REMINDER_META.chain]);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 1;
}

/** When the reminder fires (or fired): its scheduled time, else when its run started. */
export function reminderFireAt(run: Pick<IAgentRun, 'notBefore' | 'startedAt' | 'createdAt'>): Date | null {
  const at = run.notBefore ?? run.startedAt ?? run.createdAt;
  return at ? new Date(at) : null;
}

const seconds = (value: Date | string | null | undefined) => (value ? Math.floor(new Date(value).getTime() / 1000) : null);

/** The series a reminder repeats in, as the APIs show it next to the reminder. */
export function serializeReminderSeriesRef(run: Pick<IAgentRun, 'metadata'>) {
  const stamp = reminderSeriesStampOf(run);
  if (!stamp) return null;
  const recurrence = decodeRecurrence(stamp.repeat);
  return {
    id: stamp.id,
    /** The schedule in plain words ("Every day at 09:00 (Europe/Istanbul time), until 2026-12-18."). */
    schedule: recurrence ? describeRecurrence(recurrence) : null,
    label: recurrence?.label ?? null,
    cron: recurrence?.cron ?? null,
    timezone: recurrence?.timezone ?? null,
    until: seconds(recurrence?.until),
    count: recurrence?.count ?? null,
    quiet_hours: recurrence?.quiet ?? null,
    occurrence: stamp.occurrence,
  };
}

/** A reminder as the dashboard, the client API and the portal return it. */
export function serializeReminder(run: IAgentRun) {
  const series = serializeReminderSeriesRef(run);
  return {
    ...(series ? { series } : {}),
    id: publicAgentRunId(run),
    object: 'agent.reminder' as const,
    agent: run.agentKey,
    session_id: run.conversationId,
    status: run.status,
    fire_at: seconds(reminderFireAt(run)),
    message: run.userMessage,
    reason: run.metadata?.[REMINDER_META.reason] ?? null,
    set_by_run: run.metadata?.[REMINDER_META.setByRun] ?? null,
    chain: reminderChain(run),
    created_at: seconds(run.createdAt),
    completed_at: seconds(run.completedAt),
    error: run.status === 'failed' || run.status === 'canceled'
      ? { type: run.errorReason ?? 'agent_error', message: run.errorMessage ?? null }
      : null,
  };
}

export type SerializedReminder = ReturnType<typeof serializeReminder>;

export interface ListRemindersFilter {
  agentKey?: string;
  conversationId?: string;
  /** Only the reminders still waiting to fire. */
  active?: boolean;
  /** Only the reminders of sessions this user started (see `sessionListScope`). */
  userId?: string;
  limit?: number;
}

/** Reminders, newest first. */
export async function listReminders(scope: ReminderScope, filter: ListRemindersFilter = {}): Promise<IAgentRun[]> {
  return runWithTenantDb(scope.tenantDbName, async (db) => withoutStrayOccurrences(db, await db.listAgentRuns({
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    channel: REMINDER_CHANNEL,
    ...(filter.agentKey ? { agentKey: filter.agentKey } : {}),
    ...(filter.conversationId ? { conversationId: filter.conversationId } : {}),
    ...(filter.active ? { status: ['scheduled'] as IAgentRun['status'][] } : {}),
    ...(filter.userId ? { userId: filter.userId } : {}),
    limit: Math.min(Math.max(filter.limit ?? 100, 1), 500),
  })));
}

/**
 * A waiting occurrence of a repeating reminder is one only while its series is active and names it as its current
 * occurrence (agentReminderSeries.ts). Any other (made by a hand-over that lost to a stop, say) never fires: the
 * reconciler cancels it when it is due, and until then no list shows it.
 */
export async function withoutStrayOccurrences(db: DatabaseProvider, runs: IAgentRun[]): Promise<IAgentRun[]> {
  const rows = new Map<string, Promise<IAgentReminderSeries | null>>();
  const kept: IAgentRun[] = [];
  for (const run of runs) {
    const stamp = run.status === 'scheduled' ? reminderSeriesStampOf(run) : null;
    if (!stamp) {
      kept.push(run);
      continue;
    }
    let row = rows.get(stamp.id);
    if (!row) {
      row = db.getAgentReminderSeries(stamp.id, run.tenantId, run.projectId).catch(() => null);
      rows.set(stamp.id, row);
    }
    const series = await row;
    if (series?.state === 'active' && series.data?.runId === String(run._id)) kept.push(run);
  }
  return kept;
}

/** Active reminders per session (and the next one), for the sessions list — of one agent, or of the whole project. */
export async function activeRemindersBySession(
  scope: ReminderScope,
  agentKey?: string,
): Promise<Map<string, { active: number; nextAt: Date }>> {
  const runs = await listReminders(scope, { agentKey, active: true, limit: 500 });
  const out = new Map<string, { active: number; nextAt: Date }>();
  for (const run of runs) {
    const at = reminderFireAt(run);
    if (!at) continue;
    const entry = out.get(run.conversationId);
    if (!entry) out.set(run.conversationId, { active: 1, nextAt: at });
    else {
      entry.active += 1;
      if (at < entry.nextAt) entry.nextAt = at;
    }
  }
  return out;
}

/** One reminder by id; null when there is none, or it belongs to another agent / session. */
export async function findReminder(
  scope: ReminderScope,
  id: string,
  within: { agentKey?: string; conversationId?: string } = {},
): Promise<IAgentRun | null> {
  const run = await runWithTenantDb(scope.tenantDbName, (db) => db.getAgentRunById(normalizeAgentRunId(id), scope.tenantId, scope.projectId));
  if (!isReminderRun(run)) return null;
  if (within.agentKey && run.agentKey !== within.agentKey) return null;
  if (within.conversationId && run.conversationId !== within.conversationId) return null;
  return run;
}

function audit(scope: ReminderScope, actor: ReminderActor, event: string, run: IAgentRun, extra: Record<string, unknown> = {}): void {
  criticalFireAndForget('agent-reminder-audit', () => runWithTenantDb(scope.tenantDbName, () => recordAuditLog(
    { tenantDbName: scope.tenantDbName, tenantId: scope.tenantId },
    {
      projectId: scope.projectId,
      action: 'write',
      actorType: actor.via === 'agent' ? 'system' : actor.tokenId ? 'api_token' : 'user',
      ...(actor.userId ? { actorUserId: actor.userId } : {}),
      ...(actor.email ? { actorEmail: actor.email } : {}),
      ...(actor.tokenId ? { apiTokenId: actor.tokenId } : {}),
      event,
      outcome: 'success',
      resourceType: 'agent_reminder',
      resourceId: publicAgentRunId(run),
      service: 'agents',
      metadata: { agentKey: run.agentKey, sessionId: run.conversationId, via: actor.via, ...extra },
    },
  )));
}

export type ReminderSeriesAuditEvent =
  | 'agent.reminder.series.created'
  | 'agent.reminder.series.fired'
  | 'agent.reminder.series.paused'
  | 'agent.reminder.series.resumed'
  | 'agent.reminder.series.skipped'
  | 'agent.reminder.series.cancelled';

/** What a series event is about when there is no occurrence run at hand (the series row). */
export interface ReminderSeriesAuditSubject {
  seriesId: string;
  agentKey: string;
  conversationId: string;
  userId: string | null;
  /** The occurrence it happened at (internal run id), if any. */
  runId: string | null;
  occurrence: number;
}

/** A series event, on the series (`agent_reminder_series`), with the occurrence it happened at. */
export function auditReminderSeries(
  scope: ReminderScope,
  actor: ReminderActor | { via: 'system' },
  event: ReminderSeriesAuditEvent,
  subject: IAgentRun | ReminderSeriesAuditSubject,
  extra: Record<string, unknown> = {},
): void {
  const stamp = 'seriesId' in subject ? null : reminderSeriesStampOf(subject);
  const about = 'seriesId' in subject
    ? subject
    : stamp
      ? { seriesId: stamp.id, agentKey: subject.agentKey, conversationId: subject.conversationId, userId: subject.userId ?? null, runId: String(subject._id), occurrence: stamp.occurrence }
      : null;
  if (!about) return;
  const person = actor.via === 'system' ? null : actor;
  criticalFireAndForget('agent-reminder-series-audit', () => runWithTenantDb(scope.tenantDbName, () => recordAuditLog(
    { tenantDbName: scope.tenantDbName, tenantId: scope.tenantId },
    {
      projectId: scope.projectId,
      action: 'write',
      actorType: !person || person.via === 'agent' ? 'system' : person.tokenId ? 'api_token' : 'user',
      ...(person?.userId ? { actorUserId: person.userId } : {}),
      ...(person?.email ? { actorEmail: person.email } : {}),
      ...(person?.tokenId ? { apiTokenId: person.tokenId } : {}),
      event,
      outcome: 'success',
      resourceType: 'agent_reminder_series',
      resourceId: about.seriesId,
      service: 'agents',
      metadata: {
        agentKey: about.agentKey,
        sessionId: about.conversationId,
        ownerUserId: about.userId,
        reminderId: about.runId ? publicAgentRunId({ _id: about.runId }) : null,
        occurrence: about.occurrence,
        via: actor.via,
        ...extra,
      },
    },
  )));
}

export type CancelReminderOutcome =
  | { kind: 'not_found' }
  | { kind: 'not_scheduled'; run: IAgentRun }
  | { kind: 'canceled'; run: IAgentRun };

/** Cancels a reminder that has not fired yet. One that is running or done is not touched. */
export async function cancelReminder(
  scope: ReminderScope,
  id: string,
  options: { agentKey?: string; conversationId?: string; actor: ReminderActor },
): Promise<CancelReminderOutcome> {
  const run = await findReminder(scope, id, options);
  if (!run) return { kind: 'not_found' };
  if (run.status !== 'scheduled') return { kind: 'not_scheduled', run };
  // The waiting occurrence of a repeating reminder: canceling it stops the series (the series first, then the run).
  if (reminderSeriesStampOf(run)) {
    const { cancelReminderSeriesOccurrence } = await import('./agentReminderSeries');
    const stopped = await runWithTenantDb(scope.tenantDbName, (db) => cancelReminderSeriesOccurrence(db, scope, run, options.actor));
    if (stopped.kind === 'canceled') audit(scope, options.actor, 'agent.reminder.canceled', stopped.run);
    return stopped;
  }
  const outcome = await cancelAgentRun({ ...scope, runId: String(run._id) });
  if (outcome.kind === 'not_found') return { kind: 'not_found' };
  if (outcome.kind === 'already_terminal' || outcome.run.status !== 'canceled') {
    return { kind: 'not_scheduled', run: outcome.run };
  }
  audit(scope, options.actor, 'agent.reminder.canceled', outcome.run);
  return { kind: 'canceled', run: outcome.run };
}

export type FireReminderOutcome =
  | { kind: 'not_found' }
  | { kind: 'not_scheduled'; run: IAgentRun }
  | { kind: 'busy'; message: string }
  | { kind: 'fired'; run: IAgentRun };

/** A session that is waiting on a person or its budget: a reminder turn would only be refused there. */
export function sessionBusyReason(conversation: { runtimeStatus?: string | null } | null | undefined): string | null {
  if (conversation?.runtimeStatus === 'requires_action') return 'The session is waiting for an approval or an answer.';
  if (conversation?.runtimeStatus === 'budget_paused') return 'The session is paused on its budget.';
  return null;
}

/** Starts a scheduled reminder now, through the same promotion the reconciler uses. */
export async function fireReminderNow(
  scope: ReminderScope,
  id: string,
  options: { agentKey?: string; conversationId?: string; actor: ReminderActor },
): Promise<FireReminderOutcome> {
  const run = await findReminder(scope, id, options);
  if (!run) return { kind: 'not_found' };
  if (run.status !== 'scheduled') return { kind: 'not_scheduled', run };
  return runWithTenantDb(scope.tenantDbName, async (db) => {
    const conversation = await db.findAgentConversationById(run.conversationId);
    if (!conversation || conversation.projectId !== scope.projectId) return { kind: 'not_found' } as const;
    const busy = sessionBusyReason(conversation);
    if (busy) return { kind: 'busy', message: busy } as const;
    const series = reminderSeriesStampOf(run) ? await import('./agentReminderSeries') : null;
    // An occurrence of a repeating reminder goes through the same gate as when it comes due (reminderSeriesGate): the
    // fence, the agent's switch, the failure streak, the monthly cap and the minimum interval. Refused here, before
    // anything changes (the check after the promotion would skip it within the interval).
    const refused = series ? await series.reminderManualStartRefusal(db, run) : null;
    if (refused?.kind === 'not_scheduled') return { kind: 'not_scheduled', run } as const;
    if (refused) return refused;
    let promoted: IAgentRun | null;
    try {
      // Its start time moves to now too: it is due now, and a series measures its minimum interval from it.
      promoted = await db.promoteScheduledAgentRun(String(run._id), scope.tenantId, { notBefore: new Date() });
    } catch (error) {
      if (error instanceof AgentRunConflictError) return { kind: 'busy', message: 'Another run is active in this session.' } as const;
      throw error;
    }
    if (!promoted) {
      const current = await db.getAgentRunById(String(run._id), scope.tenantId, scope.projectId);
      return { kind: 'not_scheduled', run: current ?? run } as const;
    }
    // Paused or stopped between that check and the start: it does not run. When its series cannot be read now it
    // stays queued and unpublished: the reconciler asks again before it publishes it.
    const check = series ? await series.confirmPromotedReminderOccurrence(db, promoted) : 'publish';
    if (check === 'hold') return { kind: 'busy', message: 'This reminder could not be started right now. It starts as soon as it can.' } as const;
    if (check === 'canceled') {
      const current = await db.getAgentRunById(String(run._id), scope.tenantId, scope.projectId);
      return { kind: 'not_scheduled', run: current ?? promoted } as const;
    }
    if (promoted.runClass === 'deferred') {
      await dispatchDeferredRuns(scope.tenantDbName, scope.tenantId).catch((error) => {
        logger.warn('Deferred run dispatch failed; the reconciler retries it', { runId: String(run._id), error: error instanceof Error ? error.message : String(error) });
      });
    } else {
      await publishAgentRunJob(promoted);
    }
    audit(scope, options.actor, 'agent.reminder.fired_now', promoted);
    // A repeating reminder fired early keeps its schedule: the next occurrence is the slot after this one's.
    if (series) await series.afterReminderOccurrenceStarted(db, promoted, { actor: options.actor });
    return { kind: 'fired', run: promoted } as const;
  });
}

/** The turn that sets a reminder: whose it is, and what the wake turn runs as. */
export interface ReminderCreator {
  /** The turn's actor (`request.userId`): the wake turn runs as them. */
  userId: string;
  /** The accountable person of a synthetic actor (a trigger run). */
  accountableUserId?: string;
  accountableTokenId?: string;
  /** The API token the turn came with: revoking it stops the wake turn. */
  tokenId?: string;
  via?: RequestVia;
  /** The creating turn read knowledge bases as no one in particular (a shared channel): so does the wake turn. */
  kbReader?: 'anonymous';
  /**
   * The portal the creating turn was the person's own turn in (not inside a host page), or the one the reminder that
   * woke it was set in. The wake turn carries it (`AgentRuntimeContext.reminderPortalId`).
   */
  portalId?: string;
  /** The creating run (`run_…`), when the turn runs as one. */
  runId?: string;
  /** The chain of the reminder that woke the creating turn, if one did (the new one is chain + 1). */
  wokenChain?: number;
  version?: number;
  usePublished?: boolean;
}

export interface ScheduleReminderInput {
  scope: ReminderScope;
  agentKey: string;
  conversationId: string;
  agentConfig: IAgentConfig;
  settings: ResolvedRemindersConfig;
  fireAt: Date;
  message: string;
  reason?: string;
  creator: ReminderCreator;
  licenseType?: string;
  /** The reminder is the first occurrence of a repeating series (`reminder_set` with `repeat`). */
  series?: { stamp: ReminderSeriesStamp; maxActiveSeriesPerUser: number };
}

export type ScheduleReminderOutcome = { ok: true; run: IAgentRun } | { ok: false; reason: string };

/** Rows read to count what a session has used: a series counts once however many occurrences it has had. */
const SESSION_USAGE_SCAN = 1000;

/** The session's waiting reminders and how many it has set (each series once). */
function sessionReminderUsage(runs: IAgentRun[]): { active: number; used: number } {
  const series = new Set<string>();
  let used = 0;
  let active = 0;
  for (const run of runs) {
    if (run.status === 'scheduled') active += 1;
    const stamp = reminderSeriesStampOf(run);
    if (!stamp) used += 1;
    else if (!series.has(stamp.id)) {
      series.add(stamp.id);
      used += 1;
    }
  }
  return { active, used };
}

async function countReminders(
  db: DatabaseProvider,
  tenantId: string,
  opts: { statuses: IAgentRun['status'][]; createdAfter?: Date },
): Promise<number> {
  const counts = await db.countAgentRunsByStatus(tenantId, { statuses: opts.statuses, channel: REMINDER_CHANNEL, ...(opts.createdAfter ? { createdAfter: opts.createdAfter } : {}) });
  return Object.values(counts).reduce((sum, n) => sum + n, 0);
}

/**
 * Creates the reminder's scheduled run after the session and tenant caps.
 * Never throws for a cap or a quota: the outcome says why, in words the model
 * can act on.
 */
export async function scheduleReminder(input: ScheduleReminderInput): Promise<ScheduleReminderOutcome> {
  const { scope, settings, creator } = input;
  const quotaUserId = creator.accountableUserId ?? creator.userId;
  const quotaTokenId = creator.accountableUserId ? creator.accountableTokenId : creator.tokenId;
  const quotaContext = {
    ...scope,
    ...(input.licenseType ? { licenseType: input.licenseType as never } : {}),
    ...(quotaUserId ? { userId: quotaUserId } : {}),
    ...(quotaTokenId ? { tokenId: quotaTokenId } : {}),
  };

  const refusal = await runWithTenantDb(scope.tenantDbName, async (db): Promise<string | null> => {
    // The wake turn runs only for an active agent (agentRunService's precondition): say so now
    // instead of setting a reminder that would fail when it fires (a draft is tried in the playground).
    const agent = await db.findAgentByKey(input.agentKey, scope.projectId);
    if (agent && agent.status !== 'active') {
      return 'Not set: reminders only wake an active agent, and this one is not active yet. Activate or publish the agent first.';
    }
    const inSession = await db.listAgentRuns({
      tenantId: scope.tenantId,
      projectId: scope.projectId,
      conversationId: input.conversationId,
      channel: REMINDER_CHANNEL,
      limit: Math.max(settings.maxFiresPerSession + 1, SESSION_USAGE_SCAN),
    });
    const { active, used } = sessionReminderUsage(inSession);
    if (active >= settings.maxActivePerSession) {
      return `This session already has ${active} reminder(s) waiting (the limit is ${settings.maxActivePerSession}). Cancel one with reminder_cancel or wait for it to fire.`;
    }
    if (used >= settings.maxFiresPerSession) {
      return `This session has used all ${settings.maxFiresPerSession} reminders it may set.`;
    }

    let quotas: { maxActiveAgentReminders?: number; maxAgentRemindersPerDay?: number; maxActiveReminderSeries?: number } = {};
    try {
      quotas = (await resolveEffectiveLimits({ ...quotaContext, domain: 'global' })).quotas ?? {};
    } catch (error) {
      logger.warn('Could not resolve tenant quota for reminders; only the agent limits apply', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const cap = (value: number | undefined) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined);
    const maxActive = cap(quotas.maxActiveAgentReminders);
    if (maxActive !== undefined && await countReminders(db, scope.tenantId, { statuses: ['scheduled'] }) >= maxActive) {
      return 'The workspace has reached its limit of waiting reminders. Try again later.';
    }
    const perDay = cap(quotas.maxAgentRemindersPerDay);
    if (perDay !== undefined
      && await countReminders(db, scope.tenantId, { statuses: ALL_STATUSES, createdAfter: new Date(Date.now() - 86_400_000) }) >= perDay) {
      return 'The workspace has reached its daily limit of reminders. Try again later.';
    }
    if (input.series) {
      return (await import('./agentReminderSeries')).seriesQuotaRefusal(db, scope.tenantId, quotas.maxActiveReminderSeries);
    }
    return null;
  });
  if (refusal) return { ok: false, reason: refusal };

  const chain = (creator.wokenChain ?? 0) + 1;
  const metadata: Record<string, string> = { [REMINDER_META.chain]: String(chain) };
  if (input.reason) metadata[REMINDER_META.reason] = input.reason;
  if (creator.runId) metadata[REMINDER_META.setByRun] = creator.runId.startsWith('run_') ? creator.runId : `run_${creator.runId}`;
  const callback = agentDefaultCallback(input.agentConfig);

  // A repeating reminder is a series row first (it takes the person's place under their cap), then its first occurrence.
  const outcome: ScheduleReminderOutcome = input.series
    ? await (await import('./agentReminderSeries')).createReminderSeries({
      scope,
      agentKey: input.agentKey,
      conversationId: input.conversationId,
      message: input.message,
      creator,
      carried: metadata,
      stamp: input.series.stamp,
      fireAt: input.fireAt,
      maxActiveSeriesPerUser: input.series.maxActiveSeriesPerUser,
      ...(input.licenseType ? { licenseType: input.licenseType } : {}),
    })
    : await startReminderRun({
      scope,
      agentKey: input.agentKey,
      conversationId: input.conversationId,
      message: input.message,
      creator,
      runClass: settings.runClass,
      metadata,
      callback: callback.url ? { url: callback.url, ...(callback.secret ? { secret: callback.secret } : {}) } : null,
      fireAt: input.fireAt,
      licenseType: input.licenseType,
    }).then((started): ScheduleReminderOutcome => (started.ok ? started : { ok: false, reason: started.reason }));
  if (outcome.ok) {
    const actor: ReminderActor = { userId: creator.userId, ...(creator.tokenId ? { tokenId: creator.tokenId } : {}), via: 'agent' };
    audit(scope, actor, 'agent.reminder.created', outcome.run, {
      fireAt: input.fireAt.toISOString(),
      chain,
      ...(creator.runId ? { setByRun: metadata[REMINDER_META.setByRun] } : {}),
      ...(input.series ? { seriesId: input.series.stamp.id } : {}),
    });
    if (input.series) {
      auditReminderSeries(scope, actor, 'agent.reminder.series.created', outcome.run, { fireAt: input.fireAt.toISOString() });
    }
  }
  return outcome;
}

export interface StartReminderRunInput {
  scope: ReminderScope;
  agentKey: string;
  conversationId: string;
  message: string;
  creator: Omit<ReminderCreator, 'runId' | 'wokenChain'>;
  runClass: 'default' | 'deferred';
  metadata: Record<string, string>;
  callback: { url: string; secret?: string } | null;
  fireAt: Date;
  licenseType?: string;
  /** One run per key: a second call with it returns the first one's run (an occurrence of a series, `reminderSeriesRunKey`). */
  idempotencyKey?: string;
}

/** Why a run was not created; `transient` when trying again later may work (a full queue, a store error). */
export type StartReminderRunOutcome = { ok: true; run: IAgentRun } | { ok: false; reason: string; transient?: boolean };

/**
 * Creates a reminder's scheduled run as the creator (no caps: the caller
 * checked them). Shared by a new reminder and the next occurrence of a series.
 */
export async function startReminderRun(input: StartReminderRunInput): Promise<StartReminderRunOutcome> {
  const { scope, creator } = input;
  const quotaUserId = creator.accountableUserId ?? creator.userId;
  const quotaTokenId = creator.accountableUserId ? creator.accountableTokenId : creator.tokenId;
  const quotaContext = {
    ...scope,
    ...(input.licenseType ? { licenseType: input.licenseType as never } : {}),
    ...(quotaUserId ? { userId: quotaUserId } : {}),
    ...(quotaTokenId ? { tokenId: quotaTokenId } : {}),
  };
  try {
    const started = await startAgentRun({
      ...scope,
      agentKey: input.agentKey,
      conversationId: input.conversationId,
      userMessage: input.message,
      userId: creator.userId,
      ...(creator.tokenId ? { apiTokenId: creator.tokenId } : {}),
      ...(creator.accountableUserId
        ? { accountable: { userId: creator.accountableUserId, ...(creator.accountableTokenId ? { apiTokenId: creator.accountableTokenId } : {}) } }
        : {}),
      ...(creator.version != null ? { version: creator.version } : {}),
      usePublished: creator.usePublished,
      // Who the turn acts for, never the caller's headers or connections: those are secrets of the call that set it.
      runtimeContext: {
        source: 'reminder',
        ...(creator.userId ? { userId: creator.userId } : {}),
        ...(creator.tokenId ? { tokenId: creator.tokenId } : {}),
        ...(creator.via ? { via: creator.via } : {}),
        ...(creator.kbReader ? { kbReader: creator.kbReader } : {}),
        ...(creator.portalId ? { reminderPortalId: creator.portalId } : {}),
      },
      unattended: true,
      runClass: input.runClass,
      channel: REMINDER_CHANNEL,
      metadata: input.metadata,
      callback: input.callback,
      execution: { kind: 'queued', notBefore: input.fireAt },
      limits: await resolveAgentRunLimits({ quotaContext }),
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey, idempotencyConversationScope: input.conversationId } : {}),
    });
    if (started.kind === 'accepted' || started.kind === 'replay') return { ok: true, run: started.run };
    if (started.kind === 'concurrency_limit') return { ok: false, reason: 'The agent queue is full right now. Try again later.', transient: true };
    logger.warn('Reminder run not created', { kind: started.kind, agentKey: input.agentKey });
    return { ok: false, reason: 'The reminder could not be set right now.', ...(started.kind === 'idempotency_conflict' ? { transient: true } : {}) };
  } catch (error) {
    if (error instanceof AgentQuotaExceededError) return { ok: false, reason: 'The agent run quota is used up; the reminder was not set.' };
    logger.warn('Reminder could not be scheduled', { agentKey: input.agentKey, error: error instanceof Error ? error.message : String(error) });
    return { ok: false, reason: 'The reminder could not be set right now.', transient: true };
  }
}
