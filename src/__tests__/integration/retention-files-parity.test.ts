/**
 * Retention of rows that point at stored files, on every provider: a browser
 * step's screenshot (cleared with the content class, gone with the row at the
 * latest) and an OCR item's uploaded original (gone with the item).
 *
 * The file goes first and the pointer second: the remover is called while the
 * row still points at the file, and a row whose file stays (held, or failed)
 * keeps its pointer and is not deleted. The remover itself (files.ts) has its
 * own unit test; here a recording one stands in for it.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseProvider, IBrowserSessionEvent } from '@/lib/database';
import {
  planWork,
  redactionWatermarkKey,
  runWork,
  type FileCursorStore,
  type RetentionFileOutcome,
  type RetentionFileRemover,
  type WatermarkStore,
} from '@/lib/retention/engine';
import type { RetentionHold } from '@/lib/retention/holds';
import { emptyPolicy, type RetentionPolicyInput } from '@/lib/retention/policy';
import type { RetentionClassId } from '@/lib/retention/classes';
import type { RetentionFileKind } from '@/lib/retention/targets';
import { describeForEachProvider } from './db-parity.helper';

const DAY = 86_400_000;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Call {
  kind: RetentionFileKind;
  pointer: Record<string, unknown>;
  row: Record<string, unknown>;
  /** The row still pointed at the file when its file was removed. */
  pointerStillThere: boolean;
}

describeForEachProvider('Retention of stored files', (getDb) => {
  let tenantId: string;
  const projectId = 'proj-files';
  let sessionId: string;

  beforeEach(async () => {
    const slug = `rfiles-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const db = getDb();
    const tenant = await db.createTenant({ companyName: 'Files Co', slug, dbName: `tenant_${slug}`, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    await db.switchToTenant(`tenant_${slug}`);
    sessionId = `session-${Math.random().toString(36).slice(2, 8)}`;
  });

  const policy = (classes: Partial<Record<RetentionClassId, number>>): RetentionPolicyInput => ({ ...emptyPolicy(), classes });

  const artifact = (fileId: string) => ({ bucketKey: 'shots', fileId, objectKey: `browser/${fileId}.png`, contentType: 'image/png' });

  async function step(sequence: number, extra: Partial<IBrowserSessionEvent> = {}): Promise<IBrowserSessionEvent> {
    return getDb().createBrowserSessionEvent({
      tenantId, projectId, sessionId, sequence, type: 'screenshot', status: 'success', data: { fullPage: true }, ...extra,
    } as Omit<IBrowserSessionEvent, '_id' | 'createdAt'>);
  }

  const steps = async () => (await getDb().listBrowserSessionEvents(sessionId)).sort((a, b) => a.sequence - b.sequence);

  /** Answers per file id (or per OCR object key); records each call and whether the row still pointed at the file. */
  function recordingRemover(answers: Record<string, RetentionFileOutcome | Error> = {}): RetentionFileRemover & { calls: Call[] } {
    const calls: Call[] = [];
    return {
      calls,
      async remove(kind, value, row, rowId) {
        const pointer = (typeof value === 'string' ? JSON.parse(value) : value) as Record<string, unknown>;
        const id = String(pointer.fileId ?? pointer.objectKey ?? pointer.url ?? '');
        let pointerStillThere = false;
        if (kind === 'browser-artifact') {
          pointerStillThere = (await steps()).some((s) => s.artifact?.fileId === pointer.fileId);
        } else if (kind === 'batch-output') {
          pointerStillThere = (await getDb().findBatchJobById(rowId))?.outputFile?.objectKey === pointer.objectKey;
        } else {
          const items = await getDb().listOcrJobItems(String(row.jobId));
          pointerStillThere = items.some((item) => {
            const source = item.source as { objectKey?: string; url?: string };
            return (source.objectKey ?? source.url) === id;
          });
        }
        calls.push({ kind, pointer, row, pointerStillThere });
        const answer = answers[id] ?? 'removed';
        if (answer instanceof Error) throw answer;
        return answer;
      },
    };
  }

  function run(db: DatabaseProvider, p: RetentionPolicyInput, now: Date, files?: RetentionFileRemover, watermarks?: WatermarkStore) {
    const items = planWork(p, { mode: { kind: 'policy' }, now, classes: ['content', 'trace', 'jobs'] })
      .filter((item) => item.targetId === 'browser_session_events' || item.targetId === 'ocr_job_items');
    return runWork(db, items, { dryRun: false, batchSize: 2, deadline: Date.now() + 60_000, files, watermarks });
  }

  it('the content class removes a step\'s screenshot, then clears the pointer; the step stays, newer steps are untouched', async () => {
    const db = getDb();
    await step(1, { artifact: artifact('f1') });
    await step(2);
    await step(3, { artifact: artifact('f3') });
    await step(4, { artifact: artifact('f4') });
    await pause(25);
    const cut = new Date();
    await pause(25);
    await step(5, { artifact: artifact('f5') });

    const remover = recordingRemover({ f3: 'gone', f4: 'kept' });
    const result = await run(db, policy({ content: 5 }), new Date(cut.getTime() + 5 * DAY), remover);

    expect(remover.calls.map((c) => c.pointer.fileId).sort()).toEqual(['f1', 'f3', 'f4']);
    expect(remover.calls.every((c) => c.kind === 'browser-artifact' && c.pointerStillThere)).toBe(true);
    expect(remover.calls[0].row.projectId).toBe(projectId);
    expect(result.errors).toBe(0);
    expect(result.files).toBe(1); // f1 removed; f3 was gone already, f4 not the row's own

    const after = await steps();
    expect(after.map((s) => s.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(after.slice(0, 4).map((s) => s.artifact ?? null)).toEqual([null, null, null, null]);
    expect(after.slice(0, 4).map((s) => s.data ?? null)).toEqual([null, null, null, null]);
    expect(after[4].artifact?.fileId).toBe('f5');
    expect(after[4].data).toEqual({ fullPage: true });
  });

  it('a screenshot that cannot be removed keeps its pointer, the item reports it, and the watermark stays put', async () => {
    const db = getDb();
    await step(1, { artifact: artifact('bad') });
    await step(2, { artifact: artifact('good') });
    await pause(25);
    const now = new Date(Date.now() + 5 * DAY);

    const marks = new Map<string, unknown>();
    const watermarks: WatermarkStore = { get: async (k) => marks.get(k), set: async (k, v) => { marks.set(k, v); } };
    const stepMarks = () => [...marks.keys()].filter((key) => key.startsWith('browser_session_events:'));
    const result = await run(db, policy({ content: 5 }), now, recordingRemover({ bad: new Error('storage unreachable') }), watermarks);

    const content = result.items.find((i) => i.targetId === 'browser_session_events' && i.class === 'content')!;
    expect(content.filesFailed).toBe(1);
    expect(content.error).toMatch(/1 stored file\(s\) could not be removed: storage unreachable/);
    expect(result.errors).toBe(1);
    expect(stepMarks()).toEqual([]);

    const after = await steps();
    expect(after[0].artifact?.fileId).toBe('bad');
    expect(after[1].artifact ?? null).toBeNull();

    // The next run tries the failed one again.
    const retry = recordingRemover();
    const again = await run(db, policy({ content: 5 }), now, retry, watermarks);
    expect(retry.calls.map((c) => c.pointer.fileId)).toEqual(['bad']);
    expect(again.errors).toBe(0);
    expect((await steps())[0].artifact ?? null).toBeNull();
    expect(stepMarks()).toHaveLength(1);
  });

  it('the trace class deletes steps after their file; a held file keeps its step; steps without a file go', async () => {
    const db = getDb();
    await step(1, { artifact: artifact('held') });
    await step(2, { artifact: artifact('f2') });
    await step(3);
    await step(4, { artifact: artifact('f4') });
    await pause(25);
    const cut = new Date();
    await pause(25);
    await step(5, { artifact: artifact('f5') });

    const remover = recordingRemover({ held: 'held' });
    // Content at 30 days: only the trace item reaches these rows.
    const result = await run(db, policy({ trace: 7, content: 30 }), new Date(cut.getTime() + 7 * DAY), remover);

    const trace = result.items.find((i) => i.targetId === 'browser_session_events' && i.class === 'trace')!;
    expect(trace).toMatchObject({ affected: 3, files: 2, filesHeld: 1, filesFailed: 0 });
    expect(trace.error).toBeUndefined();
    expect(remover.calls.every((c) => c.pointerStillThere)).toBe(true);
    // A held row is asked once per item, not again on every batch.
    expect(remover.calls.map((c) => c.pointer.fileId).sort()).toEqual(['f2', 'f4', 'held']);

    const after = await steps();
    expect(after.map((s) => s.sequence)).toEqual([1, 5]);
    expect(after[0].artifact?.fileId).toBe('held');
  });

  it('without a remover, steps that point at a file stay and the item says why; the others still go', async () => {
    const db = getDb();
    await step(1, { artifact: artifact('f1') });
    await step(2);
    await pause(25);

    const result = await run(db, policy({ trace: 7, content: 7 }), new Date(Date.now() + 8 * DAY));
    const trace = result.items.find((i) => i.targetId === 'browser_session_events' && i.class === 'trace')!;
    expect(trace.error).toMatch(/No file remover/);
    expect((await steps()).map((s) => s.sequence)).toEqual([1]);
  });

  it('an OCR item goes after its uploaded original; a running job\'s item is not touched', async () => {
    const db = getDb();
    const job = await db.createOcrJob({
      tenantId, projectId, status: 'active', bucketKey: 'ocr-in', ocrModelKey: 'ocr-model', outputs: ['markdown'], createdBy: 'u1',
    } as never);
    const jobId = String(job._id);
    const source = (objectKey: string) => ({ kind: 'bucket' as const, bucketKey: 'ocr-in', objectKey });
    await db.createOcrJobItem({ tenantId, jobId, index: 0, source: source('a.pdf'), status: 'completed' } as never);
    await db.createOcrJobItem({ tenantId, jobId, index: 1, source: { kind: 'url', url: 'https://example.test/b.pdf' }, status: 'failed' } as never);
    await db.createOcrJobItem({ tenantId, jobId, index: 2, source: source('c.pdf'), status: 'running' } as never);
    await db.createOcrJobItem({ tenantId, jobId, index: 3, source: source('d.pdf'), status: 'completed' } as never);
    await pause(25);

    const remover = recordingRemover({ 'https://example.test/b.pdf': 'gone', 'd.pdf': 'kept' });
    const result = await run(db, policy({ jobs: 30, content: 30 }), new Date(Date.now() + 31 * DAY), remover);

    const jobs = result.items.find((i) => i.targetId === 'ocr_job_items' && i.class === 'jobs')!;
    expect(jobs).toMatchObject({ affected: 3, files: 1, filesFailed: 0 });
    expect(remover.calls.every((c) => c.kind === 'ocr-original' && c.row.jobId === jobId && c.pointerStillThere)).toBe(true);
    expect(remover.calls.map((c) => c.pointer.objectKey ?? c.pointer.url).sort()).toEqual(['a.pdf', 'd.pdf', 'https://example.test/b.pdf']);

    const left = await db.listOcrJobItems(jobId);
    expect(left.map((item) => item.index)).toEqual([2]);
  });

  it('a completed batch job\'s output file goes with the content class; the job stays and reads without it', async () => {
    const db = getDb();
    const job = (status: string, outputFile?: { bucketKey: string; objectKey?: string }, completedAt?: Date) => db.createBatchJob({
      tenantId, projectId, endpoint: '/v1/chat/completions', status, outputFile, completedAt,
      itemsTotal: 1, itemsSucceeded: 1, itemsFailed: 0, itemsCancelled: 0,
      usageInputTokens: 0, usageOutputTokens: 0, usageTotalTokens: 0, createdBy: 'u1',
    } as never);
    const done = await job('completed', { bucketKey: 'out', objectKey: 'batches/x/output.jsonl' }, new Date());
    const noOutput = await job('completed', undefined, new Date());
    const held = await job('completed', { bucketKey: 'out', objectKey: 'batches/h/output.jsonl' }, new Date());
    const running = await job('in_progress', { bucketKey: 'out' });
    await pause(25);

    const remover = recordingRemover({ 'batches/h/output.jsonl': 'held' });
    const calls: string[] = [];
    const tracking: RetentionFileRemover = {
      remove: (kind, value, row, rowId) => {
        calls.push(`${kind}:${rowId}`);
        return remover.remove(kind, value, row, rowId);
      },
    };
    const items = planWork(policy({ content: 5 }), { mode: { kind: 'policy' }, now: new Date(Date.now() + 6 * DAY), classes: ['content'] })
      .filter((item) => item.targetId === 'batch_jobs');
    const result = await runWork(db, items, { dryRun: false, batchSize: 2, deadline: Date.now() + 60_000, files: tracking });

    expect(calls.sort()).toEqual([`batch-output:${String(done._id)}`, `batch-output:${String(held._id)}`].sort());
    expect(remover.calls.every((c) => c.pointerStillThere)).toBe(true);
    expect(result.items[0]).toMatchObject({ targetId: 'batch_jobs', files: 1, filesHeld: 1, filesFailed: 0, affected: 0 });

    const read = async (id: unknown) => db.findBatchJobById(String(id));
    expect(await read(done._id)).toMatchObject({ status: 'completed', itemsTotal: 1 });
    expect((await read(done._id))?.outputFile ?? null).toBeNull();
    expect((await read(held._id))?.outputFile).toEqual({ bucketKey: 'out', objectKey: 'batches/h/output.jsonl' });
    expect((await read(noOutput._id))?.outputFile ?? null).toBeNull();
    expect((await read(running._id))?.outputFile).toEqual({ bucketKey: 'out' });
  });

  it('a dry run counts the rows that point at a file and touches nothing', async () => {
    const db = getDb();
    await step(1, { artifact: artifact('f1') });
    await step(2);
    await pause(25);
    const items = planWork(policy({ content: 5 }), { mode: { kind: 'policy' }, now: new Date(Date.now() + 6 * DAY), classes: ['content'] })
      .filter((item) => item.targetId === 'browser_session_events');
    const remover = recordingRemover();
    const result = await runWork(db, items, { dryRun: true, batchSize: 2, deadline: Date.now() + 60_000, files: remover });

    // The run removed nothing; the counted item says how many rows point at a file.
    expect(result.files).toBe(0);
    expect(result.items.every((item) => item.dryRun)).toBe(true);
    expect(result.items.reduce((sum, item) => sum + item.files, 0)).toBe(1);
    expect(remover.calls).toHaveLength(0);
    expect((await steps())[0].artifact?.fileId).toBe('f1');
  });

  it('a watermark the same redaction left before it removed files does not hide the screenshots below it', async () => {
    const db = getDb();
    await step(1, { artifact: artifact('old') });
    await pause(25);
    const items = planWork(policy({ content: 5 }), { mode: { kind: 'policy' }, now: new Date(Date.now() + 6 * DAY), classes: ['content'] })
      .filter((item) => item.targetId === 'browser_session_events');
    const content = items.find((item) => item.class === 'content')!;
    // The same redaction before it removed files kept its watermark under its definition's key; this one adds `:files`.
    const textOnly = redactionWatermarkKey(content.key, { collection: content.collection, timeField: content.filter.timeField }, content.fields ?? []);
    expect(content.watermarkKey).toBe(`${textOnly}:files`);
    // What the text-only redaction wrote: everything below its cut-off was clean.
    const marks = new Map<string, unknown>([[textOnly, { before: content.filter.before.toISOString(), after: null }]]);
    const watermarks: WatermarkStore = { get: async (k) => marks.get(k), set: async (k, v) => { marks.set(k, v); } };
    const remover = recordingRemover();

    await runWork(db, items, { dryRun: false, batchSize: 2, deadline: Date.now() + 60_000, files: remover, watermarks });
    expect(remover.calls.map((c) => c.pointer.fileId)).toEqual(['old']);
    expect((await steps())[0].artifact ?? null).toBeNull();
    expect(marks.get(`${textOnly}:files`)).toEqual({ before: content.filter.before.toISOString(), after: null });

    // The next run's own watermark covers the range: nothing is read again.
    const again = recordingRemover();
    await runWork(db, items, { dryRun: false, batchSize: 2, deadline: Date.now() + 60_000, files: again, watermarks });
    expect(again.calls).toHaveLength(0);
  });

  it('a legal hold on a project keeps its steps\' screenshots and pointers; another project\'s go; the watermark stays', async () => {
    const db = getDb();
    await step(1, { artifact: artifact('held1') });
    await step(2, { artifact: artifact('free2'), projectId: 'proj-other' });
    await pause(25);
    const hold: RetentionHold = {
      id: 'hold-1', name: 'Case', scope: { kind: 'project', projectId }, classes: ['content'], reason: null, ref: null,
      origin: 'tenant', placedBy: 'u1', placedAt: new Date().toISOString(), releasedBy: null, releasedAt: null,
    };
    const items = planWork(policy({ content: 5 }), { mode: { kind: 'policy' }, now: new Date(Date.now() + 6 * DAY), classes: ['content'], holds: [hold] })
      .filter((item) => item.targetId === 'browser_session_events');
    expect(items.find((item) => item.class === 'content')?.holdIds).toEqual(['hold-1']);
    const marks = new Map<string, unknown>();
    const watermarks: WatermarkStore = { get: async (k) => marks.get(k), set: async (k, v) => { marks.set(k, v); } };
    const remover = recordingRemover();

    const result = await runWork(db, items, { dryRun: false, batchSize: 2, deadline: Date.now() + 60_000, files: remover, watermarks });

    expect(result.errors).toBe(0);
    // The held project's file is never handed to the remover.
    expect(remover.calls.map((c) => c.pointer.fileId)).toEqual(['free2']);
    const after = await steps();
    expect(after.find((s) => s.sequence === 1)?.artifact?.fileId).toBe('held1');
    expect(after.find((s) => s.sequence === 2)?.artifact ?? null).toBeNull();
    // Held rows below the cut-off still hold content: no watermark may skip them after the release.
    expect([...marks.keys()].filter((k) => k.endsWith(':files'))).toEqual([]);
  });

  it('a malformed file record or OCR job id finds nothing, without a driver error (the remover reads it as "nothing stored")', async () => {
    const db = getDb();
    for (const id of ['not-an-id', 'zzzzzzzzzzzzzzzzzzzzzzzz', '']) {
      expect(await db.findFileRecordById(id)).toBeNull();
      expect(await db.findOcrJobById(id)).toBeNull();
    }
  });

  describe('1,001 steps whose screenshots cannot be removed, the one that can last in the walk', () => {
    /** Answers by file id without reading the rows back (a thousand rows). */
    const answering = (fails: Set<string>) => {
      const calls: string[] = [];
      const remover: RetentionFileRemover = {
        async remove(_kind, value) {
          const fileId = String((typeof value === 'string' ? JSON.parse(value) : value as Record<string, unknown>).fileId);
          calls.push(fileId);
          if (fails.has(fileId)) throw new Error('storage unreachable');
          return 'removed';
        },
      };
      return { remover, calls };
    };

    async function seed(): Promise<{ healthy: string; failing: Set<string> }> {
      for (let i = 0; i < 1001; i += 1) await step(i + 1, { artifact: artifact(`f${i}`) });
      // The walk reads in id order: the step with the greatest id is the last one it reaches.
      const all = await steps();
      const last = all.reduce((a, b) => (String(a._id) > String(b._id) ? a : b));
      const healthy = String(last.artifact?.fileId);
      return { healthy, failing: new Set(all.map((s) => String(s.artifact?.fileId)).filter((id) => id !== healthy)) };
    }

    const contentItems = (now: Date) => planWork(policy({ content: 5 }), { mode: { kind: 'policy' }, now, classes: ['content'] })
      .filter((item) => item.targetId === 'browser_session_events');

    it('one run walks past every failing row to the last one, and the failing rows keep their pointers', async () => {
      const db = getDb();
      const { healthy, failing } = await seed();
      await pause(25);
      const { remover, calls } = answering(failing);

      const result = await runWork(db, contentItems(new Date(Date.now() + 6 * DAY)), {
        dryRun: false, batchSize: 100, deadline: Date.now() + 120_000, files: remover,
      });
      expect(calls).toHaveLength(1001);
      expect(calls[calls.length - 1]).toBe(healthy);
      const content = result.items.find((i) => i.class === 'content')!;
      expect(content).toMatchObject({ files: 1, filesFailed: 1000 });
      const after = await steps();
      expect(after.filter((s) => s.artifact).length).toBe(1000);
      expect(after.find((s) => s.artifact?.fileId === healthy)).toBeUndefined();
    }, 120_000);

    it('a run cut short goes on from its cursor to the end; the next sweep walks every row again, each once', async () => {
      const db = getDb();
      const { healthy, failing } = await seed();
      await pause(25);
      const now = new Date(Date.now() + 6 * DAY);
      const cursors = new Map<string, unknown>();
      const fileCursors: FileCursorStore = { get: async (k) => cursors.get(k), set: async (k, v) => { cursors.set(k, v); } };
      const marks = new Map<string, unknown>();
      const watermarks: WatermarkStore = { get: async (k) => marks.get(k), set: async (k, v) => { marks.set(k, v); } };

      // Cancelled before its third batch: two batches of 100 failing rows, reported by the run that met them.
      const first = answering(failing);
      let checks = 0;
      const cut = await runWork(db, contentItems(now), {
        dryRun: false, batchSize: 100, deadline: Date.now() + 120_000, files: first.remover, watermarks, fileCursors, sweep: 1,
        isCancelled: async () => (checks += 1) > 2,
      });
      expect(cut.cancelled).toBe(true);
      expect(first.calls).toHaveLength(200);
      expect(cut.items.find((i) => i.class === 'content')).toMatchObject({ filesFailed: 200, error: expect.stringMatching(/^200 stored file/) });
      expect(cursors.size).toBe(1);

      // The same sweep: from the cursor to the end (the healthy step last). The walk then ends for the sweep.
      const second = answering(failing);
      const rest = await runWork(db, contentItems(now), {
        dryRun: false, batchSize: 100, deadline: Date.now() + 120_000, files: second.remover, watermarks, fileCursors, sweep: 1,
      });
      expect(rest.done).toBe(true);
      expect(second.calls).toHaveLength(801);
      expect(second.calls).not.toContain(first.calls[0]);
      expect(second.calls[800]).toBe(healthy);
      expect([...cursors.values()]).toEqual([{ done: 1 }]);
      // Rows still hold files below the cut-off: no watermark.
      expect(rest.items.find((i) => i.class === 'content')).toMatchObject({ files: 1, filesFailed: 800 });
      expect(marks.size).toBe(0);
      expect((await steps()).filter((s) => s.artifact).length).toBe(1000);

      // A later run of the same sweep leaves the walk out; the next sweep walks the thousand from the first row.
      const again = answering(failing);
      await runWork(db, contentItems(now), {
        dryRun: false, batchSize: 100, deadline: Date.now() + 120_000, files: again.remover, watermarks, fileCursors, sweep: 1,
      });
      expect(again.calls).toEqual([]);
      const next = answering(failing);
      await runWork(db, contentItems(now), {
        dryRun: false, batchSize: 100, deadline: Date.now() + 120_000, files: next.remover, watermarks, fileCursors, sweep: 2,
      });
      expect(next.calls).toHaveLength(1000);
      expect(new Set(next.calls)).toEqual(failing);
      expect(marks.size).toBe(0);
      expect((await steps()).filter((s) => s.artifact).length).toBe(1000);
    }, 120_000);
  });
});
