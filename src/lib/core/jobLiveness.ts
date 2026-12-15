/**
 * Liveness of a background job's run row (an analysis run). Evaluation runs
 * have their own heartbeat and sweep (evaluation/evaluationRunReconciler.ts).
 *
 * A job that stops without finishing (its node stopped, the queue dropped it)
 * would leave its row `pending` or `running` forever: the dashboard shows it
 * in progress, and a guard against duplicate runs may refuse new ones. So the
 * job writes its row every JOB_HEARTBEAT_MS while it works, and a row nothing
 * has written for longer than its limit has lost its job: the code that reads
 * it stores it as failed. That write is conditional (see `settleStoppedJobs`):
 * it lands only while the row is still in the status the reader saw and still
 * unwritten since the limit, so a job's own result or heartbeat that lands
 * first is never overwritten. A job that turns out to be alive after all still
 * writes its result over a failure.
 */

export const JOB_HEARTBEAT_MS = 60_000;
/** A running row its job has not written for this long has lost its job. */
export const JOB_RUNNING_STALE_MS = 5 * 60_000;
/** A pending row no job has picked up for this long never reached one. */
export const JOB_PENDING_STALE_MS = 60 * 60_000;

export const STOPPED_RUNNING_ERROR = 'The run stopped: the job running it ended without finishing. Start it again.';
export const NEVER_STARTED_ERROR = 'The run never started: no job picked it up. Start it again.';

interface RunRow {
  status?: string;
  updatedAt?: Date | string | null;
  createdAt?: Date | string | null;
}

/**
 * Calls `touch` every `intervalMs`, one call at a time, until the returned
 * stop is awaited. `touch` writes the row's `updatedAt` and nothing else, so
 * a beat that lands after the job's last write changes no outcome.
 */
export function startJobHeartbeat(touch: () => Promise<unknown>, intervalMs = JOB_HEARTBEAT_MS): () => Promise<void> {
  let beat: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    beat = beat.then(touch).catch(() => undefined);
  }, intervalMs);
  timer.unref?.();
  return async () => {
    clearInterval(timer);
    await beat;
  };
}

function staleLimit(status: string | undefined): number | null {
  return status === 'running' ? JOB_RUNNING_STALE_MS : status === 'pending' ? JOB_PENDING_STALE_MS : null;
}

/** True for a pending or running row whose job has stopped (see the limits above). */
export function jobHasStopped(row: RunRow, now = Date.now()): boolean {
  const limit = staleLimit(row.status);
  const at = row.updatedAt ?? row.createdAt;
  if (limit === null || !at) return false;
  return now - new Date(at).getTime() > limit;
}

/** True while a row's job may still be working on it. */
export function jobInFlight(row: RunRow, now = Date.now()): boolean {
  return (row.status === 'pending' || row.status === 'running') && !jobHasStopped(row, now);
}

/** What the failure of a stopped row must still find: the status the reader saw, and no write since `staleBefore`. */
export interface StoppedJobExpectation {
  status: 'pending' | 'running';
  staleBefore: Date;
}

/**
 * Stores the rows among `rows` whose job has stopped as failed, through
 * `fail`, and returns the list as it now stands. Writes nothing when none has.
 *
 * `fail` must write only while the stored row still matches `expected` (one
 * conditional update), and return the row as it is stored afterwards: the
 * failed row, or the row a job wrote meanwhile (its result, a heartbeat). When
 * it returns nothing, or the write fails, the row is shown as it was read.
 */
export async function settleStoppedJobs<T extends RunRow>(
  rows: T[],
  fail: (row: T, expected: StoppedJobExpectation, failure: { error: string; finishedAt: Date }) => Promise<T | null>,
): Promise<T[]> {
  const now = Date.now();
  if (!rows.some((row) => jobHasStopped(row, now))) return rows;
  return Promise.all(
    rows.map(async (row) => {
      if (!jobHasStopped(row, now)) return row;
      const status = row.status as StoppedJobExpectation['status'];
      const expected = { status, staleBefore: new Date(now - (staleLimit(status) ?? 0)) };
      const failure = { error: status === 'running' ? STOPPED_RUNNING_ERROR : NEVER_STARTED_ERROR, finishedAt: new Date(now) };
      const stored = await fail(row, expected, failure).catch(() => null);
      return stored ?? row;
    }),
  );
}
