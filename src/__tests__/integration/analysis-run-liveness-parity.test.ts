/**
 * Analysis runs whose job stopped (jobLiveness.ts), on every provider: the failure a reader stores is one conditional
 * write, so a job's result or heartbeat that lands after the reader's snapshot is never overwritten, and a second
 * reader of an old snapshot does not undo a result stored after the first one failed it. (A read from another project:
 * analysis-e2e.test.ts.)
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JOB_PENDING_STALE_MS, JOB_RUNNING_STALE_MS, STOPPED_RUNNING_ERROR, jobHasStopped, settleStoppedJobs } from '@/lib/core/jobLiveness';
import type { IAnalysisRun } from '@/lib/database';
import { describeForEachProvider } from './db-parity.helper';

describeForEachProvider('Analysis runs whose job stopped', (getDb) => {
  let tenantId: string;

  beforeEach(async () => {
    const slug = `anlive-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const dbName = `tenant_${slug}`;
    const db = getDb();
    const tenant = await db.createTenant({ companyName: 'Liveness Co', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    await db.switchToTenant(dbName);
  });

  /** A run its job last wrote `ageMs` ago. */
  async function seedRun(status: 'pending' | 'running', ageMs: number, projectId = 'p1'): Promise<IAnalysisRun> {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() - ageMs);
    try {
      return await getDb().createAnalysisRun({
        tenantId,
        projectId,
        definitionKey: 'intent',
        status,
        mode: 'sync',
        progress: { total: 1, completed: 0, failed: 0 },
        items: [],
        ...(status === 'running' ? { startedAt: new Date() } : {}),
        createdBy: 'tester',
      });
    } finally {
      vi.useRealTimers();
    }
  }

  const settle = (rows: IAnalysisRun[]) =>
    settleStoppedJobs(rows, async (run, expected, failure) =>
      (await getDb().failStoppedAnalysisRun(String(run._id), expected, failure)) ?? getDb().findAnalysisRunById(String(run._id)));

  it('fails a stopped running run, and a stopped pending one, saying why', async () => {
    const db = getDb();
    const running = await seedRun('running', JOB_RUNNING_STALE_MS + 60_000);
    const pending = await seedRun('pending', JOB_PENDING_STALE_MS + 60_000);
    const fresh = await seedRun('running', 10_000);
    const settled = await settle([running, pending, fresh]);
    expect(settled.map((run) => run.status)).toEqual(['failed', 'failed', 'running']);
    expect(await db.findAnalysisRunById(String(running._id))).toMatchObject({ status: 'failed', error: STOPPED_RUNNING_ERROR });
    expect((await db.findAnalysisRunById(String(pending._id)))?.status).toBe('failed');
    expect((await db.findAnalysisRunById(String(fresh._id)))?.status).toBe('running');
  });

  it('keeps the result a job stored after the reader\'s snapshot', async () => {
    const db = getDb();
    const snapshot = await seedRun('running', JOB_RUNNING_STALE_MS + 60_000);
    expect(jobHasStopped(snapshot)).toBe(true);
    // The job was alive after all: it finishes between the read and the settlement.
    await db.updateAnalysisRun(String(snapshot._id), { status: 'completed', progress: { total: 1, completed: 1, failed: 0 }, finishedAt: new Date() });

    const [shown] = await settle([snapshot]);
    expect(shown.status).toBe('completed');
    expect(await db.findAnalysisRunById(String(snapshot._id))).toMatchObject({ status: 'completed', progress: { completed: 1 } });
  });

  it('keeps a run whose job beat after the reader\'s snapshot', async () => {
    const db = getDb();
    const snapshot = await seedRun('running', JOB_RUNNING_STALE_MS + 60_000);
    await db.updateAnalysisRun(String(snapshot._id), {});

    const [shown] = await settle([snapshot]);
    expect(shown.status).toBe('running');
    expect((await db.findAnalysisRunById(String(snapshot._id)))?.status).toBe('running');
  });

  it('fails a run once for two readers of the same snapshot, and keeps a result stored between them', async () => {
    const db = getDb();
    const snapshot = await seedRun('running', JOB_RUNNING_STALE_MS + 60_000);
    const first = await db.failStoppedAnalysisRun(
      String(snapshot._id),
      { status: 'running', staleBefore: new Date(Date.now() - JOB_RUNNING_STALE_MS) },
      { error: STOPPED_RUNNING_ERROR, finishedAt: new Date() },
    );
    expect(first?.status).toBe('failed');
    // The job's late result is written over the failure; a second reader with the old snapshot must not undo it.
    await db.updateAnalysisRun(String(snapshot._id), { status: 'completed', finishedAt: new Date() });
    const [second] = await settle([snapshot]);
    expect(second.status).toBe('completed');
    expect((await db.findAnalysisRunById(String(snapshot._id)))?.status).toBe('completed');
  });

  it('a late completion that clears the error leaves no stopped-job error; a change without error keeps it', async () => {
    const db = getDb();
    const failedOne = await seedRun('running', JOB_RUNNING_STALE_MS + 60_000);
    const kept = await seedRun('running', JOB_RUNNING_STALE_MS + 60_000);
    await settle([failedOne, kept]);
    expect(await db.findAnalysisRunById(String(failedOne._id))).toMatchObject({ status: 'failed', error: STOPPED_RUNNING_ERROR });

    const completed = await db.updateAnalysisRun(String(failedOne._id), { status: 'completed', progress: { total: 1, completed: 1, failed: 0 }, finishedAt: new Date(), error: null });
    expect(completed?.status).toBe('completed');
    expect(completed?.error).toBeUndefined();
    const stored = await db.findAnalysisRunById(String(failedOne._id));
    expect(stored).toMatchObject({ status: 'completed', progress: { completed: 1 } });
    expect(stored?.error).toBeUndefined();
    expect(stored && 'error' in stored ? stored.error : undefined).toBeUndefined();

    // Leaving error out changes nothing about it.
    await db.updateAnalysisRun(String(kept._id), { progress: { total: 1, completed: 0, failed: 1 } });
    expect(await db.findAnalysisRunById(String(kept._id))).toMatchObject({ status: 'failed', error: STOPPED_RUNNING_ERROR });
  });
});
