/**
 * The tenant file as `getTenantDb()` hands it out: the better-sqlite3 handle, with every write checked against the
 * closed tenants (../tenantClosure) at the moment it runs. A statement that writes (SQLite says so: `readonly` is
 * false) is checked each time it runs, so one prepared while the tenant was open and run after it closed is refused
 * (`TenantClosedError`) like one prepared afterwards; so is an `exec` script, unless it only creates a missing table or
 * index (the tables mixins create on first use, read paths included). Code that bound the tenant before it closed (a
 * job, a long request) then adds nothing the purge would have to count; the tenant's purge still writes. Statements
 * that only read are the real ones. An open tenant's write costs one set lookup.
 */
import type Database from 'better-sqlite3';
import { isTenantWriteRefused, TenantClosedError } from '../tenantClosure';

const ENSURE_STATEMENT = /^CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)\s+IF\s+NOT\s+EXISTS\s/i;
/** How a statement that only reads starts (for one SQLite could not prepare, so cannot say). */
const QUERY_START = /^\s*(?:SELECT|PRAGMA|EXPLAIN)\b/i;
/** Statement methods that run it. */
const RUNS: ReadonlySet<PropertyKey> = new Set(['run', 'get', 'all', 'iterate']);

/** A script whose every statement creates a table or index if it is missing, none from a query: it adds no row. */
export function onlyEnsuresSchema(source: string): boolean {
  const statements = source.split(';').map((statement) => statement.trim()).filter(Boolean);
  return statements.length > 0
    && statements.every((statement) => ENSURE_STATEMENT.test(statement) && !/\bAS\s+SELECT\b/i.test(statement));
}

function refuseIfClosed(tenantDbName: string): void {
  if (isTenantWriteRefused(tenantDbName)) throw new TenantClosedError();
}

/** A statement that writes, checked each time it runs. Its chaining methods (`pluck`, `bind`, …) return the view. */
function gatedStatement(statement: Database.Statement, tenantDbName: string): Database.Statement {
  const view: Database.Statement = new Proxy(statement, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (RUNS.has(prop)) {
        return (...args: unknown[]) => {
          refuseIfClosed(tenantDbName);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        return result === target ? view : result;
      };
    },
  });
  return view;
}

const views = new WeakMap<Database.Database, Database.Database>();

/** The write-checked view of a tenant file handle (one per handle). Methods run on the real handle. */
export function tenantWriteGate(db: Database.Database, tenantDbName: string): Database.Database {
  let view = views.get(db);
  if (!view) {
    const gate: Database.Database = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (source: string) => {
            let statement: Database.Statement;
            try {
              statement = target.prepare(source);
            } catch (error) {
              // A table the purge dropped: a write to it is refused as closed, as it would be if it were there.
              if (!QUERY_START.test(source)) refuseIfClosed(tenantDbName);
              throw error;
            }
            return statement.readonly ? statement : gatedStatement(statement, tenantDbName);
          };
        }
        if (prop === 'exec') {
          return (source: string) => {
            if (!onlyEnsuresSchema(source)) refuseIfClosed(tenantDbName);
            target.exec(source);
            return gate;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    view = gate;
    views.set(db, view);
  }
  return view;
}
