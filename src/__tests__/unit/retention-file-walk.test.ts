/**
 * The walk over rows that point at a stored file, across runs cut short by their budget (engine.ts `runWork`).
 *
 * A walk is longer than one run when many rows keep their file (a hold, a storage failure). It goes on from its
 * cursor in the next run and ends once per sweep; the rows without a file and the items after it are not held back
 * by it. A row whose file stays keeps its pointer, and no watermark is set unless one run walked them all.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import type { RetentionFilter } from '@/lib/database/provider/types';
import {
  runWork,
  type FileCursorStore,
  type RetentionFileOutcome,
  type RetentionFileRemover,
  type RetentionRunResult,
  type RetentionWorkItem,
  type WatermarkStore,
} from '@/lib/retention/engine';

interface Row {
  id: string;
  file: string | null;
}

/** Rows per collection; every call that reads or writes a batch takes one tick of the clock. */
function memoryDb(tables: Record<string, Row[]>, tick: () => void) {
  const calls = { selectRows: 0, deleteBatch: 0, redactBatch: 0 };
  const matches = (row: Row, filter: RetentionFilter) => {
    const present = filter.where?.find((w) => 'present' in w) as { present?: boolean } | undefined;
    return present?.present === undefined || (row.file !== null) === present.present;
  };
  // The IAM document store holds retention's deleted-through marks, which the engine records before it deletes.
  const docs = new Map<string, Record<string, unknown>>();
  const db = {
    async iamDocGet(collection: string, id: string) {
      const data = docs.get(`${collection}/${id}`);
      return data ? { data } : null;
    },
    async iamDocPut(collection: string, id: string, data: Record<string, unknown>) {
      docs.set(`${collection}/${id}`, data);
    },
    async retentionSelectRows(collection: string, filter: RetentionFilter, _fields: string[], limit: number, afterId?: string) {
      tick();
      calls.selectRows += 1;
      return tables[collection]
        .filter((row) => matches(row, filter) && (afterId === undefined || row.id > afterId))
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, limit)
        .map((row) => ({ id: row.id, values: { file: row.file } }));
    },
    async retentionDeleteByIds(collection: string, ids: string[]) {
      const before = tables[collection].length;
      tables[collection] = tables[collection].filter((row) => !ids.includes(row.id));
      return before - tables[collection].length;
    },
    async retentionClearByIds(collection: string, ids: string[]) {
      let n = 0;
      for (const row of tables[collection]) {
        if (ids.includes(row.id)) {
          row.file = null;
          n += 1;
        }
      }
      return n;
    },
    async retentionDeleteBatch(collection: string, filter: RetentionFilter, limit: number) {
      tick();
      calls.deleteBatch += 1;
      const gone = tables[collection].filter((row) => matches(row, filter)).slice(0, limit).map((row) => row.id);
      tables[collection] = tables[collection].filter((row) => !gone.includes(row.id));
      return gone.length;
    },
    async retentionRedactBatch() {
      tick();
      calls.redactBatch += 1;
      return 0;
    },
  };
  return { db: db as unknown as DatabaseProvider, calls };
}

const before = new Date('2026-11-01T00:00:00Z');

function item(over: Partial<RetentionWorkItem> & Pick<RetentionWorkItem, 'key' | 'collection' | 'action'>): RetentionWorkItem {
  return {
    targetId: over.collection,
    label: over.collection,
    class: over.action === 'delete' ? 'trace' : 'content',
    days: 30,
    source: 'default',
    filter: { timeField: 'createdAt', before },
    ...over,
  };
}

const files = { field: 'file', kind: 'browser-artifact' as const, rowFields: [] };

function remover(answer: (file: string) => RetentionFileOutcome | Error): RetentionFileRemover & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async remove(_kind, pointer) {
      asked.push(String(pointer));
      const out = answer(String(pointer));
      if (out instanceof Error) throw out;
      return out;
    },
  };
}

function memoryStore(): FileCursorStore & WatermarkStore & { values: Map<string, unknown> } {
  const values = new Map<string, unknown>();
  return { values, get: async (k) => values.get(k), set: async (k: string, v: unknown) => { values.set(k, v); } };
}

let clock = 0;

beforeEach(() => {
  clock = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Runs of two batches each (the reviewer's budget), until one finishes or `max` runs went by. */
async function runUntilDone(
  db: DatabaseProvider,
  items: RetentionWorkItem[],
  opts: { files: RetentionFileRemover; cursors: FileCursorStore; watermarks?: WatermarkStore; sweep: number; max: number },
): Promise<RetentionRunResult[]> {
  const runs: RetentionRunResult[] = [];
  for (let i = 0; i < opts.max; i++) {
    const result = await runWork(db, items, {
      dryRun: false, batchSize: 1, deadline: clock + 2, files: opts.files, fileCursors: opts.cursors,
      watermarks: opts.watermarks, sweep: opts.sweep,
    });
    runs.push(result);
    if (result.done) break;
  }
  return runs;
}

describe('a walk longer than one run', () => {
  for (const [label, answer] of [
    ['fail', () => new Error('storage unreachable')],
    ['are held', () => 'held' as const],
  ] as const) {
    it(`three rows whose files ${label}: the rows without a file and the next item still go, the pointers stay`, async () => {
      const tables: Record<string, Row[]> = {
        steps: [
          { id: 'a1', file: 'f1' }, { id: 'a2', file: 'f2' }, { id: 'a3', file: 'f3' },
          { id: 'b1', file: null }, { id: 'b2', file: null },
        ],
        later: [{ id: 'c1', file: null }, { id: 'c2', file: null }],
      };
      const { db, calls } = memoryDb(tables, () => { clock += 1; });
      const items = [
        item({ key: 'steps:0:all', collection: 'steps', action: 'delete', files }),
        item({ key: 'later:0:all', collection: 'later', action: 'delete' }),
      ];
      const files_ = remover(answer);
      const cursors = memoryStore();

      const runs = await runUntilDone(db, items, { files: files_, cursors, sweep: 7, max: 12 });

      expect(runs.at(-1)!.done).toBe(true);
      // Two runs walk the three rows and find the end; the next ones delete the rows without a file, then the next
      // item's, one row per batch (with the reviewer's budget the old walk never got past the first two runs).
      expect(runs.length).toBe(6);
      expect(tables.steps.map((r) => r.id)).toEqual(['a1', 'a2', 'a3']);
      expect(tables.steps.every((r) => r.file !== null)).toBe(true);
      expect(tables.later).toEqual([]);
      expect(calls.deleteBatch).toBeGreaterThan(0);
      // Each row's file was asked once in the sweep; the walk ended and is not walked again in it.
      expect(files_.asked).toEqual(['f1', 'f2', 'f3']);
      expect(cursors.values.get('steps:0:all')).toEqual({ done: 7 });
      if (label === 'fail') {
        // A run that met a failure reports it, even when its budget cut it short.
        expect(runs.slice(0, 2).map((r) => r.items[0].error)).toEqual([
          expect.stringMatching(/2 stored file\(s\) could not be removed: storage unreachable/),
          expect.stringMatching(/1 stored file\(s\) could not be removed: storage unreachable/),
        ]);
      } else {
        expect(runs.slice(0, 2).map((r) => r.items[0].filesHeld)).toEqual([2, 1]);
      }

      // The next sweep walks them again, from the first row.
      const next = remover(() => 'held');
      await runUntilDone(db, items, { files: next, cursors, sweep: 8, max: 12 });
      expect(next.asked).toEqual(['f1', 'f2', 'f3']);
      expect(cursors.values.get('steps:0:all')).toEqual({ done: 8 });
    });
  }

  it('a later sweep\'s ended walk counts for an earlier sweep still running (two sweeps do not take turns walking)', async () => {
    const tables: Record<string, Row[]> = { steps: [{ id: 'a1', file: 'f1' }] };
    const { db } = memoryDb(tables, () => { clock += 1; });
    const items = [item({ key: 'steps:0:all', collection: 'steps', action: 'delete', files })];
    const cursors = memoryStore();
    cursors.values.set('steps:0:all', { done: 9 });
    const asked = remover(() => 'held');
    await runUntilDone(db, items, { files: asked, cursors, sweep: 8, max: 3 });
    expect(asked.asked).toEqual([]);
    await runUntilDone(db, items, { files: asked, cursors, sweep: 10, max: 3 });
    expect(asked.asked).toEqual(['f1']);
  });

  it('no watermark from a walk that took two runs; the next sweep\'s whole walk in one run sets it', async () => {
    const tables: Record<string, Row[]> = { steps: [{ id: 'a1', file: 'f1' }, { id: 'a2', file: 'f2' }, { id: 'a3', file: 'f3' }] };
    const { db, calls } = memoryDb(tables, () => { clock += 1; });
    const items = [item({ key: 'steps:1:all', collection: 'steps', action: 'redact', files, fields: [], watermarkKey: 'steps:1:all:files' })];
    const store = memoryStore();
    const cursors: FileCursorStore = { get: (k) => store.get(`c:${k}`), set: (k, v) => store.set(`c:${k}`, v) };
    const watermarks: WatermarkStore = { get: (k) => store.get(`w:${k}`), set: (k, v) => store.set(`w:${k}`, v) };

    const runs = await runUntilDone(db, items, { files: remover(() => 'removed'), cursors, watermarks, sweep: 1, max: 6 });
    expect(runs.at(-1)!.done).toBe(true);
    expect(tables.steps.every((r) => r.file === null)).toBe(true);
    expect(calls.redactBatch).toBeGreaterThan(0);
    expect(store.values.has('w:steps:1:all:files')).toBe(false);

    await runUntilDone(db, items, { files: remover(() => 'removed'), cursors, watermarks, sweep: 2, max: 1 });
    expect(store.values.get('w:steps:1:all:files')).toEqual({ before: before.toISOString(), after: null });
  });

  it('without a sweep (a purge\'s own cursors) an ended walk is not walked again by its later slices', async () => {
    const tables: Record<string, Row[]> = { steps: [{ id: 'a1', file: 'f1' }, { id: 'b1', file: null }] };
    const { db } = memoryDb(tables, () => { clock += 1; });
    const items = [item({ key: 'steps:0:all', collection: 'steps', action: 'delete', files })];
    const cursors = memoryStore();
    const held = remover(() => 'held');
    for (let i = 0; i < 4; i++) {
      await runWork(db, items, { dryRun: false, batchSize: 1, deadline: clock + 2, files: held, fileCursors: cursors });
    }
    expect(held.asked).toEqual(['f1']);
    expect(tables.steps.map((r) => r.id)).toEqual(['a1']);
  });
});
