/**
 * MongoDB Provider – retention primitives mixin
 *
 * The few generic operations the retention engine (src/lib/retention) needs to
 * age out any registered log collection. Deletes and redactions go by `_id`
 * batches: find the ids first (index range on the time field), then act on
 * exactly those, so one call never holds a long multi-document write.
 *
 * Time fields are Dates in most collections and ISO strings in a few, and a
 * BSON comparison never matches across the two types, so every age condition
 * is written for both.
 */

import { ObjectId, type Filter, type Document } from 'mongodb';
import type { Constructor } from './types';
import { MongoDBProviderBase } from './base';
import type { RetentionFilter, RetentionRedactField, RetentionRow } from '../provider/types';
import { RETENTION_KEEP_DERIVATIONS } from '@/lib/shared/tracingSectionShells';
import { REDACTED_AT_COLUMN } from '../provider/retentionStamp';

function ageCondition(field: string, before: Date, after?: Date): Filter<Document> {
  const asDate: Record<string, unknown> = { $lt: before };
  const asString: Record<string, unknown> = { $lt: before.toISOString() };
  if (after) {
    asDate.$gte = after;
    asString.$gte = after.toISOString();
  }
  return { $or: [{ [field]: asDate }, { [field]: asString }] };
}

export function buildRetentionQuery(filter: RetentionFilter, extra: Filter<Document>[] = []): Filter<Document> {
  const clauses: Filter<Document>[] = [ageCondition(filter.timeField, filter.before, filter.after)];
  if (filter.projectField) {
    if (filter.projectIn) clauses.push({ [filter.projectField]: { $in: filter.projectIn } });
    if (filter.projectNotIn && filter.projectNotIn.length > 0) {
      clauses.push({ [filter.projectField]: { $nin: filter.projectNotIn } });
    }
  }
  for (const condition of filter.where ?? []) {
    if (condition.in) clauses.push({ [condition.field]: { $in: condition.in } });
    if (condition.notIn) clauses.push({ [condition.field]: { $nin: condition.notIn } });
    // A missing or null field never matches $gte.
    if (condition.atLeast !== undefined) clauses.push({ [condition.field]: { $gte: condition.atLeast } });
    // $in / $nin with null also match an absent field.
    if (condition.present === true) clauses.push({ [condition.field]: { $nin: [null, ''] } });
    if (condition.present === false) clauses.push({ [condition.field]: { $in: [null, ''] } });
  }
  clauses.push(...extra);
  return clauses.length === 1 ? clauses[0] : { $and: clauses };
}

/** `_id` is an ObjectId in most collections and a string in a few: an id given as text matches either. */
function byIds(ids: string[]): Filter<Document> {
  const values: Array<string | ObjectId> = [];
  for (const id of ids) {
    values.push(id);
    if (/^[0-9a-f]{24}$/i.test(id)) values.push(new ObjectId(id));
  }
  const filter: Document = { _id: { $in: values } };
  return filter;
}

/**
 * The rows after a keyset cursor in `_id` order. The cursor is an id as `retentionSelectRows` returned it: 24 hex
 * digits name an ObjectId (the rows after it are later ObjectIds); any other text a string id, after which come the
 * later strings and then every ObjectId (BSON orders strings before ObjectIds).
 */
function afterIdCondition(afterId: string): Filter<Document> {
  if (/^[0-9a-f]{24}$/i.test(afterId)) return { _id: { $gt: new ObjectId(afterId) } };
  // A Document first: Filter<Document> types `_id` as an ObjectId, and here it is a string id.
  const filter: Document = { $or: [{ _id: { $gt: afterId } }, { _id: { $type: 'objectId' } }] };
  return filter;
}

/** Rows that still hold content in at least one of the fields. */
function holdsContent(fields: RetentionRedactField[]): Filter<Document> {
  return { $or: fields.map(({ field }) => ({ [field]: { $nin: [null, ''] } })) };
}

export function RetentionMixin<TBase extends Constructor<MongoDBProviderBase>>(Base: TBase) {
  return class RetentionOps extends Base {
    async retentionCount(collection: string, filter: RetentionFilter): Promise<number> {
      return this.getTenantDb().collection(collection).countDocuments(buildRetentionQuery(filter));
    }

    async retentionCountRedactable(collection: string, filter: RetentionFilter, fields: RetentionRedactField[]): Promise<number> {
      if (fields.length === 0) return 0;
      return this.getTenantDb().collection(collection).countDocuments(buildRetentionQuery(filter, [holdsContent(fields)]));
    }

    async retentionDeleteBatch(collection: string, filter: RetentionFilter, limit: number): Promise<number> {
      const coll = this.getTenantDb().collection(collection);
      const ids = await coll
        .find(buildRetentionQuery(filter), { projection: { _id: 1 } })
        .limit(Math.max(1, limit))
        .toArray();
      if (ids.length === 0) return 0;
      const res = await coll.deleteMany({ _id: { $in: ids.map((d) => d._id) } });
      return res.deletedCount ?? 0;
    }

    async retentionRedactBatch(
      collection: string,
      filter: RetentionFilter,
      fields: RetentionRedactField[],
      limit: number,
    ): Promise<number> {
      if (fields.length === 0) return 0;
      const coll = this.getTenantDb().collection(collection);
      const kept = fields.filter((f): f is RetentionRedactField & Required<Pick<RetentionRedactField, 'keepAs'>> => Boolean(f.keepAs));
      if (kept.length > 0) {
        // Per document: the kept values come from that document's own content, stored in the same update that
        // clears it. A value already kept is not replaced.
        const projection: Record<string, 1> = { _id: 1 };
        for (const { field, keepAs } of kept) {
          projection[field] = 1;
          projection[keepAs.field] = 1;
        }
        // Each write checks the filter again: a row whose state changed since it was read (a callback now owed, a
        // run resumed) is left alone.
        const eligible = buildRetentionQuery(filter, [holdsContent(fields)]);
        const docs = await coll
          .find(eligible, { projection })
          .limit(Math.max(1, limit))
          .toArray();
        if (docs.length === 0) return 0;
        const redactedAt = new Date();
        const res = await coll.bulkWrite(docs.map((doc) => {
          const unset: Record<string, ''> = {};
          // The stamp (../provider/retentionStamp) goes with the content.
          const set: Record<string, unknown> = { [REDACTED_AT_COLUMN]: redactedAt };
          for (const { field, clearTo } of fields) {
            if (clearTo === 'empty') set[field] = '';
            else unset[field] = '';
          }
          for (const { field, keepAs } of kept) {
            if (doc[keepAs.field] != null) continue;
            const value = RETENTION_KEEP_DERIVATIONS[keepAs.derive](doc[field]);
            if (value !== undefined) set[keepAs.field] = value;
          }
          const update: Document = {};
          if (Object.keys(unset).length > 0) update.$unset = unset;
          if (Object.keys(set).length > 0) update.$set = set;
          return { updateOne: { filter: { $and: [{ _id: doc._id }, eligible] }, update } };
        }), { ordered: false });
        return res.modifiedCount ?? 0;
      }
      const eligible = buildRetentionQuery(filter, [holdsContent(fields)]);
      const ids = await coll
        .find(eligible, { projection: { _id: 1 } })
        .limit(Math.max(1, limit))
        .toArray();
      if (ids.length === 0) return 0;
      const unset: Record<string, ''> = {};
      // The stamp (../provider/retentionStamp) goes with the content.
      const set: Record<string, string | Date> = { [REDACTED_AT_COLUMN]: new Date() };
      for (const { field, clearTo } of fields) {
        if (clearTo === 'empty') set[field] = '';
        else unset[field] = '';
      }
      const update: Document = {};
      if (Object.keys(unset).length > 0) update.$unset = unset;
      if (Object.keys(set).length > 0) update.$set = set;
      // The filter again, as above: a row that stopped matching since it was read is left alone.
      const res = await coll.updateMany({ $and: [{ _id: { $in: ids.map((d) => d._id) } }, eligible] }, update);
      return res.modifiedCount ?? 0;
    }

    async retentionSelectValues(collection: string, filter: RetentionFilter, field: string, limit: number): Promise<string[]> {
      const rows = await this.getTenantDb()
        .collection(collection)
        .find(buildRetentionQuery(filter), { projection: { [field]: 1 } })
        .limit(Math.max(1, limit))
        .toArray();
      const values = new Set<string>();
      for (const row of rows) {
        const value = row[field];
        if (typeof value === 'string' && value.length > 0) values.add(value);
        // `_id`: the row id, as the string the domain methods take.
        else if (field === '_id' && value instanceof ObjectId) values.add(value.toHexString());
      }
      return [...values];
    }

    async retentionDeleteWhereIn(collection: string, field: string, values: string[]): Promise<number> {
      if (values.length === 0) return 0;
      const res = await this.getTenantDb().collection(collection).deleteMany({ [field]: { $in: values } });
      return res.deletedCount ?? 0;
    }

    async retentionSelectRows(
      collection: string,
      filter: RetentionFilter,
      fields: string[],
      limit: number,
      afterId?: string,
    ): Promise<RetentionRow[]> {
      const projection: Record<string, 1> = { _id: 1 };
      for (const field of fields) projection[field] = 1;
      const rows = await this.getTenantDb()
        .collection(collection)
        .find(buildRetentionQuery(filter, afterId === undefined ? [] : [afterIdCondition(afterId)]), { projection })
        .sort({ _id: 1 })
        .limit(Math.max(1, limit))
        .toArray();
      return rows.map((row) => ({
        id: String(row._id),
        values: Object.fromEntries(fields.map((field) => [field, row[field]])),
      }));
    }

    async retentionDeleteByIds(collection: string, ids: string[]): Promise<number> {
      if (ids.length === 0) return 0;
      const res = await this.getTenantDb().collection(collection).deleteMany(byIds(ids));
      return res.deletedCount ?? 0;
    }

    async retentionDeleteIfMatches(collection: string, filter: RetentionFilter, id: string): Promise<boolean> {
      // One document, matched by id and the filter in the same delete: a row changed since its selection no longer matches.
      const res = await this.getTenantDb().collection(collection).deleteOne(buildRetentionQuery(filter, [byIds([id])]));
      return (res.deletedCount ?? 0) === 1;
    }

    async retentionClearByIds(collection: string, ids: string[], fields: RetentionRedactField[]): Promise<number> {
      if (ids.length === 0 || fields.length === 0) return 0;
      const unset: Record<string, ''> = {};
      const set: Record<string, string> = {};
      for (const { field, clearTo } of fields) {
        if (clearTo === 'empty') set[field] = '';
        else unset[field] = '';
      }
      const update: Document = {};
      if (Object.keys(unset).length > 0) update.$unset = unset;
      if (Object.keys(set).length > 0) update.$set = set;
      const res = await this.getTenantDb().collection(collection).updateMany(byIds(ids), update);
      return res.modifiedCount ?? 0;
    }
  };
}
