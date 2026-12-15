import { ObjectId } from 'mongodb';
import { isValidMongoId } from '../ids';

/**
 * Lenient document-id helpers shared by the Mongo mixins.
 *
 * Not the same as `objectIds.ts` (strict hex check, null on invalid input):
 * `toObjectIdOrThrow` constructs an ObjectId directly and throws on malformed
 * input, and `toIdString` maps a missing value to an empty string.
 */

/** The string form of a stored id; an empty string when there is none. */
export function toIdString(value: ObjectId | string | undefined): string {
  if (!value) return '';
  return typeof value === 'string' ? value : value.toString();
}

/** An ObjectId from its string form; throws when the string is not a valid id. */
export function toObjectIdOrThrow(id: string): ObjectId {
  return new ObjectId(id);
}

/**
 * The `_id` filter value for a record id taken from a caller (a route
 * parameter, a body field). A malformed id cannot name a record: on SQLite it
 * simply finds no row, so here it matches nothing too, instead of throwing a
 * BSONError that surfaces as a 500 where a 404 belongs.
 */
export function idMatch(id: unknown): ObjectId | { $in: ObjectId[] } {
  return isValidMongoId(id) ? new ObjectId(id) : { $in: [] };
}
