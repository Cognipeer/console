/**
 * SQLite Provider – retention primitives mixin
 *
 * Mirror of the MongoDB mixin. Table and column names are interpolated into
 * SQL, so each one must be a plain identifier and must exist on the table:
 * anything else is a no-op (0 rows), never an error, because the registry
 * also names enterprise tables a community database does not have.
 * Each batch takes the oldest matching rows (`batchRowsSql`: ORDER BY the time
 * field, which the retention time index serves, ./retentionIndexes) and
 * changes them by `rowid`, which every ordinary table has.
 */

import type Database from 'better-sqlite3';
import type { Constructor, SqliteRow } from './types';
import { SQLiteProviderBase } from './base';
import type { RetentionBatchCursor, RetentionFilter, RetentionKeepDerivation, RetentionRedactField, RetentionRow } from '../provider/types';
import { latestBatchTime } from '../provider/retentionCursor';
import { RETENTION_KEEP_DERIVATIONS } from '@/lib/shared/tracingSectionShells';
import { REDACTED_AT_COLUMN } from '../provider/retentionStamp';

const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Columns per table per handle; null = the table does not exist. Weak: handles come and go. */
const columnCache = new WeakMap<Database.Database, Map<string, Set<string> | null>>();

/** The columns a filter reads: its time field, its project field and the fields of its conditions. */
function filterColumns(filter: RetentionFilter): string[] {
  return [filter.timeField, ...(filter.projectField ? [filter.projectField] : []), ...(filter.where ?? []).map((w) => w.field)];
}

/**
 * The table's columns. `needs`: columns the caller reads; when the cached set lacks one of them the table is read
 * again, because a column may have been added since (an enterprise table migrated on its first use).
 */
function tableColumns(db: Database.Database, table: string, needs: readonly string[] = []): Set<string> | null {
  if (!IDENTIFIER_RE.test(table)) return null;
  let perHandle = columnCache.get(db);
  if (!perHandle) {
    perHandle = new Map();
    columnCache.set(db, perHandle);
  }
  const cached = perHandle.get(table);
  if (cached && needs.every((name) => cached.has(name))) return cached;
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  const columns = rows.length > 0 ? new Set(rows.map((r) => r.name)) : null;
  // A missing table may be created later (lazily created enterprise tables): only remember the ones that exist.
  if (columns) perHandle.set(table, columns);
  return columns;
}

function sqlValue(value: string | number | boolean): string | number {
  return typeof value === 'boolean' ? (value ? 1 : 0) : value;
}

interface BuiltWhere {
  sql: string;
  params: Record<string, unknown>;
}

/** The WHERE clause of a filter, or null when the table lacks a column it needs (nothing can match). */
export function buildRetentionWhere(filter: RetentionFilter, columns: Set<string>): BuiltWhere | null {
  const needed = [filter.timeField, ...(filter.projectField ? [filter.projectField] : []), ...(filter.where ?? []).map((w) => w.field)];
  if (needed.some((name) => !IDENTIFIER_RE.test(name) || !columns.has(name))) return null;

  const clauses: string[] = [`"${filter.timeField}" < @before`];
  const params: Record<string, unknown> = { before: filter.before.toISOString() };
  if (filter.after) {
    clauses.push(`"${filter.timeField}" >= @after`);
    params.after = filter.after.toISOString();
  }
  let n = 0;
  const list = (values: Array<string | number | boolean>): string => values
    .map((value) => {
      const key = `v${n++}`;
      params[key] = sqlValue(value);
      return `@${key}`;
    })
    .join(', ');
  if (filter.projectField) {
    if (filter.projectIn) {
      clauses.push(filter.projectIn.length > 0 ? `"${filter.projectField}" IN (${list(filter.projectIn)})` : '0');
    }
    if (filter.projectNotIn && filter.projectNotIn.length > 0) {
      // NULL NOT IN (...) is NULL in SQL; a row without a project is not one of the excluded projects.
      clauses.push(`("${filter.projectField}" IS NULL OR "${filter.projectField}" NOT IN (${list(filter.projectNotIn)}))`);
    }
  }
  for (const condition of filter.where ?? []) {
    if (condition.in) {
      clauses.push(condition.in.length > 0 ? `"${condition.field}" IN (${list(condition.in)})` : '0');
    }
    if (condition.notIn && condition.notIn.length > 0) {
      clauses.push(`("${condition.field}" IS NULL OR "${condition.field}" NOT IN (${list(condition.notIn)}))`);
    }
    if (condition.atLeast !== undefined) {
      // NULL >= n is NULL: a row without the field never matches.
      clauses.push(`"${condition.field}" >= ${list([condition.atLeast])}`);
    }
    if (condition.present === true) clauses.push(`("${condition.field}" IS NOT NULL AND "${condition.field}" != '')`);
    if (condition.present === false) clauses.push(`("${condition.field}" IS NULL OR "${condition.field}" = '')`);
  }
  return { sql: clauses.join(' AND '), params };
}

/** `@i0, @i1, …` for a list of ids, with their parameters. */
function idList(ids: string[]): { sql: string; params: Record<string, string> } {
  const params: Record<string, string> = {};
  const sql = ids.map((id, i) => {
    params[`i${i}`] = id;
    return `@i${i}`;
  }).join(', ');
  return { sql, params };
}

/** A field whose kept value (`keepAs`) has no column is left alone: clearing it would lose what must stay. */
function usableFields(fields: RetentionRedactField[], columns: Set<string>): RetentionRedactField[] {
  return fields.filter(({ field, keepAs }) => IDENTIFIER_RE.test(field) && columns.has(field)
    && (!keepAs || (IDENTIFIER_RE.test(keepAs.field) && columns.has(keepAs.field))));
}

function holdsContentSql(fields: RetentionRedactField[]): string {
  return `(${fields.map(({ field }) => `("${field}" IS NOT NULL AND "${field}" != '')`).join(' OR ')})`;
}

/**
 * The `@limit` oldest rows matching `where` (a built filter, whose time field is a checked column): what every batch
 * deletes, clears or reads. Oldest first along the time field's index, so a batch reads only the rows it takes, and
 * the next one carries on from there.
 */
export function batchRowsSql(collection: string, filter: RetentionFilter, where: string, columns = 'rowid'): string {
  return `SELECT ${columns} FROM ${collection} WHERE ${where} ORDER BY "${filter.timeField}" LIMIT @limit`;
}

/** The kept value of a stored (JSON text) field, as the column stores it: JSON text, plain text or NULL. */
function keptColumnValue(derive: RetentionKeepDerivation, raw: unknown): string | null {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { value = raw; }
  }
  const kept = RETENTION_KEEP_DERIVATIONS[derive](value);
  if (kept === undefined || kept === null) return null;
  return typeof kept === 'string' ? kept : JSON.stringify(kept);
}

export function RetentionMixin<TBase extends Constructor<SQLiteProviderBase>>(Base: TBase) {
  return class RetentionOps extends Base {
    async retentionCount(collection: string, filter: RetentionFilter): Promise<number> {
      const db = this.getTenantDb();
      const columns = tableColumns(db, collection, filterColumns(filter));
      const where = columns && buildRetentionWhere(filter, columns);
      if (!where) return 0;
      const row = db.prepare(`SELECT COUNT(*) AS n FROM ${collection} WHERE ${where.sql}`).get(where.params) as SqliteRow;
      return Number(row.n ?? 0);
    }

    async retentionCountRedactable(collection: string, filter: RetentionFilter, fields: RetentionRedactField[]): Promise<number> {
      const db = this.getTenantDb();
      const columns = tableColumns(db, collection, filterColumns(filter));
      const where = columns && buildRetentionWhere(filter, columns);
      const usable = columns ? usableFields(fields, columns) : [];
      if (!where || usable.length === 0) return 0;
      const row = db
        .prepare(`SELECT COUNT(*) AS n FROM ${collection} WHERE ${where.sql} AND ${holdsContentSql(usable)}`)
        .get(where.params) as SqliteRow;
      return Number(row.n ?? 0);
    }

    async retentionDeleteBatch(collection: string, filter: RetentionFilter, limit: number): Promise<number> {
      const db = this.getTenantDb();
      const columns = tableColumns(db, collection, filterColumns(filter));
      const where = columns && buildRetentionWhere(filter, columns);
      if (!where) return 0;
      return db
        .prepare(`DELETE FROM ${collection} WHERE rowid IN (${batchRowsSql(collection, filter, where.sql)})`)
        .run({ ...where.params, limit: Math.max(1, Math.floor(limit)) }).changes;
    }

    async retentionRedactBatch(
      collection: string,
      filter: RetentionFilter,
      fields: RetentionRedactField[],
      limit: number,
      cursor?: RetentionBatchCursor,
    ): Promise<number> {
      const db = this.getTenantDb();
      const columns = tableColumns(db, collection, filterColumns(filter));
      const where = columns && buildRetentionWhere(filter, columns);
      const usable = columns ? usableFields(fields, columns) : [];
      if (!where || usable.length === 0) return 0;
      // The stamp (../provider/retentionStamp) goes with the content, on the tables that have its column.
      const stamp = columns?.has(REDACTED_AT_COLUMN) ? `, "${REDACTED_AT_COLUMN}" = @redactedAt` : '';
      const stampParams = stamp ? { redactedAt: new Date().toISOString() } : {};
      const assignments = usable.map(({ field, clearTo }) => `"${field}" = ${clearTo === 'empty' ? "''" : 'NULL'}`).join(', ') + stamp;
      // Idempotent: only rows that still hold content are taken, so a re-run changes nothing it already cleared.
      const kept = usable.filter((f): f is RetentionRedactField & Required<Pick<RetentionRedactField, 'keepAs'>> => Boolean(f.keepAs));
      if (kept.length > 0) {
        // Row by row in one transaction: each row's kept values are derived from its own content, then the
        // content is cleared in the same UPDATE. A value kept earlier (written with the row) is not replaced.
        const sources = [...new Set(kept.map(({ field }) => `"${field}"`))].join(', ');
        const keeps = kept.map(({ keepAs }) => `"${keepAs.field}" = COALESCE("${keepAs.field}", @keep_${keepAs.field})`).join(', ');
        const update = db.prepare(`UPDATE ${collection} SET ${keeps}, ${assignments} WHERE rowid = @rowid`);
        const changed = db.transaction(() => {
          const rows = db
            .prepare(batchRowsSql(collection, filter, `${where.sql} AND ${holdsContentSql(usable)}`, `rowid, "${filter.timeField}" AS t, ${sources}`))
            .all({ ...where.params, limit: Math.max(1, Math.floor(limit)) }) as SqliteRow[];
          for (const row of rows) {
            const params: Record<string, unknown> = { rowid: row.rowid, ...stampParams };
            for (const { field, keepAs } of kept) params[`keep_${keepAs.field}`] = keptColumnValue(keepAs.derive, row[field]);
            update.run(params);
          }
          return rows;
        })();
        if (cursor) cursor.after = latestBatchTime(changed.map((row) => row.t)) ?? cursor.after;
        return changed.length;
      }
      const rows = db
        .prepare(
          `UPDATE ${collection} SET ${assignments}
            WHERE rowid IN (${batchRowsSql(collection, filter, `${where.sql} AND ${holdsContentSql(usable)}`)})
            RETURNING "${filter.timeField}" AS t`,
        )
        .all({ ...where.params, limit: Math.max(1, Math.floor(limit)), ...stampParams }) as SqliteRow[];
      if (cursor) cursor.after = latestBatchTime(rows.map((row) => row.t)) ?? cursor.after;
      return rows.length;
    }

    async retentionSelectValues(collection: string, filter: RetentionFilter, selected: string, limit: number): Promise<string[]> {
      // `_id` names the row id, the `id` column here.
      const field = selected === '_id' ? 'id' : selected;
      const db = this.getTenantDb();
      const columns = tableColumns(db, collection, filterColumns(filter));
      const where = columns && buildRetentionWhere(filter, columns);
      if (!where || !IDENTIFIER_RE.test(field) || !columns.has(field)) return [];
      const rows = db
        .prepare(batchRowsSql(collection, filter, where.sql, `"${field}" AS v`))
        .all({ ...where.params, limit: Math.max(1, Math.floor(limit)) }) as SqliteRow[];
      const values = new Set<string>();
      for (const row of rows) {
        if (typeof row.v === 'string' && row.v.length > 0) values.add(row.v);
      }
      return [...values];
    }

    async retentionDeleteWhereIn(collection: string, field: string, values: string[]): Promise<number> {
      if (values.length === 0) return 0;
      const db = this.getTenantDb();
      const columns = tableColumns(db, collection);
      if (!columns || !IDENTIFIER_RE.test(field) || !columns.has(field)) return 0;
      const params: Record<string, string> = {};
      const placeholders = values.map((value, i) => {
        params[`v${i}`] = value;
        return `@v${i}`;
      });
      return db.prepare(`DELETE FROM ${collection} WHERE "${field}" IN (${placeholders.join(', ')})`).run(params).changes;
    }

    async retentionSelectRows(
      collection: string,
      filter: RetentionFilter,
      fields: string[],
      limit: number,
      afterId?: string,
    ): Promise<RetentionRow[]> {
      const db = this.getTenantDb();
      const columns = tableColumns(db, collection, filterColumns(filter));
      const where = columns && buildRetentionWhere(filter, columns);
      if (!where || !columns.has('id')) return [];
      const usable = fields.filter((field) => IDENTIFIER_RE.test(field) && columns.has(field) && field !== 'id');
      const select = ['"id" AS "id"', ...usable.map((field) => `"${field}" AS "${field}"`)].join(', ');
      const after = afterId === undefined ? '' : ' AND "id" > @retentionAfterId';
      const rows = db
        .prepare(`SELECT ${select} FROM ${collection} WHERE ${where.sql}${after} ORDER BY "id" LIMIT @limit`)
        .all({
          ...where.params,
          ...(afterId === undefined ? {} : { retentionAfterId: afterId }),
          limit: Math.max(1, Math.floor(limit)),
        }) as SqliteRow[];
      return rows.map((row) => ({
        id: String(row.id),
        values: Object.fromEntries(usable.map((field) => [field, row[field]])),
      }));
    }

    async retentionDeleteByIds(collection: string, ids: string[]): Promise<number> {
      if (ids.length === 0) return 0;
      const db = this.getTenantDb();
      const columns = tableColumns(db, collection);
      if (!columns || !columns.has('id')) return 0;
      const list = idList(ids);
      return db.prepare(`DELETE FROM ${collection} WHERE "id" IN (${list.sql})`).run(list.params).changes;
    }

    async retentionDeleteIfMatches(collection: string, filter: RetentionFilter, id: string): Promise<boolean> {
      const db = this.getTenantDb();
      const columns = tableColumns(db, collection, filterColumns(filter));
      const where = columns && buildRetentionWhere(filter, columns);
      if (!where || !columns.has('id')) return false;
      return db
        .prepare(`DELETE FROM ${collection} WHERE "id" = @retentionRowId AND ${where.sql}`)
        .run({ ...where.params, retentionRowId: id }).changes === 1;
    }

    async retentionClearByIds(collection: string, ids: string[], fields: RetentionRedactField[]): Promise<number> {
      if (ids.length === 0) return 0;
      const db = this.getTenantDb();
      const columns = tableColumns(db, collection);
      const usable = columns ? usableFields(fields, columns) : [];
      if (!columns || !columns.has('id') || usable.length === 0) return 0;
      const assignments = usable.map(({ field, clearTo }) => `"${field}" = ${clearTo === 'empty' ? "''" : 'NULL'}`).join(', ');
      const list = idList(ids);
      return db.prepare(`UPDATE ${collection} SET ${assignments} WHERE "id" IN (${list.sql})`).run(list.params).changes;
    }
  };
}
