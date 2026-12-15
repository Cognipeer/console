/**
 * Tenant offboarding, the storage step: the tenant's files and vector indexes (./offboarding.ts).
 *
 * Removed: what lives on storage the platform runs, either a platform-managed provider (the operator's backend, rooted
 * in the tenant's folder) or a driver that stores on this deployment's own disk (`local-filesystem`, `sqlite-vector`).
 * A file's objects go first, then its record; a bucket's record once its files are gone; a vector index's record once
 * the index is. A run that stops (time budget, a failure) resumes with what is left.
 *
 * Kept: storage the customer brought (its own bucket, search service or database, reached with its own credentials).
 * That data is the customer's. The certificate lists each such bucket or index as retained; the record and the
 * credentials go with the tenant database in the next step.
 *
 * Counts: each unit of work (a page of files, a bucket record, an index) is claimed in the step's journal before it
 * starts and counted once it is done, both stored on the tenant row. A claim left by a run that failed or stopped is
 * settled first: what it names and is gone now counts, the rest is listed (and claimed) again.
 */
import type { FileProviderRuntime } from '@/lib/providers';
import {
  runWithTenantScope,
  type DatabaseProvider,
  type IFileBucketRecord,
  type IProviderRecord,
  type ITenantOffboardingPending,
} from '@/lib/database';
import { isManagedProviderRecord } from '@/enterprise/managed-credits';
import { fileRuntimeForCleanup, removeStoredObjects } from '@/lib/services/files/fileService';
import { vectorRuntimeForCleanup } from '@/lib/services/vector/vectorService';

const PAGE = 200;

/** Drivers that keep their data on this deployment's own disk: the platform's storage, whoever configured them. */
const LOCAL_DRIVERS: Readonly<Record<'file' | 'vector', readonly string[]>> = {
  file: ['local-filesystem'],
  vector: ['sqlite-vector'],
};

export interface RetainedStore {
  store: string;
  reason: 'customer_provider' | 'provider_missing';
}

/**
 * A purge step's journal (implemented in ./offboarding.ts, stored on the tenant row): the claim the last run left, if
 * any; `claim` stores work before it starts; `settle` adds what is confirmed done to the step's counts and clears the
 * claim, in one stored write.
 */
export interface OffboardingJournal {
  readonly pending: ITenantOffboardingPending | undefined;
  claim(pending: ITenantOffboardingPending): Promise<void>;
  settle(done: Record<string, number>): Promise<void>;
  /** A store kept (the customer's), listed with the step's result. */
  retain(store: RetainedStore): void;
}

export interface StorageStepResult {
  done: boolean;
}

/** Whether the platform runs the storage behind a provider record (its data is removed), or the customer does (kept). */
export function platformRuns(record: IProviderRecord | null, kind: 'file' | 'vector'): boolean {
  if (!record) return false;
  return isManagedProviderRecord(record) || LOCAL_DRIVERS[kind].includes(record.driver);
}

/** The name of a bucket or vector index in the certificate and the preview: `file:<provider>/<key>[@<project>]`. */
export function storeIdOf(kind: 'file' | 'vector', entry: { providerKey: string; key: string; projectId?: string | null }): string {
  return `${kind}:${entry.providerKey}/${entry.key}${entry.projectId ? `@${entry.projectId}` : ''}`;
}

function retain(record: IProviderRecord | null, store: string): RetainedStore {
  return { store, reason: record ? 'customer_provider' : 'provider_missing' };
}

/** The error names (or codes) with which a vector service states that an index does not exist (AWS SDK v3). */
const INDEX_ABSENT_NAMES: ReadonlySet<unknown> = new Set(['NotFoundException', 'ResourceNotFoundException']);

/**
 * A provider's structured answer that the index does not exist (already gone, which is what the step wants): an HTTP
 * 404 from the service (`status`, `statusCode`, or the AWS SDK's `$metadata.httpStatusCode`), or the service's own
 * not-found error name. A message is never read: a DNS failure (`getaddrinfo ENOTFOUND`), a refused connection, a
 * timeout or a permission error says nothing about the index, so its record stays and the step fails and is retried.
 */
export function isMissingIndex(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { status?: unknown; statusCode?: unknown; $metadata?: { httpStatusCode?: unknown }; name?: unknown; code?: unknown };
  if (e.status === 404 || e.statusCode === 404 || e.$metadata?.httpStatusCode === 404) return true;
  return INDEX_ABSENT_NAMES.has(e.name) || INDEX_ABSENT_NAMES.has(e.code);
}

async function purgeBucket(
  db: DatabaseProvider,
  bucket: IFileBucketRecord,
  runtime: FileProviderRuntime,
  deadline: number,
  journal: OffboardingJournal,
): Promise<boolean> {
  const project = bucket.projectId ?? null;
  let cursor: string | undefined;
  for (;;) {
    if (Date.now() >= deadline) return false;
    const page = await db.listFileRecords({
      providerKey: bucket.providerKey,
      bucketKey: bucket.key,
      ...(bucket.projectId ? { projectId: bucket.projectId } : {}),
      limit: PAGE,
      ...(cursor ? { cursor } : {}),
    });
    // A bucket without a project lists every project's bucket of that key: its files only.
    const mine = page.items.filter((record) => (record.projectId ?? null) === project);
    if (mine.length > 0) {
      await journal.claim({ files: mine.map((record) => String(record._id)) });
      for (const record of mine) {
        await removeStoredObjects(runtime, bucket, record, { markdownCopy: 'strict' });
        await db.deleteFileRecord(String(record._id));
      }
      await journal.settle({ files: mine.length });
    }
    if (!page.nextCursor) return true;
    cursor = page.nextCursor;
  }
}

/**
 * The claim a stopped run left: what it names and is gone now was removed by that run, and counts; what is still
 * there is left for this run to list, claim and remove again.
 */
async function settleClaim(db: DatabaseProvider, journal: OffboardingJournal): Promise<void> {
  const pending = journal.pending;
  if (!pending) return;
  const done = { files: 0, fileBuckets: 0, vectorIndexes: 0 };
  for (const id of pending.files ?? []) {
    if (!await db.findFileRecordById(id)) done.files += 1;
  }
  if (pending.bucket && !await db.findFileBucketById(pending.bucket)) done.fileBuckets += 1;
  if (pending.index && !await db.findVectorIndexById(pending.index)) done.vectorIndexes += 1;
  await journal.settle(done);
}

/** Runs until done or `deadline` (epoch ms). Called inside the tenant's purge scope. */
export async function purgeTenantStorage(
  tenant: { tenantDbName: string; tenantId: string },
  deadline: number,
  journal: OffboardingJournal,
): Promise<StorageStepResult> {
  return runWithTenantScope(tenant.tenantDbName, async (db) => {
    await settleClaim(db, journal);

    for (const bucket of await db.listFileBuckets(tenant.tenantId)) {
      const store = storeIdOf('file', bucket);
      const provider = await db.findProviderByKey(tenant.tenantId, bucket.providerKey, bucket.projectId);
      if (!platformRuns(provider, 'file')) {
        journal.retain(retain(provider, store));
        continue;
      }
      const { runtime } = await fileRuntimeForCleanup(tenant.tenantDbName, tenant.tenantId, bucket.providerKey, bucket.projectId);
      if (!await purgeBucket(db, bucket, runtime, deadline, journal)) return { done: false };
      await journal.claim({ bucket: String(bucket._id) });
      await db.deleteFileBucket(String(bucket._id));
      await journal.settle({ fileBuckets: 1 });
    }

    for (const index of await db.listVectorIndexes({})) {
      if (Date.now() >= deadline) return { done: false };
      const store = storeIdOf('vector', index);
      const provider = await db.findProviderByKey(tenant.tenantId, index.providerKey, index.projectId);
      if (!platformRuns(provider, 'vector')) {
        journal.retain(retain(provider, store));
        continue;
      }
      const { runtime } = await vectorRuntimeForCleanup(tenant.tenantDbName, tenant.tenantId, index.providerKey, index.projectId);
      await journal.claim({ index: String(index._id) });
      try {
        await runtime.deleteIndex({ externalId: index.externalId });
      } catch (error) {
        if (!isMissingIndex(error)) throw error;
      }
      await db.deleteVectorIndex(String(index._id));
      await journal.settle({ vectorIndexes: 1 });
    }

    return { done: true };
  });
}
