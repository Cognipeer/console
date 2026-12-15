/**
 * OCR job items that name a stored file are read under the Files read decision of the REAL policy
 * engine over a real SQLite provider (token scope, project limits and custom policies count), and an
 * authorization outage or a storage failure is not reported as a missing file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  requireApiToken: vi.fn(),
  engineDown: { value: false },
  addFilesToJob: vi.fn(),
  getFileRecord: vi.fn(),
}));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    runWithTenantScope: async (tenantDbName: string, fn: (db: any) => unknown) => {
      const db = await hoisted.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});
vi.mock('@/lib/core/lifecycle', () => ({ isShuttingDown: vi.fn().mockReturnValue(false) }));
vi.mock('@/lib/services/apiTokenAuth', () => {
  class ApiTokenAuthError extends Error {
    status: number;

    constructor(message: string, status = 401) {
      super(message);
      this.status = status;
    }
  }
  return { ApiTokenAuthError, requireApiTokenFromHeader: hoisted.requireApiToken };
});
vi.mock('@/lib/iam/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/iam/engine')>();
  return {
    ...actual,
    authorize: (input: Parameters<typeof actual.authorize>[0]) => (hoisted.engineDown.value && input.action === 'files.read'
      ? Promise.resolve({ allowed: false, reasons: [], errors: ['the engine is down'], obligations: {}, durationUs: 0, failed: true } as Awaited<ReturnType<typeof actual.authorize>>)
      : actual.authorize(input)),
  };
});
vi.mock('@/lib/quota/quotaGuard', () => ({
  checkBudget: vi.fn().mockResolvedValue({ allowed: true }),
  checkPerRequestLimits: vi.fn().mockResolvedValue({ allowed: true }),
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
  checkResourceQuota: vi.fn().mockResolvedValue({ allowed: true }),
}));
vi.mock('@/lib/services/ocrJobs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/ocrJobs')>();
  return {
    ...actual,
    getOcrJob: vi.fn().mockResolvedValue({ _id: 'job-1', ocrModelKey: 'ocr-m', name: 'j', status: 'active', bucketKey: 'b', outputs: [] }),
    addFilesToJob: hoisted.addFilesToJob,
  };
});
vi.mock('@/lib/services/files', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/files')>();
  return { ...actual, getFileRecord: hoisted.getFileRecord };
});

import { drainPendingTasks } from '@/lib/core/asyncTask';
import { SQLiteProvider } from '@/lib/database/sqlite.provider';
import type { IUser } from '@/lib/database';
import { FileServiceError } from '@/lib/services/files/errors';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { resetEnforceStatsForTests } from '@/lib/iam/enforce';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetProjectNarrowingCachesForTests } from '@/lib/iam/projectNarrowing';
import { resetResourceAuthzThrottleForTests } from '@/lib/iam/resourceAuthz';
import { resetResourceAuthzStatsForTests } from '@/lib/iam/resourceAuthzStats';
import { compileSpec } from '@/lib/iam/policySpec';
import { createPolicy } from '@/lib/iam/store';
import { clientOcrJobsApiPlugin } from '@/server/api/plugins/client-ocr-jobs';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';

let db: SQLiteProvider;
let tmpDir: string;
let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
let tenantId: string;
let projectId: string;
let member: IUser;
const dbName = 'tenant_ocr_bucket';

async function tokenFor(user: IUser) {
  hoisted.requireApiToken.mockResolvedValue({
    token: 'tok',
    tokenRecord: { _id: 'tok-1', userId: String(user._id), servicePermissions: null },
    tenant: { licenseType: 'FREE' },
    tenantId,
    tenantSlug: 'ocr-bucket',
    tenantDbName: dbName,
    projectId,
    user,
  });
}

async function setUpMember(files?: 'none') {
  member = await db.createUser({ tenantId, email: `m${files ?? 'ok'}@x.io`, name: 'm', password: '$2b$10$x', role: 'user', licenseId: 'FREE', features: [] });
  await db.upsertUserProject({
    tenantId, userId: String(member._id), projectId, role: 'member',
    ...(files ? { servicePermissions: { files, ocr: 'write' } } : {}),
  } as never);
  await tokenFor(member);
}

beforeEach(async () => {
  vi.clearAllMocks();
  hoisted.engineDown.value = false;
  hoisted.getFileRecord.mockResolvedValue({ key: 'o', bucketKey: 'b' });
  hoisted.addFilesToJob.mockResolvedValue({ sync: false, items: [] });
  tmpDir = mkdtempSync(path.join(tmpdir(), 'ocr-bucket-'));
  db = new SQLiteProvider(tmpDir, 'test_main');
  await db.connect();
  hoisted.getDatabase.mockResolvedValue(db);
  resetPrincipalCacheForTests();
  resetIamEngineForTests();
  resetProjectNarrowingCachesForTests();
  resetEnforceStatsForTests();
  resetResourceAuthzThrottleForTests();
  resetResourceAuthzStatsForTests();
  configureIamEngine({ validateRequests: true, versionCheckMs: 5_000 });
  const tenant = await db.createTenant({ companyName: 'Acme', slug: 'acme-ocr-bucket', dbName, licenseType: 'FREE', ownerId: 'owner-1' });
  tenantId = String(tenant._id);
  await db.switchToTenant(dbName);
  projectId = String((await db.createProject({ tenantId, key: 'main', name: 'Main', createdBy: 'x' }))._id);
  app = await createFastifyApiTestApp(clientOcrJobsApiPlugin);
  await app.ready();
});

afterEach(async () => {
  await app.close();
  await drainPendingTasks();
  await db.disconnect();
  rmSync(tmpDir, { recursive: true, force: true });
});

const send = (items: unknown[]) => app.inject({
  method: 'POST',
  url: '/api/client/v1/ocr-jobs/job-1/files',
  headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
  payload: JSON.stringify({ items }),
});
const bucketItem = { source: { kind: 'bucket', bucketKey: 'b', objectKey: 'o' } };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (res: { body: string }) => parseJsonBody<any>(res.body);

describe('OCR items that name a stored file', () => {
  it('queue the file for a caller with Files read', async () => {
    await setUpMember();
    const res = await send([bucketItem]);
    expect(res.statusCode).toBe(202);
    expect(hoisted.addFilesToJob).toHaveBeenCalledTimes(1);
  });

  it('are refused, and nothing is queued, when the project sets Files to none', async () => {
    await setUpMember('none');
    const res = await send([bucketItem]);
    expect(res.statusCode).toBe(403);
    expect(hoisted.addFilesToJob).not.toHaveBeenCalled();
  });

  it('are refused, and nothing is queued, when a custom policy forbids Files read', async () => {
    await setUpMember();
    const compiled = await compileSpec({ effect: 'forbid', principals: { users: [String(member._id)] }, actions: ['files.read'], resources: { any: true } });
    expect(compiled.errors).toEqual([]);
    await createPolicy(dbName, { policyId: 'no-files-read', name: 'no files read', cedar: compiled.cedar, spec: compiled.spec }, 'tester');
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: true, versionCheckMs: 5_000 });
    const res = await send([bucketItem]);
    expect(res.statusCode).toBe(403);
    expect(hoisted.addFilesToJob).not.toHaveBeenCalled();
  });

  it('do not ask about Files for items that name no stored file', async () => {
    await setUpMember('none');
    const res = await send([{ source: { kind: 'url', url: 'https://example.com/a.pdf' } }]);
    expect(res.statusCode).toBe(202);
  });

  it('answer 404 only for a file that is missing', async () => {
    await setUpMember();
    hoisted.getFileRecord.mockRejectedValue(new FileServiceError('file_not_found', 404, 'File record not found.'));
    const res = await send([bucketItem]);
    expect(res.statusCode).toBe(404);
    expect(hoisted.addFilesToJob).not.toHaveBeenCalled();
  });

  it('answer 500, not 404, when the file store fails', async () => {
    await setUpMember();
    hoisted.getFileRecord.mockRejectedValue(new Error('connection reset'));
    const res = await send([bucketItem]);
    expect(res.statusCode).toBe(500);
    expect(JSON.stringify(json(res))).not.toContain('connection reset');
    expect(hoisted.addFilesToJob).not.toHaveBeenCalled();
  });

  it('answer 503 when authorization cannot be decided, with Retry-After', async () => {
    await setUpMember();
    // A custom rule in force makes the Files question go to the engine; the engine then fails for it only.
    const compiled = await compileSpec({ effect: 'forbid', principals: { users: ['nobody'] }, actions: ['models.read'], resources: { any: true } });
    await createPolicy(dbName, { policyId: 'unrelated', name: 'unrelated', cedar: compiled.cedar, spec: compiled.spec }, 'tester');
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: true, versionCheckMs: 5_000 });
    hoisted.engineDown.value = true;
    const res = await send([bucketItem]);
    expect(res.statusCode).toBe(503);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(hoisted.addFilesToJob).not.toHaveBeenCalled();
  });

  it('keep a session refusal\'s own status when the session cannot be read', async () => {
    await setUpMember();
    hoisted.getFileRecord.mockResolvedValue({ key: 'o', bucketKey: 'b', purpose: 'conversation', metadata: { conversationId: 'c1' }, conversationId: 'c1' });
    const spy = vi.spyOn(db, 'findAgentConversationById').mockRejectedValue(new Error('store down'));
    const res = await send([bucketItem]);
    spy.mockRestore();
    expect(res.statusCode).toBe(503);
    expect(JSON.stringify(json(res))).toContain('authorization_unavailable');
    expect(hoisted.addFilesToJob).not.toHaveBeenCalled();
  });
});
