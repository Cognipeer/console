/**
 * Liveness of a background job's run row: the job writes its row while it
 * works, one write at a time; a row nothing has written for longer than its
 * limit has lost its job and is stored as failed when it is read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  JOB_HEARTBEAT_MS,
  JOB_PENDING_STALE_MS,
  JOB_RUNNING_STALE_MS,
  NEVER_STARTED_ERROR,
  STOPPED_RUNNING_ERROR,
  jobHasStopped,
  jobInFlight,
  settleStoppedJobs,
  startJobHeartbeat,
} from '@/lib/core/jobLiveness';

afterEach(() => {
  vi.useRealTimers();
});

const ago = (ms: number) => new Date(Date.now() - ms);

describe('heartbeat', () => {
  it('writes every interval until stopped', async () => {
    vi.useFakeTimers();
    const touch = vi.fn().mockResolvedValue(undefined);

    const stop = startJobHeartbeat(touch);
    await vi.advanceTimersByTimeAsync(JOB_HEARTBEAT_MS * 3);
    await stop();
    await vi.advanceTimersByTimeAsync(JOB_HEARTBEAT_MS * 3);

    expect(touch).toHaveBeenCalledTimes(3);
  });

  it('writes one beat at a time, and its stop waits for the one in progress', async () => {
    vi.useFakeTimers();
    let inProgress = 0;
    let most = 0;
    let finishLast!: () => void;
    const touch = vi.fn(() => {
      inProgress += 1;
      most = Math.max(most, inProgress);
      return new Promise<void>((resolve) => {
        finishLast = () => {
          inProgress -= 1;
          resolve();
        };
      });
    });

    const stop = startJobHeartbeat(touch, 10);
    await vi.advanceTimersByTimeAsync(35);
    expect(touch).toHaveBeenCalledTimes(1);

    let stopped = false;
    const stopping = stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    finishLast();
    // The beats queued behind it run, then the stop returns.
    for (let i = 0; i < 5 && !stopped; i += 1) {
      await vi.advanceTimersByTimeAsync(0);
      if (inProgress > 0) finishLast();
    }
    await stopping;
    expect(most).toBe(1);
  });

  it('survives a failed write', async () => {
    vi.useFakeTimers();
    const touch = vi.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue(undefined);

    const stop = startJobHeartbeat(touch);
    await vi.advanceTimersByTimeAsync(JOB_HEARTBEAT_MS * 2);
    await stop();

    expect(touch).toHaveBeenCalledTimes(2);
  });
});

describe('a stopped job', () => {
  it('is a running row nothing wrote for longer than its limit', () => {
    expect(jobHasStopped({ status: 'running', updatedAt: ago(JOB_RUNNING_STALE_MS + 1_000) })).toBe(true);
    expect(jobHasStopped({ status: 'running', updatedAt: ago(JOB_RUNNING_STALE_MS - 1_000) })).toBe(false);
  });

  it('is a pending row no job picked up for longer than its limit', () => {
    expect(jobHasStopped({ status: 'pending', createdAt: ago(JOB_PENDING_STALE_MS + 1_000) })).toBe(true);
    // Waiting in the queue behind other runs is not stopped.
    expect(jobHasStopped({ status: 'pending', createdAt: ago(JOB_RUNNING_STALE_MS + 1_000) })).toBe(false);
  });

  it('is never a finished row', () => {
    expect(jobHasStopped({ status: 'completed', updatedAt: ago(JOB_PENDING_STALE_MS * 10) })).toBe(false);
    expect(jobInFlight({ status: 'completed', updatedAt: ago(1_000) })).toBe(false);
    expect(jobInFlight({ status: 'running', updatedAt: ago(1_000) })).toBe(true);
  });
});

describe('settling', () => {
  it('stores only the stopped rows as failed, saying why', async () => {
    const rows = [
      { id: 'a', status: 'running', updatedAt: ago(JOB_RUNNING_STALE_MS + 1_000) },
      { id: 'b', status: 'pending', updatedAt: ago(JOB_PENDING_STALE_MS + 1_000) },
      { id: 'c', status: 'running', updatedAt: ago(1_000) },
    ];
    const fail = vi.fn(async (row: (typeof rows)[number], _expected: object, failure: object) => ({ ...row, status: 'failed', ...failure }));

    const before = Date.now();
    const settled = await settleStoppedJobs(rows, fail);

    expect(settled.map((r) => r.status)).toEqual(['failed', 'failed', 'running']);
    expect(fail).toHaveBeenCalledTimes(2);
    expect(fail.mock.calls[0]![2]).toMatchObject({ error: STOPPED_RUNNING_ERROR });
    expect(fail.mock.calls[1]![2]).toMatchObject({ error: NEVER_STARTED_ERROR });
    // The write must still find the status the reader saw, unwritten since the limit.
    const [running, pending] = fail.mock.calls.map((call) => call[1] as { status: string; staleBefore: Date });
    expect(running.status).toBe('running');
    expect(pending.status).toBe('pending');
    expect(running.staleBefore.getTime()).toBeGreaterThanOrEqual(before - JOB_RUNNING_STALE_MS);
    expect(running.staleBefore.getTime()).toBeLessThanOrEqual(Date.now() - JOB_RUNNING_STALE_MS);
    expect(pending.staleBefore.getTime()).toBeLessThanOrEqual(Date.now() - JOB_PENDING_STALE_MS);
  });

  it('shows the row as now stored when a job wrote it after the read', async () => {
    const settled = await settleStoppedJobs(
      [{ status: 'running', updatedAt: ago(JOB_RUNNING_STALE_MS + 1_000) }],
      async () => ({ status: 'completed', updatedAt: new Date() }),
    );

    expect(settled[0]!.status).toBe('completed');
  });

  it('writes nothing when no row has stopped', async () => {
    const fail = vi.fn();
    const rows = [{ status: 'running', updatedAt: ago(1_000) }];

    expect(await settleStoppedJobs(rows, fail)).toBe(rows);
    expect(fail).not.toHaveBeenCalled();
  });

  it('shows a stopped row as it was read when the write fails or finds nothing', async () => {
    const row = { status: 'running', updatedAt: ago(JOB_RUNNING_STALE_MS + 1_000) };
    const failed = await settleStoppedJobs([row], async () => { throw new Error('db down'); });
    const gone = await settleStoppedJobs([row], async () => null);

    expect(failed[0]).toBe(row);
    expect(gone[0]).toBe(row);
  });
});
