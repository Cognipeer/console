/**
 * The offboarding storage step (src/lib/tenancy/offboardingStorage.ts): files and vector indexes on storage the
 * platform runs are deleted (objects first, then records); a customer's own storage is listed as retained. Each unit
 * of work is claimed in the step's journal before it starts and counted once done; a claim a stopped run left is
 * settled from what is gone.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ITenantOffboardingPending } from '@/lib/database';

const h = vi.hoisted(() => ({
  db: {} as Record<string, ReturnType<typeof vi.fn>>,
  removeStoredObjects: vi.fn(),
  deleteIndex: vi.fn(),
  managed: new Set<string>(),
  /** Records deleted (files, buckets, indexes): the lookups and listings no longer find them. */
  gone: new Set<string>(),
}));

vi.mock('@/lib/database', () => ({
  runWithTenantScope: async (_tenantDbName: string, fn: (db: unknown) => unknown) => fn(h.db),
}));
vi.mock('@/enterprise/managed-credits', () => ({
  isManagedProviderRecord: (record: { key: string }) => h.managed.has(record.key),
}));
vi.mock('@/lib/services/files/fileService', () => ({
  fileRuntimeForCleanup: vi.fn(async () => ({ runtime: { name: 'file-runtime' }, record: {} })),
  removeStoredObjects: h.removeStoredObjects,
}));
vi.mock('@/lib/services/vector/vectorService', () => ({
  vectorRuntimeForCleanup: vi.fn(async () => ({ runtime: { deleteIndex: h.deleteIndex }, record: {}, platform: true, driver: 'x' })),
}));

import { isMissingIndex, purgeTenantStorage, type RetainedStore } from '@/lib/tenancy/offboardingStorage';

const TENANT = { tenantDbName: 'tenant_acme', tenantId: 't1' };
const FAR = () => Date.now() + 60_000;

const providers: Record<string, { key: string; driver: string }> = {
  managed: { key: 'managed', driver: 'aws-s3-files' },
  local: { key: 'local', driver: 'local-filesystem' },
  own: { key: 'own', driver: 'aws-s3-files' },
  vmanaged: { key: 'vmanaged', driver: 'aws-s3-vectors' },
  vlocal: { key: 'vlocal', driver: 'sqlite-vector' },
  vown: { key: 'vown', driver: 'pinecone' },
};

function file(id: string, projectId?: string) {
  return { _id: id, key: `${id}.txt`, ...(projectId ? { projectId } : {}) };
}

/** The step's journal, in memory: what the tenant row would hold after each write. */
function journal(pending?: ITenantOffboardingPending) {
  const j = {
    pending,
    counts: {} as Record<string, number>,
    retained: [] as RetainedStore[],
    claims: [] as ITenantOffboardingPending[],
    async claim(next: ITenantOffboardingPending) {
      j.pending = next;
      j.claims.push(next);
    },
    async settle(done: Record<string, number>) {
      for (const [key, n] of Object.entries(done)) if (n > 0) j.counts[key] = (j.counts[key] ?? 0) + n;
      j.pending = undefined;
    },
    retain(store: RetainedStore) {
      if (!j.retained.some((r) => r.store === store.store)) j.retained.push(store);
    },
  };
  return j;
}

const present = <T extends { _id: string }>(items: T[]) => items.filter((item) => !h.gone.has(item._id));

beforeEach(() => {
  h.managed = new Set(['managed', 'vmanaged']);
  h.gone = new Set();
  h.removeStoredObjects.mockReset().mockResolvedValue(undefined);
  h.deleteIndex.mockReset().mockResolvedValue(undefined);
  h.db = {
    listFileBuckets: vi.fn(async () => present([
      { _id: 'b1', key: 'docs', providerKey: 'managed', projectId: 'p1' },
      { _id: 'b2', key: 'shared', providerKey: 'local' },
      { _id: 'b3', key: 'theirs', providerKey: 'own', projectId: 'p1' },
      { _id: 'b4', key: 'gone', providerKey: 'missing' },
    ])),
    findProviderByKey: vi.fn(async (_t: string, key: string) => providers[key] ?? null),
    listFileRecords: vi.fn(async (filters: { bucketKey: string; cursor?: string }) => {
      if (filters.bucketKey === 'docs') {
        return filters.cursor
          ? { items: present([file('f3', 'p1')]) }
          : { items: present([file('f1', 'p1'), file('f2', 'p1')]), nextCursor: 'f2' };
      }
      // A bucket without a project lists another project's bucket of the same key too: that file is not this bucket's.
      if (filters.bucketKey === 'shared') return { items: present([file('s1'), file('s2', 'p9')]) };
      return { items: [] };
    }),
    findFileRecordById: vi.fn(async (id: string) => (h.gone.has(id) ? null : { _id: id })),
    findFileBucketById: vi.fn(async (id: string) => (h.gone.has(id) ? null : { _id: id })),
    findVectorIndexById: vi.fn(async (id: string) => (h.gone.has(id) ? null : { _id: id })),
    deleteFileRecord: vi.fn(async (id: string) => { h.gone.add(id); return true; }),
    deleteFileBucket: vi.fn(async (id: string) => { h.gone.add(id); return true; }),
    listVectorIndexes: vi.fn(async () => present([
      { _id: 'v1', key: 'kb', providerKey: 'vmanaged', externalId: 'ext-1', projectId: 'p1' },
      { _id: 'v2', key: 'mem', providerKey: 'vlocal', externalId: 'ext-2' },
      { _id: 'v3', key: 'their-index', providerKey: 'vown', externalId: 'ext-3' },
    ])),
    deleteVectorIndex: vi.fn(async (id: string) => { h.gone.add(id); return true; }),
  };
});

describe('offboarding storage step', () => {
  it('deletes what the platform stores, objects before records, and lists the customer\'s own storage as retained', async () => {
    const j = journal();
    expect(await purgeTenantStorage(TENANT, FAR(), j)).toEqual({ done: true });

    expect(j.counts).toEqual({ files: 4, fileBuckets: 2, vectorIndexes: 2 });
    expect(j.pending).toBeUndefined();
    expect(j.retained).toEqual([
      { store: 'file:own/theirs@p1', reason: 'customer_provider' },
      { store: 'file:missing/gone', reason: 'provider_missing' },
      { store: 'vector:vown/their-index', reason: 'customer_provider' },
    ]);
    // Each page of files, each bucket and each index is claimed before it is removed.
    expect(j.claims).toEqual([
      { files: ['f1', 'f2'] }, { files: ['f3'] }, { bucket: 'b1' }, { files: ['s1'] }, { bucket: 'b2' }, { index: 'v1' }, { index: 'v2' },
    ]);
    expect(h.removeStoredObjects.mock.calls.map(([, , record]) => record._id)).toEqual(['f1', 'f2', 'f3', 's1']);
    expect(h.db.deleteFileRecord.mock.calls.map(([id]) => id)).toEqual(['f1', 'f2', 'f3', 's1']);
    expect(h.removeStoredObjects.mock.invocationCallOrder[0]).toBeLessThan(h.db.deleteFileRecord.mock.invocationCallOrder[0]);
    expect(h.db.deleteFileBucket.mock.calls.map(([id]) => id)).toEqual(['b1', 'b2']);
    expect(h.deleteIndex.mock.calls.map(([handle]) => handle.externalId)).toEqual(['ext-1', 'ext-2']);
    expect(h.db.deleteVectorIndex.mock.calls.map(([id]) => id)).toEqual(['v1', 'v2']);
  });

  it('keeps a record whose objects could not be removed, fails the run, and leaves its claim', async () => {
    const j = journal();
    h.removeStoredObjects.mockRejectedValueOnce(Object.assign(new Error('AccessDenied'), { status: 403 }));
    await expect(purgeTenantStorage(TENANT, FAR(), j)).rejects.toThrow('AccessDenied');
    expect(h.db.deleteFileRecord).not.toHaveBeenCalled();
    expect(h.db.deleteFileBucket).not.toHaveBeenCalled();
    expect(j.pending).toEqual({ files: ['f1', 'f2'] });
    expect(j.counts).toEqual({});
  });

  it('settles a claim a stopped run left: what is gone counts once, what is still there is removed and counted again', async () => {
    // The last run removed f1 and index v1, then stopped before it counted them.
    const first = journal();
    h.removeStoredObjects.mockImplementationOnce(async () => undefined).mockRejectedValueOnce(new Error('timeout'));
    await expect(purgeTenantStorage(TENANT, FAR(), first)).rejects.toThrow('timeout');
    expect(first.pending).toEqual({ files: ['f1', 'f2'] });
    expect([...h.gone]).toEqual(['f1']);

    const next = journal(first.pending);
    expect(await purgeTenantStorage(TENANT, FAR(), next)).toEqual({ done: true });
    expect(next.counts).toEqual({ files: 4, fileBuckets: 2, vectorIndexes: 2 });
    expect(h.db.deleteFileRecord.mock.calls.map(([id]) => id)).toEqual(['f1', 'f2', 'f3', 's1']);

    // An index removed with its record, the count not written: settled from its absence, not removed twice.
    h.gone = new Set(['v1']);
    h.deleteIndex.mockClear();
    const third = journal({ index: 'v1' });
    await purgeTenantStorage(TENANT, FAR(), third);
    expect(third.counts.vectorIndexes).toBe(2);
    expect(h.deleteIndex.mock.calls.map(([handle]) => handle.externalId)).toEqual(['ext-2']);
  });

  it('treats an index the provider no longer has as deleted, and any other failure as a failure', async () => {
    h.deleteIndex.mockRejectedValueOnce(Object.assign(new Error('Index not found'), { status: 404 }));
    const j = journal();
    await purgeTenantStorage(TENANT, FAR(), j);
    expect(j.counts.vectorIndexes).toBe(2);

    h.gone = new Set();
    h.deleteIndex.mockReset().mockRejectedValueOnce(new Error('ThrottlingException'));
    await expect(purgeTenantStorage(TENANT, FAR(), journal())).rejects.toThrow('ThrottlingException');
  });

  it('a DNS failure is no proof that the index is gone: its record stays, its claim stays, and the run fails', async () => {
    h.deleteIndex.mockRejectedValueOnce(Object.assign(new Error('getaddrinfo ENOTFOUND vector.example'), {
      code: 'ENOTFOUND', errno: -3008, syscall: 'getaddrinfo', hostname: 'vector.example',
    }));
    const j = journal();
    await expect(purgeTenantStorage(TENANT, FAR(), j)).rejects.toThrow('ENOTFOUND');
    expect(h.db.deleteVectorIndex).not.toHaveBeenCalled();
    expect(j.pending).toEqual({ index: 'v1' });
    expect(j.counts.vectorIndexes).toBeUndefined();
  });

  it('reads only structured not-found answers, never a message', () => {
    // The service says the index does not exist.
    expect(isMissingIndex(Object.assign(new Error('x'), { status: 404 }))).toBe(true);
    expect(isMissingIndex(Object.assign(new Error('x'), { statusCode: 404 }))).toBe(true);
    expect(isMissingIndex(Object.assign(new Error('x'), { name: 'NotFoundException', $metadata: { httpStatusCode: 404 } }))).toBe(true);
    expect(isMissingIndex(Object.assign(new Error('x'), { name: 'ResourceNotFoundException' }))).toBe(true);
    // Nothing is known about the index.
    for (const error of [
      Object.assign(new Error('getaddrinfo ENOTFOUND vector.example'), { code: 'ENOTFOUND' }),
      Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('Forbidden'), { status: 403 }),
      Object.assign(new Error('AccessDeniedException'), { name: 'AccessDeniedException', $metadata: { httpStatusCode: 403 } }),
      new Error('Index not found'),
      new Error('relation does not exist'),
      'not found',
      null,
    ]) {
      expect(isMissingIndex(error)).toBe(false);
    }
  });

  it('stops at the deadline and reports it is not done', async () => {
    const result = await purgeTenantStorage(TENANT, Date.now() - 1, journal());
    expect(result.done).toBe(false);
    expect(h.removeStoredObjects).not.toHaveBeenCalled();
  });
});
