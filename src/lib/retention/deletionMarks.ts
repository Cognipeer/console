/**
 * How far retention has deleted: a high-water mark written BEFORE each delete and never lowered. History lines
 * (./historyLine.ts, the gateway reports' line) take it into account, so a line cannot move back behind rows that are
 * already gone when a duration is raised or a project override is removed.
 *
 * Kept in the IAM document store next to the policy (`retention_policies`):
 *
 *   'deleted-through'           { classes: { [class]: { all?, rest?: [{ before, except }], projects?: { [id]: before } } } }
 *       The engine's sweeps and purges (./engine.ts runWork), under the tenant's retention lock: one writer.
 *       `all`: rows of every project; `rest`: rows of every project except `except` (one entry per set of projects
 *       with an override, as the engine scopes its deletes); `projects`: the rows of one project.
 *   'deleted-through-entities'  { entities: { [key]: before } }
 *       Reapers of per-entity durations (the gateway request reaper: `appgw:<gatewayId>`), under their sweep lock.
 *
 * `before` is an ISO 8601 time: rows older than it may be gone. A mark can run ahead of the deletes (it is written
 * first, and a run cut short deletes less): readers then take a little more from a rollup than needed, never less.
 * Deletions made before these marks existed are not recorded.
 */

import type { DatabaseProvider } from '@/lib/database';
import type { RetentionClassId } from './classes';

const COLLECTION = 'retention_policies' as const;
const CLASS_DOC_ID = 'deleted-through';
const ENTITY_DOC_ID = 'deleted-through-entities';

/** One delete about to run: its class, its cut-off and its project scope (the engine's filter). */
export interface DeletionAhead {
  class: RetentionClassId;
  before: Date;
  scope: { projectIn?: string[]; projectNotIn?: string[] };
}

interface RestMark {
  before: string;
  except: string[];
}

interface ClassMarks {
  all?: string;
  rest?: RestMark[];
  projects?: Record<string, string>;
}

type MarksDb = Pick<DatabaseProvider, 'iamDocGet'>;
type MarksWriteDb = Pick<DatabaseProvider, 'iamDocGet' | 'iamDocPut'>;

function timeOf(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function later(candidate: string, current: string | undefined): boolean {
  const at = timeOf(candidate);
  if (at === null) return false;
  const was = timeOf(current);
  return was === null || at > was;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** The stored marks of every class; anything unreadable is dropped (a mark is only ever raised again). */
function readClasses(data: Record<string, unknown> | undefined): Record<string, ClassMarks> {
  const out: Record<string, ClassMarks> = {};
  if (!isRecord(data?.classes)) return out;
  for (const [cls, value] of Object.entries(data.classes)) {
    if (!isRecord(value)) continue;
    const marks: ClassMarks = {};
    if (timeOf(value.all) !== null) marks.all = value.all as string;
    if (Array.isArray(value.rest)) {
      const rest = value.rest
        .filter((item): item is Record<string, unknown> => isRecord(item) && timeOf(item.before) !== null && Array.isArray(item.except))
        .map((item) => ({ before: item.before as string, except: (item.except as unknown[]).filter((id): id is string => typeof id === 'string').sort() }));
      if (rest.length > 0) marks.rest = rest;
    }
    if (isRecord(value.projects)) {
      const projects: Record<string, string> = {};
      for (const [id, before] of Object.entries(value.projects)) if (timeOf(before) !== null) projects[id] = before as string;
      if (Object.keys(projects).length > 0) marks.projects = projects;
    }
    out[cls] = marks;
  }
  return out;
}

function sameSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/** Drops the `rest` entries another mark already covers: the same rows or more, deleted as far or further. */
function pruneRest(marks: ClassMarks): void {
  if (!marks.rest) return;
  const all = timeOf(marks.all) ?? Number.NEGATIVE_INFINITY;
  const kept = marks.rest.filter((entry, i, list) => {
    const before = timeOf(entry.before) ?? Number.NEGATIVE_INFINITY;
    if (before <= all) return false;
    return !list.some((other, j) => {
      if (j === i) return false;
      const otherBefore = timeOf(other.before) ?? Number.NEGATIVE_INFINITY;
      const covers = other.except.every((id) => entry.except.includes(id));
      // Of two identical entries, the first stays.
      return covers && (otherBefore > before || (otherBefore === before && (other.except.length < entry.except.length || j < i)));
    });
  });
  if (kept.length > 0) marks.rest = kept;
  else delete marks.rest;
}

/**
 * Records the deletes a run is about to make, before it makes any. Throws when the marks cannot be saved: the caller
 * then deletes nothing. A cut-off at or before the epoch (a delete held by its rollup) deletes nothing and is skipped.
 */
export async function recordDeletionsAhead(db: MarksWriteDb, deletions: DeletionAhead[], now = new Date()): Promise<void> {
  const acting = deletions.filter((d) => Number.isFinite(d.before.getTime()) && d.before.getTime() > 0);
  if (acting.length === 0) return;
  const classes = readClasses((await db.iamDocGet(COLLECTION, CLASS_DOC_ID))?.data);
  let changed = false;
  for (const deletion of acting) {
    const marks = (classes[deletion.class] ??= {});
    const before = deletion.before.toISOString();
    if (deletion.scope.projectIn?.length) {
      for (const id of deletion.scope.projectIn) {
        marks.projects ??= {};
        if (later(before, marks.projects[id])) {
          marks.projects[id] = before;
          changed = true;
        }
      }
    } else if (deletion.scope.projectNotIn?.length) {
      const except = [...new Set(deletion.scope.projectNotIn)].sort();
      const rest = (marks.rest ??= []);
      const entry = rest.find((item) => sameSet(item.except, except));
      if (!entry) {
        rest.push({ before, except });
        changed = true;
      } else if (later(before, entry.before)) {
        entry.before = before;
        changed = true;
      }
    } else if (later(before, marks.all)) {
      marks.all = before;
      changed = true;
    }
    pruneRest(marks);
  }
  if (changed) await db.iamDocPut(COLLECTION, CLASS_DOC_ID, { classes, updatedAt: now.toISOString() });
}

/**
 * How far `cls` may have been deleted (epoch ms), or null when nothing is recorded. For one project: the marks that
 * cover its rows. For the whole tenant (`projectId` omitted): the furthest mark of any scope.
 */
export async function classDeletedThrough(db: MarksDb, cls: RetentionClassId, projectId?: string): Promise<number | null> {
  const marks = readClasses((await db.iamDocGet(COLLECTION, CLASS_DOC_ID))?.data)[cls];
  if (!marks) return null;
  const times: Array<number | null> = [timeOf(marks.all)];
  for (const entry of marks.rest ?? []) {
    if (!projectId || !entry.except.includes(projectId)) times.push(timeOf(entry.before));
  }
  if (projectId) times.push(timeOf(marks.projects?.[projectId]));
  else for (const before of Object.values(marks.projects ?? {})) times.push(timeOf(before));
  const known = times.filter((t): t is number => t !== null);
  return known.length > 0 ? Math.max(...known) : null;
}

/** Records that the rows of one entity (`appgw:<gatewayId>`) before `before` are about to be deleted. Throws when it cannot. */
export async function recordEntityDeletionAhead(db: MarksWriteDb, key: string, before: Date, now = new Date()): Promise<void> {
  if (!Number.isFinite(before.getTime()) || before.getTime() <= 0) return;
  const data = (await db.iamDocGet(COLLECTION, ENTITY_DOC_ID))?.data;
  const entities: Record<string, string> = {};
  if (isRecord(data?.entities)) {
    for (const [id, value] of Object.entries(data.entities)) if (timeOf(value) !== null) entities[id] = value as string;
  }
  const iso = before.toISOString();
  if (!later(iso, entities[key])) return;
  entities[key] = iso;
  await db.iamDocPut(COLLECTION, ENTITY_DOC_ID, { entities, updatedAt: now.toISOString() });
}

/** How far each of `keys` may have been deleted (epoch ms); keys with nothing recorded are absent. */
export async function entityDeletedThrough(db: MarksDb, keys: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (keys.length === 0) return out;
  const data = (await db.iamDocGet(COLLECTION, ENTITY_DOC_ID))?.data;
  if (!isRecord(data?.entities)) return out;
  for (const key of keys) {
    const at = timeOf(data.entities[key]);
    if (at !== null) out.set(key, at);
  }
  return out;
}
