/**
 * Evaluation dataset item writes on a MongoDB replica set.
 *
 * On a replica set every item write (an append, a replace, the items of a create) runs in one MongoDB transaction whose
 * first step writes the dataset document; above the transaction limits it runs step by step, as on a standalone mongod
 * (eval-dataset-position-interleavings.test.ts). Pinned down here, through the evaluation service and the real
 * provider on a one-node replica set:
 *
 * - The path: a transaction; step by step above the row and byte limits.
 * - Atomic: a failure at any step of the transaction (header, delete, insert, count, commit) leaves the dataset as it
 *   was, to the byte; a transient error runs the transaction again, and its rows land once. An empty replace commits
 *   (#120 v7 review, finding 1).
 * - Serialized: writes of this version in transactions never interleave.
 * - #114's two reproducers and the #120 v7 review's finding 3, on both paths: in a transaction and step by step.
 * - Rolling updates: beside v1.37.x writers (which reserve append positions from `nextItemPosition`) no position is ever
 *   shared, and beside v1.36 writers the order and the ties are those v1.36 alone produces.
 *
 * Writers are paused at exact points by wrapping driver calls; a pause point that is never reached fails the test.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClientSession, Collection, MongoError, ObjectId } from 'mongodb';
import type { Db } from 'mongodb';

import type { IEvaluationDatasetItem } from '@/lib/database/provider.interface';
import { setEvaluationItemTransactionSettings } from '@/lib/database/mongodb/evaluation.mixin';
import { describeOnMongoReplicaSet } from './db-parity.helper';

const h = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  logs: [] as { level: string; message: string; meta: Record<string, unknown> }[],
}));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return { ...actual, getDatabase: h.getDatabase };
});

vi.mock('@/lib/core/logger', () => ({
  createLogger: () => new Proxy({}, {
    get: (_target, level: string) => (message: string, meta: Record<string, unknown> = {}) => {
      h.logs.push({ level, message, meta });
    },
  }),
}));

import { appendDatasetItems, createDataset, updateDataset } from '@/lib/services/evaluation/service';

const TENANT_ID = 'tenant-transactions';
const ACTOR = 'tester@example.com';
const ITEMS = 'evaluation_dataset_items';
const DATASETS = 'evaluation_datasets';

const item = (id: string): IEvaluationDatasetItem => ({ id, input: [{ role: 'user', content: id }] });
const items = (...ids: string[]) => ids.map(item);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type DriverMethod = 'insertMany' | 'updateOne' | 'deleteMany' | 'findOneAndUpdate';
/** The writer under test in a v1.36 twin schedule: this version's (through the service), or v1.36's on the driver. */
interface Writer {
  append(datasetId: string, ...ids: string[]): Promise<unknown>;
  replace(datasetId: string, ...ids: string[]): Promise<unknown>;
}
type Matcher = (coll: Collection, args: unknown[]) => boolean;

describeOnMongoReplicaSet('evaluation dataset item writes', (getDb) => {
  let tenantDbName: string;

  beforeEach(async () => {
    tenantDbName = `tenant_txn_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    h.getDatabase.mockImplementation(async () => getDb());
    h.logs.length = 0;
    setEvaluationItemTransactionSettings();
    await getDb().switchToTenant(tenantDbName);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    h.getDatabase.mockReset();
    setEvaluationItemTransactionSettings();
  });

  const mongo = () => (getDb() as unknown as { getTenantDb(): Db }).getTenantDb();
  const newDataset = async (...ids: string[]) =>
    (await createDataset(tenantDbName, TENANT_ID, ACTOR, { name: `ds ${Math.random().toString(36).slice(2, 8)}`, items: items(...ids) })).id;
  const append = (datasetId: string, ...ids: string[]) => appendDatasetItems(tenantDbName, datasetId, items(...ids));
  const replace = (datasetId: string, ...ids: string[]) => updateDataset(tenantDbName, datasetId, ACTOR, { items: items(...ids) });
  /** [item id, stored position] in list order. */
  const rows = async (datasetId: string) =>
    (await getDb().listEvaluationDatasetItems(datasetId, { limit: 500 })).map((i) => [i.id, i.position] as const);
  const datasetDoc = (datasetId: string) => mongo().collection(DATASETS).findOne({ _id: new ObjectId(datasetId) });
  /** Everything an item write could change: the rows (all fields) and the dataset document. */
  const state = async (datasetId: string) => ({
    rows: await mongo().collection(ITEMS).find({ datasetId }).sort({ position: 1, id: 1 }).toArray(),
    dataset: await datasetDoc(datasetId),
  });
  const expectUniquePositions = async (datasetId: string) => {
    const positions = (await rows(datasetId)).map(([, position]) => position);
    expect(new Set(positions).size, `positions ${positions.join(',')}`).toBe(positions.length);
  };

  /** Fails the next `times` driver calls `matches` names; `after` does the call's work first (a reply lost). */
  function injectFailure(method: DriverMethod, matches: Matcher, opts: { after?: boolean; times?: number; error?: () => Error } = {}) {
    const original = Collection.prototype[method] as (...args: unknown[]) => Promise<unknown>;
    let left = opts.times ?? 1;
    return vi.spyOn(Collection.prototype, method).mockImplementation(async function injected(this: Collection, ...args: unknown[]) {
      if (left > 0 && matches(this, args)) {
        left -= 1;
        if (opts.after) await original.apply(this, args);
        throw opts.error?.() ?? new Error(`injected ${method} failure`);
      }
      return original.apply(this, args);
    } as never);
  }

  /** Runs `run` before or after the first driver call `matches` names; the writer under test waits for it there. */
  function pauseAt(method: DriverMethod, matches: Matcher, when: 'before' | 'after', run: () => Promise<unknown>) {
    const original = Collection.prototype[method] as (...args: unknown[]) => Promise<unknown>;
    const state = { fired: false };
    const spy = vi.spyOn(Collection.prototype, method).mockImplementation(async function paused(this: Collection, ...args: unknown[]) {
      const hit = !state.fired && matches(this, args);
      if (hit && when === 'before') {
        state.fired = true;
        await run();
      }
      const result = await original.apply(this, args);
      if (hit && when === 'after') {
        state.fired = true;
        await run();
      }
      return result;
    } as never);
    return {
      done: () => {
        spy.mockRestore();
        expect(state.fired, `the pause point (${method}) was never reached`).toBe(true);
      },
    };
  }

  /**
   * Lets a writer started inside a pause run: one in a transaction waits for the paused transaction's commit, so it
   * is not awaited there; one written step by step finishes within the wait.
   */
  const letRun = (pending: Promise<unknown>) => Promise.race([pending, sleep(300)]);

  const insertOf = (itemId: string): Matcher => (coll, args) =>
    coll.collectionName === ITEMS && Array.isArray(args[0]) && (args[0] as Array<{ id?: string }>).some((d) => d.id === itemId);
  const inTransaction = (args: unknown[]) => args.some((a) => (a as { session?: ClientSession } | undefined)?.session?.inTransaction?.());
  const countStamp: Matcher = (coll, args) =>
    coll.collectionName === DATASETS && (args[1] as { $set?: { itemCount?: unknown } } | undefined)?.$set?.itemCount !== undefined;

  /** Counts the transactions run. */
  function watchTransactions() {
    const transactions = vi.spyOn(ClientSession.prototype, 'withTransaction');
    return () => transactions.mock.calls.length;
  }

  // ── The path ──────────────────────────────────────────────────────────────────

  it('on a replica set every item write runs in one transaction', async () => {
    const transactions = watchTransactions();
    const id = await newDataset('p0');
    await append(id, 'a');
    await replace(id, 'r0', 'r1');
    await append(id, 'b');
    expect(transactions()).toBe(4);
    expect(await rows(id)).toEqual([['r0', 0], ['r1', 1], ['b', 2]]);
    expect(await datasetDoc(id)).toMatchObject({ itemCount: 3, nextItemPosition: 3, itemWriteSeq: 3 });
    const header = await getDb().findEvaluationDatasetById(id);
    expect(header).not.toHaveProperty('itemWriteSeq');
    expect(header).not.toHaveProperty('nextItemPosition');
  });

  it('above the row limit a write runs step by step; at the limit, in a transaction', async () => {
    setEvaluationItemTransactionSettings({ maxRows: 4 });
    const id = await newDataset('p0', 'p1');
    let transactions = watchTransactions();
    await replace(id, 'r0', 'r1'); // 2 rows removed + 2 inserted = 4
    expect(transactions()).toBe(1);
    vi.restoreAllMocks();
    transactions = watchTransactions();
    await replace(id, 's0', 's1', 's2'); // 2 + 3 = 5
    expect(transactions()).toBe(0);
    await append(id, 'a'); // 1 row: a transaction again
    expect(transactions()).toBe(1);
    expect(await rows(id)).toEqual([['s0', 0], ['s1', 1], ['s2', 2], ['a', 3]]);
  });

  it('above the byte limit a write runs step by step', async () => {
    setEvaluationItemTransactionSettings({ maxBytes: 2_000 });
    const id = await newDataset('p0');
    const transactions = watchTransactions();
    await append(id, 'small');
    expect(transactions()).toBe(1);
    await appendDatasetItems(tenantDbName, id, [{ id: 'large', input: [{ role: 'user', content: 'x'.repeat(4_000) }] }]);
    expect(transactions()).toBe(1);
    expect((await rows(id)).map(([itemId]) => itemId)).toEqual(['p0', 'small', 'large']);
  });

  // ── Atomic: a failure at any step leaves the dataset as it was ─────────────────

  it('append, insert fails after writing: the dataset is as it was', async () => {
    const id = await newDataset('p0');
    const before = await state(id);
    injectFailure('insertMany', insertOf('z'), { after: true });
    await expect(append(id, 'z')).rejects.toThrow('injected insertMany failure');
    expect(await state(id)).toEqual(before);
  });

  it('append, count fails: the dataset is as it was', async () => {
    const id = await newDataset('p0');
    const before = await state(id);
    injectFailure('updateOne', (coll, args) => countStamp(coll, args) && inTransaction(args));
    await expect(append(id, 'z')).rejects.toThrow('injected updateOne failure');
    expect(await state(id)).toEqual(before);
  });

  it('replace, header fails after writing: rows and header are as they were', async () => {
    const id = await newDataset('p0', 'p1');
    const before = await state(id);
    injectFailure('findOneAndUpdate', (coll, args) =>
      coll.collectionName === DATASETS && (args[1] as { $set?: { name?: unknown } } | undefined)?.$set?.name !== undefined, { after: true });
    await expect(updateDataset(tenantDbName, id, ACTOR, { name: 'renamed', items: items('r0') })).rejects.toThrow('injected findOneAndUpdate failure');
    expect(await state(id)).toEqual(before);
  });

  it('replace, delete fails after deleting: rows and header are as they were', async () => {
    const id = await newDataset('p0', 'p1');
    const before = await state(id);
    injectFailure('deleteMany', (coll, args) => coll.collectionName === ITEMS && inTransaction(args), { after: true });
    await expect(updateDataset(tenantDbName, id, ACTOR, { name: 'renamed', items: items('r0') })).rejects.toThrow('injected deleteMany failure');
    expect(await state(id)).toEqual(before);
  });

  it('replace, insert fails after writing: rows and header are as they were', async () => {
    const id = await newDataset('p0', 'p1');
    const before = await state(id);
    injectFailure('insertMany', insertOf('r0'), { after: true });
    await expect(updateDataset(tenantDbName, id, ACTOR, { name: 'renamed', items: items('r0') })).rejects.toThrow('injected insertMany failure');
    expect(await state(id)).toEqual(before);
  });

  it('replace, count fails: rows and header are as they were', async () => {
    const id = await newDataset('p0', 'p1');
    const before = await state(id);
    injectFailure('updateOne', (coll, args) => countStamp(coll, args) && inTransaction(args));
    await expect(updateDataset(tenantDbName, id, ACTOR, { name: 'renamed', items: items('r0') })).rejects.toThrow('injected updateOne failure');
    expect(await state(id)).toEqual(before);
  });

  it('commit fails: the dataset is as it was', async () => {
    const id = await newDataset('p0', 'p1');
    const before = await state(id);
    vi.spyOn(ClientSession.prototype, 'commitTransaction').mockRejectedValueOnce(new MongoError('injected commit failure'));
    await expect(updateDataset(tenantDbName, id, ACTOR, { name: 'renamed', items: items('r0') })).rejects.toThrow('injected commit failure');
    expect(await state(id)).toEqual(before);
  });

  it('create, items insert fails after writing: neither the dataset nor any row is there', async () => {
    const name = `ds ${Math.random().toString(36).slice(2, 8)}`;
    injectFailure('insertMany', insertOf('c1'), { after: true });
    await expect(createDataset(tenantDbName, TENANT_ID, ACTOR, { name, items: items('c0', 'c1') })).rejects.toThrow('injected insertMany failure');
    expect(await mongo().collection(DATASETS).countDocuments({ name })).toBe(0);
    expect(await mongo().collection(ITEMS).countDocuments({ id: { $in: ['c0', 'c1'] } })).toBe(0);
  });

  it('a transient error runs the transaction again: the rows land once', async () => {
    const id = await newDataset('p0');
    injectFailure('insertMany', insertOf('z'), {
      after: true,
      error: () => {
        const transient = new MongoError('injected transient failure');
        transient.addErrorLabel('TransientTransactionError');
        return transient;
      },
    });
    await append(id, 'z');
    expect(await rows(id)).toEqual([['p0', 0], ['z', 1]]);
    expect(await datasetDoc(id)).toMatchObject({ itemCount: 2, nextItemPosition: 2 });
  });

  // #120 v7 review, finding 1: the transaction inserted an empty batch, which MongoDB refuses (a 500, nothing changed).
  it('#120 v7 finding 1: an empty replace commits; with a header in the same PATCH, the dataset is emptied and renamed', async () => {
    const transactions = watchTransactions();
    const id = await newDataset('p0', 'p1');
    await updateDataset(tenantDbName, id, ACTOR, { name: 'emptied', items: [] });
    expect(await rows(id)).toEqual([]);
    expect(await getDb().findEvaluationDatasetById(id)).toMatchObject({ name: 'emptied', itemCount: 0 });
    await append(id, 'a');
    await expect(getDb().replaceEvaluationDatasetItems(id, [])).resolves.toBe(0);
    expect(await rows(id)).toEqual([]);
    expect(await datasetDoc(id)).toMatchObject({ itemCount: 0 });
    expect(transactions()).toBe(4);
  });

  // ── Serialized ────────────────────────────────────────────────────────────────

  it('writes made at once never interleave: unique, increasing positions, and a count and counter that agree', async () => {
    const id = await newDataset('p0', 'p1');
    await Promise.all([
      ...Array.from({ length: 8 }, (_, i) => append(id, `a${i}`)),
      replace(id, 'r0', 'r1', 'r2'),
      ...Array.from({ length: 4 }, (_, i) => append(id, `b${i}`, `b${i}x`)),
    ]);
    const all = await rows(id);
    expect(all.slice(0, 3)).toEqual([['r0', 0], ['r1', 1], ['r2', 2]]);
    const positions = all.map(([, position]) => position);
    for (let i = 1; i < positions.length; i += 1) expect(positions[i], `positions ${positions.join(',')}`).toBeGreaterThan(positions[i - 1]);
    const doc = await datasetDoc(id);
    expect(doc).toMatchObject({ itemCount: all.length });
    expect(doc!.nextItemPosition as number).toBeGreaterThan(positions.at(-1)!);
  });

  // ── v1.37.x (the append counter) ─────────────────────────────────────────────

  /** v1.37.x's append on the driver, in its steps (reserveItemPositions, then the insert), so a test can interleave. */
  function v137Append(datasetId: string, ...ids: string[]) {
    const oid = new ObjectId(datasetId);
    let floor = 0;
    let missing = false;
    let start: number | undefined;
    return {
      reserved: () => start,
      read: async () => {
        const header = await mongo().collection(DATASETS).findOne({ _id: oid }, { projection: { nextItemPosition: 1 } });
        missing = typeof header?.nextItemPosition !== 'number';
        if (!missing) return;
        const last = await mongo().collection(ITEMS).find({ datasetId }).sort({ position: -1 }).limit(1).project({ position: 1 }).toArray();
        floor = typeof last[0]?.position === 'number' ? (last[0].position as number) + 1 : 0;
      },
      reserve: async () => {
        if (missing) {
          await mongo().collection(DATASETS).updateOne({ _id: oid, nextItemPosition: { $exists: false } }, { $set: { nextItemPosition: floor } });
        }
        const reserved = await mongo().collection(DATASETS).findOneAndUpdate(
          { _id: oid },
          { $inc: { nextItemPosition: ids.length } },
          { returnDocument: 'after', projection: { nextItemPosition: 1 } },
        );
        start = (reserved!.nextItemPosition as number) - ids.length;
      },
      insert: async () => {
        const now = new Date();
        await mongo().collection(ITEMS).insertMany(ids.map((id, i) => ({
          ...item(id), _id: new ObjectId(), datasetId, tenantId: TENANT_ID, position: start! + i, createdAt: now, updatedAt: now,
        })));
      },
    };
  }
  const v137AppendAll = async (datasetId: string, ...ids: string[]) => {
    const writer = v137Append(datasetId, ...ids);
    await writer.read();
    await writer.reserve();
    await writer.insert();
  };
  /** v1.37.x's replace on the driver: delete, insert 0..n-1, the counter set to n. */
  async function v137Replace(datasetId: string, ...ids: string[]) {
    await mongo().collection(ITEMS).deleteMany({ datasetId });
    const now = new Date();
    await mongo().collection(ITEMS).insertMany(ids.map((id, i) => ({
      ...item(id), _id: new ObjectId(), datasetId, tenantId: TENANT_ID, position: i, createdAt: now, updatedAt: now,
    })));
    await mongo().collection(DATASETS).updateOne({ _id: new ObjectId(datasetId) }, { $set: { nextItemPosition: ids.length } });
  }

  it('v1.37.x: an append that reserved before a transaction and writes after it shares no position with it', async () => {
    const id = await newDataset('p0');
    const old = v137Append(id, 'm');
    await old.read();
    await old.reserve();
    await append(id, 'z');
    await old.insert();
    expect(await rows(id)).toEqual([['p0', 0], ['m', 1], ['z', 2]]);
  });

  it('v1.37.x: an append whose reservation meets a transaction in flight waits for its commit, and goes after it', async () => {
    const id = await newDataset('p0');
    await append(id, 'a'); // the counter exists
    let old: ReturnType<typeof v137Append> | undefined;
    let running: Promise<void> | undefined;
    const pause = pauseAt('insertMany', (coll, args) => insertOf('z')(coll, args) && inTransaction(args), 'before', async () => {
      old = v137Append(id, 'm');
      running = (async () => {
        await old!.read();
        await old!.reserve();
        await old!.insert();
      })();
      await sleep(300);
      // Its $inc on the dataset document waits for the transaction, which wrote that document first.
      expect(old.reserved()).toBeUndefined();
    });
    await append(id, 'z');
    pause.done();
    await running;
    expect(await rows(id)).toEqual([['p0', 0], ['a', 1], ['z', 2], ['m', 3]]);
  });

  it('v1.37.x: with no counter yet, an append that read the rows before a transaction starts its counter after it', async () => {
    const id = await newDataset('p0');
    expect(await datasetDoc(id)).not.toHaveProperty('nextItemPosition');
    const old = v137Append(id, 'm');
    await old.read();
    await append(id, 'z');
    await old.reserve();
    await old.insert();
    expect(await rows(id)).toEqual([['p0', 0], ['z', 1], ['m', 2]]);
  });

  it('v1.37.x: replaces and appends of both builds, one after another, carry the counter over', async () => {
    const id = await newDataset('p0', 'p1', 'p2');
    await v137Replace(id, 'x0');
    await append(id, 'a');
    await v137AppendAll(id, 'm');
    await replace(id, 'r0', 'r1'); // the counter stays at 3: never lowered
    await v137AppendAll(id, 'n');
    await append(id, 'b');
    expect(await rows(id)).toEqual([['r0', 0], ['r1', 1], ['n', 3], ['b', 4]]);
  });

  // ── #114's reproducers and the #120 v7 review's finding 3, on both paths ──────

  const paths = [
    { path: 'in a transaction', maxRows: undefined, transactions: true },
    { path: 'step by step (above the transaction limits)', maxRows: 0, transactions: false },
  ] as const;

  for (const { path, maxRows, transactions: inTransactions } of paths) {
    // #114's review, finding 1: the replace set the counter back to its row count after an append made during it had
    // reserved past it, and the next append reserved that append's position again.
    it(`${path}: #114 finding 1: an append made while a replace is writing lands after the replacement, and the next append after it`, async () => {
      setEvaluationItemTransactionSettings({ maxRows });
      const transactions = watchTransactions();
      const id = await newDataset('p0');
      await append(id, 'p1'); // the counter exists (2)
      let pending: Promise<unknown> | undefined;
      const pause = pauseAt('insertMany', insertOf('r0'), 'after', async () => {
        pending = append(id, 'z-first');
        await letRun(pending);
      });
      await replace(id, 'r0', 'r1');
      pause.done();
      await pending;
      await append(id, 'a-second');
      expect(await rows(id)).toEqual([['r0', 0], ['r1', 1], ['z-first', 2], ['a-second', 3]]);
      expect(transactions() > 0).toBe(inTransactions);
    });

    // The same, with the append a v1.37.x pod's: it reserved before the replace and writes after the next append.
    it(`${path}: #114 finding 1, v1.37.x: an append that reserved before a replace and writes after the next append shares no position`, async () => {
      setEvaluationItemTransactionSettings({ maxRows });
      const id = await newDataset('p0');
      await append(id, 'p1'); // the counter exists (2)
      const old = v137Append(id, 'm');
      await old.read();
      await old.reserve(); // position 2
      await replace(id, 'r0', 'r1');
      await append(id, 'a');
      await old.insert();
      expect(await rows(id)).toEqual([['r0', 0], ['r1', 1], ['m', 2], ['a', 3]]);
    });

    // #120 v8 review: the replacement rows kept the project the dataset had before the same update moved it.
    it(`${path}: an update that moves the dataset to another project and replaces its items writes the new rows under that project`, async () => {
      setEvaluationItemTransactionSettings({ maxRows });
      const transactions = watchTransactions();
      const { id } = await createDataset(tenantDbName, TENANT_ID, ACTOR, { name: 'moving', projectId: 'project-a', items: items('p0') });
      await getDb().updateEvaluationDataset(id, { projectId: 'project-b', items: items('r0', 'r1') });
      await append(id, 'a');
      expect(await getDb().findEvaluationDatasetById(id)).toMatchObject({ projectId: 'project-b', itemCount: 3 });
      const stored = await mongo().collection(ITEMS).find({ datasetId: id }).sort({ position: 1 }).toArray();
      expect(stored.map((row) => [row.id, row.projectId])).toEqual([['r0', 'project-b'], ['r1', 'project-b'], ['a', 'project-b']]);
      expect(transactions() > 0).toBe(inTransactions);
    });

    // #114's review, finding 2: a v1.36 append between two counter-based appends; the second reused its position.
    it(`${path}: #114 finding 2: an append, a v1.36 append, an append: no position is shared`, async () => {
      setEvaluationItemTransactionSettings({ maxRows });
      const id = await newDataset('x');
      await append(id, 'new-first');
      await v136.append(id, 'legacy');
      await append(id, 'new-second');
      expect(await rows(id)).toEqual([['x', 0], ['new-first', 1], ['legacy', 2], ['new-second', 3]]);
    });

    // #120 v7 review, finding 3: the floor was applied in a second update after the `$inc`, and a v1.37.x append in
    // between reserved the positions that update then handed out again.
    it(`${path}: #120 v7 finding 3: with the counter behind the stored rows, a v1.37.x append right after this reservation shares no position`, async () => {
      setEvaluationItemTransactionSettings({ maxRows });
      const id = await newDataset('p0', 'p1', 'p2');
      await mongo().collection(DATASETS).updateOne({ _id: new ObjectId(id) }, { $set: { nextItemPosition: 1 } });
      let running: Promise<void> | undefined;
      const reservation: Matcher = (coll, args) => {
        const update = args[1] as { $inc?: Record<string, unknown> } | unknown[] | undefined;
        return coll.collectionName === DATASETS && (Array.isArray(update)
          || (update as { $inc?: Record<string, unknown> } | undefined)?.$inc?.nextItemPosition !== undefined
          || (update as { $inc?: Record<string, unknown> } | undefined)?.$inc?.itemWriteSeq !== undefined);
      };
      const pause = pauseAt('findOneAndUpdate', reservation, 'after', async () => {
        running = v137AppendAll(id, 'm1', 'm2');
        await letRun(running);
      });
      await append(id, 'z');
      pause.done();
      await running;
      await expectUniquePositions(id);
      expect(await rows(id)).toEqual([['p0', 0], ['p1', 1], ['p2', 2], ['z', 3], ['m1', 4], ['m2', 5]]);
    });
  }

  // ── Rolling update from v1.36: the same rows as v1.36 alone ──────────────────

  /** v1.36's append on the driver: read the highest position, insert after it. */
  function v136Append(datasetId: string, ...ids: string[]) {
    let start = 0;
    return {
      read: async () => {
        const last = await mongo().collection(ITEMS).find({ datasetId }).sort({ position: -1 }).limit(1).project({ position: 1 }).toArray();
        start = typeof last[0]?.position === 'number' ? (last[0].position as number) + 1 : 0;
      },
      insert: async () => {
        const now = new Date();
        await mongo().collection(ITEMS).insertMany(ids.map((id, i) => ({
          ...item(id), _id: new ObjectId(), datasetId, tenantId: TENANT_ID, position: start + i, createdAt: now, updatedAt: now,
        })));
      },
    };
  }
  /** v1.36's replace on the driver, in its two steps. */
  function v136Replace(datasetId: string, ...ids: string[]) {
    return {
      remove: () => mongo().collection(ITEMS).deleteMany({ datasetId }),
      insert: async () => {
        const now = new Date();
        await mongo().collection(ITEMS).insertMany(ids.map((id, i) => ({
          ...item(id), _id: new ObjectId(), datasetId, tenantId: TENANT_ID, position: i, createdAt: now, updatedAt: now,
        })));
      },
    };
  }
  const v136: Writer = {
    append: async (datasetId: string, ...ids: string[]) => {
      const writer = v136Append(datasetId, ...ids);
      await writer.read();
      await writer.insert();
    },
    replace: async (datasetId: string, ...ids: string[]) => {
      const writer = v136Replace(datasetId, ...ids);
      await writer.remove();
      await writer.insert();
    },
  };
  const current: Writer = { append, replace };

  const schedules: Array<{ name: string; run: (id: string, writer: Writer) => Promise<void> }> = [
    {
      name: 'a v1.36 append that read the rows before an append, and inserts after it',
      run: async (id, writer) => {
        const old = v136Append(id, 'o');
        await old.read();
        await writer.append(id, 'z');
        await old.insert();
      },
    },
    {
      name: 'a replace between a v1.36 append\'s read and its insert',
      run: async (id, writer) => {
        const old = v136Append(id, 'o');
        await old.read();
        await writer.replace(id, 'r0');
        await old.insert();
      },
    },
    {
      name: 'an append between a v1.36 replace\'s delete and its insert',
      run: async (id, writer) => {
        const old = v136Replace(id, 'x0', 'x1');
        await old.remove();
        await writer.append(id, 'z');
        await old.insert();
      },
    },
    {
      name: 'an append, a v1.36 replace, an append',
      run: async (id, writer) => {
        await writer.append(id, 'a');
        await v136.replace(id, 'x0');
        await writer.append(id, 'b');
      },
    },
  ];

  it.each(schedules)('v1.36: $name - the same rows as v1.36 alone', async ({ run }) => {
    const ours = await newDataset('p0', 'p1');
    await run(ours, current);
    const theirs = await newDataset('p0', 'p1');
    await run(theirs, v136);
    const ordered = async (id: string) => (await rows(id)).map(([itemId]) => itemId);
    // The order and the ties are v1.36's; a position can differ by a gap (an append after a v1.36 replace goes past
    // the counter that replace left behind).
    expect(await ordered(ours)).toEqual(await ordered(theirs));
    const ties = async (id: string) => {
      const positions = (await rows(id)).map(([, position]) => position);
      return positions.map((p, i) => i > 0 && positions[i - 1] === p);
    };
    expect(await ties(ours)).toEqual(await ties(theirs));
  });
});
