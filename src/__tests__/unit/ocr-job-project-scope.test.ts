/**
 * Unit tests — OCR job functions called with a project (API tokens are bound to one) only reach the
 * jobs of that project; a job of another project answers as a missing one. A job stored without a
 * project stays reachable, and a caller without a project (the dashboard checks its own scope) is unchanged.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  db: {
    switchToTenant: vi.fn().mockResolvedValue(undefined),
    findOcrJobById: vi.fn(),
    findOcrJobItemById: vi.fn(),
    updateOcrJob: vi.fn(),
    deleteOcrJob: vi.fn(),
    listOcrJobItems: vi.fn(),
  },
}));

vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(async () => mocks.db),
  runWithTenantScope: vi.fn(async (_name: string, fn: (db: unknown) => unknown) => fn(mocks.db)),
}));
vi.mock('@/lib/core/queue', () => ({ getQueue: vi.fn() }));
vi.mock('@/lib/services/files/fileService', () => ({ uploadFile: vi.fn() }));
vi.mock('@/lib/services/ocrJobs/ocrJobRunner', () => ({ processOcrItem: vi.fn(), OCR_ITEM_HELD_WHILE_PAUSED: 'held' }));

import {
  addFilesToJob,
  deleteOcrJob,
  getOcrJob,
  getOcrJobItem,
  getOcrJobItems,
  setOcrJobStatus,
  updateOcrJob,
} from '@/lib/services/ocrJobs/ocrJobService';

const TOKEN = { tenantDbName: 'tenant_db', tenantId: 'tenant-1', projectId: 'proj-1' };
const job = (projectId?: string) => ({ _id: 'job-1', tenantId: 'tenant-1', status: 'active', ocrModelKey: 'm', outputs: ['full_text'], ...(projectId ? { projectId } : {}) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.db.updateOcrJob.mockImplementation(async (_id: string, patch: object) => ({ _id: 'job-1', ...patch }));
  mocks.db.deleteOcrJob.mockResolvedValue(true);
  mocks.db.listOcrJobItems.mockResolvedValue([]);
  mocks.db.findOcrJobItemById.mockResolvedValue({ _id: 'item-1', tenantId: 'tenant-1', jobId: 'job-1' });
});

describe('OCR job functions are project-scoped', () => {
  it('a job of another project is neither read, changed, paused nor deleted', async () => {
    mocks.db.findOcrJobById.mockResolvedValue(job('proj-2'));

    expect(await getOcrJob(TOKEN, 'job-1')).toBeNull();
    expect(await getOcrJobItems(TOKEN, 'job-1')).toBeNull();
    expect(await getOcrJobItem(TOKEN, 'job-1', 'item-1')).toBeNull();
    expect(await updateOcrJob(TOKEN, 'job-1', { callbackUrl: 'https://example.test/hook' })).toBeNull();
    expect(await setOcrJobStatus(TOKEN, 'job-1', 'paused')).toBeNull();
    expect(await deleteOcrJob(TOKEN, 'job-1')).toBe(false);
    await expect(addFilesToJob({ ...TOKEN, userId: 'u' }, 'job-1', [{ source: 'url', url: 'https://example.test/a.pdf' } as never]))
      .rejects.toThrow('Job not found');

    expect(mocks.db.updateOcrJob).not.toHaveBeenCalled();
    expect(mocks.db.deleteOcrJob).not.toHaveBeenCalled();
  });

  it('a job of the caller\'s project works', async () => {
    mocks.db.findOcrJobById.mockResolvedValue(job('proj-1'));

    expect(await getOcrJob(TOKEN, 'job-1')).not.toBeNull();
    expect(await getOcrJobItem(TOKEN, 'job-1', 'item-1')).not.toBeNull();
    expect(await deleteOcrJob(TOKEN, 'job-1')).toBe(true);
  });

  it('a job stored without a project, or a caller without a project, is unchanged', async () => {
    mocks.db.findOcrJobById.mockResolvedValue(job(undefined));
    expect(await getOcrJob(TOKEN, 'job-1')).not.toBeNull();

    mocks.db.findOcrJobById.mockResolvedValue(job('proj-2'));
    expect(await getOcrJob({ tenantDbName: 'tenant_db', tenantId: 'tenant-1' }, 'job-1')).not.toBeNull();
  });
});
