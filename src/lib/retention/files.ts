/**
 * Stored files of retention targets: the remover the engine calls before it
 * deletes a row or clears its file pointer (engine.ts), and the destruction
 * record of what it removed.
 *
 * A file goes only when the row owns it:
 *   browser-artifact  a screenshot or PDF a browser session stored. The pointer
 *                     names the file record, its bucket and its key, and the
 *                     record says it is a session artifact.
 *   ocr-original      a document uploaded with an OCR job: its record carries
 *                     the job's id. A bucket file the job only read stays.
 *   batch-output      the output JSONL a batch job wrote: its record carries
 *                     the batch's id. The job row stays; its pointer is cleared.
 *
 * Order: the object (the original, then its Markdown copy), then the file
 * record, then the row or the pointer (the engine). A file that is already gone
 * is no failure, so a run that stopped half-way is simply run again.
 *
 * A bucket or a storage provider that no longer exists leaves nothing to delete
 * the object from: the file record is dropped and the object logged
 * (`retention_file_orphaned`). One that is only switched off or unreachable may
 * come back, so the file stays and the run reports an error until it does.
 * A record whose bucket is gone is found through the providers its bucket key
 * still has records in.
 *
 * Only "nothing is stored" lets the engine drop a row or its pointer without a
 * removal. A lookup that fails (the file record, the OCR job, the bucket) is an
 * error: the file, the row and the pointer stay, and the next run tries again.
 */

import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import type { DatabaseProvider, IFileBucketStats, IFileRecord } from '@/lib/database';
import { isFileServiceError, removeStoredObjects, requireBucketContext } from '@/lib/services/files';
import type { RetentionClassId } from './classes';
import type {
  RetentionDaysSource,
  RetentionFileOutcome,
  RetentionFileRemover,
  RetentionRunResult,
  RetentionWorkItem,
} from './engine';
import type { RetentionFileKind } from './targets';

const log = createLogger('retention:files');

const BROWSER_ARTIFACT_KINDS: ReadonlySet<unknown> = new Set(['screenshot', 'pdf']);

/** Whose file it is, for the hold check. */
export interface RetentionFileOwner {
  kind: RetentionFileKind;
  projectId?: string;
}

/**
 * The remover's per-file hold check. Legal holds (holds.ts) do not come through
 * here: the engine takes the projects or classes they cover out of an item
 * before it runs, and the file walk reads its rows through that same filter, so
 * the file of a held row is never reached. Nothing holds a single file today.
 */
export function isFileHeld(owner: RetentionFileOwner): boolean {
  void owner;
  return false;
}

export interface RetentionFileRemoverOptions {
  tenantDbName: string;
  tenantId: string;
  /** Defaults to `isFileHeld`. */
  isHeld?: (owner: RetentionFileOwner) => boolean | Promise<boolean>;
}

/** A pointer column as read from any provider: an object (MongoDB) or its JSON text (SQLite, Postgres). */
function pointerObject(value: unknown): Record<string, unknown> | null {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined);

type BucketContext = Awaited<ReturnType<typeof requireBucketContext>>;

/**
 * The remover of one tenant run. `db` must be bound to the tenant. Buckets,
 * runtimes and OCR jobs are looked up once per run.
 */
export function createRetentionFileRemover(db: DatabaseProvider, options: RetentionFileRemoverOptions): RetentionFileRemover {
  const { tenantDbName, tenantId } = options;
  const isHeld = options.isHeld ?? isFileHeld;
  const contexts = new Map<string, Promise<BucketContext | null>>();
  const jobProjects = new Map<string, Promise<string | undefined>>();
  const bucketStats = new Map<string, Promise<IFileBucketStats[]>>();

  /**
   * One lookup per key and run. A lookup that fails is not remembered: it fails this row (its file and its pointer
   * stay) and the next row asks again.
   */
  const once = <T>(cache: Map<string, Promise<T>>, key: string, lookup: () => Promise<T>): Promise<T> => {
    let pending = cache.get(key);
    if (!pending) {
      pending = lookup();
      pending.catch(() => cache.delete(key));
      cache.set(key, pending);
    }
    return pending;
  };

  /** The bucket with a runtime for its provider; null when the bucket or the provider no longer exists. */
  const bucketContext = (projectId: string, bucketKey: string): Promise<BucketContext | null> =>
    once(contexts, `${projectId}\u0000${bucketKey}`, () =>
      requireBucketContext(tenantDbName, tenantId, projectId, bucketKey, 'read', { cleanup: true }).catch((error) => {
        if (isFileServiceError(error) && (error.code === 'bucket_not_found' || error.code === 'provider_missing')) return null;
        throw error;
      }));

  /** The job's project; undefined when the job row is gone. A failed lookup throws (the file and the pointer stay). */
  const jobProject = (jobId: string): Promise<string | undefined> =>
    once(jobProjects, jobId, async () => (await db.findOcrJobById(jobId))?.projectId || undefined);

  /** The providers that still hold file records of a bucket key, from the records themselves (the bucket is gone). */
  const recordProviders = async (bucketKey: string, projectId: string | undefined): Promise<string[]> => {
    const stats = await once(bucketStats, projectId ?? '', () => db.listFileBucketStats(projectId ? { projectId } : undefined));
    return [...new Set(stats.filter((s) => s.bucketKey === bucketKey).map((s) => s.providerKey))];
  };

  /** Removes a file the row owns: the object, then the record. */
  const removeOwned = async (record: IFileRecord, owner: RetentionFileOwner): Promise<RetentionFileOutcome> => {
    if (await isHeld(owner)) return 'held';
    const context = await bucketContext(record.projectId ?? '', record.bucketKey);
    if (!context) {
      log.warn('Dropped a retained file whose storage no longer exists; its object is left behind', {
        code: 'retention_file_orphaned',
        fileId: String(record._id),
        bucketKey: record.bucketKey,
        providerKey: record.providerKey,
        objectKey: record.key,
      });
    } else {
      await removeStoredObjects(context.runtime, context.bucket, record, { markdownCopy: 'strict' });
    }
    await db.deleteFileRecord(String(record._id));
    return context ? 'removed' : 'gone';
  };

  const browserArtifact = async (pointer: Record<string, unknown>, row: Record<string, unknown>): Promise<RetentionFileOutcome> => {
    const fileId = text(pointer.fileId);
    const bucketKey = text(pointer.bucketKey);
    const objectKey = text(pointer.objectKey);
    if (!fileId || !bucketKey || !objectKey) return 'gone';
    // A malformed id finds nothing; a failed lookup throws, so the file and the pointer stay.
    const record = await db.findFileRecordById(fileId);
    if (!record) return 'gone';
    const metadata = record.metadata ?? {};
    const owned = record.bucketKey === bucketKey
      && record.key === objectKey
      && BROWSER_ARTIFACT_KINDS.has(metadata.kind)
      && typeof metadata.sessionKey === 'string';
    if (!owned) return 'kept';
    return removeOwned(record, { kind: 'browser-artifact', projectId: record.projectId ?? text(row.projectId) });
  };

  const ocrOriginal = async (pointer: Record<string, unknown>, row: Record<string, unknown>): Promise<RetentionFileOutcome> => {
    const jobId = text(row.jobId);
    const bucketKey = text(pointer.bucketKey);
    const objectKey = text(pointer.objectKey);
    // A url or inline source stored nothing in a bucket.
    if (pointer.kind !== 'bucket' || !jobId || !bucketKey || !objectKey) return 'gone';
    const projectId = await jobProject(jobId);
    const found = await ownedInBucket(bucketKey, objectKey, projectId, (record) => record.metadata?.ocrJobId === jobId);
    if (typeof found === 'string') return found;
    return removeOwned(found, { kind: 'ocr-original', projectId: found.projectId ?? projectId });
  };

  /**
   * The file record at a bucket key, in the owner's project; `kept` when the owner did not write it, `gone` when no
   * record is left. A bucket that was deleted with its records still there is found through the records' providers,
   * so the owned record goes (removeOwned logs the object it cannot reach). More than one owned record cannot be told
   * apart: that throws, and the file and the pointer stay.
   */
  const ownedInBucket = async (
    bucketKey: string,
    objectKey: string,
    projectId: string | undefined,
    owns: (record: IFileRecord) => boolean,
  ): Promise<IFileRecord | 'gone' | 'kept'> => {
    const bucket = await db.findFileBucketByKey(tenantId, bucketKey, projectId);
    const providers = bucket ? [bucket.providerKey] : await recordProviders(bucketKey, projectId);
    const records: IFileRecord[] = [];
    for (const providerKey of providers) {
      const record = await db.findFileRecordByKey(providerKey, bucketKey, objectKey, projectId);
      if (record) records.push(record);
    }
    if (records.length === 0) return 'gone';
    const owned = records.filter(owns);
    if (owned.length === 0) return 'kept';
    if (owned.length > 1) throw new Error(`${owned.length} file records of one owner at the same bucket key: the file is kept`);
    return owned[0];
  };

  const batchOutput = async (pointer: Record<string, unknown>, row: Record<string, unknown>, rowId: string): Promise<RetentionFileOutcome> => {
    const bucketKey = text(pointer.bucketKey);
    const objectKey = text(pointer.objectKey);
    // Asked for, but never written (the write failed): nothing stored.
    if (!bucketKey || !objectKey) return 'gone';
    const projectId = text(row.projectId);
    const found = await ownedInBucket(bucketKey, objectKey, projectId, (record) => record.metadata?.batchId === rowId);
    if (typeof found === 'string') return found;
    return removeOwned(found, { kind: 'batch-output', projectId: found.projectId ?? projectId });
  };

  return {
    async remove(kind, value, row, rowId) {
      const pointer = pointerObject(value);
      if (!pointer) return 'gone';
      switch (kind) {
        case 'browser-artifact':
          return browserArtifact(pointer, row);
        case 'ocr-original':
          return ocrOriginal(pointer, row);
        case 'batch-output':
          return batchOutput(pointer, row, rowId);
      }
    },
  };
}

// ── destruction record ───────────────────────────────────────────────────

/** One line per work item, in the shape of the other deleters' records (`retention.reaper`). */
export interface FileDestructionLine {
  target: string;
  class: RetentionClassId;
  days: number;
  source: RetentionDaysSource;
  /** The cut-off of the run (rows older than it went). */
  cutoff: string;
  /** Stored files removed. */
  deleted: number;
  /** Rows whose file a hold kept. */
  held: number;
}

export function fileDestructionLines(items: RetentionWorkItem[], result: RetentionRunResult): FileDestructionLine[] {
  const byKey = new Map(items.map((item) => [item.key, item]));
  const lines: FileDestructionLine[] = [];
  for (const done of result.items) {
    const item = byKey.get(done.key);
    // A counted item (class not enforced) removed nothing: its `files` is what it would remove.
    if (!item?.files || done.dryRun || done.files + done.filesHeld + done.filesFailed === 0) continue;
    lines.push({
      target: item.targetId,
      class: item.class,
      days: item.days,
      source: item.source,
      cutoff: item.filter.before.toISOString(),
      deleted: done.files,
      held: done.filesHeld,
    });
  }
  return lines;
}

/**
 * The destruction record of the files one run removed: an audit row of service
 * `retention`, event `retention.reaper`, mechanism `retention-files`. Written
 * when a file went or could not be removed. Never throws: the run must not stop
 * on its record.
 */
export async function writeFileDestructionRecord(
  db: DatabaseProvider,
  tenantId: string,
  items: RetentionWorkItem[],
  result: RetentionRunResult,
  extra: { purgeId?: string } = {},
): Promise<void> {
  if (result.dryRun) return;
  const lines = fileDestructionLines(items, result);
  const deleted = lines.reduce((sum, line) => sum + line.deleted, 0);
  const errors = result.items.reduce((sum, item) => sum + item.filesFailed, 0);
  if (deleted === 0 && errors === 0) return;
  const cfg = getConfig().retention;
  try {
    await db.createAuditLog({
      tenantId,
      actorType: 'system',
      service: 'retention',
      action: 'admin',
      event: 'retention.reaper',
      outcome: errors > 0 ? 'failure' : 'success',
      resourceType: 'retention',
      metadata: {
        mechanism: 'retention-files',
        policyEnforced: cfg.enabled && !cfg.dryRun,
        deleted,
        errors,
        lines,
        ...(extra.purgeId ? { purgeId: extra.purgeId } : {}),
      },
    });
  } catch (error) {
    log.warn('Could not write a retention record', {
      mechanism: 'retention-files',
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
