/**
 * The history line of a retention class: the instant from which a report may read a class's raw rows (they are all
 * still there), so the days before it come from a rollup.
 *
 * Raw rows older than the class's cut-off may already be deleted. The cut-off is the latest of: the policy cut-off (now −
 * the shortest duration of the class among the tenant and the projects the report covers, within the plan caps the
 * sweeps delete under), a manual purge of the class (its destruction record, or the purge running now), and how far
 * the class was already deleted (./deletionMarks.ts: recorded before each delete, so raising a duration or removing a
 * shorter project override does not move the line back behind rows already gone). The line is the first UTC midnight
 * at or after that cut-off plus a safety margin, so a day is read whole from one side and rows near the cut-off are
 * never read from a table a sweep may be deleting.
 *
 * Deletions made before the marks existed are not recorded: a duration raised before then leaves the rows the shorter
 * one deleted missing until the line passes them.
 */

import type { DatabaseProvider } from '@/lib/database';
import type { RetentionClassId } from './classes';
import { classDeletedThrough } from './deletionMarks';
import { capsDeletingUnder } from './planCaps';
import { loadPolicy, resolveClasses } from './policy';
import { getPurgeStatus, type PurgeRequest } from './scheduler';

const DAY_MS = 86_400_000;
/** Destruction records read for manual purges (a purge is a rare, manual action). */
const PURGE_RECORDS_READ = 500;
/** Default margin after the cut-off. */
export const HISTORY_LINE_SAFETY_MS = 6 * 3_600_000;

function ceilUtcDay(ms: number): number {
  const day = Math.floor(ms / DAY_MS) * DAY_MS;
  return day === ms ? ms : day + DAY_MS;
}

function purgeCutoffMs(request: PurgeRequest | undefined, requestedAt: unknown, cls: RetentionClassId): number | null {
  if (!request || request.mode?.kind !== 'olderThan' || !Number.isFinite(request.mode.days)) return null;
  if (request.classes && !request.classes.includes(cls)) return null;
  const at = typeof requestedAt === 'string' ? Date.parse(requestedAt) : Number.NaN;
  return Number.isFinite(at) ? at - request.mode.days * DAY_MS : null;
}

/** Cut-offs of the manual purges of `cls` that deleted (or are deleting) rows newer than `sinceMs`. */
async function purgeCutoffs(
  db: DatabaseProvider,
  tenantDbName: string,
  cls: RetentionClassId,
  sinceMs: number,
): Promise<Array<{ projectId?: string; cutoffMs: number }>> {
  const out: Array<{ projectId?: string; cutoffMs: number }> = [];
  const add = (request: PurgeRequest | undefined, requestedAt: unknown) => {
    const cutoffMs = purgeCutoffMs(request, requestedAt, cls);
    if (cutoffMs !== null && cutoffMs > sinceMs) {
      out.push({ ...(request?.projectId ? { projectId: request.projectId } : {}), cutoffMs });
    }
  };
  // A purge's record is written when it ends and is created after it was asked for: only records from the policy
  // cut-off on can hold a later cut-off.
  const records = await db.listAuditLogs({ service: 'retention', q: 'retention.purge', from: new Date(sinceMs), limit: PURGE_RECORDS_READ });
  for (const record of records) {
    if (record.event !== 'retention.purge') continue;
    const meta = (record.metadata ?? {}) as { request?: PurgeRequest; requestedAt?: unknown };
    add(meta.request, meta.requestedAt);
  }
  // The purge running now has no record yet.
  const running = await getPurgeStatus(tenantDbName).catch(() => null);
  if (running) add(running.request, running.requestedAt);
  return out;
}

/** The history line of `cls` for one project, or for every project of the tenant (`projectId` omitted). */
export async function retentionHistoryLine(
  db: DatabaseProvider,
  tenantDbName: string,
  cls: RetentionClassId,
  projectId: string | undefined,
  now = new Date(),
  safetyMs = HISTORY_LINE_SAFETY_MS,
): Promise<Date> {
  const policy = await loadPolicy(db, now, false);
  // The durations the sweeps delete by: the policy within the plan caps (none on-prem).
  const caps = await capsDeletingUnder(db, now);
  let days = resolveClasses(policy, projectId || undefined, caps)[cls].days;
  if (!projectId) {
    for (const id of Object.keys(policy.projects)) days = Math.min(days, resolveClasses(policy, id, caps)[cls].days);
  }
  let cutoffMs = now.getTime() - days * DAY_MS;
  for (const purge of await purgeCutoffs(db, tenantDbName, cls, cutoffMs)) {
    if (projectId && purge.projectId && purge.projectId !== projectId) continue;
    cutoffMs = Math.max(cutoffMs, purge.cutoffMs);
  }
  const deleted = await classDeletedThrough(db, cls, projectId || undefined);
  if (deleted !== null) cutoffMs = Math.max(cutoffMs, deleted);
  return new Date(ceilUtcDay(cutoffMs + safetyMs));
}
