/**
 * Cleanup still owed for rows that a retention remover claims (./targets.ts, `RetentionRemover`).
 *
 * A remover claims a row by deleting it while it still qualifies (`retentionDeleteIfMatches`), and only then removes
 * what belongs to it (child rows, files, sandbox, vectors, derived copies). Once the row is gone, no later sweep can
 * select it again. So before the claim, the remover writes down what the cleanup needs: no content, only where the
 * belongings are. It clears that record when the cleanup is done. If a cleanup step fails, the record stays, and the
 * next sweep finishes the work from it (the remover's `resume`):
 * - the row is gone: the claim happened, so the cleanup runs again (every step is safe to repeat);
 * - the row is still there: it was never claimed (stopped between the record and the claim, or the claim lost to a
 *   turn or a renewal), so there is nothing to clean and the record is dropped.
 * The engine resumes every target's records at the start of each acting run, whatever the run plans (engine.ts
 * `resumeCleanups`): a class kept until deleted plans no item, yet a purge may have claimed rows of it. A record that
 * fails again stays and is reported; the others and the run's own deletes go on.
 *
 * The records live in the tenant's retention document store (`retention_policies`, ids `pending-cleanup:<target>:<id>`).
 * Sweeps and purges of a tenant run under its retention lock, so a resume never races a claim of the same tenant.
 */
import type { DatabaseProvider } from '@/lib/database';

const COLLECTION = 'retention_policies' as const;
const PREFIX = 'pending-cleanup:';

type DocStore = Pick<DatabaseProvider, 'iamDocPut' | 'iamDocList' | 'iamDocDelete'>;

export interface PendingCleanup<T> {
  rowId: string;
  data: T;
}

const docId = (targetId: string, rowId: string) => `${PREFIX}${targetId}:${rowId}`;

/** Writes down the cleanup a row will need, before the row is claimed. */
export async function recordPendingCleanup(
  db: DocStore,
  targetId: string,
  rowId: string,
  data: Record<string, unknown>,
  now = new Date(),
): Promise<void> {
  await db.iamDocPut(COLLECTION, docId(targetId, rowId), { targetId, rowId, data, recordedAt: now.toISOString() });
}

/** The cleanup is done (or not needed): the record goes. */
export async function clearPendingCleanup(db: DocStore, targetId: string, rowId: string): Promise<void> {
  await db.iamDocDelete(COLLECTION, docId(targetId, rowId));
}

/** Whether any cleanup of `targetId` is still owed: the sweep's cheap check before it loads the service. */
export async function hasPendingCleanups(db: Pick<DatabaseProvider, 'iamDocList'>, targetId: string): Promise<boolean> {
  return (await db.iamDocList(COLLECTION, { idPrefix: `${PREFIX}${targetId}:`, limit: 1 })).length > 0;
}

function readRecord<T>(raw: unknown): PendingCleanup<T> | null {
  const { rowId, data } = (raw ?? {}) as { rowId?: unknown; data?: unknown };
  return typeof rowId === 'string' && rowId && data && typeof data === 'object' ? { rowId, data: data as T } : null;
}

/** What one resume of a target did. */
export interface ResumeOutcome {
  /** Cleanups finished (their rows were gone); their records went. */
  finished: number;
  /** Cleanups that failed again: their records stay for the next run. */
  failed: number;
}

export interface ResumeSteps<T> {
  /** Whether the row is still stored: then it was never claimed, and its record is dropped with nothing cleaned. */
  rowExists(rowId: string): Promise<boolean>;
  /** The cleanup of a claimed row. Must be safe to repeat: a record whose clear failed runs it again. */
  finish(rowId: string, data: T): Promise<void>;
  onFailure?(rowId: string, error: unknown): void;
}

/**
 * Finishes the cleanups of `targetId` still owed: every record, page by page in id order, until none is left or
 * `deadline` (epoch ms). A record goes only once its row is known to be still there or its cleanup succeeded. One
 * whose check or cleanup fails stays for the next run and does not stop the others: the next page starts after it.
 */
export async function resumePendingCleanups<T>(
  db: DocStore,
  targetId: string,
  options: { pageSize: number; deadline: number },
  steps: ResumeSteps<T>,
): Promise<ResumeOutcome> {
  const outcome: ResumeOutcome = { finished: 0, failed: 0 };
  const pageSize = Math.max(1, options.pageSize);
  let afterId: string | undefined;
  for (;;) {
    if (Date.now() >= options.deadline) return outcome;
    const page = await db.iamDocList(COLLECTION, { idPrefix: `${PREFIX}${targetId}:`, limit: pageSize, ...(afterId ? { afterId } : {}) });
    for (const doc of page) {
      if (Date.now() >= options.deadline) return outcome;
      afterId = doc.id;
      // A record this version cannot read stays as it is (never dropped unread).
      const pending = readRecord<T>(doc.data);
      if (!pending) continue;
      try {
        if (!(await steps.rowExists(pending.rowId))) {
          await steps.finish(pending.rowId, pending.data);
          outcome.finished += 1;
        }
        await clearPendingCleanup(db, targetId, pending.rowId);
      } catch (error) {
        outcome.failed += 1;
        steps.onFailure?.(pending.rowId, error);
      }
    }
    if (page.length < pageSize) return outcome;
  }
}
