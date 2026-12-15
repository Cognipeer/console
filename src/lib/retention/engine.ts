/**
 * Retention engine: turns a policy into work items and runs them in batches.
 *
 * It knows nothing about queues or tenants: the caller (scheduler.ts) has
 * already bound the tenant database, holds the tenant lock and decides when to
 * stop. One work item = one (target, phase, project scope); deletes run before
 * redactions, so fewer rows are left to rewrite.
 *
 * Project overrides: for a class some projects keep differently, the tenant
 * duration applies to every row *not* in those projects (rows without a
 * project included), and each overriding project gets its own item.
 *
 * Redaction watermark: once a redact item finishes, the rows of its range hold
 * no content any more, so the next sweep only looks at rows from its cut-off
 * on. A watermark keeps the range it covers (`after`, `before`): a redaction
 * clamped at a delete cut-off covered only the rows above it, so once the
 * clamp goes (the delete stops acting, or fails) the watermark no longer
 * reaches down far enough and the item scans its whole range again. Rows that
 * arrive late with an old timestamp (a restore, a copy) are left to the delete
 * phase unless the watermarks are reset (scheduler.ts,
 * `npm run retention:reset-watermarks`).
 *
 * Enforcement is per class: in a dry run only the classes in `RunOptions.enforce`
 * act, the others are counted (`wouldDelete` / `wouldRedact`).
 *
 * Stored files: an item whose rows point at a file (targets.ts `files`) first
 * has the remover take the file away, then deletes the row or clears the
 * pointer. A file that cannot be removed keeps its row and its pointer, and the
 * item reports an error; the next walk tries again. Those rows are walked in id
 * order, once per sweep, from the first row to the last. A cursor
 * (`RunOptions.fileCursors`) keeps the walk's place: a run cut short goes on
 * where it stopped, so rows whose file stays never hide the rows after them.
 * Once a sweep's walk has ended, the sweep's later runs leave it out and go
 * straight on to the rows without a file and the items after it
 * (`RunOptions.sweep`): a walk longer than one run's budget does not hold them
 * back. The watermark is set only after a whole walk in one run, from the first
 * row, in which every file went. The watermark of an item with files has its
 * own key (`:files`): a watermark of the same redaction from before it removed
 * files says nothing about them.
 *
 * Rollup interlock: the row deletes of a target with `rolledUpInto` (and the
 * cascade with them) never reach rows its rollup does not hold yet: the
 * cut-off moves back to the rollup's coverage, or to the epoch when there is
 * none (nothing is deleted). The item says so in `heldBy`. Its redaction
 * phases are not held: they still clear content at their own cut-off, and
 * since the rows they stop at are now kept, they reach as far back as the
 * held delete. The same holds for a child's own redaction target (trace
 * events): its rows are kept with their parent, and their content goes at the
 * child's cut-off. This applies to policy sweeps and manual purges alike.
 *
 * Legal holds (holds.ts): a tenant hold drops the items of the classes it
 * covers; a project hold takes its project out of the items' scope, and drops
 * the items of targets without a project field. A row delete destroys what the
 * row and its cascade children carry, so a hold on `content` also stops the
 * deletes of the rows that hold content. An item a hold narrowed (`holdIds`)
 * still reads its watermark (the range it covers holds no content, held or
 * not) but never moves it: the held rows above it keep their content, and the
 * sweep after the release must still find them.
 */

import { createHash } from 'node:crypto';
import type { DatabaseProvider } from '@/lib/database';
import type { RetentionBatchCursor, RetentionFilter, RetentionRedactField } from '@/lib/database/provider/types';
import type { PlanCaps } from './caps';
import { RETENTION_CLASSES, keptUntilDeleted, type RetentionClassId } from './classes';
import { recordDeletionsAhead } from './deletionMarks';
import { holdCovers, type RetentionHold } from './holds';
import { classMinDays, resolveClasses, type DaysSource, type RetentionPolicyInput } from './policy';
import './builtinRollups';
import { resolveRollupCoverage, type RollupCoverage } from './rollupCoverage';
import {
  getRetentionTargets,
  type RetentionCascade,
  type RetentionFileKind,
  type RetentionFileRef,
  type RetentionPhase,
  type RetentionRemover,
  type RetentionTarget,
} from './targets';

const DAY_MS = 86_400_000;
const EPOCH = new Date(0);

/** Classes a manual "older than" purge may not take below their minimum (audit trail, billing totals). */
const PURGE_FLOOR_CLASSES: ReadonlySet<RetentionClassId> = new Set(['audit', 'usage']);

/**
 * Classes a tenant's manual purge ("Clean now") never touches: the audit trail is append-only and leaves only through
 * its retention (the scheduled sweep) or a purge the platform operator runs (`npm run retention:purge`), which still
 * stops at the floor.
 */
export const OPERATOR_PURGE_CLASSES: ReadonlySet<RetentionClassId> = new Set(['audit']);

/** Who asked for a manual purge. */
export type PurgeOrigin = 'tenant' | 'operator';

export type RetentionMode = { kind: 'policy' } | { kind: 'olderThan'; days: number };

export interface PlanOptions {
  mode: RetentionMode;
  /**
   * A manual purge, and who asked for it. Unset: the scheduled sweep (or a preview of a policy). An "older than" run
   * is always a manual purge and counts as the tenant's unless the operator is named.
   */
  purgeBy?: PurgeOrigin;
  /** Only these classes (all when omitted). */
  classes?: RetentionClassId[];
  /** Only this project's rows; targets without a project field are skipped. */
  projectId?: string;
  /** Active legal holds: their rows are left out of the plan. */
  holds?: RetentionHold[];
  now?: Date;
  /** The tenant's plan caps in force (./planCaps.ts); none on-prem. Policy durations are clamped to them. */
  planCaps?: PlanCaps | null;
  /**
   * Whether a class's items act in the run the plan is for (all when omitted). A redaction stops at the delete
   * cut-off of the same rows only when that delete acts; otherwise the older rows would keep their content.
   */
  acts?: (cls: RetentionClassId) => boolean;
  /**
   * How far each rollup named by a target's `rolledUpInto` is built (resolveRollupCoverage). A rollup missing
   * here covers nothing, so the deletes of its raw rows are held: callers that act use `planWorkForTenant`.
   */
  rollupCoverage?: RollupCoverage;
}

/** Where an item's days come from: the class's policy source, a manual purge, or a fixed duration. */
export type RetentionDaysSource = DaysSource | 'purge' | 'fixed';

export interface RetentionWorkItem {
  key: string;
  targetId: string;
  collection: string;
  label: string;
  class: RetentionClassId;
  action: 'delete' | 'redact';
  days: number;
  source: RetentionDaysSource;
  filter: RetentionFilter;
  fields?: RetentionRedactField[];
  cascade?: RetentionCascade;
  /** Delete items whose rows go through a service (targets.ts `remove`). */
  remove?: RetentionRemover;
  /** The rows' stored files, which go before the rows (delete) or before the pointer is cleared (redact). */
  files?: RetentionFileRef;
  /** Redact items of a policy run: where the watermark is kept (`<key>:files` when the item removes files). */
  watermarkKey?: string;
  /** A delete whose cut-off was moved back to this rollup's coverage (to the epoch: it deletes nothing). */
  heldBy?: string;
  /** Legal holds that took projects out of this item's scope (it reads its watermark but does not move it). */
  holdIds?: string[];
}

export interface RetentionItemResult {
  key: string;
  targetId: string;
  collection: string;
  class: RetentionClassId;
  action: 'delete' | 'redact';
  days: number;
  /** The cut-off: rows older than this (and, when set, not older than `after`). ISO 8601. */
  before: string;
  after?: string;
  /** Rows deleted or redacted (counted, previewed or `dryRun`: rows that would be). */
  affected: number;
  /** Child rows deleted with them (trace events). */
  cascaded: number;
  /** Stored files removed (counted: rows that point at a file, an upper bound). */
  files: number;
  /** Rows whose file a hold kept (the row and the pointer stay too). */
  filesHeld: number;
  /** Rows whose file could not be removed (the row and the pointer stay; the next run tries again). */
  filesFailed: number;
  /** A run's item that only counted: its class is not enforced. */
  dryRun?: true;
  /** See RetentionWorkItem.heldBy. */
  heldBy?: string;
  error?: string;
}

export interface RetentionRunResult {
  /** Every item ran to the end (no budget cut, no cancel). */
  done: boolean;
  cancelled: boolean;
  /** No item acted: the run only counted. */
  dryRun: boolean;
  /** Rows (and cascaded child rows) the run deleted. */
  deleted: number;
  /** Rows the run cleared the content of. */
  redacted: number;
  /** Stored files removed. */
  files: number;
  /** Rows the items of classes not enforced would delete (child rows not counted). */
  wouldDelete: number;
  /** Rows the items of classes not enforced would redact. */
  wouldRedact: number;
  items: RetentionItemResult[];
  errors: number;
  /**
   * Cleanups of rows an earlier run claimed (./pendingCleanup.ts), per target that had any: finished, or failed again
   * (still owed, each counted in `errors`). `error`: the target's resume itself failed.
   */
  resumed?: RetentionResumeResult[];
}

export interface RetentionResumeResult {
  targetId: string;
  finished: number;
  failed: number;
  error?: string;
}

/** Rows of the item's scope with a time in [after, before) hold no content. `after: null`: every row before `before`. */
export interface Watermark {
  before: string;
  after: string | null;
}

export interface WatermarkStore {
  /** Anything that is not a `Watermark` (a value from an older version) counts as no watermark. */
  get(key: string): Promise<unknown>;
  set(key: string, mark: Watermark): Promise<void>;
}

function readWatermark(value: unknown): { before: Date; after: Date | null } | null {
  if (!value || typeof value !== 'object') return null;
  const { before, after } = value as Record<string, unknown>;
  const b = typeof before === 'string' ? new Date(before) : null;
  const a = typeof after === 'string' ? new Date(after) : after === null ? null : undefined;
  if (!b || Number.isNaN(b.getTime()) || a === undefined || (a && Number.isNaN(a.getTime()))) return null;
  return { before: b, after: a };
}

/**
 * What became of a row's file:
 *   removed  the object and its file record are gone;
 *   gone     nothing was stored (or it is gone already);
 *   kept     the file is not the row's own (a file a job only read): it stays;
 *   held     a hold keeps it: the row and the pointer stay too.
 * A failure throws: the row and the pointer stay.
 */
export type RetentionFileOutcome = 'removed' | 'gone' | 'kept' | 'held';

export interface RetentionFileRemover {
  /** `row`: the target's `rowFields`; `rowId`: the row's id. */
  remove(kind: RetentionFileKind, pointer: unknown, row: Record<string, unknown>, rowId: string): Promise<RetentionFileOutcome>;
}

export interface RunOptions {
  /** Count instead of act, except for the classes in `enforce`. */
  dryRun: boolean;
  /** With `dryRun`: classes that act anyway (`RETENTION_ENFORCE_CLASSES`, a pilot tenant's classes). */
  enforce?: ReadonlySet<RetentionClassId>;
  batchSize: number;
  /** Epoch ms after which no new batch starts. */
  deadline: number;
  isCancelled?: () => Promise<boolean>;
  onProgress?: (result: RetentionRunResult) => Promise<void> | void;
  watermarks?: WatermarkStore;
  /** The tenant being swept: what a target that deletes through a service (`remove`) needs. */
  tenant?: { tenantDbName: string; tenantId: string };
  /** Where each item's walk over its rows that point at a file is. Without it every run walks them all from the first row. */
  fileCursors?: FileCursorStore;
  /**
   * The sweep this run is a slice of, as a number that grows from one sweep to the next (the scheduler's hour).
   * A walk that ended in this sweep or a later one is not walked again. Without it (a purge's own cursors) a walk
   * that ended is never walked again through the same cursors.
   */
  sweep?: number;
  /** Removes the stored files of items that have them. Without it such rows stay, and their items report an error. */
  files?: RetentionFileRemover;
}

/**
 * Where an item's walk over its rows that point at a file is: after this row id, or ended in this sweep. The walk
 * starts at the first row and ends after the last one.
 */
export type FileWalk = { after: string } | { done: number };

/** Keyed by the item's key. */
export interface FileCursorStore {
  /** A `FileWalk`. Anything else counts as none: a walk from the first row. */
  get(key: string): Promise<unknown>;
  set(key: string, walk: FileWalk): Promise<void>;
}

function scopeHash(values: string[]): string {
  return createHash('sha256').update([...values].sort().join(',')).digest('hex').slice(0, 12);
}

/**
 * The key a redaction keeps its watermark under. A watermark says that the rows of its range hold none of the phase's
 * fields, so it belongs to that definition: a phase that clears another field (or clears it differently, or keeps
 * another value) is a different redaction and starts without a watermark, so its first sweep looks again at every row
 * before its cut-off. A watermark of the old definition is never read again and expires.
 */
export function redactionWatermarkKey(
  key: string,
  target: Pick<RetentionTarget, 'collection' | 'timeField'>,
  fields: readonly RetentionRedactField[],
): string {
  const definition = [
    `table=${target.collection}`,
    `time=${target.timeField}`,
    ...fields.map((f) => `field=${f.field}:${f.clearTo}${f.keepAs ? `>${f.keepAs.field}:${f.keepAs.derive}` : ''}`).sort(),
  ];
  return `${key}:${createHash('sha256').update(definition.join('\n')).digest('hex').slice(0, 12)}`;
}

function minusDays(now: Date, days: number): Date {
  return new Date(now.getTime() - days * DAY_MS);
}

type ProjectScope = Pick<RetentionFilter, 'projectIn' | 'projectNotIn'>;

/**
 * The classes of data a phase destroys, for holds. A redaction clears its own class. A row delete also destroys
 * what the row carries (its content) and what goes with it (cascade children): a hold on `content` keeps the rows
 * whose content it holds.
 */
function destroyedClasses(target: RetentionTarget, phase: RetentionPhase, all: RetentionTarget[]): RetentionClassId[] {
  if (phase.action === 'redact') return [phase.class];
  const out = new Set<RetentionClassId>([phase.class, ...target.phases.map((p) => p.class)]);
  for (const child of target.cascade?.children ?? []) {
    for (const t of all) {
      if (t.collection === child.collection) t.phases.forEach((p) => out.add(p.class));
    }
  }
  return [...out];
}

/**
 * The scope left once the holds on these classes are taken out: `null` when nothing is left. `holdIds` names the
 * holds that changed it (none when the scope already left their projects out).
 */
function applyHolds(
  holds: RetentionHold[],
  classes: RetentionClassId[],
  projectScoped: boolean,
  scope: ProjectScope,
): { scope: ProjectScope; holdIds: string[] } | null {
  const covering = holds.filter((hold) => classes.some((cls) => holdCovers(hold, cls)));
  if (covering.length === 0) return { scope, holdIds: [] };
  if (covering.some((hold) => hold.scope.kind === 'tenant')) return null;
  // Rows of a collection without projects cannot be told apart: the whole class waits.
  if (!projectScoped) return null;
  const projectOf = (hold: RetentionHold) => (hold.scope.kind === 'project' ? hold.scope.projectId : '');
  if (scope.projectIn) {
    const holdIds = covering.filter((hold) => scope.projectIn!.includes(projectOf(hold))).map((hold) => hold.id);
    const rest = scope.projectIn.filter((id) => !covering.some((hold) => projectOf(hold) === id));
    if (rest.length === 0) return null;
    return { scope: { projectIn: rest }, holdIds };
  }
  const excluded = new Set(scope.projectNotIn ?? []);
  const adding = covering.filter((hold) => !excluded.has(projectOf(hold)));
  if (adding.length === 0) return { scope, holdIds: [] };
  return {
    scope: { projectNotIn: [...new Set([...(scope.projectNotIn ?? []), ...adding.map(projectOf)])] },
    holdIds: adding.map((hold) => hold.id),
  };
}

function sameProjectScope(a: RetentionFilter, b: RetentionFilter): boolean {
  const key = (filter: RetentionFilter) => JSON.stringify([
    filter.projectIn ? [...filter.projectIn].sort() : null,
    filter.projectNotIn ? [...filter.projectNotIn].sort() : null,
  ]);
  return key(a) === key(b);
}

/** The work a run would do, in the order it does it. */
export function planWork(policy: RetentionPolicyInput, options: PlanOptions): RetentionWorkItem[] {
  const now = options.now ?? new Date();
  const only = options.classes ? new Set(options.classes) : null;
  const tenantDays = resolveClasses(policy, undefined, options.planCaps);
  const holds = (options.holds ?? []).filter((hold) => hold.releasedAt === null);
  const items: RetentionWorkItem[] = [];
  const targets = getRetentionTargets();
  const purgeBy = options.purgeBy ?? (options.mode.kind === 'olderThan' ? 'tenant' : undefined);

  for (const target of targets) {
    if (options.projectId && !target.projectField) continue;
    target.phases.forEach((phase, index) => {
      if (only && !only.has(phase.class)) return;
      if (purgeBy === 'tenant' && OPERATOR_PURGE_CLASSES.has(phase.class)) return;
      // Fixed durations (destruction records) are never purged by hand, in either mode and by anyone: only the
      // scheduled sweep (no `purgeBy`) ages them out.
      if (phase.fixedDays && purgeBy) return;
      const destroys = holds.length > 0 ? destroyedClasses(target, phase, targets) : [];

      const files = target.files && (phase.action === 'delete' || phase.class === target.files.clearWith) ? target.files : undefined;
      const base = {
        targetId: target.id,
        collection: target.collection,
        label: target.label,
        class: phase.class,
        action: phase.action,
        fields: phase.fields,
        cascade: phase.action === 'delete' ? target.cascade : undefined,
        ...(phase.action === 'delete' && target.remove ? { remove: target.remove } : {}),
        ...(files ? { files } : {}),
      };
      const where = [...(target.guard ?? []), ...(phase.where ?? [])];
      // A redaction remembers how far it got (a watermark) only when no row state decides it. Under a guard, a row it
      // skipped (a running job, a callback still owed) can become redactable later and must be found again: such a
      // redaction rescans its window, already-cleared rows excluded.
      const remembers = phase.action === 'redact' && where.length === 0 && options.mode.kind === 'policy' && !options.projectId;
      const push = (scopeKey: string, { days: requested, source }: { days: number; source: RetentionDaysSource }, planned: ProjectScope) => {
        // A policy number of "until the user deletes it": nothing ages out in this scope.
        if (!phase.fixedDays && options.mode.kind === 'policy' && keptUntilDeleted(phase.class, requested)) return;
        const held = applyHolds(holds, destroys, Boolean(target.projectField), planned);
        if (!held) return;
        const { scope, holdIds } = held;
        const key = `${target.id}:${index}:${scopeKey}`;
        // A phase with its own floor (the session event log) never acts sooner, in a policy run or a manual purge.
        const days = Math.max(requested, phase.minDays ?? 0);
        let before = minusDays(now, days);
        let heldBy: string | undefined;
        if (phase.action === 'delete' && target.rolledUpInto) {
          const covered = options.rollupCoverage?.[target.rolledUpInto] ?? EPOCH;
          if (covered < before) {
            before = covered;
            heldBy = target.rolledUpInto;
          }
        }
        items.push({
          ...base,
          key,
          days,
          source,
          filter: {
            timeField: target.timeField,
            before,
            ...(target.projectField && (scope.projectIn || scope.projectNotIn) ? { projectField: target.projectField, ...scope } : {}),
            ...(where.length > 0 ? { where } : {}),
          },
          // An item that removes files keeps its own watermark: one the same redaction set before it removed
          // files covers rows whose files are still stored.
          ...(remembers ? { watermarkKey: `${redactionWatermarkKey(key, target, phase.fields ?? [])}${files ? ':files' : ''}` } : {}),
          ...(heldBy ? { heldBy } : {}),
          ...(holdIds.length > 0 ? { holdIds } : {}),
        });
      };

      if (options.mode.kind === 'olderThan') {
        // User-facing history (chat) is purged only when the purge names its class: "everything older than 30 days"
        // means the logs, not every user's conversations.
        if (RETENTION_CLASSES[phase.class].untilDeleted && !only?.has(phase.class)) return;
        const floor = PURGE_FLOOR_CLASSES.has(phase.class) ? classMinDays(phase.class) : 0;
        const purge = { days: Math.max(options.mode.days, floor), source: 'purge' as const };
        if (options.projectId) push(`p-${options.projectId}`, purge, { projectIn: [options.projectId] });
        else push('all', purge, {});
        return;
      }

      if (phase.fixedDays) {
        push('all', { days: phase.fixedDays(), source: 'fixed' }, {});
        return;
      }
      if (options.projectId) {
        push(`p-${options.projectId}`, resolveClasses(policy, options.projectId, options.planCaps)[phase.class], { projectIn: [options.projectId] });
        return;
      }
      const overriding = target.projectField
        ? Object.keys(policy.projects).filter((id) => policy.projects[id][phase.class] !== undefined)
        : [];
      if (overriding.length === 0) {
        push('all', tenantDays[phase.class], {});
        return;
      }
      push(`rest-${scopeHash(overriding)}`, tenantDays[phase.class], { projectNotIn: overriding });
      for (const projectId of overriding) {
        push(`p-${projectId}`, resolveClasses(policy, projectId, options.planCaps)[phase.class], { projectIn: [projectId] });
      }
    });
  }

  // Rows past the delete cut-off of the same target and scope are deleted first: redaction (and its count) stops
  // there. Not when that delete only counts, or when a hold changed the delete's scope: those rows stay, so their
  // content must still be cleared.
  const acts = options.acts ?? (() => true);
  const deletes = new Map(items.filter((i) => i.action === 'delete').map((i) => [i.key.replace(/^([^:]+):\d+:/, '$1:'), i]));
  for (const item of items) {
    if (item.action !== 'redact') continue;
    const del = deletes.get(item.key.replace(/^([^:]+):\d+:/, '$1:'));
    if (del && acts(del.class) && del.filter.before < item.filter.before && sameProjectScope(del.filter, item.filter)) {
      item.filter = { ...item.filter, after: del.filter.before };
    }
  }

  return [...items.filter((i) => i.action === 'delete'), ...items.filter((i) => i.action === 'redact')];
}

/**
 * `planWork` with the coverage of every rollup a target names, read from the tenant database. Coverage is read as of
 * `coverageAt` (default `now`): a purge keeps the cut-off of its request but sees the rollup as it is.
 */
export async function planWorkForTenant(
  db: DatabaseProvider,
  policy: RetentionPolicyInput,
  options: Omit<PlanOptions, 'rollupCoverage'> & { coverageAt?: Date },
): Promise<RetentionWorkItem[]> {
  const { coverageAt, ...plan } = options;
  const rollups = getRetentionTargets().flatMap((t) => (t.rolledUpInto ? [t.rolledUpInto] : []));
  const rollupCoverage = await resolveRollupCoverage(db, rollups, coverageAt ?? plan.now);
  return planWork(policy, { ...plan, rollupCoverage });
}

/** Rows each item would touch now. */
export async function countWork(db: DatabaseProvider, items: RetentionWorkItem[]): Promise<RetentionItemResult[]> {
  const results: RetentionItemResult[] = [];
  for (const item of items) results.push(await countItem(db, item));
  return results;
}

async function countItem(db: DatabaseProvider, item: RetentionWorkItem): Promise<RetentionItemResult> {
  const result = emptyItemResult(item);
  try {
    result.affected = item.action === 'redact'
      ? await db.retentionCountRedactable(item.collection, item.filter, item.fields ?? [])
      : await db.retentionCount(item.collection, item.filter);
    if (item.files) result.files = await db.retentionCount(item.collection, withFile(item.filter, item.files, true));
  } catch (err) {
    result.error = errorMessage(err);
  }
  return result;
}

function emptyItemResult(item: RetentionWorkItem, filter: RetentionFilter = item.filter): RetentionItemResult {
  return {
    key: item.key,
    targetId: item.targetId,
    collection: item.collection,
    class: item.class,
    action: item.action,
    days: item.days,
    before: filter.before.toISOString(),
    ...(filter.after ? { after: filter.after.toISOString() } : {}),
    affected: 0,
    cascaded: 0,
    files: 0,
    filesHeld: 0,
    filesFailed: 0,
    ...(item.heldBy ? { heldBy: item.heldBy } : {}),
  };
}

function errorMessage(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

/** The filter narrowed to rows that point at a file (`true`) or do not (`false`). */
function withFile(filter: RetentionFilter, files: RetentionFileRef, present: boolean): RetentionFilter {
  return { ...filter, where: [...(filter.where ?? []), { field: files.field, present }] };
}

interface FileBatch {
  /** Rows deleted (delete items) or pointers cleared (redact items). */
  rows: number;
  removed: number;
  held: number;
  failed: number;
  error?: string;
  /** The id of the last row read; null when none was left after the cursor. */
  last: string | null;
}

/**
 * One batch of rows that point at a file, in id order after `after`: the file
 * first, then the row (delete) or the pointer (redact). A row whose file stays
 * keeps its row and its pointer; the walk goes on after it.
 */
async function fileBatch(
  db: DatabaseProvider,
  item: RetentionWorkItem & { files: RetentionFileRef },
  filter: RetentionFilter,
  limit: number,
  remover: RetentionFileRemover | undefined,
  after: string | null,
): Promise<FileBatch> {
  const { files } = item;
  const out: FileBatch = { rows: 0, removed: 0, held: 0, failed: 0, last: null };
  const rows = await db.retentionSelectRows(
    item.collection,
    withFile(filter, files, true),
    [files.field, ...files.rowFields],
    limit,
    after ?? undefined,
  );
  if (rows.length === 0) return out;
  out.last = rows[rows.length - 1].id;

  const done: string[] = [];
  for (const row of rows) {
    try {
      if (!remover) throw new Error('No file remover: rows that point at a stored file are left as they are');
      const outcome = await remover.remove(files.kind, row.values[files.field], row.values, row.id);
      if (outcome === 'held') {
        out.held += 1;
        continue;
      }
      if (outcome === 'removed') out.removed += 1;
      done.push(row.id);
    } catch (err) {
      out.failed += 1;
      out.error ??= errorMessage(err);
    }
  }
  out.rows = item.action === 'delete'
    ? await db.retentionDeleteByIds(item.collection, done)
    : await db.retentionClearByIds(item.collection, done, [{ field: files.field, clearTo: 'null' }]);
  return out;
}

/** A stored walk: after a row id, ended in `sweep` (or a later sweep), or none (from the first row). */
function readFileWalk(value: unknown, sweep: number): { after: string | null } | 'done' {
  if (value && typeof value === 'object') {
    const { after, done } = value as Record<string, unknown>;
    if (typeof after === 'string' && after.length > 0) return { after };
    if (typeof done === 'number' && done >= sweep) return 'done';
  }
  return { after: null };
}

async function deleteBatch(
  db: DatabaseProvider,
  item: RetentionWorkItem,
  limit: number,
  tenant: RunOptions['tenant'],
): Promise<{ affected: number; cascaded: number; more: boolean }> {
  if (item.remove) {
    if (!tenant) throw new Error(`${item.targetId} is deleted through its service and needs the tenant`);
    // The cleanups an earlier run left unfinished are not this batch's: runWork resumes them first (resumeCleanups).
    const ids = await db.retentionSelectValues(item.collection, item.filter, '_id', limit);
    if (ids.length === 0) return { affected: 0, cascaded: 0, more: false };
    // The filter goes along: the remover deletes a row only while it still matches it (a row may change after this read).
    const removed = await item.remove.remove(ids, { db, ...tenant, filter: item.filter });
    // A batch the service could not delete at all would be selected again: stop rather than spin.
    return { affected: removed.deleted, cascaded: removed.cascaded, more: ids.length >= limit && removed.deleted > 0 };
  }
  if (item.cascade) {
    const values = await db.retentionSelectValues(item.collection, item.filter, item.cascade.parentField, limit);
    if (values.length > 0) {
      // Children first: a crash in between leaves a parent that the next batch finds again.
      let cascaded = 0;
      for (const child of item.cascade.children) {
        cascaded += await db.retentionDeleteWhereIn(child.collection, child.field, values);
      }
      const affected = await db.retentionDeleteWhereIn(item.collection, item.cascade.parentField, values);
      return { affected, cascaded, more: true };
    }
  }
  // Rows without a parent id (or no cascade at all).
  const affected = await db.retentionDeleteBatch(item.collection, item.filter, limit);
  return { affected, cascaded: 0, more: affected >= limit };
}

/** Whether a class's items act in a run: every class outside a dry run, otherwise only the enforced ones. */
export function classActs(dryRun: boolean, enforce?: ReadonlySet<RetentionClassId>): (cls: RetentionClassId) => boolean {
  return (cls) => !dryRun || Boolean(enforce?.has(cls));
}

/**
 * Runs the items until done, out of time or cancelled. A failing item is
 * recorded and skipped; the others still run. Items of a class that does not
 * act (dry run, not enforced) are counted instead.
 */
/**
 * Finishes the cleanups an earlier run left owed (./pendingCleanup.ts) for every target deleted through a service
 * whose class acts in this run. Their rows are gone, so no item selects them again; they are resumed whatever this run
 * planned (a class kept until deleted plans no item, yet a purge may have claimed rows of it). At most half the time
 * left, so the run's own deletes always get the rest. A record that fails again stays owed and counts as an error; it
 * stops neither the other records nor the items.
 */
async function resumeCleanups(
  db: DatabaseProvider,
  tenant: NonNullable<RunOptions['tenant']>,
  acts: (cls: RetentionClassId) => boolean,
  options: RunOptions,
  result: RetentionRunResult,
): Promise<void> {
  const deadline = Date.now() + Math.max(0, options.deadline - Date.now()) / 2;
  for (const target of getRetentionTargets()) {
    const resume = target.remove?.resume;
    const cls = target.phases.find((phase) => phase.action === 'delete')?.class;
    if (!resume || !cls || !acts(cls)) continue;
    let outcome: RetentionResumeResult;
    try {
      outcome = { targetId: target.id, ...await resume({ db, ...tenant }, { pageSize: options.batchSize, deadline }) };
    } catch (err) {
      outcome = { targetId: target.id, finished: 0, failed: 0, error: errorMessage(err) };
    }
    if (outcome.finished === 0 && outcome.failed === 0 && !outcome.error) continue;
    (result.resumed ??= []).push(outcome);
    result.errors += outcome.failed + (outcome.error ? 1 : 0);
  }
}

export async function runWork(db: DatabaseProvider, items: RetentionWorkItem[], options: RunOptions): Promise<RetentionRunResult> {
  const acts = classActs(options.dryRun, options.enforce);
  const result: RetentionRunResult = {
    done: false,
    cancelled: false,
    dryRun: options.dryRun && !items.some((item) => acts(item.class)),
    deleted: 0,
    redacted: 0,
    files: 0,
    wouldDelete: 0,
    wouldRedact: 0,
    items: [],
    errors: 0,
  };

  if (options.tenant) await resumeCleanups(db, options.tenant, acts, options, result);

  // How far the deletes are about to go, recorded before any of them (./deletionMarks.ts): a history line must not move
  // back behind rows already gone. If it cannot be recorded, nothing is deleted.
  await recordDeletionsAhead(
    db,
    items
      .filter((item) => item.action === 'delete' && acts(item.class))
      .map((item) => ({ class: item.class, before: item.filter.before, scope: item.filter })),
  );

  for (const item of items) {
    if (!acts(item.class)) {
      const counted: RetentionItemResult = { ...await countItem(db, item), dryRun: true };
      result.items.push(counted);
      if (counted.error) result.errors += 1;
      else if (item.action === 'delete') result.wouldDelete += counted.affected;
      else result.wouldRedact += counted.affected;
      continue;
    }

    let filter = item.filter;
    // The lower end of what is clean once this item finishes: its own, or the watermark's when the two ranges join.
    let cleanFrom: Date | null = item.filter.after ?? null;
    if (item.watermarkKey && options.watermarks) {
      // A failed read is this item's error, like any other: the run goes on, and what earlier items deleted stays in
      // the result (the caller's records and the audit receipt depend on it).
      let stored: unknown;
      try {
        stored = await options.watermarks.get(item.watermarkKey);
      } catch (err) {
        result.items.push({ ...emptyItemResult(item), error: errorMessage(err) });
        result.errors += 1;
        continue;
      }
      const mark = readWatermark(stored);
      const lower = item.filter.after;
      // Usable only when it reaches down to this item's lower end: a mark left by a clamped redaction says nothing
      // about the rows below that clamp.
      if (mark && (mark.after === null || (lower !== undefined && mark.after <= lower))) {
        if (mark.before >= filter.before) {
          result.items.push(emptyItemResult(item, { ...filter, after: mark.before }));
          continue;
        }
        if (!lower || mark.before > lower) filter = { ...filter, after: mark.before };
        if (!lower || mark.before >= lower) cleanFrom = mark.after;
      }
    }
    const itemResult = emptyItemResult(item, filter);
    result.items.push(itemResult);

    // Out of time or cancelled: the run stops after this item's result is filled in.
    let stopped = false;
    try {
      let fileError: string | undefined;
      // Rows that point at a file first; the rest after (a row whose file stays is not deleted).
      const cursors = item.files ? options.fileCursors : undefined;
      const sweep = options.sweep ?? 0;
      // The walk goes on where the last run stopped, or is left out when it already ended in this sweep.
      const walk = cursors ? readFileWalk(await cursors.get(item.key), sweep) : { after: null };
      let filesLeft = Boolean(item.files) && walk !== 'done';
      let after = walk === 'done' ? null : walk.after;
      // Only a whole walk in this run, from the first row, can vouch for the watermark.
      const wholeWalk = !item.files || (filesLeft && after === null);
      let more = true;
      while (more) {
        if (Date.now() >= options.deadline) {
          stopped = true;
          break;
        }
        if (options.isCancelled && await options.isCancelled()) {
          result.cancelled = true;
          stopped = true;
          break;
        }
        if (filesLeft && item.files) {
          const batch = await fileBatch(db, { ...item, files: item.files }, filter, options.batchSize, options.files, after);
          itemResult.files += batch.removed;
          itemResult.filesHeld += batch.held;
          itemResult.filesFailed += batch.failed;
          result.files += batch.removed;
          fileError ??= batch.error;
          if (item.action === 'delete') {
            itemResult.affected += batch.rows;
            result.deleted += batch.rows;
          }
          if (batch.last !== null) after = batch.last;
          else filesLeft = false;
          await cursors?.set(item.key, after !== null && filesLeft ? { after } : { done: sweep });
        } else if (item.action === 'redact') {
          const cursor: RetentionBatchCursor = {};
          const n = await db.retentionRedactBatch(item.collection, filter, item.fields ?? [], options.batchSize, cursor);
          itemResult.affected += n;
          result.redacted += n;
          // A full page picked may have more after it, even when some of it was left (it no longer matched).
          more = Math.max(n, cursor.picked ?? 0) >= options.batchSize;
          // The rows before the last one this batch cleared hold no content any more: the next batch starts there
          // instead of reading them again (they still match the time range).
          if (cursor.after && (!filter.after || cursor.after > filter.after)) filter = { ...filter, after: cursor.after };
        } else {
          const rest = item.files ? withFile(filter, item.files, false) : filter;
          const batch = await deleteBatch(db, { ...item, filter: rest }, options.batchSize, options.tenant);
          itemResult.affected += batch.affected;
          itemResult.cascaded += batch.cascaded;
          result.deleted += batch.affected + batch.cascaded;
          more = batch.more;
        }
        await options.onProgress?.(result);
      }
      // Reported by the run that met them, even one cut short: the walk does not come back to those rows this sweep.
      if (itemResult.filesFailed > 0) {
        throw new Error(`${itemResult.filesFailed} stored file(s) could not be removed: ${fileError ?? 'unknown error'}`);
      }
      // Rows whose file a hold kept, or that a legal hold took out of the item, still hold content below the
      // cut-off: the next run must look at them again.
      if (!stopped && wholeWalk && item.watermarkKey && options.watermarks && itemResult.filesHeld === 0 && !item.holdIds) {
        await options.watermarks.set(item.watermarkKey, {
          before: item.filter.before.toISOString(),
          after: cleanFrom ? cleanFrom.toISOString() : null,
        });
      }
    } catch (err) {
      itemResult.error = errorMessage(err);
      result.errors += 1;
    }
    if (stopped) return result;
  }

  result.done = true;
  return result;
}

export interface ClassTotals {
  deleted: number;
  redacted: number;
  /** The class was not enforced: rows its items would delete or redact. */
  wouldDelete?: number;
  wouldRedact?: number;
}

/** Per-class totals for the retention page and the destruction record. */
export function totalsByClass(items: RetentionItemResult[]): Partial<Record<RetentionClassId, ClassTotals>> {
  const out: Partial<Record<RetentionClassId, ClassTotals>> = {};
  for (const item of items) {
    const entry = out[item.class] ?? { deleted: 0, redacted: 0 };
    if (item.dryRun) {
      if (item.action === 'delete') entry.wouldDelete = (entry.wouldDelete ?? 0) + item.affected;
      else entry.wouldRedact = (entry.wouldRedact ?? 0) + item.affected;
    } else if (item.action === 'delete') {
      entry.deleted += item.affected + item.cascaded;
    } else {
      entry.redacted += item.affected;
    }
    out[item.class] = entry;
  }
  return out;
}

/**
 * The per-target lines of a destruction record: what each item touched and its cut-off. Items that touched nothing
 * and did not fail are left out.
 */
export function recordTargets(items: RetentionItemResult[]): Array<Record<string, unknown>> {
  return items
    .filter((item) => item.affected > 0 || item.cascaded > 0 || item.error)
    .map((item) => ({
      target: item.targetId,
      // `all`, `p-<projectId>` (a project's own duration) or `rest-<hash>` (every row outside those projects).
      scope: item.key.split(':').slice(2).join(':'),
      class: item.class,
      action: item.action,
      days: item.days,
      before: item.before,
      ...(item.after ? { after: item.after } : {}),
      ...(item.dryRun ? { dryRun: true, would: item.affected } : { affected: item.affected }),
      ...(item.cascaded ? { cascaded: item.cascaded } : {}),
      ...(item.error ? { error: item.error } : {}),
    }));
}
