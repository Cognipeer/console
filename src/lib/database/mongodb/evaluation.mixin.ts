/**
 * MongoDB Provider – Evaluation operations mixin
 *
 * CRUD for evaluation targets, datasets, suites, and runs. Documents store
 * nested structures natively (no JSON stringification). Mirrors the guardrail
 * mixin conventions.
 *
 * Dataset items live in their OWN collection (`evaluation_dataset_items`,
 * one document per item, ordered by `position`) — embedding them on the
 * dataset document capped whole datasets at one 16MB document and shipped
 * every item on every read. The dataset write methods still ACCEPT an inline
 * `items` array (create inserts, update replaces) so existing writers keep
 * working unchanged, and `itemCount` is maintained on the dataset document.
 */

import { BSON, ObjectId } from 'mongodb';
import type { ClientSession, Collection, Db, Document, MongoClient } from 'mongodb';
import { createLogger } from '@/lib/core/logger';
import type {
  IEvaluationTarget,
  IEvaluationDataset,
  IEvaluationDatasetItem,
  IEvaluationDatasetItemRecord,
  IEvaluationSuite,
  IEvaluationRun,
  EvaluationTargetKind,
  EvaluationDatasetSource,
  EvaluationRunStatus,
  EvaluationDatasetItemQuery,
} from '../provider.interface';
import type { Constructor } from './types';
import { MongoDBProviderBase, COLLECTIONS, escapeRegex } from './base';
import { ensureTenantCollectionIndexes } from './indexManifest';
import { definedFields } from './definedFields';
import { toObjectId } from './objectIds';
import { assertMetadataPatchKeys, pickEvaluationItemFields } from '../provider/evaluationItemFields';
import { mongoLabelCandidates } from '../provider/labelMatch';
import { isDuplicateKeyError } from './errors';
import { assertUniqueItemIds } from '../provider/evaluationItems';

const log = createLogger('mongodb:evaluation');

/*
 * Dataset item writes (see the "Item positions" section of the mixin). On a replica set an item write runs in one
 * transaction. On a standalone mongod, which has no transactions, and for a write too large for one transaction, it
 * runs step by step.
 *
 * The largest item write that runs in one transaction. A transaction holds every row it removes and inserts in the
 * WiredTiger cache until it commits, and must commit within the server's transaction lifetime (60 s by default); a
 * write above either limit runs step by step instead. Rows: those it inserts plus, for a replace, those it removes
 * (every row of the dataset, counted just before). Bytes: the BSON size of the rows it inserts. 1,000 rows is the
 * MongoDB guidance for one transaction; 8 MiB keeps the largest one a few seconds of work.
 */
const DEFAULT_TRANSACTION_MAX_ROWS = 1_000;
const DEFAULT_TRANSACTION_MAX_BYTES = 8 * 1024 * 1024;
let transactionMaxRows = DEFAULT_TRANSACTION_MAX_ROWS;
let transactionMaxBytes = DEFAULT_TRANSACTION_MAX_BYTES;
type TransactionTopology = 'detect' | 'replicaSet' | 'standalone';
let transactionTopology: TransactionTopology = 'detect';

/**
 * Test seam: the transaction limits, and the topology (left out: detected from the server; 'replicaSet' claims
 * transactions on a server that may not have them, to test the fallback).
 */
export function setEvaluationItemTransactionSettings(
  settings: { maxRows?: number; maxBytes?: number; topology?: TransactionTopology } = {},
): void {
  transactionMaxRows = settings.maxRows ?? DEFAULT_TRANSACTION_MAX_ROWS;
  transactionMaxBytes = settings.maxBytes ?? DEFAULT_TRANSACTION_MAX_BYTES;
  transactionTopology = settings.topology ?? 'detect';
}

/** Whether each MongoClient's server runs transactions (a replica set or mongos), detected once per client. */
const transactionsByClient = new WeakMap<MongoClient, Promise<boolean>>();

/** The error of a transaction on a server that has none (a standalone mongod): IllegalOperation. */
function isTransactionsUnsupported(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 20;
}

/** Puts item rows back as they were (same `_id`s); rows that are there already are left alone. */
async function restoreItemRows(coll: Collection, rows: Document[]): Promise<void> {
  if (rows.length === 0) return;
  try {
    // ordered:false + duplicates ignored: rows a concurrent writer already re-created are left as they are.
    await coll.insertMany(rows, { ordered: false });
  } catch (restoreError) {
    const writeErrors = (restoreError as { writeErrors?: Array<{ code?: number }> }).writeErrors;
    const onlyDuplicates =
      isDuplicateKeyError(restoreError)
      || (Array.isArray(writeErrors)
        && writeErrors.length > 0
        && writeErrors.every((e) => e?.code === 11000 || e?.code === 11001));
    if (!onlyDuplicates) throw restoreError;
  }
}

/** The tenant and project a dataset document gives its item rows. */
const linkageOf = (dataset: Document): { tenantId: string; projectId?: string } => ({
  tenantId: dataset.tenantId as string,
  projectId: (dataset.projectId ?? undefined) as string | undefined,
});

/** The v1.37.x append counter of a dataset document (`nextItemPosition`), or -Infinity where it has none. */
const counterOf = (dataset: Document) =>
  (typeof dataset.nextItemPosition === 'number' ? dataset.nextItemPosition : -Infinity);

/** Mongo filter for one dataset's items, optionally narrowed by search/labels. */
function itemFilter(
  datasetId: string,
  search?: string,
  filters?: Pick<EvaluationDatasetItemQuery, 'label' | 'labeled'>,
): Record<string, unknown> {
  const filter: Record<string, unknown> = { datasetId };
  if (search) {
    const rx = { $regex: escapeRegex(search), $options: 'i' };
    filter.$or = [{ id: rx }, { tags: rx }, { 'input.content': rx }];
  }
  // Label filters (see labelMatch.ts): a queried text value is matched against
  // every typed form it could have been stored as.
  if (filters?.labeled === true) filter.labels = { $exists: true, $nin: [null, {}] };
  if (filters?.labeled === false) {
    filter.$and = [{ $or: [{ labels: { $exists: false } }, { labels: null }, { labels: {} }] }];
  }
  if (filters?.label) {
    const path = `labels.${filters.label.key}`;
    filter[path] = filters.label.value === undefined
      ? { $exists: true }
      : { $in: mongoLabelCandidates(filters.label.value) };
  }
  return filter;
}

/**
 * Status filter shared by the run list/count methods. `status` and `statuses`
 * intersect when both are given; an empty `statuses` array is ignored (no
 * filter) so a caller that built the list from optional input does not
 * accidentally match nothing.
 */
function runStatusFilter(filters?: {
  status?: EvaluationRunStatus;
  statuses?: EvaluationRunStatus[];
}): { $in: EvaluationRunStatus[] } | undefined {
  let allowed = filters?.statuses && filters.statuses.length > 0 ? filters.statuses : undefined;
  if (filters?.status !== undefined) {
    allowed = allowed ? allowed.filter((s) => s === filters.status) : [filters.status];
  }
  return allowed ? { $in: allowed } : undefined;
}

/** Normalise a run document read with a string `_id`; `items` defaults to []. */
function mapRunDoc(doc: unknown): IEvaluationRun {
  const d = doc as IEvaluationRun & { _id?: ObjectId | string };
  return { ...d, _id: d._id?.toString(), items: d.items ?? [] } as IEvaluationRun;
}

import type { AlertAverage, AlertMetricWindow, EvaluationRunAggregateField } from '../provider/alertMetrics';
import { mongoRunAggregateAverage } from './alertRunAggregate';

export function EvaluationMixin<TBase extends Constructor<MongoDBProviderBase>>(Base: TBase) {
  return class EvaluationOps extends Base {
    /** Average of a completed run's aggregate field (error rate with its legacy fallback) over the window (alert metrics). */
    async averageEvaluationRunAggregate(field: EvaluationRunAggregateField, window: AlertMetricWindow): Promise<AlertAverage> {
      return mongoRunAggregateAverage(this.getTenantDb(), COLLECTIONS.evaluationRuns, field, window);
    }

    // ── Targets ──────────────────────────────────────────────────────

    async createEvaluationTarget(
      target: Omit<IEvaluationTarget, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<IEvaluationTarget> {
      const db = this.getTenantDb();
      const now = new Date();
      const doc = { ...target, createdAt: now, updatedAt: now };
      const result = await db.collection(COLLECTIONS.evaluationTargets).insertOne(doc);
      return { ...doc, _id: result.insertedId.toString() };
    }

    async updateEvaluationTarget(
      id: string,
      data: Partial<Omit<IEvaluationTarget, 'tenantId' | 'key' | 'createdBy'>>,
    ): Promise<IEvaluationTarget | null> {
      const db = this.getTenantDb();
      const oid = toObjectId(id);
      if (!oid) return null;
      const updateData = { ...definedFields(data), updatedAt: new Date() };
      const result = await db
        .collection<IEvaluationTarget>(COLLECTIONS.evaluationTargets)
        .findOneAndUpdate({ _id: oid }, { $set: updateData }, { returnDocument: 'after' });
      if (!result) return null;
      return { ...result, _id: result._id?.toString() } as IEvaluationTarget;
    }

    async deleteEvaluationTarget(id: string): Promise<boolean> {
      const db = this.getTenantDb();
      const oid = toObjectId(id);
      if (!oid) return false;
      const result = await db.collection(COLLECTIONS.evaluationTargets).deleteOne({ _id: oid });
      return result.deletedCount === 1;
    }

    async findEvaluationTargetById(id: string): Promise<IEvaluationTarget | null> {
      const db = this.getTenantDb();
      const oid = toObjectId(id);
      if (!oid) return null;
      const doc = await db.collection(COLLECTIONS.evaluationTargets).findOne({ _id: oid });
      return doc as unknown as IEvaluationTarget | null;
    }

    async findEvaluationTargetByKey(key: string, projectId?: string): Promise<IEvaluationTarget | null> {
      const db = this.getTenantDb();
      const filter: Record<string, unknown> = { key };
      if (projectId !== undefined) filter.projectId = projectId;
      const doc = await db.collection(COLLECTIONS.evaluationTargets).findOne(filter);
      return doc as unknown as IEvaluationTarget | null;
    }

    async listEvaluationTargets(filters?: { projectId?: string; kind?: EvaluationTargetKind; search?: string }): Promise<IEvaluationTarget[]> {
      const db = this.getTenantDb();
      const filter: Record<string, unknown> = {};
      if (filters?.projectId !== undefined) filter.projectId = filters.projectId;
      if (filters?.kind !== undefined) filter.kind = filters.kind;
      if (typeof filters?.search === 'string' && filters.search) {
        filter.$or = [
          { name: { $regex: escapeRegex(filters.search), $options: 'i' } },
          { description: { $regex: escapeRegex(filters.search), $options: 'i' } },
          { key: { $regex: escapeRegex(filters.search), $options: 'i' } },
        ];
      }
      const docs = await db.collection(COLLECTIONS.evaluationTargets).find(filter).sort({ createdAt: -1 }).toArray();
      return docs as unknown as IEvaluationTarget[];
    }

    // ── Datasets ─────────────────────────────────────────────────────

    async createEvaluationDataset(
      dataset: Omit<IEvaluationDataset, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<IEvaluationDataset> {
      const db = this.getTenantDb();
      const now = new Date();
      // Inline items are routed to the item collection — the dataset document
      // itself never stores them (only the denormalised count). Duplicate ids
      // are rejected BEFORE the header is inserted (no ghost datasets).
      const { items, ...meta } = dataset;
      if (items && items.length > 0) assertUniqueItemIds(items);
      const doc = { ...meta, itemCount: items?.length ?? 0, createdAt: now, updatedAt: now };
      const datasets = db.collection(COLLECTIONS.evaluationDatasets);
      if (items && items.length > 0) {
        await ensureTenantCollectionIndexes(db, COLLECTIONS.evaluationDatasetItems);
        // On a replica set the header and its rows are written in one transaction: both or neither.
        if (await this.fitsOneItemTransaction(items, async () => 0)) {
          const oid = new ObjectId();
          const datasetId = oid.toString();
          const committed = await this.inItemTransaction(async (session) => {
            await datasets.insertOne({ ...doc, _id: oid }, { session });
            await this.insertItemRows(db, this.itemDocs(datasetId, dataset, items, 0), session);
          });
          if (committed) return { ...doc, _id: datasetId };
        }
      }
      const result = await datasets.insertOne(doc);
      const datasetId = result.insertedId.toString();
      if (items && items.length > 0) {
        try {
          await this.insertDatasetItems(db, datasetId, dataset.tenantId, dataset.projectId, items, 0);
        } catch (error) {
          // Roll the header back — a dataset that claims items it doesn't
          // have would also permanently squat on the key.
          await datasets.deleteOne({ _id: result.insertedId }).catch(() => {});
          throw error;
        }
      }
      return { ...doc, _id: datasetId };
    }

    async updateEvaluationDataset(
      id: string,
      data: Partial<Omit<IEvaluationDataset, 'tenantId' | 'key' | 'createdBy'>>,
    ): Promise<IEvaluationDataset | null> {
      const db = this.getTenantDb();
      const oid = toObjectId(id);
      if (!oid) return null;
      const { items, ...rest } = data;
      // Reject a bad payload BEFORE the header is touched: a failed replace
      // must not leave a renamed header over the old items.
      if (items !== undefined) assertUniqueItemIds(items);
      const updateData: Record<string, unknown> = { ...definedFields(rest), updatedAt: new Date() };
      if (items !== undefined) updateData.itemCount = items.length;
      const datasets = db.collection<IEvaluationDataset>(COLLECTIONS.evaluationDatasets);
      if (items === undefined) {
        const updated = await datasets.findOneAndUpdate({ _id: oid }, { $set: updateData }, { returnDocument: 'after' });
        return updated ? this.mapDatasetDoc(updated) : null;
      }
      // Full replace of the item rows; the header is written with them (writeDatasetItemsReplacing).
      const updated = await this.writeDatasetItemsReplacing(db, id, items, updateData);
      return updated ? this.mapDatasetDoc(updated as IEvaluationDataset) : null;
    }

    async deleteEvaluationDataset(id: string): Promise<boolean> {
      const db = this.getTenantDb();
      const oid = toObjectId(id);
      if (!oid) return false;
      const result = await db.collection(COLLECTIONS.evaluationDatasets).deleteOne({ _id: oid });
      // Cascade the item rows.
      await db.collection(COLLECTIONS.evaluationDatasetItems).deleteMany({ datasetId: id });
      return result.deletedCount === 1;
    }

    async findEvaluationDatasetById(id: string): Promise<IEvaluationDataset | null> {
      const db = this.getTenantDb();
      const oid = toObjectId(id);
      if (!oid) return null;
      const doc = await db
        .collection(COLLECTIONS.evaluationDatasets)
        .findOne({ _id: oid });
      if (!doc) return null;
      return this.mapDatasetDoc(doc as unknown as IEvaluationDataset);
    }

    async findEvaluationDatasetByKey(key: string, projectId?: string): Promise<IEvaluationDataset | null> {
      const db = this.getTenantDb();
      const filter: Record<string, unknown> = { key };
      if (projectId !== undefined) filter.projectId = projectId;
      const doc = await db
        .collection(COLLECTIONS.evaluationDatasets)
        .findOne(filter);
      if (!doc) return null;
      return this.mapDatasetDoc(doc as unknown as IEvaluationDataset);
    }

    async listEvaluationDatasets(filters?: { projectId?: string; source?: EvaluationDatasetSource; search?: string }): Promise<IEvaluationDataset[]> {
      const db = this.getTenantDb();
      const filter: Record<string, unknown> = {};
      if (filters?.projectId !== undefined) filter.projectId = filters.projectId;
      if (filters?.source !== undefined) filter.source = filters.source;
      if (typeof filters?.search === 'string' && filters.search) {
        filter.$or = [
          { name: { $regex: escapeRegex(filters.search), $options: 'i' } },
          { description: { $regex: escapeRegex(filters.search), $options: 'i' } },
          { key: { $regex: escapeRegex(filters.search), $options: 'i' } },
        ];
      }
      const docs = await db
        .collection(COLLECTIONS.evaluationDatasets)
        .find(filter)
        .sort({ createdAt: -1 })
        .toArray();
      return docs.map((doc) => this.mapDatasetDoc(doc as unknown as IEvaluationDataset));
    }

    /**
     * Normalise a dataset document: string _id, itemCount defaulting to 0. A dataset header is
     * metadata only: items live in their own collection, and an `items` field on the document is
     * never returned with it.
     */
    private mapDatasetDoc(doc: IEvaluationDataset & { _id?: ObjectId | string }): IEvaluationDataset {
      const header: IEvaluationDataset = { ...doc, _id: doc._id?.toString(), itemCount: doc.itemCount ?? 0 };
      delete header.items;
      // Storage bookkeeping of the item writes below, not part of the dataset: the append counter and the
      // transactions' write sequence.
      delete (header as { nextItemPosition?: unknown }).nextItemPosition;
      delete (header as { itemWriteSeq?: unknown }).itemWriteSeq;
      return header;
    }

    /*
     * Item positions. Rows are listed by (position, id), and every writer of a rolling update must agree on where rows
     * go:
     * - v1.36 appends at the highest stored position + 1 and up; a replace deletes the rows and writes 0..n-1.
     * - v1.37.x reserves an append's positions from `nextItemPosition` on the dataset document with one `$inc` (started
     *   at the highest stored position + 1 while it is missing); a replace writes 0..n-1 and sets the counter to n.
     * This version:
     * - An append starts at the highest stored position + 1 or at the counter, whichever is later, and moves the
     *   counter past its rows: rows a v1.36 append wrote past the counter are never landed on again (#114).
     * - A replace writes 0..n-1 and lifts the counter to n, never lowers it: an append that reserved positions before
     *   the replace and writes them after it is never landed on again (#114).
     * Positions can therefore have gaps; only their order matters.
     *
     * How a write runs:
     * - On a replica set, in one transaction (transactionalItemWrite) whose first step writes the dataset document.
     *   Two writes of this version never interleave (the later one hits a write conflict and runs again after the
     *   earlier one has committed), a v1.37.x reservation (a `$inc` on that document) waits for the commit, and a
     *   failure at any step leaves nothing.
     * - On a standalone mongod, which has no transactions, and for a write above the transaction limits, step by step
     *   as v1.37.x writes it, except that an append reserves its positions, floor included, in one atomic update
     *   (reserveAppendPositions) and a replace never lowers the counter. These writes are not serialized: a replace
     *   and an append that overlap can still tie, as on v1.36 and v1.37.x. A replace whose rows fail puts the
     *   previous rows back from memory.
     */

    /** Whether this client's server runs transactions (a replica set or mongos): detected once, then cached. */
    private itemTransactionsSupported(): Promise<boolean> {
      if (transactionTopology !== 'detect') return Promise.resolve(transactionTopology === 'replicaSet');
      const client = this.client;
      if (!client) return Promise.resolve(false);
      let supported = transactionsByClient.get(client);
      if (!supported) {
        const admin = client.db('admin');
        supported = admin.command({ hello: 1 })
          .catch(() => admin.command({ isMaster: 1 }))
          .then(
            (hello) => typeof hello.setName === 'string' || hello.msg === 'isdbgrid',
            (error: unknown) => {
              // Never assume transactions: writing step by step works on every topology.
              log.warn('evaluation dataset item writes: the MongoDB topology could not be detected; they are written without transactions', { error: String(error) });
              return false;
            },
          );
        transactionsByClient.set(client, supported);
      }
      return supported;
    }

    /** Whether a write inserting `items` (after removing `removing()` rows) runs in one transaction (see the limits). */
    private async fitsOneItemTransaction(items: IEvaluationDatasetItem[], removing: () => Promise<number>): Promise<boolean> {
      if (!(await this.itemTransactionsSupported())) return false;
      if (items.length > transactionMaxRows) return false;
      let bytes = 0;
      for (const item of items) {
        bytes += BSON.calculateObjectSize(pickEvaluationItemFields(item) as Document);
        if (bytes > transactionMaxBytes) return false;
      }
      return items.length + (await removing()) <= transactionMaxRows;
    }

    /**
     * Runs `body` in one transaction (the driver runs it again from the start on a transient error, such as a write
     * conflict). False if the server has no transactions after all: nothing was written, and transactions are not
     * tried again on this client.
     */
    private async inItemTransaction(body: (session: ClientSession) => Promise<void>): Promise<boolean> {
      const client = this.client;
      if (!client) return false;
      const session = client.startSession();
      try {
        await session.withTransaction(() => body(session), {
          readConcern: { level: 'snapshot' },
          writeConcern: { w: 'majority' },
          readPreference: 'primary',
        });
        return true;
      } catch (error) {
        if (!isTransactionsUnsupported(error)) throw error;
        transactionsByClient.set(client, Promise.resolve(false));
        log.warn('evaluation dataset item writes: the MongoDB server refused a transaction; they are written without transactions from now on');
        return false;
      } finally {
        await session.endSession();
      }
    }

    /**
     * Runs one item write of a dataset in a transaction (replica set). Its first step writes the dataset document
     * (`itemWriteSeq`, and `header` when given): two of these writes never interleave, as the later one hits a write
     * conflict and runs again after the earlier one has committed, and a v1.37.x reservation (a `$inc` on that
     * document) waits until it commits. Every later step (`body`) is in the transaction: the write commits whole or
     * leaves nothing, whatever step fails.
     * Returns the dataset document as that first step left it; null if the dataset is gone (nothing was written);
     * undefined if the server has no transactions after all (nothing was written): the caller writes step by step.
     */
    private async transactionalItemWrite(
      db: Db,
      oid: ObjectId,
      body: (session: ClientSession, dataset: Document) => Promise<void>,
      header?: Record<string, unknown>,
    ): Promise<Document | null | undefined> {
      const datasets = db.collection(COLLECTIONS.evaluationDatasets);
      let dataset: Document | null = null;
      const committed = await this.inItemTransaction(async (session) => {
        dataset = await datasets.findOneAndUpdate(
          { _id: oid },
          { $inc: { itemWriteSeq: 1 }, ...(header ? { $set: header } : {}) },
          { session, returnDocument: 'after' },
        );
        if (dataset) await body(session, dataset);
      });
      return committed ? dataset : undefined;
    }

    /** Where v1.36 starts an append: the highest stored position + 1, or 0. */
    private async nextAppendPosition(db: Db, datasetId: string, session?: ClientSession): Promise<number> {
      const last = await db.collection(COLLECTIONS.evaluationDatasetItems)
        .find({ datasetId }, { session })
        .sort({ position: -1 })
        .limit(1)
        .project({ position: 1 })
        .toArray();
      return typeof last[0]?.position === 'number' ? (last[0].position as number) + 1 : 0;
    }

    /**
     * An append's positions outside a transaction: `count` positions reserved in ONE atomic update of the dataset
     * document, starting at the counter (`nextItemPosition`, as v1.37.x reserves them) or at the highest stored
     * position + 1, whichever is later; the counter moves past them. One update, so no writer can reserve between
     * reading the counter and moving it: a v1.37.x `$inc` (which reserves from the counter alone) comes wholly before
     * it, or reserves after this write's positions. A reservation whose write fails leaves a gap, never a tie.
     */
    private async reserveAppendPositions(db: Db, datasetId: string, count: number): Promise<number> {
      const oid = toObjectId(datasetId);
      if (!oid) throw new Error(`Evaluation dataset "${datasetId}" not found`);
      const floor = await this.nextAppendPosition(db, datasetId);
      const reserved = await db.collection(COLLECTIONS.evaluationDatasets).findOneAndUpdate(
        { _id: oid },
        [{ $set: { nextItemPosition: { $add: [{ $max: [{ $ifNull: ['$nextItemPosition', floor] }, floor] }, count] } } }],
        { returnDocument: 'after', projection: { nextItemPosition: 1 } },
      );
      if (typeof reserved?.nextItemPosition !== 'number') throw new Error(`Evaluation dataset "${datasetId}" not found`);
      return (reserved.nextItemPosition as number) - count;
    }

    // ── Dataset items (separate collection) ─────────────────────────

    /** Dataset header (tenant/project) or throw — item writes need both. */
    private async requireDatasetHeader(
      db: Db,
      datasetId: string,
    ): Promise<{ tenantId: string; projectId?: string }> {
      const notFound = () => new Error(`Evaluation dataset "${datasetId}" not found`);
      if (!ObjectId.isValid(datasetId)) throw notFound();
      const doc = await db
        .collection(COLLECTIONS.evaluationDatasets)
        .findOne({ _id: new ObjectId(datasetId) }, { projection: { tenantId: 1, projectId: 1 } });
      if (!doc) throw notFound();
      return doc as unknown as { tenantId: string; projectId?: string };
    }

    /** Item rows at consecutive positions, with their `_id`s assigned here (before any insert). */
    private itemDocs(
      datasetId: string,
      parent: { tenantId: string; projectId?: string },
      items: IEvaluationDatasetItem[],
      startPosition: number,
    ): Document[] {
      const now = new Date();
      return items.map((item, i) => ({
        // Only whitelisted item fields are copied (unknown keys are dropped),
        // and system fields come LAST so nothing on the item can override the
        // row's parent linkage or ordering.
        ...pickEvaluationItemFields(item),
        id: item.id,
        _id: new ObjectId(),
        datasetId,
        tenantId: parent.tenantId,
        ...(parent.projectId !== undefined ? { projectId: parent.projectId } : {}),
        position: startPosition + i,
        createdAt: now,
        updatedAt: now,
      }));
    }

    /** Inserts item rows inside a transaction: a duplicate id aborts it, and nothing of the write remains. */
    private async insertItemRows(db: Db, docs: Document[], session: ClientSession): Promise<void> {
      // An empty replace inserts nothing (MongoDB refuses an empty batch).
      if (docs.length === 0) return;
      try {
        await db.collection(COLLECTIONS.evaluationDatasetItems).insertMany(docs, { session });
      } catch (error) {
        if (isDuplicateKeyError(error)) throw new Error('A dataset item with one of the given ids already exists');
        throw error;
      }
    }

    /**
     * Low-level bulk insert of item rows at consecutive positions, outside a transaction.
     *
     * Atomicity: on a failure the batch's OWN rows are removed (an ordered insert commits the rows before the one
     * that failed, and a lost reply can hide a whole insert); they are identified by pre-assigned _ids, so nothing
     * else can be touched — an append/replace either fully lands or leaves no trace (mirrors the SQLite transaction).
     */
    private async insertDatasetItems(
      db: Db,
      datasetId: string,
      tenantId: string,
      projectId: string | undefined,
      items: IEvaluationDatasetItem[],
      startPosition: number,
    ): Promise<void> {
      if (items.length === 0) return;
      await ensureTenantCollectionIndexes(db, COLLECTIONS.evaluationDatasetItems);
      const docs = this.itemDocs(datasetId, { tenantId, projectId }, items, startPosition);
      const coll = db.collection(COLLECTIONS.evaluationDatasetItems);
      try {
        await coll.insertMany(docs);
      } catch (error) {
        await coll.deleteMany({ _id: { $in: docs.map((d) => d._id) } }).catch(() => {});
        if (isDuplicateKeyError(error)) throw new Error('A dataset item with one of the given ids already exists');
        throw error;
      }
    }

    /** Recount item rows and stamp the parent document's itemCount (with `also`, in `session` when given). */
    private async stampDatasetItemCount(
      db: Db,
      datasetId: string,
      session?: ClientSession,
      also: { $set?: Record<string, unknown>; $max?: Record<string, unknown> } = {},
    ): Promise<void> {
      const oid = toObjectId(datasetId);
      if (!oid) return;
      const count = await db
        .collection(COLLECTIONS.evaluationDatasetItems)
        .countDocuments({ datasetId }, { session });
      await db.collection(COLLECTIONS.evaluationDatasets).updateOne(
        { _id: oid },
        { $set: { ...also.$set, itemCount: count, updatedAt: new Date() }, ...(also.$max ? { $max: also.$max } : {}) },
        { session },
      );
    }

    /**
     * Full replace shared by updateEvaluationDataset + the public replace: the rows become `items` at 0..n-1, and
     * `headerUpdate` (an update's header fields) is written with them. The rows take their tenant and project from the
     * header as written, so an update that moves the dataset to another project moves its new rows with it. Returns the
     * dataset document after the header update (null: the dataset is gone, nothing was written). Duplicate ids inside
     * the payload are rejected BEFORE anything is deleted — a replace must never destroy data and then fail.
     */
    private async writeDatasetItemsReplacing(
      db: Db,
      datasetId: string,
      items: IEvaluationDatasetItem[],
      headerUpdate?: Record<string, unknown>,
    ): Promise<Document | null> {
      assertUniqueItemIds(items);
      const oid = toObjectId(datasetId);
      if (!oid) return null;
      const datasets = db.collection(COLLECTIONS.evaluationDatasets);
      const itemColl = db.collection(COLLECTIONS.evaluationDatasetItems);
      await ensureTenantCollectionIndexes(db, COLLECTIONS.evaluationDatasetItems);
      // The counter is lifted to n, never lowered (see "Item positions").
      const counter = { $max: { nextItemPosition: items.length } };

      if (await this.fitsOneItemTransaction(items, () => itemColl.countDocuments({ datasetId }))) {
        const written = await this.transactionalItemWrite(db, oid, async (session, dataset) => {
          await itemColl.deleteMany({ datasetId }, { session });
          await this.insertItemRows(db, this.itemDocs(datasetId, linkageOf(dataset), items, 0), session);
          await this.stampDatasetItemCount(db, datasetId, session, counter);
        }, headerUpdate);
        if (written !== undefined) return written;
      }

      // Step by step (see "Item positions"). The header goes first, and stays if the rows then fail.
      const updated = await datasets.findOneAndUpdate(
        { _id: oid },
        { $set: headerUpdate ?? { updatedAt: new Date() } },
        { returnDocument: 'after' },
      );
      if (!updated) return null;
      // No transaction here, so the old rows are held in memory while the new ones are written: if the delete or the
      // insert fails, they are put back - a failed replace must never leave the dataset empty. (insertDatasetItems
      // removes its own rows first.)
      const previous = await itemColl.find({ datasetId }).toArray();
      try {
        await itemColl.deleteMany({ datasetId });
        const { tenantId, projectId } = linkageOf(updated);
        await this.insertDatasetItems(db, datasetId, tenantId, projectId, items, 0);
      } catch (error) {
        try {
          await restoreItemRows(itemColl, previous);
        } finally {
          // The header's itemCount would otherwise claim the rows that failed.
          await this.stampDatasetItemCount(db, datasetId).catch(() => {});
        }
        throw error;
      }
      await this.stampDatasetItemCount(db, datasetId, undefined, counter);
      return updated;
    }

    async createEvaluationDatasetItems(datasetId: string, items: IEvaluationDatasetItem[]): Promise<number> {
      const db = this.getTenantDb();
      if (items.length === 0) return 0;
      assertUniqueItemIds(items);
      const parent = await this.requireDatasetHeader(db, datasetId);
      await ensureTenantCollectionIndexes(db, COLLECTIONS.evaluationDatasetItems);
      if (await this.fitsOneItemTransaction(items, async () => 0)) {
        const written = await this.transactionalItemWrite(db, new ObjectId(datasetId), async (session, dataset) => {
          const start = Math.max(await this.nextAppendPosition(db, datasetId, session), counterOf(dataset));
          await this.insertItemRows(db, this.itemDocs(datasetId, linkageOf(dataset), items, start), session);
          await this.stampDatasetItemCount(db, datasetId, session, { $set: { nextItemPosition: start + items.length } });
        });
        if (written === null) throw new Error(`Evaluation dataset "${datasetId}" not found`);
        if (written !== undefined) return items.length;
      }
      // Step by step (see "Item positions").
      const start = await this.reserveAppendPositions(db, datasetId, items.length);
      await this.insertDatasetItems(db, datasetId, parent.tenantId, parent.projectId, items, start);
      await this.stampDatasetItemCount(db, datasetId);
      return items.length;
    }

    async replaceEvaluationDatasetItems(datasetId: string, items: IEvaluationDatasetItem[]): Promise<number> {
      const db = this.getTenantDb();
      await this.requireDatasetHeader(db, datasetId);
      const written = await this.writeDatasetItemsReplacing(db, datasetId, items);
      if (!written) throw new Error(`Evaluation dataset "${datasetId}" not found`);
      return items.length;
    }

    async listEvaluationDatasetItems(
      datasetId: string,
      options?: EvaluationDatasetItemQuery,
    ): Promise<IEvaluationDatasetItemRecord[]> {
      const db = this.getTenantDb();
      const skip = Math.max(0, options?.skip ?? 0);
      const limit = Math.max(1, Math.min(options?.limit ?? 100, 500));
      const coll = db.collection(COLLECTIONS.evaluationDatasetItems);
      const docs = await coll
        .find(itemFilter(datasetId, options?.search, options))
        // `id` tiebreak keeps the order total even if positions ever collide.
        .sort({ position: 1, id: 1 })
        .skip(skip)
        .limit(limit)
        .toArray();
      return docs.map((doc) => ({ ...doc, _id: doc._id?.toString() })) as unknown as IEvaluationDatasetItemRecord[];
    }

    async countEvaluationDatasetItems(
      datasetId: string,
      search?: string,
      filters?: Omit<EvaluationDatasetItemQuery, 'skip' | 'limit' | 'search'>,
    ): Promise<number> {
      const db = this.getTenantDb();
      const coll = db.collection(COLLECTIONS.evaluationDatasetItems);
      return coll.countDocuments(itemFilter(datasetId, search, filters));
    }

    async findEvaluationDatasetItem(datasetId: string, itemId: string): Promise<IEvaluationDatasetItemRecord | null> {
      const db = this.getTenantDb();
      const doc = await db
        .collection(COLLECTIONS.evaluationDatasetItems)
        .findOne({ datasetId, id: itemId });
      return doc ? ({ ...doc, _id: doc._id?.toString() } as unknown as IEvaluationDatasetItemRecord) : null;
    }

    async updateEvaluationDatasetItem(
      datasetId: string,
      itemId: string,
      data: Partial<Omit<IEvaluationDatasetItem, 'id'>>,
    ): Promise<IEvaluationDatasetItemRecord | null> {
      const db = this.getTenantDb();
      // Whitelist: an update can only touch the item's own fields - never
      // system fields, and never arbitrary keys.
      const updateData: Record<string, unknown> = { ...pickEvaluationItemFields(data), updatedAt: new Date() };
      // `null` means "clear this optional field" (expected/tools/…): $unset
      // instead of persisting a literal null.
      const unset: Record<string, 1> = {};
      for (const [key, value] of Object.entries(updateData)) {
        if (value === null) {
          unset[key] = 1;
          delete updateData[key];
        }
      }
      const result = await db
        .collection<IEvaluationDatasetItemRecord>(COLLECTIONS.evaluationDatasetItems)
        .findOneAndUpdate(
          { datasetId, id: itemId },
          { $set: updateData, ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}) },
          { returnDocument: 'after' },
        );
      if (!result) return null;
      const datasetOid = toObjectId(datasetId);
      if (datasetOid) {
        await db.collection(COLLECTIONS.evaluationDatasets).updateOne(
          { _id: datasetOid },
          { $set: { updatedAt: new Date() } },
        );
      }
      return { ...result, _id: result._id?.toString() } as IEvaluationDatasetItemRecord;
    }

    async deleteEvaluationDatasetItem(datasetId: string, itemId: string): Promise<boolean> {
      const db = this.getTenantDb();
      const result = await db
        .collection(COLLECTIONS.evaluationDatasetItems)
        .deleteOne({ datasetId, id: itemId });
      if (result.deletedCount !== 1) return false;
      await this.stampDatasetItemCount(db, datasetId);
      return true;
    }

    // ── Suites ───────────────────────────────────────────────────────

    async createEvaluationSuite(
      suite: Omit<IEvaluationSuite, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<IEvaluationSuite> {
      const db = this.getTenantDb();
      const now = new Date();
      const doc = { ...suite, createdAt: now, updatedAt: now };
      const result = await db.collection(COLLECTIONS.evaluationSuites).insertOne(doc);
      return { ...doc, _id: result.insertedId.toString() };
    }

    async updateEvaluationSuite(
      id: string,
      data: Partial<Omit<IEvaluationSuite, 'tenantId' | 'key' | 'createdBy'>>,
    ): Promise<IEvaluationSuite | null> {
      const db = this.getTenantDb();
      const oid = toObjectId(id);
      if (!oid) return null;
      const updateData = { ...definedFields(data), updatedAt: new Date() };
      const result = await db
        .collection<IEvaluationSuite>(COLLECTIONS.evaluationSuites)
        .findOneAndUpdate({ _id: oid }, { $set: updateData }, { returnDocument: 'after' });
      if (!result) return null;
      return { ...result, _id: result._id?.toString() } as IEvaluationSuite;
    }

    async deleteEvaluationSuite(id: string): Promise<boolean> {
      const db = this.getTenantDb();
      const oid = toObjectId(id);
      if (!oid) return false;
      const result = await db.collection(COLLECTIONS.evaluationSuites).deleteOne({ _id: oid });
      return result.deletedCount === 1;
    }

    async findEvaluationSuiteById(id: string): Promise<IEvaluationSuite | null> {
      const db = this.getTenantDb();
      const oid = toObjectId(id);
      if (!oid) return null;
      const doc = await db.collection(COLLECTIONS.evaluationSuites).findOne({ _id: oid });
      return doc as unknown as IEvaluationSuite | null;
    }

    async findEvaluationSuiteByKey(key: string, projectId?: string): Promise<IEvaluationSuite | null> {
      const db = this.getTenantDb();
      const filter: Record<string, unknown> = { key };
      if (projectId !== undefined) filter.projectId = projectId;
      const doc = await db.collection(COLLECTIONS.evaluationSuites).findOne(filter);
      return doc as unknown as IEvaluationSuite | null;
    }

    async listEvaluationSuites(filters?: { projectId?: string; targetKey?: string; datasetKey?: string; search?: string }): Promise<IEvaluationSuite[]> {
      const db = this.getTenantDb();
      const filter: Record<string, unknown> = {};
      if (filters?.projectId !== undefined) filter.projectId = filters.projectId;
      if (filters?.targetKey !== undefined) filter.targetKey = filters.targetKey;
      if (filters?.datasetKey !== undefined) filter.datasetKey = filters.datasetKey;
      if (typeof filters?.search === 'string' && filters.search) {
        filter.$or = [
          { name: { $regex: escapeRegex(filters.search), $options: 'i' } },
          { description: { $regex: escapeRegex(filters.search), $options: 'i' } },
          { key: { $regex: escapeRegex(filters.search), $options: 'i' } },
        ];
      }
      const docs = await db.collection(COLLECTIONS.evaluationSuites).find(filter).sort({ createdAt: -1 }).toArray();
      return docs as unknown as IEvaluationSuite[];
    }

    // ── Runs ─────────────────────────────────────────────────────────

    async createEvaluationRun(
      run: Omit<IEvaluationRun, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<IEvaluationRun> {
      const db = this.getTenantDb();
      const now = new Date();
      // Defined keys only: the driver would store an explicit `undefined` as
      // `null`, and readers should see "absent" for fields never set.
      const doc = { ...definedFields(run), createdAt: now, updatedAt: now };
      const result = await db.collection(COLLECTIONS.evaluationRuns).insertOne(doc);
      return { ...doc, _id: result.insertedId.toString() } as unknown as IEvaluationRun;
    }

    async updateEvaluationRun(
      id: string,
      data: Partial<Omit<IEvaluationRun, 'tenantId' | 'suiteKey' | 'createdBy' | 'actorType' | 'apiTokenId'>>,
    ): Promise<IEvaluationRun | null> {
      const db = this.getTenantDb();
      const oid = toObjectId(id);
      if (!oid) return null;
      const updateData: Record<string, unknown> = { ...definedFields(data), updatedAt: new Date() };
      const result = await db
        .collection<IEvaluationRun>(COLLECTIONS.evaluationRuns)
        .findOneAndUpdate({ _id: oid }, { $set: updateData }, { returnDocument: 'after' });
      if (!result) return null;
      return { ...result, _id: result._id?.toString() } as IEvaluationRun;
    }

    async deleteEvaluationRun(id: string): Promise<boolean> {
      const db = this.getTenantDb();
      const result = await db.collection(COLLECTIONS.evaluationRuns).deleteOne({ _id: new ObjectId(id) });
      return result.deletedCount === 1;
    }

    async findEvaluationRunById(id: string): Promise<IEvaluationRun | null> {
      const db = this.getTenantDb();
      const oid = toObjectId(id);
      if (!oid) return null;
      const doc = await db.collection(COLLECTIONS.evaluationRuns).findOne({ _id: oid });
      return doc as unknown as IEvaluationRun | null;
    }

    /** Filter shared by list / summaries / count. */
    private runListFilter(filters?: {
      projectId?: string;
      suiteKey?: string;
      status?: EvaluationRunStatus;
      statuses?: EvaluationRunStatus[];
    }): Record<string, unknown> {
      const filter: Record<string, unknown> = {};
      if (filters?.projectId !== undefined) filter.projectId = filters.projectId;
      if (filters?.suiteKey !== undefined) filter.suiteKey = filters.suiteKey;
      const status = runStatusFilter(filters);
      if (status) filter.status = status;
      return filter;
    }

    async listEvaluationRuns(filters?: {
      projectId?: string;
      suiteKey?: string;
      status?: EvaluationRunStatus;
      statuses?: EvaluationRunStatus[];
      limit?: number;
      skip?: number;
    }): Promise<IEvaluationRun[]> {
      const db = this.getTenantDb();
      const docs = await db
        .collection(COLLECTIONS.evaluationRuns)
        .find(this.runListFilter(filters))
        // `_id` tiebreak: newest-first stays total (and pages stay stable)
        // when two runs share a createdAt millisecond.
        .sort({ createdAt: -1, _id: -1 })
        .skip(filters?.skip ?? 0)
        .limit(filters?.limit ?? 50)
        .toArray();
      return docs as unknown as IEvaluationRun[];
    }

    async listEvaluationRunSummaries(filters: {
      projectId?: string;
      suiteKey?: string;
      status?: EvaluationRunStatus;
      statuses?: EvaluationRunStatus[];
      limit?: number;
      skip?: number;
    }): Promise<IEvaluationRun[]> {
      const db = this.getTenantDb();
      const docs = await db
        .collection(COLLECTIONS.evaluationRuns)
        .find(this.runListFilter(filters), { projection: { items: 0 } })
        .sort({ createdAt: -1, _id: -1 })
        .skip(filters?.skip ?? 0)
        .limit(filters?.limit ?? 50)
        .toArray();
      return docs.map(mapRunDoc);
    }

    async countEvaluationRuns(filters: {
      projectId?: string;
      suiteKey?: string;
      status?: EvaluationRunStatus;
      statuses?: EvaluationRunStatus[];
    }): Promise<number> {
      const db = this.getTenantDb();
      return db.collection(COLLECTIONS.evaluationRuns).countDocuments(this.runListFilter(filters));
    }

    async listEvaluationRunsByStatus(
      statuses: EvaluationRunStatus[],
      opts?: { createdBefore?: Date; limit?: number; after?: { createdAt: Date; id: string } },
    ): Promise<IEvaluationRun[]> {
      if (statuses.length === 0) return [];
      const db = this.getTenantDb();
      const filter: Record<string, unknown> = { status: { $in: statuses } };
      if (opts?.createdBefore) filter.createdAt = { $lt: opts.createdBefore };
      if (opts?.after) {
        // After (createdAt, _id) of the last run of the previous page, in the order the runs are sorted by.
        const afterId = toObjectId(opts.after.id);
        filter.$or = [
          { createdAt: { $gt: opts.after.createdAt } },
          ...(afterId ? [{ createdAt: opts.after.createdAt, _id: { $gt: afterId } }] : []),
        ];
      }
      const docs = await db
        .collection(COLLECTIONS.evaluationRuns)
        .find(filter, { projection: { items: 0 } })
        .sort({ createdAt: 1, _id: 1 })
        .limit(Math.max(1, Math.min(opts?.limit ?? 1000, 5000)))
        .toArray();
      return docs.map(mapRunDoc);
    }

    // ── Run lifecycle (conditional updates: the filter carries the guard) ──

    async claimEvaluationRun(id: string, startedAt: Date): Promise<IEvaluationRun | null> {
      const db = this.getTenantDb();
      const oid = toObjectId(id);
      if (!oid) return null;
      // CAS on status: of two workers racing for the same run only one matches.
      const result = await db
        .collection<IEvaluationRun>(COLLECTIONS.evaluationRuns)
        .findOneAndUpdate(
          { _id: oid, status: 'pending' } as Record<string, unknown>,
          { $set: { status: 'running', startedAt, heartbeatAt: startedAt, updatedAt: new Date() } },
          { returnDocument: 'after' },
        );
      if (!result) return null;
      return { ...result, _id: result._id?.toString() } as IEvaluationRun;
    }

    async touchEvaluationRun(id: string, at: Date): Promise<boolean> {
      const db = this.getTenantDb();
      const oid = toObjectId(id);
      if (!oid) return false;
      const result = await db
        .collection(COLLECTIONS.evaluationRuns)
        .updateOne({ _id: oid, status: 'running' }, { $set: { heartbeatAt: at } });
      return result.matchedCount === 1;
    }

    async requestEvaluationRunCancel(id: string, at: Date): Promise<IEvaluationRun | null> {
      const db = this.getTenantDb();
      const oid = toObjectId(id);
      if (!oid) return null;
      const coll = db.collection<IEvaluationRun>(COLLECTIONS.evaluationRuns);
      const now = new Date();
      // pending -> cancelled. Each transition is its own conditional update, so
      // a run that moved on between the two attempts is simply caught by the
      // next one (or falls through to "already finished").
      const cancelled = await coll.findOneAndUpdate(
        { _id: oid, status: 'pending' } as Record<string, unknown>,
        { $set: { status: 'cancelled', finishedAt: at, error: 'Cancelled before it started', updatedAt: now } },
        { returnDocument: 'after' },
      );
      if (cancelled) return { ...cancelled, _id: cancelled._id?.toString() } as IEvaluationRun;
      const requested = await coll.findOneAndUpdate(
        { _id: oid, status: 'running' } as Record<string, unknown>,
        { $set: { cancelRequestedAt: at, updatedAt: now } },
        { returnDocument: 'after' },
      );
      if (requested) return { ...requested, _id: requested._id?.toString() } as IEvaluationRun;
      const current = await coll.findOne({ _id: oid } as Record<string, unknown>);
      return current ? ({ ...current, _id: current._id?.toString() } as IEvaluationRun) : null;
    }

    async failStaleEvaluationRuns(heartbeatBefore: Date, message: string): Promise<number> {
      const db = this.getTenantDb();
      const now = new Date();
      // `heartbeatAt ?? startedAt ?? createdAt` older than the cutoff, expressed
      // in the FILTER so a heartbeat that lands meanwhile wins the race.
      const result = await db.collection(COLLECTIONS.evaluationRuns).updateMany(
        {
          status: 'running',
          $or: [
            { heartbeatAt: { $lt: heartbeatBefore } },
            { heartbeatAt: null, startedAt: { $lt: heartbeatBefore } },
            { heartbeatAt: null, startedAt: null, createdAt: { $lt: heartbeatBefore } },
          ],
        },
        { $set: { status: 'failed', error: message, finishedAt: now, updatedAt: now } },
      );
      return result.modifiedCount;
    }

    async expirePendingEvaluationRuns(createdBefore: Date, message: string): Promise<number> {
      const db = this.getTenantDb();
      const now = new Date();
      // The guard is in the FILTER: a run claimed meanwhile is `running` and does not match.
      const result = await db.collection(COLLECTIONS.evaluationRuns).updateMany(
        { status: 'pending', createdAt: { $lt: createdBefore } },
        { $set: { status: 'failed', error: message, finishedAt: now, updatedAt: now } },
      );
      return result.modifiedCount;
    }

    // ── Dataset metadata (atomic per-block patch) ───────────────────

    async patchEvaluationDatasetMetadata(
      id: string,
      patch: Record<string, unknown>,
      opts?: { unlessParityStatusIn?: string[] },
    ): Promise<IEvaluationDataset | null> {
      assertMetadataPatchKeys(patch);
      const db = this.getTenantDb();
      const oid = toObjectId(id);
      if (!oid) return null;
      const set: Record<string, unknown> = { updatedAt: new Date() };
      const unset: Record<string, 1> = {};
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) unset[`metadata.${key}`] = 1;
        else set[`metadata.${key}`] = value;
      }
      const coll = db.collection<IEvaluationDataset>(COLLECTIONS.evaluationDatasets);
      // `$set metadata.x` fails on a document whose metadata is null (the
      // undefined->null trap); normalise that first. No-op for healthy docs.
      await coll.updateOne({ _id: oid, metadata: null } as Record<string, unknown>, { $set: { metadata: {} } });
      const filter: Record<string, unknown> = { _id: oid };
      if (opts?.unlessParityStatusIn && opts.unlessParityStatusIn.length > 0) {
        // $nin also matches a missing field: "absent or not in the list".
        filter['metadata.parity.status'] = { $nin: opts.unlessParityStatusIn };
      }
      const result = await coll.findOneAndUpdate(
        filter,
        { $set: set, ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}) },
        { returnDocument: 'after', projection: { items: 0 } },
      );
      if (!result) return null;
      return this.mapDatasetDoc(result);
    }
  };
}
