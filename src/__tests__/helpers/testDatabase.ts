/**
 * The database a service-level ("real stack") test runs on, chosen by TEST_DB_PROVIDER:
 *
 *   npx vitest run <file>                                   → SQLite (default, what CI runs)
 *   TEST_DB_PROVIDER=mongodb npx vitest run <file>          → MongoDB (mongodb-memory-server)
 *   TEST_DB_PROVIDER=postgres PARITY_POSTGRES_URL=postgres://u:p@host:port/postgres npx vitest run <file>
 *
 * So the same service scenario (agent runs, reconciler, rollups, tenant binding under load, ...) can be checked on
 * every provider, PostgreSQL included, without a second copy of the test. Each call gets a fresh, empty store (a temp
 * directory, an in-memory mongod, or a database of its own) that `close()` removes.
 */

import type { DatabaseProvider } from '@/lib/database';
import { makeProviderHandle, parityKindOf, type ProviderKind } from '../integration/db-parity.helper';

export type TestDatabaseKind = ProviderKind;

/** The provider TEST_DB_PROVIDER asks for (SQLite when unset or unknown). */
export function testDatabaseKind(): TestDatabaseKind {
  const value = (process.env.TEST_DB_PROVIDER ?? '').trim().toLowerCase();
  return value === 'mongodb' || value === 'postgres' ? value : 'sqlite';
}

export interface TestDatabase<T extends DatabaseProvider = DatabaseProvider> {
  db: T;
  kind: TestDatabaseKind;
  close(): Promise<void>;
}

type RawHandle = {
  prepare?: (sql: string) => { run: (...args: unknown[]) => unknown };
  collection?: (name: string) => { updateOne: (filter: unknown, update: unknown) => Promise<unknown> };
  query?: (sql: string, values?: unknown[]) => Promise<unknown>;
};

/**
 * Test-only back door: sets one field of one row of the current tenant directly in the store, for states no provider
 * method writes (a row aged past a grace period, ...). `table` is the SQLite table / MongoDB collection name.
 */
export async function setRowFieldForTests(
  db: DatabaseProvider,
  table: string,
  id: string,
  field: string,
  value: Date | string | number | boolean | null,
): Promise<void> {
  const kind = parityKindOf(db) ?? 'sqlite';
  const handle = (db as unknown as { getTenantDb(): RawHandle }).getTenantDb();
  if (kind === 'sqlite') {
    handle.prepare!(`UPDATE ${table} SET ${field} = ? WHERE id = ?`).run(value instanceof Date ? value.toISOString() : value, id);
    return;
  }
  if (kind === 'mongodb') {
    const { ObjectId } = await import('mongodb');
    await handle.collection!(table).updateOne({ _id: ObjectId.isValid(id) ? new ObjectId(id) : id }, { $set: { [field]: value } });
    return;
  }
  await handle.query!(`UPDATE "${table}" SET "${field}" = $1 WHERE id = $2`, [value, id]);
}

/** Opens a fresh, connected provider of the kind TEST_DB_PROVIDER names (see the file comment). */
export async function openTestDatabase<T extends DatabaseProvider = DatabaseProvider>(): Promise<TestDatabase<T>> {
  const kind = testDatabaseKind();
  const handle = await makeProviderHandle(kind);
  if (!handle) {
    throw new Error(
      `TEST_DB_PROVIDER=${kind} is not available: ${kind === 'postgres' ? 'set PARITY_POSTGRES_URL and make sure the PostgreSQL provider exists' : 'install mongodb-memory-server'}`,
    );
  }
  await handle.setup();
  return { db: handle.getDb() as T, kind, close: () => handle.teardown() };
}
