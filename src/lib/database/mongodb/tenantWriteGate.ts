/**
 * The tenant database as `getTenantDb()` hands it out: the driver's handle, with every write checked against the
 * closed tenants (../tenantClosure) at the moment it runs. A handle or a collection taken while the tenant was open
 * and written through after it closed is refused (`TenantClosedError`) like one taken afterwards, so code that bound
 * the tenant before it closed (a job, a long request) adds nothing the purge would have to count; the tenant's purge
 * still writes. Reads go through. An open tenant's write costs one set lookup.
 */
import type { Collection, Db, Document } from 'mongodb';
import { isTenantWriteRefused, TenantClosedError } from '../tenantClosure';

/** Collection methods that write (data, indexes, the collection itself). They return a promise: refused, it rejects. */
const COLLECTION_WRITES: ReadonlySet<PropertyKey> = new Set([
  'insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany',
  'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete', 'bulkWrite',
  'createIndex', 'createIndexes', 'dropIndex', 'dropIndexes', 'drop', 'rename',
  'createSearchIndex', 'createSearchIndexes', 'dropSearchIndex', 'updateSearchIndex',
]);

/** Collection methods that start a bulk write: the operation they return writes in `execute`. */
const COLLECTION_BULK_STARTS: ReadonlySet<PropertyKey> = new Set(['initializeOrderedBulkOp', 'initializeUnorderedBulkOp']);

/** Database methods that write; `command` too (a command may write, and no tenant code reads through one). */
const DB_WRITES: ReadonlySet<PropertyKey> = new Set([
  'createCollection', 'dropCollection', 'dropDatabase', 'renameCollection', 'createIndex', 'command',
]);

type AnyFunction = (...args: unknown[]) => unknown;

/**
 * A write method that checks the tenant when it is called. Refused, it rejects, as the driver fails a write: code
 * that ensures an index in the background and catches the failure (`void createIndex(…).catch(…)`) goes on reading.
 */
function checkedWrite(target: object, method: AnyFunction, tenantDbName: string): AnyFunction {
  return (...args) => (isTenantWriteRefused(tenantDbName)
    ? Promise.reject(new TenantClosedError())
    : method.apply(target, args));
}

/** An aggregation with a `$out` or `$merge` stage writes. */
function writesPipeline(pipeline: unknown): boolean {
  return Array.isArray(pipeline)
    && pipeline.some((stage) => stage && typeof stage === 'object' && ('$out' in stage || '$merge' in stage));
}

/** `aggregate` of the real object; one that writes is refused when it is started (it returns a cursor). */
function checkedAggregate(target: object, method: AnyFunction, tenantDbName: string): AnyFunction {
  return (pipeline, ...rest) => {
    if (writesPipeline(pipeline) && isTenantWriteRefused(tenantDbName)) throw new TenantClosedError();
    return method.apply(target, [pipeline, ...rest]);
  };
}

/** A bulk operation: refused when it starts, and checked again when it executes (it writes then). */
function checkedBulkStart(target: object, method: AnyFunction, tenantDbName: string): AnyFunction {
  return (...args) => {
    if (isTenantWriteRefused(tenantDbName)) throw new TenantClosedError();
    const bulk = method.apply(target, args) as object;
    return new Proxy(bulk, {
      get(real, prop) {
        const value = Reflect.get(real, prop, real);
        if (typeof value !== 'function') return value;
        return prop === 'execute' ? checkedWrite(real, value as AnyFunction, tenantDbName) : value.bind(real);
      },
    });
  };
}

/** Methods run on the real object (bound), so the driver's own code never runs on a view. */
function gatedCollection<T extends Document>(collection: Collection<T>, tenantDbName: string): Collection<T> {
  return new Proxy(collection, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (COLLECTION_WRITES.has(prop)) return checkedWrite(target, value as AnyFunction, tenantDbName);
      if (COLLECTION_BULK_STARTS.has(prop)) return checkedBulkStart(target, value as AnyFunction, tenantDbName);
      if (prop === 'aggregate') return checkedAggregate(target, value as AnyFunction, tenantDbName);
      return value.bind(target);
    },
  });
}

/** One view per handle and tenant (single-database mode: one handle, the main database, for every tenant). */
const views = new WeakMap<Db, Map<string, Db>>();

/** The write-checked view of a tenant database handle. */
export function tenantWriteGate(db: Db, tenantDbName: string): Db {
  let byTenant = views.get(db);
  if (!byTenant) {
    byTenant = new Map();
    views.set(db, byTenant);
  }
  let view = byTenant.get(tenantDbName);
  if (!view) {
    view = new Proxy(db, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        if (prop === 'collection') {
          return (...args: Parameters<Db['collection']>) => gatedCollection(target.collection(...args), tenantDbName);
        }
        if (DB_WRITES.has(prop)) return checkedWrite(target, value as AnyFunction, tenantDbName);
        if (prop === 'aggregate') return checkedAggregate(target, value as AnyFunction, tenantDbName);
        return value.bind(target);
      },
    });
    byTenant.set(tenantDbName, view);
  }
  return view;
}
