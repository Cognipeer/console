/**
 * Versioned schema migrations for SQLite database files (main and each tenant).
 *
 * Every file carries a `schema_migrations` table. On open, the runner applies
 * the migrations whose version is not recorded yet, in ascending order. Each
 * migration runs in its own transaction and is recorded in the same
 * transaction, so a failing migration leaves the file as it was and is retried
 * on the next open.
 *
 * Rules for new migrations: append with the next version number, never edit or
 * renumber an applied one. Migration 1 of each file is the schema as it was
 * before versioning; it is idempotent, so a file created by older code (no
 * `schema_migrations` table) upgrades without data change.
 *
 * Once a file has recorded a version, that version never runs again. So the
 * baseline schema, legacy column upgrades and index functions are FROZEN: any
 * new table, column or index must be a new numbered migration. A guard test
 * (sqlite-migrations-frozen.test.ts) fails when a frozen piece changes.
 */
import type Database from 'better-sqlite3';

export interface SqliteMigration {
  /** Positive integer, unique within a migration list. */
  version: number;
  name: string;
  up: (db: Database.Database) => void;
}

export const SCHEMA_MIGRATIONS_TABLE = 'schema_migrations';

/** Applies pending migrations; returns the versions applied by this call. */
export function runMigrations(
  db: Database.Database,
  migrations: readonly SqliteMigration[],
): number[] {
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  for (let i = 0; i < sorted.length; i++) {
    const { version } = sorted[i];
    if (!Number.isInteger(version) || version < 1) {
      throw new Error(`Invalid migration version: ${version}`);
    }
    if (i > 0 && sorted[i - 1].version === version) {
      throw new Error(`Duplicate migration version: ${version}`);
    }
  }

  db.exec(
    `CREATE TABLE IF NOT EXISTS ${SCHEMA_MIGRATIONS_TABLE} (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      appliedAt TEXT NOT NULL
    )`,
  );

  const readApplied = (): Set<number> =>
    new Set(
      (db.prepare(`SELECT version FROM ${SCHEMA_MIGRATIONS_TABLE}`).all() as Array<{ version: number }>)
        .map((row) => row.version),
    );
  const record = db.prepare(
    `INSERT INTO ${SCHEMA_MIGRATIONS_TABLE} (version, name, appliedAt) VALUES (?, ?, ?)`,
  );

  const ran: number[] = [];
  for (const migration of sorted) {
    if (readApplied().has(migration.version)) continue;
    // IMMEDIATE takes the write lock up front, so a second process opening the
    // same file waits (busy_timeout) and then sees the version as recorded.
    const didRun = db.transaction((): boolean => {
      if (readApplied().has(migration.version)) return false;
      migration.up(db);
      record.run(migration.version, migration.name, new Date().toISOString());
      return true;
    }).immediate();
    if (didRun) ran.push(migration.version);
  }
  return ran;
}
