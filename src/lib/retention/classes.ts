/**
 * Retention data classes.
 *
 * A duration belongs to a class of data, not to a collection: the prompt inside
 * a `model_usage_logs` row is `content` (cleared early), the row itself is
 * `telemetry` (deleted later). Every registered collection maps its fields to
 * these classes (targets.ts), and a tenant policy sets one number per class.
 *
 * `delivery` is listed for completeness: its collections keep their own,
 * older retention mechanisms (see the `legacy` targets), so it is not editable.
 *
 * Every class has a built-in default and every registered collection belongs
 * to a class (or names the mechanism and default that age it out): nothing
 * the console logs is kept forever unless a policy says so explicitly. The one
 * class that may default to "until the user deletes it" is user-facing history
 * (`conversations`), which is not a log.
 */

export const RETENTION_CLASS_IDS = [
  'content',
  'telemetry',
  'trace',
  'jobs',
  'delivery',
  'metrics',
  'alerts',
  'audit',
  'usage',
  'results',
  'conversations',
] as const;

export type RetentionClassId = typeof RETENTION_CLASS_IDS[number];

/**
 * "Kept until the user deletes it": the days of a class that may keep its rows with no age limit (`untilDeleted`).
 * It is that class's default, and a number a tenant policy or a project override may set explicitly.
 */
export const UNTIL_DELETED = 0;

/** The top of the valid range of any duration (ten years): what bounds a class on-prem, where no class maximum does. */
export const RETENTION_MAX_DAYS = 3650;

export interface RetentionClassDef {
  id: RetentionClassId;
  /** Built-in default (before RETENTION_<CLASS>_DAYS and the tenant policy). UNTIL_DELETED only with `untilDeleted`. */
  defaultDays: number;
  /** The shortest duration a tenant may choose. `audit` also has the deployment floor (RETENTION_AUDIT_MIN_DAYS). */
  minDays: number;
  /**
   * The longest duration a tenant may choose on a hosted (SaaS) deployment. On-prem no class maximum applies: every
   * class may be kept up to RETENTION_MAX_DAYS, unless the operator caps it (RETENTION_<CLASS>_MAX_DAYS).
   */
  maxDays: number;
  /** What happens to an expired row of this class. */
  action: 'redact' | 'delete';
  /** The class may keep its rows until the user deletes them (UNTIL_DELETED days): user-facing history. */
  untilDeleted?: boolean;
}

export const RETENTION_CLASSES: Record<RetentionClassId, RetentionClassDef> = {
  content: { id: 'content', defaultDays: 30, minDays: 1, maxDays: 90, action: 'redact' },
  telemetry: { id: 'telemetry', defaultDays: 90, minDays: 30, maxDays: 400, action: 'delete' },
  trace: { id: 'trace', defaultDays: 30, minDays: 7, maxDays: 180, action: 'delete' },
  jobs: { id: 'jobs', defaultDays: 90, minDays: 30, maxDays: 365, action: 'delete' },
  delivery: { id: 'delivery', defaultDays: 30, minDays: 7, maxDays: 90, action: 'delete' },
  metrics: { id: 'metrics', defaultDays: 45, minDays: 7, maxDays: 180, action: 'delete' },
  alerts: { id: 'alerts', defaultDays: 180, minDays: 90, maxDays: 730, action: 'delete' },
  audit: { id: 'audit', defaultDays: 365, minDays: 365, maxDays: 3650, action: 'delete' },
  usage: { id: 'usage', defaultDays: 760, minDays: 400, maxDays: 1095, action: 'delete' },
  results: { id: 'results', defaultDays: 365, minDays: 90, maxDays: 3650, action: 'delete' },
  // Chat history (agent sessions, Portal chats) and the memory written from it. Product history, not a log: kept until
  // the user deletes it unless the tenant sets a duration (counted from the conversation's last activity). The default
  // is a product decision; changing it is this one number.
  conversations: { id: 'conversations', defaultDays: UNTIL_DELETED, minDays: 1, maxDays: 3650, action: 'delete', untilDeleted: true },
};

export function isRetentionClassId(value: unknown): value is RetentionClassId {
  return typeof value === 'string' && (RETENTION_CLASS_IDS as readonly string[]).includes(value);
}

/** Whether these days of this class mean "kept until the user deletes it" (no age limit). */
export function keptUntilDeleted(id: RetentionClassId, days: number): boolean {
  return days === UNTIL_DELETED && RETENTION_CLASSES[id].untilDeleted === true;
}

/** Days to compare lengths with: "until deleted" is longer than any number. */
export function comparableDays(id: RetentionClassId, days: number): number {
  return keptUntilDeleted(id, days) ? Number.POSITIVE_INFINITY : days;
}

export const RETENTION_PRESET_IDS = ['standard', 'minimal', 'eu-ai-act-high-risk', 'finance'] as const;
export type RetentionPresetId = typeof RETENTION_PRESET_IDS[number];

export function isRetentionPresetId(value: unknown): value is RetentionPresetId {
  return typeof value === 'string' && (RETENTION_PRESET_IDS as readonly string[]).includes(value);
}

type ClassDays = Partial<Record<RetentionClassId, number>>;

/**
 * Starting points a tenant can pick. They are engineering defaults, not legal
 * advice: `eu-ai-act-high-risk` keeps automatically generated logs for at least
 * six months (AI Act art. 19 / 26(6)); `finance` is to be confirmed per contract.
 * `delivery` is absent everywhere because it is not policy-driven.
 */
export const RETENTION_PRESETS: Record<RetentionPresetId, ClassDays> = {
  standard: {
    content: 30, telemetry: 90, trace: 30, jobs: 90, metrics: 45, alerts: 180, audit: 365, usage: 760, results: 365,
  },
  minimal: {
    content: 7, telemetry: 30, trace: 14, jobs: 30, metrics: 45, alerts: 90, audit: 365, usage: 400, results: 180,
  },
  // Evaluation and red-team results are part of a high-risk system's technical documentation (art. 18: ten years).
  'eu-ai-act-high-risk': {
    content: 30, telemetry: 180, trace: 180, jobs: 180, metrics: 45, alerts: 365, audit: 365, usage: 760, results: 3650,
  },
  finance: {
    content: 30, telemetry: 365, trace: 90, jobs: 180, metrics: 45, alerts: 365, audit: 1095, usage: 1095, results: 1095,
  },
};

/**
 * A preset's numbers brought inside one tenant's bounds (its floors and caps): what choosing the preset saves. A
 * preset is a starting point, so a number past a bound is cut to it rather than refused. A class with no bound given
 * keeps the preset's number. Pure: the settings page uses it too.
 */
export function presetWithinBounds(
  preset: ClassDays,
  bounds: Partial<Record<RetentionClassId, { minDays: number; maxDays: number }>>,
): ClassDays {
  const out: ClassDays = {};
  for (const [id, days] of Object.entries(preset) as Array<[RetentionClassId, number]>) {
    const bound = bounds[id];
    out[id] = bound ? Math.min(Math.max(days, bound.minDays), bound.maxDays) : days;
  }
  return out;
}
