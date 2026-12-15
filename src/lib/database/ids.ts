/**
 * Provider-neutral record ids. Callers outside the database layer use
 * `provider.isValidId(id)` or these helpers instead of MongoDB's `ObjectId`.
 */
import { ObjectId } from 'mongodb';

/** True when MongoDB can build an ObjectId from the value (24 hex chars, or 12 bytes). */
export function isValidMongoId(id: unknown): id is string {
  return typeof id === 'string' && ObjectId.isValid(id);
}

/** SQLite ids are opaque text (uuid); any non-empty string can name a row. */
export function isValidSqliteId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0;
}

/** Valid ids of `values` as MongoDB ObjectIds, for raw `_id: { $in }` queries; invalid values are dropped. */
export function toMongoObjectIds(values: readonly string[]): ObjectId[] {
  return values.filter(isValidMongoId).map((value) => new ObjectId(value));
}
