/**
 * DB parity helper: run the SAME test suite against both SQLite and MongoDB.
 *
 * Why: SQLite and MongoDB provider mixins are independently implemented.
 * A test that passes on SQLite but never hits MongoDB hides drift that only
 * surfaces in production. This helper lets a test file declare the contract
 * once and run it twice.
 *
 * Usage in a test file:
 *
 *   import { describeForEachProvider } from './db-parity.helper';
 *
 *   describeForEachProvider('User CRUD', (getDb) => {
 *     it('creates and finds a user', async () => {
 *       const db = getDb();
 *       const user = await db.createUser({ email: '...', tenantId: '...' });
 *       expect(await db.findUserById(user._id!)).toMatchObject({ email: '...' });
 *     });
 *   });
 *
 * Skipping MongoDB locally:
 *   PARITY_SKIP_MONGODB=1 npm test
 *
 * PostgreSQL (opt-in): point PARITY_POSTGRES_URL at a server the tests may create databases on, e.g.
 *   docker run -d --name pgqa -m 1g -e POSTGRES_PASSWORD=pgqa -e POSTGRES_USER=pgqa -p 127.0.0.1:55432:5432 postgres:16
 *   PARITY_POSTGRES_URL=postgres://pgqa:pgqa@127.0.0.1:55432/postgres npx vitest run src/__tests__/integration
 * Each describe block gets a database of its own (created on setup, dropped on teardown), so files can run in parallel.
 * PARITY_PROVIDERS=postgres (a comma list of sqlite, mongodb, postgres) runs only the providers named.
 *
 * MongoDB requires `mongodb-memory-server`. Install it as a dev dep:
 *   npm install -D mongodb-memory-server
 * The helper warns and falls back to SQLite-only if the package is missing.
 */

import { describe, it, beforeAll, afterAll, aroundEach } from 'vitest';
import type { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { DatabaseProvider } from '@/lib/database';
import { SQLiteProvider } from '@/lib/database/sqlite.provider';
import { MongoDBProvider } from '@/lib/database/mongodb.provider';

/** Synchronously check whether mongodb-memory-server is installed. */
const MONGO_AVAILABLE: boolean = (() => {
  try {
    createRequire(import.meta.url).resolve('mongodb-memory-server');
    return true;
  } catch {
    return false;
  }
})();

export type ProviderKind = 'sqlite' | 'mongodb' | 'postgres';

/** The kind of every provider a handle created, so a test can branch on its fixtures (raw seeding, index names). */
const providerKinds = new WeakMap<object, ProviderKind>();

/** Which backend `db` is (`undefined` for a provider no parity handle created). */
export function parityKindOf(db: DatabaseProvider): ProviderKind | undefined {
  return providerKinds.get(db as unknown as object);
}

const postgresDatabases = new WeakMap<object, string>();

/** The PostgreSQL database a parity handle opened `db` on (for admin-side checks: catalog, roles, raw SQL). */
export function parityPostgresDatabaseOf(db: DatabaseProvider): string | undefined {
  return postgresDatabases.get(db as unknown as object);
}

/** The PostgreSQL server the parity suite may use (it creates and drops databases there); empty: postgres is skipped. */
export const PARITY_POSTGRES_URL = process.env.PARITY_POSTGRES_URL ?? '';

/** The providers' private per-request tenant bindings (same fields on SQLite and MongoDB). */
type TenantBindings = {
  tenantContext?: AsyncLocalStorage<unknown>;
  tenantNameContext?: AsyncLocalStorage<unknown>;
};

export type ProviderHandle = {
  kind: ProviderKind;
  getDb: () => DatabaseProvider;
  setup: () => Promise<void>;
  teardown: () => Promise<void>;
};

function makeSqliteHandle(): ProviderHandle {
  let db: SQLiteProvider | null = null;
  let tmpDir = '';
  return {
    kind: 'sqlite',
    getDb: () => {
      if (!db) throw new Error('SQLite provider not initialized — call setup() first');
      return db;
    },
    setup: async () => {
      tmpDir = mkdtempSync(path.join(tmpdir(), 'cognipeer-parity-sqlite-'));
      db = new SQLiteProvider(tmpDir, 'parity_main');
      await db.connect();
      providerKinds.set(db, 'sqlite');
    },
    teardown: async () => {
      await db?.disconnect();
      if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
      db = null;
    },
  };
}

type MongoMemoryServerLike = {
  getUri(): string;
  stop(): Promise<void>;
};

type MongoMemoryServerCreateOpts = { instance?: { launchTimeout?: number } };

/**
 * mongod is given a minute to come up. The library default is 10 seconds, which a busy CI runner (several test
 * jobs sharing one machine) exceeds often enough to fail an otherwise green suite.
 */
export const MONGO_MEMORY_SERVER_OPTS: MongoMemoryServerCreateOpts = { instance: { launchTimeout: 60_000 } };

async function makeMongoHandle(): Promise<ProviderHandle | null> {
  // Lazy-import via dynamic string so projects without mongodb-memory-server
  // installed do not need its types either (it's a peer/optional dep).
  let MongoMemoryServerCtor: { create(opts?: MongoMemoryServerCreateOpts): Promise<MongoMemoryServerLike> };
  try {
    const moduleName = 'mongodb-memory-server';
    // The string indirection prevents TS from trying to resolve the type.
    const mod = (await import(/* @vite-ignore */ moduleName)) as {
      MongoMemoryServer: { create(opts?: MongoMemoryServerCreateOpts): Promise<MongoMemoryServerLike> };
    };
    MongoMemoryServerCtor = mod.MongoMemoryServer;
  } catch {
    // eslint-disable-next-line no-console
    console.warn(
      '[db-parity] mongodb-memory-server not installed — skipping MongoDB parity. ' +
        'Install with: npm install -D mongodb-memory-server',
    );
    return null;
  }

  let server: MongoMemoryServerLike | null = null;
  let db: MongoDBProvider | null = null;
  return {
    kind: 'mongodb',
    getDb: () => {
      if (!db) throw new Error('MongoDB provider not initialized — call setup() first');
      return db;
    },
    setup: async () => {
      server = await MongoMemoryServerCtor.create(MONGO_MEMORY_SERVER_OPTS);
      db = new MongoDBProvider(server.getUri(), 'parity_main', {
        minPoolSize: 1,
        maxPoolSize: 5,
        // Generous: on a busy runner the in-memory mongod answers slowly, and a 10 s socket timeout
        // turned into MongoNetworkTimeoutError failures unrelated to the code under test.
        connectTimeoutMS: 30_000,
        socketTimeoutMS: 60_000,
        serverSelectionTimeoutMS: 5000,
      });
      await db.connect();
      providerKinds.set(db, 'mongodb');
    },
    teardown: async () => {
      await db?.disconnect();
      await server?.stop();
      db = null;
      server = null;
    },
  };
}


type PgAdminClient = {
  connect(): Promise<void>;
  query(sql: string): Promise<unknown>;
  end(): Promise<void>;
};

/** `postgres://u:p@h:port/anything` with the database part replaced. */
export function postgresUrlFor(base: string, database: string): string {
  const url = new URL(base);
  url.pathname = `/${database}`;
  return url.toString();
}

/** Runs one statement as the server's admin, on its `postgres` database (CREATE / DROP DATABASE) or on `database`. */
export async function postgresAdmin(sql: string, database = 'postgres'): Promise<void> {
  const { Client } = (await import('pg')) as unknown as { Client: new (opts: { connectionString: string }) => PgAdminClient };
  const client = new Client({ connectionString: postgresUrlFor(PARITY_POSTGRES_URL, database) });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/**
 * Creates an empty database the way the PostgreSQL provider expects it: code-point order and Unicode case mapping
 * (`LOCALE_PROVIDER builtin`, PostgreSQL 17+). On an older server it falls back to a plain UTF-8 database and warns:
 * ordering and case-insensitive search then follow the server's libc locale.
 */
export async function postgresCreateDatabase(database: string): Promise<void> {
  try {
    await postgresAdmin(`CREATE DATABASE "${database}" TEMPLATE template0 ENCODING UTF8 LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8'`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/builtin|LOCALE_PROVIDER|locale provider/i.test(message)) throw error;
    console.warn(`[db-parity] builtin locale unavailable (PostgreSQL < 17?): ${message} - creating a plain UTF-8 database`);
    await postgresAdmin(`CREATE DATABASE "${database}" TEMPLATE template0 ENCODING UTF8`);
  }
}

/**
 * Creates (or resets the password of) a LOGIN role as production runs the app: no superuser, no BYPASSRLS, owns
 * nothing. The provider's migrations (run as the owner) grant it what it needs.
 *
 * The admin is then made a member of it (the role gains nothing): on a managed server whose admin is not a superuser
 * (Azure), only a member may end the role's sessions, which suites do (a hung case's cleanup, a terminated-backend
 * case, DROP DATABASE … WITH (FORCE) at teardown) and DROP OWNED BY needs. Best effort: a superuser needs none of it.
 */
export async function postgresEnsureAppRole(role: string, password: string): Promise<void> {
  const quoted = `"${role.replace(/"/g, '""')}"`;
  const secret = password.replace(/'/g, "''");
  await postgresAdmin(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role.replace(/'/g, "''")}') THEN
      CREATE ROLE ${quoted} LOGIN PASSWORD '${secret}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
    ELSE
      ALTER ROLE ${quoted} LOGIN PASSWORD '${secret}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
    END IF;
  END $$`);
  await postgresAdmin(`GRANT ${quoted} TO CURRENT_USER`).catch(() => undefined);
}

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * Drops a suite's database and, when given, the app role it created for it. Never throws; each step runs whatever
 * happened before it. A role something still refers to (its database could not be dropped, or a grant elsewhere) is
 * cleared with DROP OWNED (its objects and the privileges granted to it) in that database and in `postgres`, then
 * dropped. On a managed server the admin is not a superuser: it needs to be a member of the role (postgresEnsureAppRole
 * makes it one; done again here) to end the role's sessions and for DROP OWNED. Pass no role for a shared one (a
 * pooler's app role, listed in the pooler's auth file). PARITY_POSTGRES_KEEP keeps both, for a look afterwards.
 */
export async function postgresDropTestDatabase(database: string, role?: string): Promise<void> {
  if (process.env.PARITY_POSTGRES_KEEP) return;
  const warn = (what: string, error: unknown) => {
    console.warn(`[db-parity] could not drop ${what}:`, error instanceof Error ? error.message : error);
  };
  if (role) await postgresAdmin(`GRANT ${quoteIdent(role)} TO CURRENT_USER`).catch(() => undefined);
  let databaseDropped = true;
  await postgresAdmin(`DROP DATABASE IF EXISTS ${quoteIdent(database)} WITH (FORCE)`).catch((error: unknown) => {
    databaseDropped = false;
    warn(`database ${database}`, error);
  });
  if (!role) return;
  const dropRole = () => postgresAdmin(`DROP ROLE IF EXISTS ${quoteIdent(role)}`);
  if (await dropRole().then(() => true, () => false)) return;
  for (const where of databaseDropped ? ['postgres'] : [database, 'postgres']) {
    await postgresAdmin(`DROP OWNED BY ${quoteIdent(role)}`, where).catch(() => undefined);
  }
  await dropRole().catch((error: unknown) => { warn(`role ${role}`, error); });
}

/** How long a suite's teardown waits for what it opened to close before it drops the database anyway. */
const TEARDOWN_CLOSE_MS = 5000;

/**
 * A PostgreSQL suite's afterAll (vitest runs it when tests or beforeAll failed too): closes what the suite opened
 * (together, errors ignored, at most TEARDOWN_CLOSE_MS: a pool waiting for a client a hung case holds would otherwise
 * keep the drops from running), then postgresDropTestDatabase. Never throws.
 */
export async function postgresTeardown(
  database: string | undefined, role: string | undefined, ...close: Array<() => Promise<unknown> | undefined>
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(close.map(async (fn) => fn())),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, TEARDOWN_CLOSE_MS); }),
  ]);
  clearTimeout(timer);
  if (database) await postgresDropTestDatabase(database, role);
}

/** A connected client that runs parameterised statements (a pg.Client). */
type PgTenantClient = { query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }> };
const tenantQueues = new WeakMap<object, Promise<unknown>>();

/**
 * Runs one statement of a check on `client` as tenant `tenant` sees its rows: in a transaction of its own with
 * `app.tenant` set, so the row-level policies decide what it reads and writes, as they do for the app (the tables
 * FORCE them, on their owner too). A check's result then does not depend on whether the admin role it connects as
 * bypasses row-level security (a superuser or a BYPASSRLS role does; a managed server's admin may not). Calls on
 * one client run one after the other: two transactions cannot share a connection.
 */
export function postgresAsTenant<R>(client: PgTenantClient, tenant: string, sql: string, params: unknown[] = []): Promise<R[]> {
  const run = async (): Promise<R[]> => {
    await client.query('BEGIN');
    try {
      await client.query("SELECT set_config('app.tenant', $1, true)", [tenant]);
      const { rows } = await client.query(sql, params);
      await client.query('COMMIT');
      return rows as R[];
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  };
  const result = (tenantQueues.get(client) ?? Promise.resolve()).then(run);
  tenantQueues.set(client, result.catch(() => undefined));
  return result;
}

/** Where the provider connects: `url` as the app role, `migrationUrl` as the schema owner (the role the grants go to). */
export type PostgresOpenOptions = { url: string; migrationUrl?: string; appRole?: string };

type PostgresTestProvider = DatabaseProvider & { disconnect(): Promise<void> };
type PostgresOpener = (options: PostgresOpenOptions) => Promise<PostgresTestProvider>;

const postgresAppRoles = new WeakMap<object, string>();

/** The application role a parity handle opened `db` with (for the row-level security checks). */
export function parityPostgresAppRoleOf(db: DatabaseProvider): string | undefined {
  return postgresAppRoles.get(db as unknown as object);
}

/**
 * How this checkout opens a PostgreSQL provider, or null when it has none:
 *  1. the enterprise seam (`getDatabaseProviderFactory('postgres')`, what DB_PROVIDER=postgres uses), else
 *  2. the class (`src/lib/database/postgres.provider.ts`, `PostgresProvider`).
 * Both are loaded by a computed path, so this helper also compiles and runs in a checkout (or edition) without them.
 */
async function loadPostgresOpener(): Promise<PostgresOpener | null> {
  try {
    const mixinsPath = '@/enterprise/db-mixins';
    await import(/* @vite-ignore */ mixinsPath);
    const seamPath = '@/enterprise/database-providers';
    const seam = (await import(/* @vite-ignore */ seamPath)) as {
      getDatabaseProviderFactory?: (kind: string) => ((cfg: unknown) => Promise<PostgresTestProvider>) | null | undefined;
    };
    const factory = seam.getDatabaseProviderFactory?.('postgres');
    if (factory) {
      const { getConfig } = await import('@/lib/core/config');
      return async ({ url, migrationUrl, appRole }) => {
        const cfg = getConfig() as unknown as { database: Record<string, unknown> & { postgres?: Record<string, unknown> } };
        const roles = { ...(migrationUrl ? { migrationUrl } : {}), ...(appRole ? { appRole } : {}) };
        return factory({
          ...cfg,
          database: { ...cfg.database, mainDbName: 'parity_main', postgres: { ...cfg.database.postgres, url, ...roles, poolMax: 5, poolMin: 0 } },
        });
      };
    }
  } catch {
    // no seam in this checkout: try the class
  }
  try {
    const classPath = '@/lib/database/postgres.provider';
    const mod = (await import(/* @vite-ignore */ classPath)) as {
      PostgresProvider?: new (url: string, mainDbName: string, options?: Record<string, unknown>) => PostgresTestProvider & { connect(): Promise<void> };
    };
    if (!mod.PostgresProvider) return null;
    const Ctor = mod.PostgresProvider;
    return async ({ url }) => {
      const db = new Ctor(url, 'parity_main', { max: 5 });
      await db.connect();
      return db;
    };
  } catch (error) {
    console.warn('[db-parity] PostgreSQL provider not loadable - skipping postgres parity:', error instanceof Error ? error.message : error);
    return null;
  }
}

/**
 * Opens this checkout's PostgreSQL provider on an existing database, or null when the checkout has none. For suites
 * that need a provider on another URL than the parity handle's (a connection pooler in front of the server).
 */
export async function openPostgresProviderForTests(options: PostgresOpenOptions): Promise<(DatabaseProvider & { disconnect(): Promise<void> }) | null> {
  const open = await loadPostgresOpener();
  return open ? open(options) : null;
}

async function makePostgresHandle(): Promise<ProviderHandle | null> {
  if (!PARITY_POSTGRES_URL) return null;
  const open = await loadPostgresOpener();
  if (!open) return null;
  let db: PostgresTestProvider | null = null;
  // One database per handle: describe blocks of parallel test files never see each other's tenants (whatever the
  // tenancy model: a schema per tenant or shared tables). And one app role per database, as production runs: the
  // migrations run as the URL's user (the owner), the provider connects as a role that owns nothing and cannot bypass
  // row-level security.
  const database = `parity_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const appRole = `${database}_app`;
  const appPassword = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  return {
    kind: 'postgres',
    getDb: () => {
      if (!db) throw new Error('PostgreSQL provider not initialized - call setup() first');
      return db;
    },
    setup: async () => {
      await postgresCreateDatabase(database);
      await postgresEnsureAppRole(appRole, appPassword);
      const owner = postgresUrlFor(PARITY_POSTGRES_URL, database);
      const app = new URL(owner);
      app.username = appRole;
      app.password = appPassword;
      db = await open({ url: app.toString(), migrationUrl: owner, appRole });
      providerKinds.set(db, 'postgres');
      postgresDatabases.set(db, database);
      postgresAppRoles.set(db, appRole);
    },
    teardown: async () => {
      await db?.disconnect();
      db = null;
      if (process.env.PARITY_POSTGRES_KEEP) return;
      await postgresAdmin(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`).catch((error: unknown) => {
        console.warn(`[db-parity] could not drop ${database}:`, error instanceof Error ? error.message : error);
      });
      await postgresAdmin(`DROP ROLE IF EXISTS "${appRole}"`).catch((error: unknown) => {
        console.warn(`[db-parity] could not drop ${appRole}:`, error instanceof Error ? error.message : error);
      });
    },
  };
}

/** The providers this run covers: PARITY_PROVIDERS when set, else SQLite + MongoDB (+ PostgreSQL when its URL is set). */
export function parityProviderKinds(): ProviderKind[] {
  const only = (process.env.PARITY_PROVIDERS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value): value is ProviderKind => value === 'sqlite' || value === 'mongodb' || value === 'postgres');
  const kinds: ProviderKind[] = only.length > 0 ? only : ['sqlite', 'mongodb', 'postgres'];
  return kinds.filter((kind) => {
    if (kind === 'sqlite') return !process.env.PARITY_SKIP_SQLITE;
    if (kind === 'mongodb') return !process.env.PARITY_SKIP_MONGODB && MONGO_AVAILABLE;
    return Boolean(PARITY_POSTGRES_URL) && !process.env.PARITY_SKIP_POSTGRES;
  });
}

/** A fresh, not yet set up handle of `kind` (null when its driver or provider is unavailable). */
export async function makeProviderHandle(kind: ProviderKind): Promise<ProviderHandle | null> {
  if (kind === 'sqlite') return makeSqliteHandle();
  if (kind === 'mongodb') return makeMongoHandle();
  return makePostgresHandle();
}

/**
 * Run `body` once per provider. Each provider gets its own setup/teardown
 * lifecycle and a stable `getDb()` accessor inside the body.
 *
 * Filtering:
 *   - PARITY_SKIP_MONGODB=1  → SQLite only
 *   - PARITY_SKIP_SQLITE=1   → MongoDB only (rare, but useful when debugging)
 *   - PARITY_POSTGRES_URL=…  → PostgreSQL too; PARITY_PROVIDERS=postgres → PostgreSQL only
 */
export function describeForEachProvider(
  label: string,
  body: (getDb: () => DatabaseProvider) => void,
): void {
  const kinds = parityProviderKinds();

  if (kinds.length === 0) {
    describe.skip(`${label} (no parity providers enabled)`, () => {
      // nothing
    });
    return;
  }

  if (!MONGO_AVAILABLE && !process.env.PARITY_SKIP_MONGODB && !process.env.PARITY_PROVIDERS) {
    // Surface a single skipped describe so the user knows why MongoDB didn't
    // run, without spamming a fail per test.
    describe(`${label} [mongodb]`, () => {
      it.skip('mongodb-memory-server not installed — `npm install -D mongodb-memory-server` to enable parity', () => {
        // noop
      });
    });
  }

  describe.each(kinds)(`${label} [%s]`, (kind) => {
    let handle: ProviderHandle | null = null;

    beforeAll(async () => {
      handle = await makeProviderHandle(kind);
      if (handle) await handle.setup();
    }, 120_000);

    afterAll(async () => {
      await handle?.teardown();
    });

    // Each test (with its beforeEach hooks) starts with no tenant bound. On
    // Node 22 a `switchToTenant` in an earlier test's hook can stay bound for
    // every later test and win over the tenant that test's hook switched to.
    aroundEach(async (runTest) => {
      const db = handle?.getDb() as unknown as TenantBindings | undefined;
      if (!db?.tenantContext || !db.tenantNameContext) {
        await runTest();
        return;
      }
      await db.tenantContext.run(undefined, () => db.tenantNameContext!.run(undefined, () => runTest()));
    });

    body(() => {
      if (!handle) {
        throw new Error(
          `[${kind}] provider unavailable — setup failed or package missing.`,
        );
      }
      return handle.getDb();
    });
  });
}

type MongoMemoryReplSetLike = MongoMemoryServerLike;
type MongoMemoryReplSetCreateOpts = {
  replSet?: { count?: number; storageEngine?: string };
  instanceOpts?: Array<{ launchTimeout?: number }>;
};

/**
 * Run `body` against a MongoDB provider on a one-node replica set, where MongoDB has transactions (a standalone
 * mongod, which describeForEachProvider starts, has none). Skipped with PARITY_SKIP_MONGODB=1 or without
 * mongodb-memory-server.
 */
export function describeOnMongoReplicaSet(
  label: string,
  body: (getDb: () => DatabaseProvider) => void,
): void {
  if (process.env.PARITY_SKIP_MONGODB || !MONGO_AVAILABLE) {
    describe(`${label} [mongodb replica set]`, () => {
      it.skip('MongoDB disabled (PARITY_SKIP_MONGODB) or mongodb-memory-server not installed', () => {
        // noop
      });
    });
    return;
  }

  describe(`${label} [mongodb replica set]`, () => {
    let replSet: MongoMemoryReplSetLike | null = null;
    let db: MongoDBProvider | null = null;

    beforeAll(async () => {
      const moduleName = 'mongodb-memory-server';
      const mod = (await import(/* @vite-ignore */ moduleName)) as {
        MongoMemoryReplSet: { create(opts?: MongoMemoryReplSetCreateOpts): Promise<MongoMemoryReplSetLike> };
      };
      // wiredTiger: the in-memory test engine has no transactions.
      replSet = await mod.MongoMemoryReplSet.create({
        replSet: { count: 1, storageEngine: 'wiredTiger' },
        instanceOpts: [{ launchTimeout: MONGO_MEMORY_SERVER_OPTS.instance?.launchTimeout }],
      });
      db = new MongoDBProvider(replSet.getUri(), 'parity_main', {
        minPoolSize: 1,
        maxPoolSize: 10,
        connectTimeoutMS: 30_000,
        socketTimeoutMS: 60_000,
        serverSelectionTimeoutMS: 10_000,
      });
      await db.connect();
      providerKinds.set(db, 'mongodb');
    }, 120_000);

    afterAll(async () => {
      await db?.disconnect();
      await replSet?.stop();
      db = null;
      replSet = null;
    });

    // As in describeForEachProvider: each test starts with no tenant bound.
    aroundEach(async (runTest) => {
      const bindings = db as unknown as TenantBindings | null;
      if (!bindings?.tenantContext || !bindings.tenantNameContext) {
        await runTest();
        return;
      }
      await bindings.tenantContext.run(undefined, () => bindings.tenantNameContext!.run(undefined, () => runTest()));
    });

    body(() => {
      if (!db) throw new Error('[mongodb replica set] provider unavailable — setup failed or package missing.');
      return db;
    });
  });
}

/**
 * The provider's private tenant handle (test-only access): a better-sqlite3 database, a PostgreSQL schema handle
 * (`query`, `name` = the schema) or a MongoDB `Db`.
 */
type RawTenantHandle = {
  prepare?: (sql: string) => { all: (params?: unknown) => unknown[] };
  /** PostgreSQL adapter: raw query on the pool, and the schema the tenant lives in. */
  query?: (sql: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
  /** The schema the tenant lives in (`name` on the provider's handle). */
  name?: string;
  schema?: string;
  collection?: (name: string) => { indexes: () => Promise<Array<{ name: string }>> };
};

function rawTenantHandle(db: DatabaseProvider): RawTenantHandle {
  return (db as unknown as { getTenantDb(): RawTenantHandle }).getTenantDb();
}

/**
 * Names of the indexes on `table` (SQLite) / `collection` (MongoDB) in the tenant database the provider is
 * currently bound to. The MongoDB collection must exist (indexes are created on the first write).
 */
export async function listTenantIndexNames(db: DatabaseProvider, table: string): Promise<string[]> {
  const handle = rawTenantHandle(db);
  const kind = parityKindOf(db) ?? (typeof handle.collection === 'function' ? 'mongodb' : 'sqlite');
  if (kind === 'sqlite') {
    return (handle.prepare!(`PRAGMA index_list(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
  }
  if (kind === 'postgres') {
    // PostgreSQL adapter (`PgSqlDb`): index names are per schema (the shared schema under RLS, else the tenant's).
    const result = await handle.query!(
      'SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = $2',
      [handle.schema ?? handle.name, table],
    );
    return result.rows.map((row) => String(row.indexname));
  }
  return (await handle.collection!(table).indexes()).map((index) => index.name);
}

/**
 * SQLite only: the `EXPLAIN QUERY PLAN` detail lines of `sql`, joined; `null` on MongoDB (callers then skip the
 * plan assertion and rely on the index-name check). Proves an index actually serves a query, not just that it exists.
 */
export function sqliteQueryPlan(db: DatabaseProvider, sql: string, params: Record<string, unknown> = {}): string | null {
  const handle = rawTenantHandle(db);
  if ((parityKindOf(db) ?? 'sqlite') !== 'sqlite' || typeof handle.prepare !== 'function') return null;
  const rows = handle.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params) as Array<{ detail: string }>;
  return rows.map((row) => row.detail).join('\n');
}
