/**
 * The retention file remover (src/lib/retention/files.ts): which files a row
 * owns, the order (object, then file record), what counts as gone, and the
 * destruction record of what it removed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockDb, type MockDb } from '../helpers/db.mock';

const h = vi.hoisted(() => {
  class FakeFileServiceError extends Error {
    constructor(readonly code: string) {
      super(code);
      this.name = 'FileServiceError';
    }
  }
  return {
    FakeFileServiceError,
    order: [] as string[],
    requireBucketContext: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    removeStoredObjects: vi.fn<(...args: unknown[]) => Promise<void>>(),
    warn: vi.fn<(...args: unknown[]) => void>(),
  };
});

vi.mock('@/lib/services/files', () => ({
  requireBucketContext: (...args: unknown[]) => h.requireBucketContext(...args),
  removeStoredObjects: (...args: unknown[]) => h.removeStoredObjects(...args),
  isFileServiceError: (error: unknown) => error instanceof h.FakeFileServiceError,
}));
vi.mock('@/lib/core/config', () => ({
  getConfig: () => ({
    deployment: { mode: 'onprem' },
    retention: { enabled: true, dryRun: false, classDays: {}, classMaxDays: {}, auditMinDays: 0, recordsDays: 1095 },
  }),
}));
vi.mock('@/lib/core/logger', () => ({
  createLogger: () => ({ warn: (...args: unknown[]) => h.warn(...args), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

import { createRetentionFileRemover, writeFileDestructionRecord } from '@/lib/retention/files';
import { planWork, runWork, type RetentionRunResult } from '@/lib/retention/engine';
import { emptyPolicy } from '@/lib/retention/policy';

const tenant = { tenantDbName: 'tenant_acme', tenantId: 'tenant-1' };
const context = { bucket: { key: 'shots' }, runtime: { name: 'runtime' }, provider: {} };

const shot = (over: Record<string, unknown> = {}) => ({
  _id: 'file-1', tenantId: 'tenant-1', projectId: 'p1', providerKey: 'disk', bucketKey: 'shots', key: 'browser/s1.png',
  name: 's1.png', size: 10, markdownStatus: 'skipped', createdBy: 'u1',
  metadata: { sessionKey: 'sess-1', kind: 'screenshot' },
  ...over,
});
const pointer = { bucketKey: 'shots', fileId: 'file-1', objectKey: 'browser/s1.png', contentType: 'image/png' };

let db: MockDb;

beforeEach(() => {
  db = createMockDb();
  h.order.length = 0;
  h.requireBucketContext.mockReset().mockResolvedValue(context);
  h.removeStoredObjects.mockReset().mockImplementation(async () => { h.order.push('objects'); });
  h.warn.mockReset();
  db.deleteFileRecord.mockImplementation(async () => { h.order.push('record'); return true; });
});

describe('browser artifacts', () => {
  it('removes the objects, then the file record, of a screenshot the step owns', async () => {
    db.findFileRecordById.mockResolvedValue(shot() as never);
    const remover = createRetentionFileRemover(db, tenant);

    expect(await remover.remove('browser-artifact', pointer, { projectId: 'p1' }, 'step-1')).toBe('removed');
    expect(h.order).toEqual(['objects', 'record']);
    expect(h.requireBucketContext).toHaveBeenCalledWith('tenant_acme', 'tenant-1', 'p1', 'shots', 'read', { cleanup: true });
    expect(h.removeStoredObjects).toHaveBeenCalledWith(context.runtime, context.bucket, expect.objectContaining({ key: 'browser/s1.png' }), { markdownCopy: 'strict' });
    expect(db.deleteFileRecord).toHaveBeenCalledWith('file-1');
  });

  it('reads a pointer stored as JSON text (SQLite, Postgres) and looks a bucket up once per run', async () => {
    db.findFileRecordById.mockResolvedValue(shot() as never);
    const remover = createRetentionFileRemover(db, tenant);
    expect(await remover.remove('browser-artifact', JSON.stringify(pointer), {}, 'step-1')).toBe('removed');
    expect(await remover.remove('browser-artifact', JSON.stringify(pointer), {}, 'step-1')).toBe('removed');
    expect(h.requireBucketContext).toHaveBeenCalledTimes(1);
  });

  it('leaves a file that is not the step\'s own: another key, another bucket, not a session artifact', async () => {
    const remover = createRetentionFileRemover(db, tenant);
    for (const record of [
      shot({ key: 'other.png' }),
      shot({ bucketKey: 'docs' }),
      shot({ metadata: { kind: 'upload' } }),
      shot({ metadata: { kind: 'screenshot' } }),
    ]) {
      db.findFileRecordById.mockResolvedValueOnce(record as never);
      expect(await remover.remove('browser-artifact', pointer, {}, 'step-1')).toBe('kept');
    }
    expect(h.removeStoredObjects).not.toHaveBeenCalled();
    expect(db.deleteFileRecord).not.toHaveBeenCalled();
  });

  it('a file record that is gone (or a malformed id: the provider finds nothing) or an empty pointer leaves nothing to remove', async () => {
    const remover = createRetentionFileRemover(db, tenant);
    db.findFileRecordById.mockResolvedValueOnce(null);
    expect(await remover.remove('browser-artifact', pointer, {}, 'step-1')).toBe('gone');
    expect(await remover.remove('browser-artifact', null, {}, 'step-1')).toBe('gone');
    expect(await remover.remove('browser-artifact', 'not json', {}, 'step-1')).toBe('gone');
    expect(await remover.remove('browser-artifact', { bucketKey: 'shots' }, {}, 'step-1')).toBe('gone');
    expect(h.removeStoredObjects).not.toHaveBeenCalled();
  });

  it('a file record lookup that fails is an error, not a missing file: nothing is removed, the row fails', async () => {
    const remover = createRetentionFileRemover(db, tenant);
    db.findFileRecordById.mockRejectedValueOnce(new Error('Server selection timed out after 30000 ms'));
    await expect(remover.remove('browser-artifact', pointer, {}, 'step-1')).rejects.toThrow('Server selection timed out');
    expect(h.removeStoredObjects).not.toHaveBeenCalled();
    expect(db.deleteFileRecord).not.toHaveBeenCalled();
  });

  it('a held file stays with its record', async () => {
    db.findFileRecordById.mockResolvedValue(shot() as never);
    const isHeld = vi.fn(() => true);
    const remover = createRetentionFileRemover(db, { ...tenant, isHeld });
    expect(await remover.remove('browser-artifact', pointer, {}, 'step-1')).toBe('held');
    expect(isHeld).toHaveBeenCalledWith({ kind: 'browser-artifact', projectId: 'p1' });
    expect(h.removeStoredObjects).not.toHaveBeenCalled();
    expect(db.deleteFileRecord).not.toHaveBeenCalled();
  });

  it('a bucket or provider that no longer exists: the record is dropped and the object logged', async () => {
    db.findFileRecordById.mockResolvedValue(shot() as never);
    for (const code of ['bucket_not_found', 'provider_missing']) {
      h.requireBucketContext.mockRejectedValueOnce(new h.FakeFileServiceError(code));
      const remover = createRetentionFileRemover(db, tenant);
      expect(await remover.remove('browser-artifact', pointer, {}, 'step-1')).toBe('gone');
    }
    expect(h.removeStoredObjects).not.toHaveBeenCalled();
    expect(db.deleteFileRecord).toHaveBeenCalledTimes(2);
    expect(h.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ code: 'retention_file_orphaned', objectKey: 'browser/s1.png' }));
  });

  it('storage that is only switched off, or an object that cannot be deleted, fails and keeps the record', async () => {
    db.findFileRecordById.mockResolvedValue(shot() as never);
    h.requireBucketContext.mockRejectedValueOnce(new h.FakeFileServiceError('provider_inactive'));
    await expect(createRetentionFileRemover(db, tenant).remove('browser-artifact', pointer, {}, 'step-1')).rejects.toThrow('provider_inactive');

    h.removeStoredObjects.mockRejectedValueOnce(new Error('503 Slow Down'));
    await expect(createRetentionFileRemover(db, tenant).remove('browser-artifact', pointer, {}, 'step-1')).rejects.toThrow('503 Slow Down');
    expect(db.deleteFileRecord).not.toHaveBeenCalled();
  });
});

describe('OCR originals', () => {
  const source = { kind: 'bucket', bucketKey: 'ocr-in', objectKey: 'jobs/a.pdf' };
  const original = (over: Record<string, unknown> = {}) => ({
    _id: 'file-9', tenantId: 'tenant-1', projectId: 'p2', providerKey: 'disk', bucketKey: 'ocr-in', key: 'jobs/a.pdf',
    name: 'a.pdf', size: 10, markdownStatus: 'skipped', createdBy: 'u1', metadata: { ocrJobId: 'job-1' }, ...over,
  });

  beforeEach(() => {
    db.findOcrJobById.mockResolvedValue({ _id: 'job-1', projectId: 'p2' } as never);
    db.findFileBucketByKey.mockResolvedValue({ key: 'ocr-in', providerKey: 'disk' } as never);
    db.listFileBucketStats.mockResolvedValue([]);
  });

  it('a failed job lookup fails the row (no project is guessed), and the next row of the job asks again', async () => {
    db.findFileRecordByKey.mockResolvedValue(original() as never);
    const remover = createRetentionFileRemover(db, tenant);
    db.findOcrJobById.mockRejectedValueOnce(new Error('connection reset'));
    await expect(remover.remove('ocr-original', source, { jobId: 'job-1' }, 'item-1')).rejects.toThrow('connection reset');
    expect(db.findFileBucketByKey).not.toHaveBeenCalled();
    expect(h.removeStoredObjects).not.toHaveBeenCalled();

    expect(await remover.remove('ocr-original', source, { jobId: 'job-1' }, 'item-2')).toBe('removed');
    expect(db.findOcrJobById).toHaveBeenCalledTimes(2);
    expect(db.findFileBucketByKey).toHaveBeenCalledWith('tenant-1', 'ocr-in', 'p2');
  });

  it('a failed bucket, bucket-records or file record lookup fails the row', async () => {
    const remover = createRetentionFileRemover(db, tenant);
    db.findFileBucketByKey.mockRejectedValueOnce(new Error('bucket read failed'));
    await expect(remover.remove('ocr-original', source, { jobId: 'job-1' }, 'item-1')).rejects.toThrow('bucket read failed');
    db.findFileBucketByKey.mockResolvedValueOnce(null);
    db.listFileBucketStats.mockRejectedValueOnce(new Error('stats read failed'));
    await expect(remover.remove('ocr-original', source, { jobId: 'job-1' }, 'item-1')).rejects.toThrow('stats read failed');
    db.findFileRecordByKey.mockRejectedValueOnce(new Error('record read failed'));
    await expect(remover.remove('ocr-original', source, { jobId: 'job-1' }, 'item-1')).rejects.toThrow('record read failed');
    expect(h.removeStoredObjects).not.toHaveBeenCalled();
    expect(db.deleteFileRecord).not.toHaveBeenCalled();
  });

  it('a bucket deleted with its records left: the owned record is found through its provider, dropped and logged', async () => {
    db.findFileBucketByKey.mockResolvedValue(null);
    db.listFileBucketStats.mockResolvedValue([
      { providerKey: 'disk', bucketKey: 'ocr-in', fileCount: 1, totalBytes: 10 },
      { providerKey: 's3', bucketKey: 'elsewhere', fileCount: 4, totalBytes: 40 },
    ]);
    db.findFileRecordByKey.mockResolvedValue(original() as never);
    h.requireBucketContext.mockRejectedValue(new h.FakeFileServiceError('bucket_not_found'));
    const remover = createRetentionFileRemover(db, tenant);

    expect(await remover.remove('ocr-original', source, { jobId: 'job-1' }, 'item-1')).toBe('gone');
    expect(db.listFileBucketStats).toHaveBeenCalledWith({ projectId: 'p2' });
    expect(db.findFileRecordByKey).toHaveBeenCalledTimes(1);
    expect(db.findFileRecordByKey).toHaveBeenCalledWith('disk', 'ocr-in', 'jobs/a.pdf', 'p2');
    expect(db.deleteFileRecord).toHaveBeenCalledWith('file-9');
    expect(h.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ code: 'retention_file_orphaned', fileId: 'file-9' }));

    // Read once per run and project.
    expect(await remover.remove('ocr-original', source, { jobId: 'job-1' }, 'item-2')).toBe('gone');
    expect(db.listFileBucketStats).toHaveBeenCalledTimes(1);
  });

  it('a deleted bucket whose key has owned records under two providers cannot be told apart: the row fails', async () => {
    db.findFileBucketByKey.mockResolvedValue(null);
    db.listFileBucketStats.mockResolvedValue([
      { providerKey: 'disk', bucketKey: 'ocr-in', fileCount: 1, totalBytes: 10 },
      { providerKey: 's3', bucketKey: 'ocr-in', fileCount: 1, totalBytes: 10 },
    ]);
    db.findFileRecordByKey.mockImplementation(async (providerKey: string) => original({ _id: `file-${providerKey}`, providerKey }) as never);
    await expect(createRetentionFileRemover(db, tenant).remove('ocr-original', source, { jobId: 'job-1' }, 'item-1'))
      .rejects.toThrow('2 file records');
    expect(db.deleteFileRecord).not.toHaveBeenCalled();
  });

  it('removes the document uploaded with the job, found in the job\'s project', async () => {
    db.findFileRecordByKey.mockResolvedValue(original() as never);
    const remover = createRetentionFileRemover(db, tenant);

    expect(await remover.remove('ocr-original', JSON.stringify(source), { jobId: 'job-1' }, 'item-1')).toBe('removed');
    expect(db.findFileBucketByKey).toHaveBeenCalledWith('tenant-1', 'ocr-in', 'p2');
    expect(db.findFileRecordByKey).toHaveBeenCalledWith('disk', 'ocr-in', 'jobs/a.pdf', 'p2');
    expect(h.order).toEqual(['objects', 'record']);
  });

  it('leaves a bucket file the job only read, or one another job uploaded', async () => {
    const remover = createRetentionFileRemover(db, tenant);
    db.findFileRecordByKey.mockResolvedValueOnce(original({ metadata: {} }) as never);
    expect(await remover.remove('ocr-original', source, { jobId: 'job-1' }, 'item-1')).toBe('kept');
    db.findFileRecordByKey.mockResolvedValueOnce(original({ metadata: { ocrJobId: 'job-2' } }) as never);
    expect(await remover.remove('ocr-original', source, { jobId: 'job-1' }, 'item-1')).toBe('kept');
    expect(h.removeStoredObjects).not.toHaveBeenCalled();
  });

  it('a url source, a missing bucket or a missing record leaves nothing to remove', async () => {
    const remover = createRetentionFileRemover(db, tenant);
    expect(await remover.remove('ocr-original', { kind: 'url', url: 'https://example.test/a.pdf' }, { jobId: 'job-1' }, 'item-1')).toBe('gone');
    db.findFileBucketByKey.mockResolvedValueOnce(null);
    expect(await remover.remove('ocr-original', source, { jobId: 'job-1' }, 'item-1')).toBe('gone');
    db.findFileRecordByKey.mockResolvedValueOnce(null);
    expect(await remover.remove('ocr-original', source, { jobId: 'job-1' }, 'item-1')).toBe('gone');
    expect(h.removeStoredObjects).not.toHaveBeenCalled();
  });
});

describe('batch outputs', () => {
  const outputFile = { bucketKey: 'out', objectKey: 'batches/b1/output.jsonl' };
  const output = (over: Record<string, unknown> = {}) => ({
    _id: 'file-7', tenantId: 'tenant-1', projectId: 'p3', providerKey: 's3', bucketKey: 'out', key: 'batches/b1/output.jsonl',
    name: 'batch-b1-output.jsonl', size: 10, markdownStatus: 'skipped', createdBy: 'u1', metadata: { batchId: 'b1' }, ...over,
  });

  beforeEach(() => {
    db.findFileBucketByKey.mockResolvedValue({ key: 'out', providerKey: 's3' } as never);
    db.listFileBucketStats.mockResolvedValue([]);
  });

  it('a bucket deleted with its records left: the output record is dropped and logged; none left is gone', async () => {
    db.findFileBucketByKey.mockResolvedValue(null);
    db.listFileBucketStats.mockResolvedValue([{ providerKey: 's3', bucketKey: 'out', fileCount: 1, totalBytes: 10 }]);
    db.findFileRecordByKey.mockResolvedValueOnce(output() as never);
    h.requireBucketContext.mockRejectedValue(new h.FakeFileServiceError('bucket_not_found'));
    const remover = createRetentionFileRemover(db, tenant);
    expect(await remover.remove('batch-output', outputFile, { projectId: 'p3' }, 'b1')).toBe('gone');
    expect(db.findFileRecordByKey).toHaveBeenCalledWith('s3', 'out', 'batches/b1/output.jsonl', 'p3');
    expect(db.deleteFileRecord).toHaveBeenCalledWith('file-7');
    expect(h.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ code: 'retention_file_orphaned', fileId: 'file-7' }));

    db.findFileRecordByKey.mockResolvedValueOnce(null);
    expect(await remover.remove('batch-output', outputFile, { projectId: 'p3' }, 'b1')).toBe('gone');
    expect(db.deleteFileRecord).toHaveBeenCalledTimes(1);
  });

  it('removes the output the batch wrote, in the batch\'s project', async () => {
    db.findFileRecordByKey.mockResolvedValue(output() as never);
    const remover = createRetentionFileRemover(db, tenant);
    expect(await remover.remove('batch-output', JSON.stringify(outputFile), { projectId: 'p3' }, 'b1')).toBe('removed');
    expect(db.findFileBucketByKey).toHaveBeenCalledWith('tenant-1', 'out', 'p3');
    expect(db.findFileRecordByKey).toHaveBeenCalledWith('s3', 'out', 'batches/b1/output.jsonl', 'p3');
    expect(h.requireBucketContext).toHaveBeenCalledWith('tenant_acme', 'tenant-1', 'p3', 'out', 'read', { cleanup: true });
    expect(h.order).toEqual(['objects', 'record']);
  });

  it('leaves a file at that key another batch (or a person) wrote; an output never written leaves nothing', async () => {
    const remover = createRetentionFileRemover(db, tenant);
    db.findFileRecordByKey.mockResolvedValueOnce(output({ metadata: { batchId: 'b2' } }) as never);
    expect(await remover.remove('batch-output', outputFile, { projectId: 'p3' }, 'b1')).toBe('kept');
    db.findFileRecordByKey.mockResolvedValueOnce(output({ metadata: {} }) as never);
    expect(await remover.remove('batch-output', outputFile, { projectId: 'p3' }, 'b1')).toBe('kept');
    expect(await remover.remove('batch-output', { bucketKey: 'out' }, { projectId: 'p3' }, 'b1')).toBe('gone');
    expect(h.removeStoredObjects).not.toHaveBeenCalled();
  });
});

describe('with the engine', () => {
  it('a file record lookup that times out: the pointer stays, the item fails, the watermark does not move', async () => {
    const items = planWork(emptyPolicy(), { mode: { kind: 'policy' }, now: new Date(), classes: ['content'] })
      .filter((item) => item.targetId === 'browser_session_events');
    db.retentionSelectRows.mockResolvedValueOnce([{ id: 'step-1', values: { artifact: JSON.stringify(pointer), projectId: 'p1' } }])
      .mockResolvedValue([]);
    db.retentionClearByIds.mockResolvedValue(0);
    db.retentionRedactBatch.mockResolvedValue(0);
    db.findFileRecordById.mockRejectedValue(new Error('operation exceeded time limit'));
    const marks = new Map<string, unknown>();

    const result = await runWork(db, items, {
      dryRun: false, batchSize: 10, deadline: Date.now() + 60_000,
      files: createRetentionFileRemover(db, tenant),
      watermarks: { get: async (k) => marks.get(k), set: async (k, v) => { marks.set(k, v); } },
    });

    expect(db.retentionClearByIds.mock.calls.flatMap((call) => call[1] as string[])).toEqual([]);
    expect(result.items[0]).toMatchObject({ filesFailed: 1, error: expect.stringMatching(/operation exceeded time limit/) });
    expect(result.errors).toBe(1);
    expect(marks.size).toBe(0);
    expect(h.removeStoredObjects).not.toHaveBeenCalled();
  });
});

describe('destruction record', () => {
  const items = planWork(emptyPolicy(), { mode: { kind: 'policy' }, now: new Date('2026-11-15T00:00:00Z'), classes: ['content', 'trace'] })
    .filter((item) => item.targetId === 'browser_session_events');
  const content = items.find((item) => item.class === 'content')!;
  const result = (over: Partial<RetentionRunResult['items'][number]>): RetentionRunResult => ({
    done: true, cancelled: false, dryRun: false, deleted: 0, redacted: 0, files: 0, wouldDelete: 0, wouldRedact: 0, errors: 0,
    items: [{
      key: content.key, targetId: content.targetId, collection: content.collection, class: content.class, action: content.action,
      days: content.days, before: '2026-10-16T00:00:00.000Z', affected: 0, cascaded: 0, files: 0, filesHeld: 0, filesFailed: 0, ...over,
    }],
  });

  it('is written as retention.reaper with one line per item that removed files', async () => {
    await writeFileDestructionRecord(db, 'tenant-1', items, result({ files: 3, filesHeld: 1 }), { purgeId: 'pg-1' });
    expect(db.createAuditLog).toHaveBeenCalledWith({
      tenantId: 'tenant-1', actorType: 'system', service: 'retention', action: 'admin', event: 'retention.reaper',
      outcome: 'success', resourceType: 'retention',
      metadata: {
        mechanism: 'retention-files', policyEnforced: true, deleted: 3, errors: 0, purgeId: 'pg-1',
        lines: [{ target: 'browser_session_events', class: 'content', days: 30, source: 'default', cutoff: '2026-10-16T00:00:00.000Z', deleted: 3, held: 1 }],
      },
    });
  });

  it('records a failure even when nothing was removed', async () => {
    await writeFileDestructionRecord(db, 'tenant-1', items, result({ filesFailed: 2 }));
    expect(db.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'failure', metadata: expect.objectContaining({ deleted: 0, errors: 2 }),
    }));
  });

  it('writes nothing for a run that removed nothing, or a dry run, and never throws', async () => {
    await writeFileDestructionRecord(db, 'tenant-1', items, result({}));
    await writeFileDestructionRecord(db, 'tenant-1', items, { ...result({ files: 4 }), dryRun: true });
    expect(db.createAuditLog).not.toHaveBeenCalled();

    db.createAuditLog.mockRejectedValueOnce(new Error('write refused'));
    await expect(writeFileDestructionRecord(db, 'tenant-1', items, result({ files: 1 }))).resolves.toBeUndefined();
    expect(h.warn).toHaveBeenCalledWith('Could not write a retention record', expect.objectContaining({ error: 'write refused' }));
  });
});
