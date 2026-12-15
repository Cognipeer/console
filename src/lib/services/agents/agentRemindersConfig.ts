/**
 * Agent reminders: the defaults and the effective settings of
 * `config.reminders`. Pure — the editor and the server read the same
 * resolution; the server passes the platform limits from the environment
 * (`AGENT_REMINDER_*`), the editor the ones the server reported.
 */

import type { IAgentRecurringRemindersConfig, IAgentRemindersConfig } from '@/lib/database/provider/types.domain';
import { isValidTriggerTimezone } from './agentTriggerSchedule';

/** The platform ceilings over repeating reminders (env `AGENT_REMINDER_SERIES_*`). */
export interface RecurringPlatformLimits {
  enabled: boolean;
  maxActiveSeriesPerUser: number;
  maxDurationDays: number;
  maxOccurrences: number;
  maxPerMonth: number;
}

/** The platform ceilings (env). Every agent setting is clamped by them. */
export interface ReminderPlatformLimits {
  enabled: boolean;
  minDelaySeconds: number;
  maxHorizonHours: number;
  maxActivePerSession: number;
  maxFiresPerSession: number;
  /** Absent (an older server's answer) = the defaults below. */
  recurring?: RecurringPlatformLimits;
}

export const RECURRING_PLATFORM_DEFAULTS: RecurringPlatformLimits = {
  enabled: true,
  maxActiveSeriesPerUser: 20,
  maxDurationDays: 90,
  maxOccurrences: 90,
  maxPerMonth: 744,
};

export const REMINDER_PLATFORM_DEFAULTS: ReminderPlatformLimits = {
  enabled: true,
  minDelaySeconds: 60,
  maxHorizonHours: 168,
  maxActivePerSession: 10,
  maxFiresPerSession: 100,
  recurring: RECURRING_PLATFORM_DEFAULTS,
};

export const REMINDER_DEFAULTS = {
  minDelaySeconds: 60,
  maxHorizonHours: 72,
  maxActivePerSession: 3,
  maxFiresPerSession: 20,
  runClass: 'deferred',
  whenBusy: 'postpone',
  afterUntrustedContent: 'approve',
} as const satisfies Required<Omit<IAgentRemindersConfig, 'enabled' | 'instructions' | 'recurring'>>;

/** The safe defaults of a repeating reminder, each still capped by the platform. */
export const RECURRING_DEFAULTS = {
  maxActiveSeriesPerUser: 5,
  minIntervalMinutes: 60,
  maxDurationDays: 90,
  defaultDurationDays: 30,
  maxOccurrences: 90,
  maxPerMonth: 62,
  quietStart: '22:00',
  quietEnd: '07:00',
  defaultTimezone: 'UTC',
} as const;

/** No series fires more often than this, whatever an agent sets. */
export const RECURRING_MIN_INTERVAL_FLOOR_MINUTES = 60;

export interface ResolvedRecurringConfig {
  /** Switched on for the agent, its reminders available AND allowed by the platform. */
  available: boolean;
  /** Switched on for the agent (whatever the platform says). */
  enabled: boolean;
  maxActiveSeriesPerUser: number;
  minIntervalMinutes: number;
  maxDurationDays: number;
  defaultDurationDays: number;
  maxOccurrences: number;
  maxPerMonth: number;
  /** `HH:MM` local start / end, or null when the agent turned quiet hours off. */
  quietHours: { start: string; end: string } | null;
  defaultTimezone: string;
}

const HH_MM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** `HH:MM` (24 h) or null. */
export function parseClock(value: unknown): { hour: number; minute: number } | null {
  if (typeof value !== 'string') return null;
  const match = HH_MM.exec(value.trim());
  return match ? { hour: Number(match[1]), minute: Number(match[2]) } : null;
}

export function resolveRecurringConfig(
  config: IAgentRecurringRemindersConfig | undefined | null,
  remindersAvailable: boolean,
  platform: RecurringPlatformLimits = RECURRING_PLATFORM_DEFAULTS,
): ResolvedRecurringConfig {
  const enabled = config?.enabled === true;
  const whole = (value: unknown, fallback: number) => Math.floor(positive(value) ?? fallback);
  const maxDurationDays = Math.min(whole(config?.maxDurationDays, RECURRING_DEFAULTS.maxDurationDays), platform.maxDurationDays);
  const quiet = config?.quietHours;
  const quietStart = parseClock(quiet?.start) ? quiet!.start!.trim() : RECURRING_DEFAULTS.quietStart;
  const quietEnd = parseClock(quiet?.end) ? quiet!.end!.trim() : RECURRING_DEFAULTS.quietEnd;
  return {
    available: enabled && remindersAvailable && platform.enabled,
    enabled,
    maxActiveSeriesPerUser: Math.min(whole(config?.maxActiveSeriesPerUser, RECURRING_DEFAULTS.maxActiveSeriesPerUser), platform.maxActiveSeriesPerUser),
    minIntervalMinutes: Math.max(whole(config?.minIntervalMinutes, RECURRING_DEFAULTS.minIntervalMinutes), RECURRING_MIN_INTERVAL_FLOOR_MINUTES),
    maxDurationDays,
    defaultDurationDays: Math.min(whole(config?.defaultDurationDays, RECURRING_DEFAULTS.defaultDurationDays), maxDurationDays),
    maxOccurrences: Math.min(whole(config?.maxOccurrences, RECURRING_DEFAULTS.maxOccurrences), platform.maxOccurrences),
    maxPerMonth: Math.min(whole(config?.maxPerMonth, RECURRING_DEFAULTS.maxPerMonth), platform.maxPerMonth),
    // Start = end would be an empty window: treated as off.
    quietHours: quiet?.enabled === false || quietStart === quietEnd ? null : { start: quietStart, end: quietEnd },
    defaultTimezone: isValidTriggerTimezone(config?.defaultTimezone) ? config!.defaultTimezone! : RECURRING_DEFAULTS.defaultTimezone,
  };
}

export const REMINDER_MESSAGE_MAX_CHARS = 1000;
export const REMINDER_REASON_MAX_CHARS = 200;
export const REMINDER_INSTRUCTIONS_MAX_CHARS = 2000;

export interface ResolvedRemindersConfig {
  /** Switched on for the agent AND allowed by the platform. */
  available: boolean;
  /** Switched on for the agent (whatever the platform says). */
  enabled: boolean;
  minDelaySeconds: number;
  maxHorizonHours: number;
  maxActivePerSession: number;
  maxFiresPerSession: number;
  runClass: 'default' | 'deferred';
  whenBusy: 'postpone' | 'skip';
  afterUntrustedContent: 'approve' | 'deny' | 'allow';
  instructions: string;
  /** Repeating reminders (never `available` while the reminders themselves are not). */
  recurring: ResolvedRecurringConfig;
}

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function resolveRemindersConfig(
  config: IAgentRemindersConfig | undefined | null,
  platform: ReminderPlatformLimits = REMINDER_PLATFORM_DEFAULTS,
): ResolvedRemindersConfig {
  const enabled = config?.enabled === true;
  const minDelaySeconds = Math.max(positive(config?.minDelaySeconds) ?? REMINDER_DEFAULTS.minDelaySeconds, platform.minDelaySeconds);
  const maxHorizonHours = Math.min(positive(config?.maxHorizonHours) ?? REMINDER_DEFAULTS.maxHorizonHours, platform.maxHorizonHours);
  const available = enabled && platform.enabled;
  return {
    available,
    recurring: resolveRecurringConfig(config?.recurring, available, platform.recurring ?? RECURRING_PLATFORM_DEFAULTS),
    enabled,
    minDelaySeconds,
    // A horizon shorter than the minimum delay would leave no valid time at all.
    maxHorizonHours: Math.max(maxHorizonHours, Math.ceil(minDelaySeconds / 3600)),
    maxActivePerSession: Math.min(Math.floor(positive(config?.maxActivePerSession) ?? REMINDER_DEFAULTS.maxActivePerSession), platform.maxActivePerSession),
    maxFiresPerSession: Math.min(Math.floor(positive(config?.maxFiresPerSession) ?? REMINDER_DEFAULTS.maxFiresPerSession), platform.maxFiresPerSession),
    runClass: config?.runClass === 'default' ? 'default' : REMINDER_DEFAULTS.runClass,
    whenBusy: config?.whenBusy === 'skip' ? 'skip' : REMINDER_DEFAULTS.whenBusy,
    afterUntrustedContent: config?.afterUntrustedContent === 'deny' || config?.afterUntrustedContent === 'allow'
      ? config.afterUntrustedContent
      : REMINDER_DEFAULTS.afterUntrustedContent,
    instructions: typeof config?.instructions === 'string' ? config.instructions.trim().slice(0, REMINDER_INSTRUCTIONS_MAX_CHARS) : '',
  };
}
