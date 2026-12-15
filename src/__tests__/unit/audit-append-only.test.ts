/**
 * The audit trail is append-only: no database provider method changes or deletes audit rows (the audit log, the
 * config and MCP change logs, and any module's audit table). They leave only through the retention engine's generic
 * batch primitives, under the `audit` class and its floor, and every such deletion is recorded
 * (`retention.audit.deleted`).
 *
 * A static scan of the provider sources (core and every module's `db/` folder): a new update or delete method on an
 * audit store, or an UPDATE / DELETE statement against one, fails here.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(__dirname, '../..');

function providerSources(): string[] {
  // The community edition has neither the Postgres provider nor the module folders: scan what the tree has.
  const dirs = ['lib/database/mongodb', 'lib/database/sqlite', 'lib/database/postgres'].map((dir) => path.join(SRC, dir)).filter((dir) => existsSync(dir));
  const modules = path.join(SRC, 'modules');
  for (const mod of existsSync(modules) ? readdirSync(modules) : []) {
    const db = path.join(modules, mod, 'db');
    if (existsSync(db)) dirs.push(db);
  }
  return dirs.flatMap((dir) => readdirSync(dir).filter((file) => file.endsWith('.ts')).map((file) => path.join(dir, file)));
}

/** A provider method whose name says it writes over or removes audit rows. */
const WRITE_METHOD = /\basync\s+(?:delete|update|remove|purge|clear|replace|patch|upsert)\w*Audit\w*\s*\(/g;
/** SQL that updates or deletes an audit table (the table names are constants: TABLES.auditLogs, PORTAL_AUDIT, …). */
const WRITE_SQL = /(?:DELETE\s+FROM|UPDATE)\s+\$\{\s*(?:(?:TABLES|COLLECTIONS)\.\w*[aA]udit\w*|[A-Z_]*AUDIT[A-Z_]*)\s*\}/g;
/** A MongoDB update or delete on an audit collection. */
const WRITE_MONGO = /\.collection(?:<[^>]*>)?\(\s*(?:COLLECTIONS\.\w*[aA]udit\w*|[A-Z_]*AUDIT[A-Z_]*)\s*\)\s*\.\s*(?:deleteMany|deleteOne|updateOne|updateMany|replaceOne|findOneAndUpdate|findOneAndDelete|findOneAndReplace|bulkWrite)\b/g;

function offences(text: string): string[] {
  return [WRITE_METHOD, WRITE_SQL, WRITE_MONGO].flatMap((re) => [...text.matchAll(re)].map((m) => m[0].replace(/\s+/g, ' ')));
}

describe('the audit trail is append-only', () => {
  it('the scan catches each kind of write (so it cannot pass by matching nothing)', () => {
    expect(offences('    async deletePortalAuditEntries(portalId: string) {')).toHaveLength(1);
    expect(offences('db.prepare(`DELETE FROM ${PORTAL_AUDIT} WHERE portalId = ?`)')).toHaveLength(1);
    expect(offences('`UPDATE ${TABLES.auditLogs} SET actorEmail = ?`')).toHaveLength(1);
    expect(offences('this.getTenantDb().collection(PORTAL_AUDIT).deleteMany({ portalId })')).toHaveLength(1);
    expect(offences('db.collection<IConfigAuditLog>(COLLECTIONS.configAuditLogs)\n        .updateOne({}, {})')).toHaveLength(1);
    expect(offences('async createAuditLog(entry) { await db.collection(COLLECTIONS.auditLogs).insertOne(entry) }')).toEqual([]);
  });

  it('no database provider updates or deletes audit rows', () => {
    const found = providerSources().flatMap((file) =>
      offences(readFileSync(file, 'utf8')).map((what) => `${path.relative(SRC, file)}: ${what}`));
    expect(found).toEqual([]);
  });
});
