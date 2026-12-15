/**
 * Evaluation dataset item positions under interleaved writers, through the evaluation service and the real providers
 * (SQLite and a standalone MongoDB; the replica-set paths are in eval-dataset-item-transactions.test.ts).
 *
 * Every item row has a `position`; a dataset lists its items by (position, id). On a standalone mongod, which has no
 * transactions, item writes run step by step, as v1.37.x runs them, except that an append reserves its positions
 * (floor included) in one atomic update and a replace never lowers the append counter. Pinned down here:
 *
 * - #114's two reproducers: a replace no longer rewinds the counter under an append that came during it, and an append
 *   after a v1.36 append never reuses its position.
 * - #120 v7 review, finding 3: with the counter behind the stored rows, a v1.37.x append made right after this
 *   version's reservation never shares a position with it. Finding 1 (an empty replace) on both providers.
 * - Mixed with v1.36 writers (a rolling update), every interleaving ends exactly as it does when the writer under test
 *   is a v1.36 writer too: each schedule runs twice, once with this version's writer and once with v1.36's steps on
 *   the driver, and the rows and positions must be identical.
 * - A replace whose delete or insert fails puts the previous rows back; an append whose insert fails leaves none of
 *   its rows.
 *
 * MongoDB is paused at the exact point of each interleaving by wrapping a driver call; a pause point that is never
 * reached fails the test there. SQLite cannot be paused inside its write transaction, so there the second writer runs
 * right after the first.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Collection, ObjectId } from 'mongodb';
import type { Db } from 'mongodb';

import type { DatabaseProvider } from '@/lib/database';
import type { IEvaluationDatasetItem } from '@/lib/database/provider.interface';
import { setEvaluationItemTransactionSettings } from '@/lib/database/mongodb/evaluation.mixin';
import { describeForEachProvider, parityKindOf } from './db-parity.helper';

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

import { appendDatasetItems, createDataset, listDatasetItems, updateDataset } from '@/lib/services/evaluation/service';

const TENANT_ID = 'tenant-positions';
const ACTOR = 'tester@example.com';
const ITEMS = 'evaluation_dataset_items';
const DATASETS = 'evaluation_datasets';

const item = (id: string): IEvaluationDatasetItem => ({ id, input: [{ role: 'user', content: id }] });
const items = (...ids: string[]) => ids.map(item);

/** The provider's MongoDB tenant `Db`, or null on the other providers (test-only access to a private method). */
function mongoTenantDb(db: DatabaseProvider): Db | null {
  if (parityKindOf(db) !== 'mongodb') return null;
  return (db as unknown as { getTenantDb(): Db }).getTenantDb();
}

/** Where to pause a MongoDB writer: before or after one of its calls on the item collection. */
type Pause =
  | { on: 'insertMany'; itemId: string; when: 'before' | 'after'; run: () => Promise<unknown> }
  | { on: 'deleteMany'; datasetId: string; when: 'before'; run: () => Promise<unknown> };

/** Wraps the driver call `pause` names; `state.fired` records that the pause point was reached. */
function wrapDriverCall(pause: Pause, state: { fired: boolean }) {
  const original = Collection.prototype[pause.on] as (...args: unknown[]) => Promise<unknown>;
  return vi.spyOn(Collection.prototype, pause.on).mockImplementation(async function wrapped(this: Collection, ...args: unknown[]) {
    const [arg] = args;
    const hit = !state.fired && this.collectionName === ITEMS && (pause.on === 'insertMany'
      ? (arg as Array<{ id?: string }>).some((doc) => doc.id === pause.itemId)
      : (arg as { datasetId?: unknown } | undefined)?.datasetId === pause.datasetId);
    if (hit && pause.when === 'before') {
      state.fired = true;
      await pause.run();
    }
    const result = await original.apply(this, args);
    if (hit && pause.when === 'after') {
      state.fired = true;
      await pause.run();
    }
    return result;
  } as never);
}

/** The writer under test: this version's (through the service), or v1.36's steps on the driver. */
interface Writer {
  append(datasetId: string, ...ids: string[]): Promise<unknown>;
  replace(datasetId: string, ...ids: string[]): Promise<unknown>;
}

describeForEachProvider('evaluation dataset positions under interleaved writers', (getDb) => {
  let tenantDbName: string;

  beforeEach(async () => {
    tenantDbName = `tenant_pos_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    h.getDatabase.mockImplementation(async () => getDb());
    h.logs.length = 0;
    await getDb().switchToTenant(tenantDbName);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    h.getDatabase.mockReset();
    setEvaluationItemTransactionSettings();
  });

  const mongo = () => mongoTenantDb(getDb());
  const isMongo = () => mongo() !== null;

  /**
   * Runs `write` with `pause.run` interleaved. MongoDB must reach the pause point, or the test fails (a hook that
   * no longer matches would otherwise turn the test into a sequential one that passes on broken code). The other
   * providers cannot be paused, so there `pause.run` runs right after `write`.
   */
  async function interleaved(pause: Pause, write: () => Promise<unknown>): Promise<void> {
    const state = { fired: false };
    if (!isMongo()) {
      await write();
      await pause.run();
      return;
    }
    const spy = wrapDriverCall(pause, state);
    try {
      await write();
    } finally {
      spy.mockRestore();
    }
    expect(state.fired, `MongoDB never reached the pause point (${pause.on})`).toBe(true);
  }

  const newDataset = async (...ids: string[]) =>
    (await createDataset(tenantDbName, TENANT_ID, ACTOR, { name: `ds ${Math.random().toString(36).slice(2, 8)}`, items: items(...ids) })).id;
  const append = (datasetId: string, ...ids: string[]) => appendDatasetItems(tenantDbName, datasetId, items(...ids));
  const replace = (datasetId: string, ...ids: string[]) => updateDataset(tenantDbName, datasetId, ACTOR, { items: items(...ids) });
  /** Item ids in list order, as the service pages them out. */
  const listedIds = async (datasetId: string) =>
    (await listDatasetItems(tenantDbName, datasetId, { limit: 500 })).items.map((i) => i.id);
  /** [item id, stored position] in list order. */
  const rows = async (datasetId: string) =>
    (await getDb().listEvaluationDatasetItems(datasetId, { limit: 500 })).map((i) => [i.id, i.position] as const);
  const positions = async (datasetId: string) => (await rows(datasetId)).map(([, position]) => position);
  const expectStrictlyIncreasing = (values: number[]) => {
    for (let i = 1; i < values.length; i += 1) expect(values[i], `positions ${values.join(',')}`).toBeGreaterThan(values[i - 1]);
  };
  const itemCountOf = async (datasetId: string) => (await getDb().findEvaluationDatasetById(datasetId))?.itemCount;

  /**
   * v1.36's append in two steps on the driver (read the highest position, insert after it, nothing else), so a
   * test can put another writer between them. On the other providers both steps are the provider's append, in `insert`.
   */
  function legacyAppend(datasetId: string, ...ids: string[]) {
    let start = 0;
    return {
      read: async () => {
        const db = mongo();
        if (!db) return;
        const last = await db.collection(ITEMS).find({ datasetId }).sort({ position: -1 }).limit(1).project({ position: 1 }).toArray();
        start = typeof last[0]?.position === 'number' ? (last[0].position as number) + 1 : 0;
      },
      insert: async () => {
        const db = mongo();
        if (!db) {
          await getDb().createEvaluationDatasetItems(datasetId, items(...ids));
          return;
        }
        const now = new Date();
        await db.collection(ITEMS).insertMany(ids.map((id, i) => ({
          ...item(id), _id: new ObjectId(), datasetId, tenantId: TENANT_ID, position: start + i, createdAt: now, updatedAt: now,
        })));
      },
    };
  }

  /** v1.36's replace on the driver: delete the rows, insert 0..n-1. On the other providers, the provider's replace. */
  async function legacyReplace(datasetId: string, ...ids: string[]) {
    const db = mongo();
    if (!db) {
      await getDb().replaceEvaluationDatasetItems(datasetId, items(...ids));
      return;
    }
    await db.collection(ITEMS).deleteMany({ datasetId });
    const now = new Date();
    await db.collection(ITEMS).insertMany(ids.map((id, i) => ({
      ...item(id), _id: new ObjectId(), datasetId, tenantId: TENANT_ID, position: i, createdAt: now, updatedAt: now,
    })));
  }

  /** v1.37.x's append on the driver (MongoDB): reserve from `nextItemPosition` with one `$inc`, then insert. */
  async function v137Append(datasetId: string, ...ids: string[]) {
    const db = mongo()!;
    const oid = new ObjectId(datasetId);
    const header = await db.collection(DATASETS).findOne({ _id: oid }, { projection: { nextItemPosition: 1 } });
    if (typeof header?.nextItemPosition !== 'number') {
      const last = await db.collection(ITEMS).find({ datasetId }).sort({ position: -1 }).limit(1).project({ position: 1 }).toArray();
      const floor = typeof last[0]?.position === 'number' ? (last[0].position as number) + 1 : 0;
      await db.collection(DATASETS).updateOne({ _id: oid, nextItemPosition: { $exists: false } }, { $set: { nextItemPosition: floor } });
    }
    const reserved = await db.collection(DATASETS).findOneAndUpdate(
      { _id: oid },
      { $inc: { nextItemPosition: ids.length } },
      { returnDocument: 'after', projection: { nextItemPosition: 1 } },
    );
    const start = (reserved!.nextItemPosition as number) - ids.length;
    const now = new Date();
    await db.collection(ITEMS).insertMany(ids.map((id, i) => ({
      ...item(id), _id: new ObjectId(), datasetId, tenantId: TENANT_ID, position: start + i, createdAt: now, updatedAt: now,
    })));
  }

  const current: Writer = { append, replace };
  const v136: Writer = {
    append: async (datasetId, ...ids) => {
      const legacy = legacyAppend(datasetId, ...ids);
      await legacy.read();
      await legacy.insert();
    },
    replace: legacyReplace,
  };

  // ── #114's reproducers, and the #120 v7 review's ──────────────────────────────

  // #114's review, finding 1: the replace set the counter back to its row count after an append made during it had
  // reserved past it, and the next append reserved that append's position again.
  it('#114 finding 1: an append made while a replace is writing lands after the replacement, and the next append after it', async () => {
    const id = await newDataset('p0');
    await append(id, 'p1'); // the counter exists (2)
    await interleaved({ on: 'insertMany', itemId: 'r0', when: 'after', run: () => append(id, 'z-first') }, () => replace(id, 'r0', 'r1'));
    await append(id, 'a-second');
    expect(await rows(id)).toEqual([['r0', 0], ['r1', 1], ['z-first', 2], ['a-second', 3]]);
  });

  // #114's review, finding 2: a v1.36 append between two counter-based appends; the second reused its position.
  it('#114 finding 2: an append, a v1.36 append, an append: no position is shared', async () => {
    const id = await newDataset('x');
    await append(id, 'new-first');
    await v136.append(id, 'legacy');
    await append(id, 'new-second');
    expect(await rows(id)).toEqual([['x', 0], ['new-first', 1], ['legacy', 2], ['new-second', 3]]);
  });

  // #120 v7 review, finding 3: the floor was applied in a second update after the `$inc`, and a v1.37.x append in
  // between reserved the positions that update then handed out again.
  it('#120 v7 finding 3: with the counter behind the stored rows, a v1.37.x append right after this reservation shares no position', async () => {
    const db = mongo();
    if (!db) return;
    const id = await newDataset('p0', 'p1', 'p2');
    await db.collection(DATASETS).updateOne({ _id: new ObjectId(id) }, { $set: { nextItemPosition: 1 } });
    const original = Collection.prototype.findOneAndUpdate as (...args: unknown[]) => Promise<unknown>;
    let fired = false;
    vi.spyOn(Collection.prototype, 'findOneAndUpdate').mockImplementation(async function paused(this: Collection, ...args: unknown[]) {
      const update = args[1] as { $inc?: { nextItemPosition?: unknown } } | unknown[] | undefined;
      const reservation = this.collectionName === DATASETS
        && (Array.isArray(update) || (update as { $inc?: { nextItemPosition?: unknown } } | undefined)?.$inc?.nextItemPosition !== undefined);
      const result = await original.apply(this, args);
      if (reservation && !fired) {
        fired = true;
        await v137Append(id, 'm1', 'm2');
      }
      return result;
    } as never);
    await append(id, 'z');
    expect(fired, 'the reservation was never reached').toBe(true);
    const all = await positions(id);
    expect(new Set(all).size, `positions ${all.join(',')}`).toBe(all.length);
    expect(await rows(id)).toEqual([['p0', 0], ['p1', 1], ['p2', 2], ['z', 3], ['m1', 4], ['m2', 5]]);
  });

  // #120 v7 review, finding 1 (on a replica set; here on the other paths): an empty replace, with a header.
  it('an empty replace with a header empties and renames the dataset; the next append lands', async () => {
    const id = await newDataset('p0', 'p1');
    await updateDataset(tenantDbName, id, ACTOR, { name: 'emptied', items: [] });
    expect(await rows(id)).toEqual([]);
    expect(await getDb().findEvaluationDatasetById(id)).toMatchObject({ name: 'emptied', itemCount: 0 });
    await append(id, 'a');
    expect(await listedIds(id)).toEqual(['a']);
  });

  // #120 v8 review: the replacement rows kept the project the dataset had before the same update moved it.
  it('an update that moves the dataset to another project and replaces its items writes the new rows under that project', async () => {
    const { id } = await createDataset(tenantDbName, TENANT_ID, ACTOR, { name: 'moving', projectId: 'project-a', items: items('p0') });
    await getDb().updateEvaluationDataset(id, { projectId: 'project-b', items: items('r0', 'r1') });
    await append(id, 'a');
    expect(await getDb().findEvaluationDatasetById(id)).toMatchObject({ projectId: 'project-b', itemCount: 3 });
    const all = await getDb().listEvaluationDatasetItems(id, { limit: 500 });
    expect(all.map((row) => [row.id, row.projectId])).toEqual([['r0', 'project-b'], ['r1', 'project-b'], ['a', 'project-b']]);
  });

  it('appends made at once never share a position', async () => {
    const id = await newDataset('s0', 's1');
    await Promise.all(Array.from({ length: 12 }, (_, i) => append(id, `a${i}`, `a${i}x`)));
    const all = await positions(id);
    expect(all).toHaveLength(26);
    expect(new Set(all).size, `positions ${all.join(',')}`).toBe(all.length);
    expect(await itemCountOf(id)).toBe(26);
  });

  it('replace, append, replace, append: the order is the write order, at v1.36 positions', async () => {
    const id = await newDataset('s0', 's1', 's2');
    await replace(id, 'r0', 'r1');
    await append(id, 'a0');
    await replace(id, 'q0', 'q1', 'q2');
    await append(id, 'a1', 'a2');
    expect(await rows(id)).toEqual([['q0', 0], ['q1', 1], ['q2', 2], ['a1', 3], ['a2', 4]]);
  });

  // ── Mixed with v1.36 writers: the same result as v1.36 alone ──────────────────

  type Schedule = { name: string; run: (w: Writer) => Promise<string>; expected?: string[] };
  const schedules: Schedule[] = [
    {
      // #114's review: an append landed on the position a replace had handed out again.
      name: 'a v1.36 append while the replace is writing, then an append',
      run: async (w) => {
        const id = await newDataset('p0', 'p1');
        await interleaved({ on: 'insertMany', itemId: 'r0', when: 'after', run: () => v136.append(id, 'z-first') }, () => w.replace(id, 'r0', 'r1'));
        await w.append(id, 'a-second');
        return id;
      },
      expected: ['r0', 'r1', 'z-first', 'a-second'],
    },
    {
      // #114's review: a v1.36 append between two counter-based appends.
      name: 'an append, a v1.36 append, an append',
      run: async (w) => {
        const id = await newDataset('x');
        await w.append(id, 'new-first');
        await v136.append(id, 'legacy');
        await w.append(id, 'new-second');
        return id;
      },
      expected: ['x', 'new-first', 'legacy', 'new-second'],
    },
    {
      // #120's first review: a v1.36 append that read the dataset before the replace deleted it.
      name: 'a v1.36 append that read the rows before the replace deleted them',
      run: async (w) => {
        const id = await newDataset('p0', 'p1');
        const legacy = legacyAppend(id, 'legacy');
        await interleaved({ on: 'deleteMany', datasetId: id, when: 'before', run: () => legacy.read() }, () => w.replace(id, 'r0', 'r1'));
        await legacy.insert();
        return id;
      },
      expected: ['r0', 'r1', 'legacy'],
    },
    // #120's second review: a v1.36 append that read the rows of a v1.36 replace made while this replace was in
    // flight (sizes: equal, this one larger, this one smaller). v1.36 alone collides in the second.
    ...([
      [['a0', 'a1'], ['b0', 'b1'], ['a0', 'a1', 'legacy']],
      [['a0', 'a1', 'a2'], ['b0'], undefined],
      [['a0'], ['b0', 'b1', 'b2'], ['a0', 'legacy']],
    ] as const).map(([inFlight, other, expected]): Schedule => ({
      name: `a v1.36 append that read a v1.36 replace (${other.length} rows) made while this replace (${inFlight.length} rows) was in flight`,
      run: async (w) => {
        const id = await newDataset('p0');
        const legacy = legacyAppend(id, 'legacy');
        await interleaved({
          on: 'deleteMany', datasetId: id, when: 'before',
          run: async () => {
            await legacyReplace(id, ...other);
            await legacy.read();
          },
        }, () => w.replace(id, ...inFlight));
        await legacy.insert();
        return id;
      },
      expected: expected ? [...expected] : undefined,
    })),
    {
      // #120's third review: a v1.36 append read this replace's rows, then a v1.36 replace ran before it wrote.
      name: 'a v1.36 append that read the replacement, then a v1.36 replace, then the append writes',
      run: async (w) => {
        const id = await newDataset('p0');
        await w.replace(id, 'x0', 'x1');
        const legacy = legacyAppend(id, 'a-legacy');
        await legacy.read();
        await legacyReplace(id, 'z-replacement');
        await legacy.insert();
        return id;
      },
      expected: ['z-replacement', 'a-legacy'],
    },
    {
      name: 'a v1.36 append that read a v1.36 replace made while this replace was about to insert',
      run: async (w) => {
        const id = await newDataset('p0');
        const legacy = legacyAppend(id, 'legacy');
        await interleaved({
          on: 'insertMany', itemId: 'a0', when: 'before',
          run: async () => {
            await legacyReplace(id, 'b0', 'b1');
            await legacy.read();
          },
        }, () => w.replace(id, 'a0', 'a1'));
        await legacy.insert();
        return id;
      },
    },
    {
      name: 'an append in flight across a larger v1.36 replace',
      run: async (w) => {
        const id = await newDataset('p0');
        await interleaved({
          on: 'insertMany', itemId: 'late', when: 'before', run: () => legacyReplace(id, 'r0', 'r1', 'r2', 'r3', 'r4'),
        }, () => w.append(id, 'late'));
        await w.append(id, 'after');
        return id;
      },
    },
  ];

  it.each(schedules)('mixed with v1.36 writers, the same rows as v1.36 alone: $name', async ({ run, expected }) => {
    const withCurrent = await rows(await run(current));
    const withV136 = await rows(await run(v136));
    expect(withCurrent).toEqual(withV136);
    // The listed outcome of the MongoDB interleaving (the other providers run the writers one after the other).
    if (expected && isMongo()) {
      expect(withCurrent.map(([id]) => id)).toEqual(expected);
      expectStrictlyIncreasing(withCurrent.map(([, position]) => position));
    }
  });

  // ── Faults ────────────────────────────────────────────────────────────────────

  /** Fails the next `times` matching driver calls; `after` does the call's work first (a reply lost after the write). */
  function injectFailure(
    method: 'insertMany' | 'deleteMany',
    matches: (coll: Collection, args: unknown[]) => boolean,
    opts: { after?: boolean; times?: number } = {},
  ) {
    const original = Collection.prototype[method] as (...args: unknown[]) => Promise<unknown>;
    let left = opts.times ?? 1;
    return vi.spyOn(Collection.prototype, method).mockImplementation(async function injected(this: Collection, ...args: unknown[]) {
      if (left > 0 && matches(this, args)) {
        left -= 1;
        if (opts.after) await original.apply(this, args);
        throw new Error(`injected ${method} failure`);
      }
      return original.apply(this, args);
    } as never);
  }
  const insertOf = (itemId: string) => (coll: Collection, args: unknown[]) =>
    coll.collectionName === ITEMS && (args[0] as Array<{ id?: string }>).some((d) => d.id === itemId);
  const itemDelete = (datasetId: string) => (coll: Collection, args: unknown[]) =>
    coll.collectionName === ITEMS && (args[0] as { datasetId?: unknown } | undefined)?.datasetId === datasetId;

  // #120 v6 review: a replace whose insert failed left the dataset empty. On SQLite the insert fails inside the
  // replace's transaction.
  it('a replace whose insert fails puts the previous rows back', async () => {
    const kind = parityKindOf(getDb());
    if (kind === 'postgres') return;
    const id = await newDataset('p0', 'p1');
    if (kind === 'sqlite') {
      vi.spyOn(getDb() as unknown as { insertDatasetItemRows(): void }, 'insertDatasetItemRows').mockImplementationOnce(() => {
        throw new Error('injected insertMany failure');
      });
    } else {
      injectFailure('insertMany', insertOf('r0'));
    }
    await expect(replace(id, 'r0')).rejects.toThrow('injected insertMany failure');
    expect(await rows(id)).toEqual([['p0', 0], ['p1', 1]]);
    expect(await itemCountOf(id)).toBe(2);
  });

  it('fault, insert: an append whose insert fails after writing leaves none of its rows', async () => {
    if (!isMongo()) return;
    const id = await newDataset('p0');
    injectFailure('insertMany', insertOf('z'), { after: true });
    await expect(append(id, 'z')).rejects.toThrow('injected insertMany failure');
    expect(await rows(id)).toEqual([['p0', 0]]);
    expect(await itemCountOf(id)).toBe(1);
  });

  it('fault, insert: a replace whose insert fails after writing puts the previous rows back (the header stays written)', async () => {
    if (!isMongo()) return;
    const id = await newDataset('p0', 'p1');
    injectFailure('insertMany', insertOf('r0'), { after: true });
    await expect(updateDataset(tenantDbName, id, ACTOR, { name: 'renamed', items: items('r0', 'r1') })).rejects.toThrow('injected insertMany failure');
    expect(await rows(id)).toEqual([['p0', 0], ['p1', 1]]);
    expect(await getDb().findEvaluationDatasetById(id)).toMatchObject({ name: 'renamed', itemCount: 2 });
  });

  it('fault, delete: a replace whose delete fails after deleting puts the previous rows back', async () => {
    if (!isMongo()) return;
    const id = await newDataset('p0', 'p1');
    injectFailure('deleteMany', itemDelete(id), { after: true });
    await expect(replace(id, 'r0')).rejects.toThrow('injected deleteMany failure');
    expect(await rows(id)).toEqual([['p0', 0], ['p1', 1]]);
    expect(await itemCountOf(id)).toBe(2);
  });

  it('a standalone mongod taken for a replica set refuses the transaction: the write falls back and lands once', async () => {
    if (!isMongo()) return;
    setEvaluationItemTransactionSettings({ topology: 'replicaSet' });
    const id = await newDataset('p0');
    await append(id, 'a');
    await updateDataset(tenantDbName, id, ACTOR, { name: 'renamed', items: items('r0', 'r1') });
    await append(id, 'b');
    expect(await rows(id)).toEqual([['r0', 0], ['r1', 1], ['b', 2]]);
    expect(await getDb().findEvaluationDatasetById(id)).toMatchObject({ name: 'renamed', itemCount: 3 });
    expect(h.logs.filter((l) => l.message.includes('refused a transaction')).length).toBeGreaterThan(0);
  });

  it('data written by v1.37.x: its counter is honoured, never lowered by a replace, and never shown', async () => {
    const db = mongo();
    if (!db) return;
    const id = await newDataset('n0', 'n1');
    await db.collection(DATASETS).updateOne({ _id: new ObjectId(id) }, { $set: { nextItemPosition: 7 } });

    // A v1.37.x writer may have reserved positions below its counter and not written them yet: the append goes after.
    await append(id, 'a');
    expect(await rows(id)).toEqual([['n0', 0], ['n1', 1], ['a', 7]]);
    await replace(id, 'r0', 'r1');
    await append(id, 'b');
    expect(await rows(id)).toEqual([['r0', 0], ['r1', 1], ['b', 8]]);
    const found = await getDb().findEvaluationDatasetById(id);
    expect(found).not.toHaveProperty('nextItemPosition');
    expect(found).not.toHaveProperty('itemWriteSeq');
  });
});
