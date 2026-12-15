/**
 * Unit tests - an OCR item that names a stored file is read under the Files read rules.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getFileRecord: vi.fn(),
  assertVisible: vi.fn(),
  refuseSessionLinked: vi.fn(),
}));

vi.mock('@/lib/services/files', () => ({ getFileRecord: h.getFileRecord }));
vi.mock('@/lib/services/files/errors', () => ({
  FileServiceError: class FileServiceError extends Error {
    constructor(public code: string, public status: number, message: string) { super(message); }
  },
}));
vi.mock('@/server/api/ragOwnedResources', () => ({ ragFileGuard: () => ({ assertVisible: h.assertVisible }) }));
vi.mock('@/server/api/plugins/agent-session-access', () => ({ refuseSessionLinked: h.refuseSessionLinked }));
vi.mock('@/server/api/plugins/session-linked-files', () => ({
  sessionOfFile: (record: { conversationId?: string }) => record.conversationId ?? null,
}));

import { refuseOcrBucketItems } from '@/server/api/plugins/ocr-bucket-access';
import { FileServiceError } from '@/lib/services/files/errors';

const scope = { tenantDbName: 'db', tenantId: 't', projectId: 'p' };
const bucketItem = { source: { kind: 'bucket' as const, bucketKey: 'b', objectKey: 'o' } };
const urlItem = { source: { kind: 'url' as const, url: 'https://example.com/a.pdf' } } as never;
const request = {} as never;

beforeEach(() => {
  vi.clearAllMocks();
  h.getFileRecord.mockResolvedValue({ key: 'o' });
  h.assertVisible.mockResolvedValue(undefined);
  h.refuseSessionLinked.mockResolvedValue(null);
});

describe('refuseOcrBucketItems', () => {
  it('asks nothing for items that name no stored file', async () => {
    expect(await refuseOcrBucketItems(request, scope, [urlItem], { filesRead: async () => false })).toBeNull();
    expect(h.getFileRecord).not.toHaveBeenCalled();
  });

  it('refuses a caller without read access to Files', async () => {
    const out = await refuseOcrBucketItems(request, scope, [bucketItem], { filesRead: async () => false });
    expect(out).toMatchObject({ kind: 'plain', status: 403 });
    expect(h.getFileRecord).not.toHaveBeenCalled();
  });

  it('answers not found only for a file that is missing or hidden by its knowledge base', async () => {
    const notFound = new FileServiceError('file_not_found', 404, 'File record not found.');
    h.assertVisible.mockRejectedValue(notFound);
    expect(await refuseOcrBucketItems(request, scope, [bucketItem], { filesRead: async () => true })).toMatchObject({ kind: 'plain', status: 404 });
    h.assertVisible.mockResolvedValue(undefined);
    h.getFileRecord.mockRejectedValue(notFound);
    expect(await refuseOcrBucketItems(request, scope, [bucketItem], { filesRead: async () => true })).toMatchObject({ kind: 'plain', status: 404 });
  });

  it('answers a safe 500, not 404, for an unexpected failure', async () => {
    h.getFileRecord.mockRejectedValue(new Error('db down'));
    const out = await refuseOcrBucketItems(request, scope, [bucketItem], { filesRead: async () => true });
    expect(out).toEqual({ kind: 'plain', status: 500, message: 'Internal server error' });
    h.getFileRecord.mockResolvedValue({ key: 'o' });
    h.assertVisible.mockRejectedValue(new Error('kb lookup failed'));
    expect(await refuseOcrBucketItems(request, scope, [bucketItem], { filesRead: async () => true })).toMatchObject({ status: 500 });
  });

  it('hands a session refusal on as it is, the 503 included', async () => {
    h.getFileRecord.mockResolvedValue({ key: 'o', conversationId: 'c1' });
    for (const refusal of [{ ok: false, status: 403, reason: 'forbidden' }, { ok: false, status: 503, reason: 'unavailable', decisionId: 'd1' }]) {
      h.refuseSessionLinked.mockResolvedValue(refusal);
      const out = await refuseOcrBucketItems(request, scope, [bucketItem], { filesRead: async () => true });
      expect(out).toEqual({ kind: 'session', refusal });
    }
    expect(h.refuseSessionLinked).toHaveBeenCalledWith(request, 'c1', 'view', {});
  });

  it('lets a readable file through', async () => {
    expect(await refuseOcrBucketItems(request, scope, [bucketItem, urlItem], { filesRead: async () => true })).toBeNull();
  });
});
