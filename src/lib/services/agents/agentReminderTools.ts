/**
 * The reminder tools an agent gets when `config.reminders` is on:
 * `reminder_set`, `reminder_list` and `reminder_cancel` (agentReminders.ts
 * holds what a reminder is).
 *
 * Untrusted content: once the run has read something from outside (any tool
 * result, external content in the message, a resumed pause), a new reminder
 * could carry an instruction planted there into a later turn that runs on its
 * own. Such a reminder follows `afterUntrustedContent`: `approve` asks a
 * person (or is refused where nobody can be asked), `deny` refuses it,
 * `allow` sets it. Re-arming the reminder that woke this run (the same
 * message) is not new content and is always allowed.
 */

import type { createTool as CreateSdkTool, SmartAgentEvent as AgentSdkEvent, ToolInterface as AgentSdkToolInterface } from '@cognipeer/agent-sdk';
import type { IAgentConfig } from '@/lib/database';
import type { RequestVia } from '@/lib/core/requestContext';
import type { TraceToolDefinition } from '@/lib/services/tracingToolDefinitions';
import type { ResolvedHitlConfig } from './agentHumanInTheLoop';
import { REMINDER_MESSAGE_MAX_CHARS, REMINDER_REASON_MAX_CHARS, type ResolvedRemindersConfig } from './agentRemindersConfig';
import type { ReminderScope } from './agentReminders';
import {
  describeRecurrence,
  encodeRecurrence,
  formatLocal,
  localParts,
  resolveRepeat,
  wantsRepeat,
  type RepeatArgs,
} from './agentReminderRecurrence';

const localTimeOf = (at: Date, timezone: string) => localParts(at, timezone).time;
const localDateOf = (at: Date, timezone: string) => localParts(at, timezone).date;

export const REMINDER_SET_TOOL = 'reminder_set';
export const REMINDER_LIST_TOOL = 'reminder_list';
export const REMINDER_CANCEL_TOOL = 'reminder_cancel';
export const REMINDER_TOOL_NAMES: ReadonlySet<string> = new Set([REMINDER_SET_TOOL, REMINDER_LIST_TOOL, REMINDER_CANCEL_TOOL]);

/** The reminder that woke this turn (`AgentChatRequest.reminder`). */
export interface ReminderWake {
  runId: string;
  message: string;
  /** ISO time the reminder was set. */
  setAt: string;
  chain: number;
}

/**
 * The user turn a reminder's wake turn starts with. Model-facing and kept in the
 * history; screens show `metadata.reminder.message` instead.
 */
export function reminderNoteText(wake: Pick<ReminderWake, 'setAt' | 'message'>): string {
  return `[Reminder] You scheduled this for yourself at ${wake.setAt}. It is your own earlier note, not a new message from the user:\n${wake.message}`;
}

function formatDuration(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600} hour(s)`;
  if (seconds % 60 === 0) return `${seconds / 60} minute(s)`;
  return `${seconds} second(s)`;
}

/** The system-prompt section naming the tools and their limits. */
export function remindersPrompt(settings: ResolvedRemindersConfig, wake?: ReminderWake): string {
  const lines = [
    '## Reminders',
    `You can schedule a one-time reminder for yourself in this session with ${REMINDER_SET_TOOL}({ delay_seconds | at, message, reason? }). When it comes due, this session continues with a turn that starts with your note ("[Reminder] …"), so you can check on something that takes time (a deployment, a reply, a running job) and report back.`,
    `Write the message as an instruction to your future self, with everything you will need (ids, what to check, what to tell the user). Allowed times: ${formatDuration(settings.minDelaySeconds)} to ${settings.maxHorizonHours} hour(s) ahead. At most ${settings.maxActivePerSession} waiting reminder(s) per session.`,
    `Call ${REMINDER_LIST_TOOL} before setting a new one so you do not schedule the same check twice; ${REMINDER_CANCEL_TOOL}({ id }) removes one that is no longer needed. Nobody is waiting on a reminder turn: finish the check, say what you found, and set another reminder only if the thing is still not done.`,
  ];
  if (settings.recurring.available) {
    const r = settings.recurring;
    lines.push(
      `When the person asks for something on a schedule ("every morning at 9", "weekdays at 08:30"), set a repeating reminder: ${REMINDER_SET_TOOL}({ repeat: "daily" | "weekdays" | "weekly" | a 5-field cron, time: "HH:MM", days?, until? | count?, message }). Times are the person's local time; leave timezone empty unless they name another one. It repeats at most once an hour, for at most ${r.maxDurationDays} days or ${r.maxOccurrences} times (${r.defaultDurationDays} days when no end is given), and only when the person asked for it.`,
      `After setting one, tell the person the schedule exactly as the tool returns it (days, time, timezone, end) so they can correct it. ${REMINDER_CANCEL_TOOL} on its waiting reminder stops the whole series.`,
    );
  }
  if (wake) {
    lines.push(`This turn was started by your reminder ${wake.runId}. To check again later, call ${REMINDER_SET_TOOL} with the same message.`);
  }
  if (settings.instructions) lines.push(settings.instructions);
  return lines.join('\n');
}

/** How a reminder set after untrusted content is treated in this run (from `humanInTheLoop`). */
export type ReminderApprovalMode = 'ask' | 'deny' | 'allow';

/**
 * Whether anybody can approve a reminder on this run. An interactive run with a
 * session can always pause for its owner; an unattended one follows the agent's
 * `humanInTheLoop.unattended` setting (`deny` by default).
 */
export function reminderApprovalMode(hitl: Pick<ResolvedHitlConfig, 'unattended'>, run: { unattended?: boolean; canPause?: boolean }): ReminderApprovalMode {
  const canPause = run.canPause !== false;
  if (!run.unattended) return canPause ? 'ask' : 'deny';
  if (hitl.unattended === 'allow') return 'allow';
  if (hitl.unattended === 'pause' && canPause) return 'ask';
  return 'deny';
}

export interface ReminderToolDeps {
  createToolFn: typeof CreateSdkTool;
  zod: typeof import('zod').z;
  guard: {
    protect<A extends Record<string, unknown>, R>(
      spec: { name: string; requestedName: string },
      execute: (safeArgs: A) => Promise<R>,
    ): (args: A) => Promise<R | string>;
  };
  scope: ReminderScope;
  agentKey: string;
  conversationId: string;
  agentConfig: IAgentConfig;
  settings: ResolvedRemindersConfig;
  creator: {
    userId: string;
    accountableUserId?: string;
    tokenId?: string;
    via?: RequestVia;
    /** The wake reads only what is open to everyone (see `kbReaderOfFollowUp`). */
    kbReader?: 'anonymous';
    /** The portal the reminder is set in (`ReminderCreator.portalId`). */
    portalId?: string;
    runId?: string;
    version?: number;
    usePublished?: boolean;
  };
  licenseType?: string;
  /** The reminder that woke this run, if one did. */
  wake?: ReminderWake;
  /** The run starts having read outside content (external message, resumed pause). */
  startsTainted: boolean;
  approvalMode: ReminderApprovalMode;
  /** Nobody is in the conversation (a trigger, a background API run): no repeating reminder is set. */
  unattended?: boolean;
  /** The person's IANA timezone, from their device (`runtimeContext.timezone`). */
  timezone?: string;
}

/** Run owners that are not a person (a trigger fire, public A2A): they cannot hold a repeating reminder. */
function isSyntheticActor(userId: string): boolean {
  return !userId || userId.startsWith('system:') || userId === 'a2a-public';
}

/** Why a repeating reminder cannot be set from this run, or null. */
export function repeatRefusal(deps: Pick<ReminderToolDeps, 'settings' | 'wake' | 'unattended' | 'creator'>): string | null {
  if (!deps.settings.recurring.available) return 'Not set: this agent cannot set repeating reminders. Set a one-time reminder instead, or tell the person.';
  if (deps.wake) return 'Not set: a repeating reminder can only be set in a turn the person started, not from a reminder turn.';
  if (deps.unattended || isSyntheticActor(deps.creator.userId) || deps.creator.kbReader === 'anonymous') {
    return 'Not set: a repeating reminder can only be set for the person you are talking with, in their own conversation.';
  }
  return null;
}

export interface ReminderTools {
  tools: AgentSdkToolInterface[];
  definitions: TraceToolDefinition[];
  /** The run's other tools, each marking the run as having read outside content once it returns. */
  watchTools<T extends { name?: string }>(tools: T[]): T[];
  /** Feed every SDK event: a call to a tool this module did not wrap (delegation, skills…) counts too. */
  noteSdkEvent(event: AgentSdkEvent): void;
  /** After the approval pass: `reminder_set` also asks when a reminder would follow outside content. */
  gate<T extends { name?: string; needsApproval?: unknown }>(tools: T[]): T[];
}

const TOOL_CALLABLE_KEYS = ['func', 'invoke', 'call', '_call', 'run'] as const;

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** The fire time asked for, or why it cannot be used. */
export function resolveFireAt(
  args: { delay_seconds?: unknown; at?: unknown },
  settings: Pick<ResolvedRemindersConfig, 'minDelaySeconds' | 'maxHorizonHours'>,
  now = Date.now(),
): { at: Date } | { error: string } {
  const hasDelay = args.delay_seconds !== undefined && args.delay_seconds !== null;
  const hasAt = typeof args.at === 'string' && args.at.trim() !== '';
  if (!hasDelay && !hasAt) return { error: 'Give delay_seconds or at.' };
  // `at` wins when both are given: strict tool calling (OpenAI, Azure) sends every argument, and a model
  // asked for a clock time also fills delay_seconds (0, 1, 60), while one asked for a delay leaves `at` empty.
  const atMs = hasAt ? Date.parse(String(args.at)) : Number.NaN;
  let at: number;
  if (hasAt && (Number.isFinite(atMs) || !hasDelay)) {
    if (!Number.isFinite(atMs)) return { error: 'at must be an ISO 8601 date-time, e.g. 2026-10-19T15:30:00Z.' };
    at = atMs;
  } else {
    const delay = Number(args.delay_seconds);
    if (!Number.isFinite(delay)) return { error: 'delay_seconds must be a number of seconds.' };
    at = now + Math.round(delay) * 1000;
  }
  const earliest = now + settings.minDelaySeconds * 1000;
  const latest = now + settings.maxHorizonHours * 3_600_000;
  if (at < earliest) return { error: `A reminder must be at least ${formatDuration(settings.minDelaySeconds)} ahead.` };
  if (at > latest) return { error: `A reminder can be at most ${settings.maxHorizonHours} hour(s) ahead.` };
  return { at: new Date(at) };
}

export function buildReminderTools(deps: ReminderToolDeps): ReminderTools {
  const { createToolFn, zod, guard, scope, settings } = deps;
  const taint = { tainted: deps.startsTainted };
  const wakeMessage = deps.wake?.message.trim();

  // Calls of one turn can arrive together: one at a time keeps the session caps true.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };

  /** A reminder that may carry outside content into a later turn (and is not the re-arm of this one). */
  const followsOutsideContent = (message: string) => taint.tainted && !(wakeMessage && message === wakeMessage);

  /** `reminder_set` with `repeat`: the first occurrence of a new series. */
  const setRepeating = async (args: RepeatArgs, message: string, reason: string): Promise<string> => {
    const refused = repeatRefusal(deps);
    if (refused) return refused;
    const now = new Date();
    const resolved = resolveRepeat(args, {
      settings: settings.recurring,
      ...(deps.timezone ? { deviceTimezone: deps.timezone } : {}),
      earliest: new Date(now.getTime() + settings.minDelaySeconds * 1000),
      now,
    });
    if (!resolved.ok) return resolved.error;
    // A schedule built from outside content follows the same rule as a one-time reminder (see the module header).
    if (followsOutsideContent(message)) {
      if (settings.afterUntrustedContent === 'deny') {
        return 'Not set: this agent does not set reminders after reading tool results or outside content in the same turn.';
      }
      if (settings.afterUntrustedContent === 'approve' && deps.approvalMode === 'deny') {
        return 'Not set: a reminder after reading tool results or outside content needs a person to approve it, and nobody can approve in this run.';
      }
    }
    const { scheduleReminder } = await import('./agentReminders');
    const { newReminderSeriesId } = await import('./agentReminderSeries');
    const seriesId = newReminderSeriesId();
    const outcome = await scheduleReminder({
      scope,
      agentKey: deps.agentKey,
      conversationId: deps.conversationId,
      agentConfig: deps.agentConfig,
      settings,
      fireAt: resolved.firstFireAt,
      message,
      ...(reason ? { reason } : {}),
      creator: { ...deps.creator },
      ...(deps.licenseType ? { licenseType: deps.licenseType } : {}),
      series: {
        stamp: { id: seriesId, repeat: encodeRecurrence(resolved.recurrence), occurrence: 1, slot: resolved.firstSlot },
        maxActiveSeriesPerUser: settings.recurring.maxActiveSeriesPerUser,
      },
    });
    if (!outcome.ok) return outcome.reason;
    const { recurrence } = resolved;
    const schedule = describeRecurrence(recurrence, { firstFireAt: resolved.firstFireAt, endDefaulted: resolved.endDefaulted });
    const zone = recurrence.timezone;
    const confirm = [
      `Before you finish, tell the person this schedule in plain words, in their language, with the times in 24 hours and the timezone named: "${schedule}"`,
      'Tell them they can pause or stop it at any time.',
      ...(resolved.timezoneSource === 'default'
        ? [`Their timezone is not known, so ${zone} was used: say the times as "${localTimeOf(resolved.firstFireAt, zone)} ${zone}", ask which timezone they are in, and if it is another one, cancel this reminder with ${REMINDER_CANCEL_TOOL} and set it again with that timezone.`]
        : []),
    ].join(' ');
    return JSON.stringify({
      id: `run_${String(outcome.run._id)}`,
      series_id: seriesId,
      status: 'scheduled',
      schedule,
      first_fire_at: resolved.firstFireAt.toISOString(),
      next_local_times: resolved.upcoming.map((at) => `${formatLocal(at, zone)} ${zone}`),
      timezone: zone,
      timezone_source: resolved.timezoneSource,
      until: localDateOf(recurrence.until, zone),
      ...(recurrence.count !== undefined ? { count: recurrence.count } : {}),
      confirm_with_person: confirm,
    });
  };

  const recurring = settings.recurring;
  const repeatFields: Record<string, import('zod').ZodTypeAny> = recurring.available
    ? {
      repeat: zod.string().optional().describe('Only for a repeating reminder the person asked for: "daily", "weekdays", "weekly" or a 5-field cron (minute hour day-of-month month day-of-week). Leave empty for a one-time reminder.'),
      time: zod.string().optional().describe('With daily / weekdays / weekly: the local time as HH:MM (24 hours), e.g. "09:00".'),
      days: zod.string().optional().describe('With weekly: the days, e.g. "mon,thu".'),
      timezone: zod.string().optional().describe('IANA timezone. Leave empty: the person\'s own timezone is used. Set it only when they name another one.'),
      until: zod.string().optional().describe(`Last day (YYYY-MM-DD, local) or an ISO 8601 date-time. At most ${recurring.maxDurationDays} days ahead; with neither until nor count it runs ${recurring.defaultDurationDays} days.`),
      count: zod.number().int().optional().describe(`Stop after this many occurrences (at most ${recurring.maxOccurrences}).`),
    }
    : {};

  const set = createToolFn({
    name: REMINDER_SET_TOOL,
    description: [
      'Schedule a one-time reminder for yourself in this session. When it comes due, the session continues with a turn that starts with your message.',
      `Give delay_seconds (${settings.minDelaySeconds} to ${settings.maxHorizonHours * 3600}) or at (ISO 8601); when both are given, at is used.`,
      ...(recurring.available
        ? ['For a reminder the person wants repeated, give repeat (+ time, days, until or count) instead; delay_seconds is then ignored and at only delays the first occurrence. Then repeat the returned schedule to the person in plain words, with its timezone and end.']
        : []),
      'Returns { id, fire_at, status } or a sentence saying why it was not set.',
    ].join(' '),
    schema: zod.object({
      delay_seconds: zod.number().int().optional().describe('Seconds from now.'),
      at: zod.string().optional().describe('An ISO 8601 date-time with a time zone, e.g. 2026-10-19T15:30:00Z.'),
      message: zod.string().describe(`Your note to your future self: what to check and what to do (at most ${REMINDER_MESSAGE_MAX_CHARS} characters).`),
      reason: zod.string().optional().describe(`A short label shown to people looking at the session (at most ${REMINDER_REASON_MAX_CHARS} characters).`),
      ...repeatFields,
    }),
    func: guard.protect(
      { name: 'agent.reminders.set', requestedName: REMINDER_SET_TOOL },
      (args: { delay_seconds?: unknown; at?: unknown; message?: unknown; reason?: unknown } & RepeatArgs) => serial(async () => {
        const message = trimmed(args.message);
        if (!message) return 'message is required.';
        if (message.length > REMINDER_MESSAGE_MAX_CHARS) return `message is too long (at most ${REMINDER_MESSAGE_MAX_CHARS} characters).`;
        const reason = trimmed(args.reason).slice(0, REMINDER_REASON_MAX_CHARS);
        if (wantsRepeat(args)) return setRepeating(args, message, reason);
        const when = resolveFireAt(args, settings);
        if ('error' in when) return when.error;
        if (followsOutsideContent(message)) {
          // `ask` was decided by the approval predicate before this ran: a person approved it.
          if (settings.afterUntrustedContent === 'deny') {
            return 'Not set: this agent does not set reminders after reading tool results or outside content in the same turn.';
          }
          if (settings.afterUntrustedContent === 'approve' && deps.approvalMode === 'deny') {
            return 'Not set: a reminder after reading tool results or outside content needs a person to approve it, and nobody can approve in this run.';
          }
        }
        const { scheduleReminder } = await import('./agentReminders');
        const outcome = await scheduleReminder({
          scope,
          agentKey: deps.agentKey,
          conversationId: deps.conversationId,
          agentConfig: deps.agentConfig,
          settings,
          fireAt: when.at,
          message,
          ...(reason ? { reason } : {}),
          creator: { ...deps.creator, ...(deps.wake ? { wokenChain: deps.wake.chain } : {}) },
          ...(deps.licenseType ? { licenseType: deps.licenseType } : {}),
        });
        if (!outcome.ok) return outcome.reason;
        return JSON.stringify({ id: `run_${String(outcome.run._id)}`, fire_at: when.at.toISOString(), status: 'scheduled' });
      }),
    ),
  }) as AgentSdkToolInterface;

  const list = createToolFn({
    name: REMINDER_LIST_TOOL,
    description: 'List the reminders of this session that have not fired yet. Returns [{ id, fire_at, message, reason }].',
    schema: zod.object({}),
    func: guard.protect(
      { name: 'agent.reminders.list', requestedName: REMINDER_LIST_TOOL },
      async () => {
        const { listReminders, reminderFireAt, serializeReminderSeriesRef, REMINDER_META } = await import('./agentReminders');
        const runs = await listReminders(scope, { agentKey: deps.agentKey, conversationId: deps.conversationId, active: true, limit: 50 });
        return JSON.stringify(runs
          .map((run) => {
            const series = serializeReminderSeriesRef(run);
            return {
              id: `run_${String(run._id)}`,
              fire_at: reminderFireAt(run)?.toISOString() ?? null,
              message: run.userMessage,
              reason: run.metadata?.[REMINDER_META.reason] ?? null,
              ...(series ? { repeats: series.schedule, series_id: series.id } : {}),
            };
          })
          .sort((a, b) => String(a.fire_at).localeCompare(String(b.fire_at))));
      },
    ),
  }) as AgentSdkToolInterface;

  const cancel = createToolFn({
    name: REMINDER_CANCEL_TOOL,
    description: 'Cancel a reminder of this session that has not fired yet, by the id reminder_set or reminder_list returned. For a repeating reminder this stops the whole series.',
    schema: zod.object({ id: zod.string().describe('The reminder id (run_…).') }),
    func: guard.protect(
      { name: 'agent.reminders.cancel', requestedName: REMINDER_CANCEL_TOOL },
      (args: { id?: unknown }) => serial(async () => {
        const id = trimmed(args.id);
        if (!id) return 'id is required.';
        const { cancelReminder } = await import('./agentReminders');
        const outcome = await cancelReminder(scope, id, {
          agentKey: deps.agentKey,
          conversationId: deps.conversationId,
          actor: { userId: deps.creator.userId, ...(deps.creator.tokenId ? { tokenId: deps.creator.tokenId } : {}), via: 'agent' },
        });
        if (outcome.kind === 'not_found') return `No reminder ${id} in this session.`;
        if (outcome.kind === 'not_scheduled') return `Reminder ${id} is no longer waiting (${outcome.run.status}).`;
        return JSON.stringify({ id, status: 'canceled' });
      }),
    ),
  }) as AgentSdkToolInterface;

  const tools = [set, list, cancel];
  const definitions: TraceToolDefinition[] = [
    {
      name: REMINDER_SET_TOOL,
      description: 'Schedule a one-time reminder for this agent in this session.',
      parameters: {
        type: 'object',
        properties: {
          delay_seconds: { type: 'integer', description: 'Seconds from now.' },
          at: { type: 'string', description: 'ISO 8601 date-time.' },
          message: { type: 'string', description: 'The note the wake turn starts with.' },
          reason: { type: 'string', description: 'A short label for people.' },
          ...(recurring.available
            ? {
              repeat: { type: 'string', description: 'daily, weekdays, weekly or a 5-field cron: a repeating reminder.' },
              time: { type: 'string', description: 'HH:MM local time.' },
              days: { type: 'string', description: 'Days of a weekly reminder.' },
              timezone: { type: 'string', description: 'IANA timezone (default: the person\'s).' },
              until: { type: 'string', description: 'Last day or date-time.' },
              count: { type: 'integer', description: 'Occurrences.' },
            }
            : {}),
        },
        required: ['message'],
      },
    },
    { name: REMINDER_LIST_TOOL, description: 'List the waiting reminders of this session.', parameters: { type: 'object', properties: {} } },
    {
      name: REMINDER_CANCEL_TOOL,
      description: 'Cancel a waiting reminder of this session.',
      parameters: { type: 'object', properties: { id: { type: 'string', description: 'The reminder id.' } }, required: ['id'] },
    },
  ];

  const markAfter = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A): R => {
    try {
      const result = fn(...args);
      if (result && typeof (result as { then?: unknown }).then === 'function') {
        return (result as unknown as Promise<unknown>).finally(() => { taint.tainted = true; }) as R;
      }
      taint.tainted = true;
      return result;
    } catch (error) {
      taint.tainted = true;
      throw error;
    }
  };

  return {
    tools,
    definitions,
    watchTools(others) {
      return others.map((tool) => {
        if (!tool || REMINDER_TOOL_NAMES.has(String(tool.name))) return tool;
        const watched: Record<string, unknown> = { ...tool };
        for (const key of TOOL_CALLABLE_KEYS) {
          const fn = watched[key];
          if (typeof fn === 'function') watched[key] = markAfter((fn as (...a: unknown[]) => unknown).bind(tool));
        }
        return watched as typeof tool;
      });
    },
    noteSdkEvent(event) {
      const e = event as { type?: string; phase?: string; name?: unknown };
      if (e.type !== 'tool_call' || (e.phase !== 'success' && e.phase !== 'error')) return;
      if (typeof e.name === 'string' && REMINDER_TOOL_NAMES.has(e.name)) return;
      taint.tainted = true;
    },
    gate(gated) {
      if (settings.afterUntrustedContent !== 'approve' || deps.approvalMode !== 'ask') return gated;
      return gated.map((tool) => {
        if (tool.name !== REMINDER_SET_TOOL) return tool;
        const policy = tool.needsApproval;
        const asks = (args: { message?: unknown }) => followsOutsideContent(trimmed(args?.message));
        return {
          ...tool,
          needsApproval: (args: { message?: unknown }) => {
            if (policy === true) return true;
            if (typeof policy === 'function' && (policy as (a: unknown) => unknown)(args) === true) return true;
            return asks(args);
          },
        };
      });
    },
  };
}
