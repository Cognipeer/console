/**
 * SQLite Provider – workspace OAuth apps, their connections and the spent sign-in values (lib/services/oauth).
 *
 * Three tenant tables, created on first use. Rows are promoted lookup columns + a `data` JSON document. Updates merge
 * into the stored document and never wipe a field with `undefined`. Sealed values are opaque here.
 */
import type Database from 'better-sqlite3';
import type {
  IOAuthApp,
  IOAuthConnection,
  OAuthAppUnsetKey,
  OAuthConnectionFilter,
  OAuthConnectionOwnerType,
  OAuthConnectionUnsetKey,
} from '../provider.interface';
import type { Constructor, SqliteRow } from './types';
import { SQLiteProviderBase } from './base';

export const OAUTH_APPS = 'oauth_apps';
export const OAUTH_CONNECTIONS = 'oauth_connections';
export const OAUTH_STATE_NONCES = 'oauth_state_nonces';

function definedOnly<T extends object>(patch: T): Partial<T> {
  return Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<T>;
}

const ensured = new WeakSet<object>();

interface EnsureDb { exec: (sql: string) => unknown }

function ensureTables(db: EnsureDb): void {
  if (ensured.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${OAUTH_APPS} (
      id TEXT PRIMARY KEY,
      tenantId TEXT NOT NULL,
      key TEXT NOT NULL,
      data TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${OAUTH_APPS}_key ON ${OAUTH_APPS}(key);
    CREATE TABLE IF NOT EXISTS ${OAUTH_CONNECTIONS} (
      id TEXT PRIMARY KEY,
      tenantId TEXT NOT NULL,
      appId TEXT NOT NULL,
      ownerType TEXT NOT NULL,
      ownerId TEXT NOT NULL,
      accountKey TEXT NOT NULL,
      data TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_${OAUTH_CONNECTIONS}_owner ON ${OAUTH_CONNECTIONS}(appId, ownerType, ownerId, accountKey);
    CREATE INDEX IF NOT EXISTS idx_${OAUTH_CONNECTIONS}_holder ON ${OAUTH_CONNECTIONS}(ownerType, ownerId);
    CREATE TABLE IF NOT EXISTS ${OAUTH_STATE_NONCES} (
      nonce TEXT PRIMARY KEY,
      expiresAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_${OAUTH_STATE_NONCES}_expires ON ${OAUTH_STATE_NONCES}(expiresAt);
  `);
  ensured.add(db);
}

const APP_DATES = ['createdAt', 'updatedAt', 'secretUpdatedAt', 'secretExpiresAt'];
const CONNECTION_DATES = ['createdAt', 'updatedAt', 'connectedAt', 'expiresAt', 'lastRefreshedAt', 'lastError.at', 'refreshLease.until'];

/** Dates are stored as ISO strings in the JSON document; these paths are turned back into Date objects. */
function revive<T>(doc: Record<string, unknown>, paths: string[]): T {
  for (const path of paths) {
    const parts = path.split('.');
    let node: Record<string, unknown> | undefined = doc;
    for (let i = 0; i < parts.length - 1 && node; i++) {
      const next: unknown = node[parts[i]];
      node = next && typeof next === 'object' ? (next as Record<string, unknown>) : undefined;
    }
    const last = parts[parts.length - 1];
    if (node && typeof node[last] === 'string') node[last] = new Date(node[last] as string);
  }
  return doc as T;
}

function parseRow<T>(row: SqliteRow | undefined, dates: string[]): T | null {
  if (!row) return null;
  try {
    const doc = JSON.parse(String(row.data)) as Record<string, unknown>;
    doc._id = String(row.id);
    return revive<T>(doc, dates);
  } catch {
    return null;
  }
}

const parseApp = (row: SqliteRow | undefined) => parseRow<IOAuthApp>(row, APP_DATES);
const parseConnection = (row: SqliteRow | undefined) => parseRow<IOAuthConnection>(row, CONNECTION_DATES);

/** The document that goes into the `data` column: no `_id` (it is the row id). */
function toData(doc: object): string {
  const copy = { ...(doc as Record<string, unknown>) };
  delete copy._id;
  return JSON.stringify(copy);
}

const APP_FIXED = ['_id', 'tenantId', 'key', 'createdAt'] as const;
const CONNECTION_FIXED = ['_id', 'tenantId', 'appId', 'ownerType', 'ownerId', 'accountKey', 'createdAt'] as const;

function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code;
  return code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY';
}

export function OAuthAppsMixin<TBase extends Constructor<SQLiteProviderBase>>(Base: TBase) {
  return class OAuthAppsOps extends Base {
    private oauthDb(): Database.Database {
      const db = this.getTenantDb();
      ensureTables(db);
      return db;
    }

    async createOAuthApp(input: Omit<IOAuthApp, '_id' | 'createdAt' | 'updatedAt'>): Promise<IOAuthApp | null> {
      const db = this.oauthDb();
      const now = new Date(this.now());
      const id = this.newId();
      const doc = { ...definedOnly(input), createdAt: now, updatedAt: now } as IOAuthApp;
      try {
        db.prepare(`INSERT INTO ${OAUTH_APPS} (id, tenantId, key, data) VALUES (?, ?, ?, ?)`).run(id, input.tenantId, input.key, toData(doc));
      } catch (error) {
        if (isUniqueViolation(error)) return null;
        throw error;
      }
      return { ...doc, _id: id };
    }

    async findOAuthAppById(id: string): Promise<IOAuthApp | null> {
      const db = this.oauthDb();
      return parseApp(db.prepare(`SELECT * FROM ${OAUTH_APPS} WHERE id = ?`).get(id) as SqliteRow | undefined);
    }

    async findOAuthAppByKey(key: string): Promise<IOAuthApp | null> {
      const db = this.oauthDb();
      return parseApp(db.prepare(`SELECT * FROM ${OAUTH_APPS} WHERE key = ?`).get(key) as SqliteRow | undefined);
    }

    async listOAuthApps(): Promise<IOAuthApp[]> {
      const db = this.oauthDb();
      const rows = db.prepare(`SELECT * FROM ${OAUTH_APPS} ORDER BY rowid ASC`).all() as SqliteRow[];
      return rows.map((row) => parseApp(row)).filter((a): a is IOAuthApp => Boolean(a));
    }

    async updateOAuthApp(
      id: string,
      expectedRevision: string,
      patch: Partial<Omit<IOAuthApp, '_id' | 'tenantId' | 'key' | 'createdAt'>> & { revision: string },
      unset: OAuthAppUnsetKey[] = [],
    ): Promise<IOAuthApp | 'conflict' | null> {
      const db = this.oauthDb();
      const update = db.transaction((): IOAuthApp | 'conflict' | null => {
        const current = parseApp(db.prepare(`SELECT * FROM ${OAUTH_APPS} WHERE id = ?`).get(id) as SqliteRow | undefined);
        if (!current) return null;
        if (current.revision !== expectedRevision) return 'conflict';
        const changes: Record<string, unknown> = { ...definedOnly(patch) };
        for (const fixed of APP_FIXED) delete changes[fixed];
        const merged = { ...current, ...changes, updatedAt: new Date(this.now()) } as IOAuthApp;
        for (const key of unset) delete merged[key];
        db.prepare(`UPDATE ${OAUTH_APPS} SET data = ? WHERE id = ?`).run(toData(merged), id);
        return merged;
      });
      return update.immediate();
    }

    async deleteOAuthApp(id: string, expectedRevision?: string): Promise<boolean> {
      const db = this.oauthDb();
      if (expectedRevision === undefined) return db.prepare(`DELETE FROM ${OAUTH_APPS} WHERE id = ?`).run(id).changes > 0;
      const remove = db.transaction((): boolean => {
        const current = parseApp(db.prepare(`SELECT * FROM ${OAUTH_APPS} WHERE id = ?`).get(id) as SqliteRow | undefined);
        if (!current || current.revision !== expectedRevision) return false;
        return db.prepare(`DELETE FROM ${OAUTH_APPS} WHERE id = ?`).run(id).changes > 0;
      });
      return remove.immediate();
    }

    private readOAuthConnectionOf(
      db: Database.Database,
      key: Pick<IOAuthConnection, 'appId' | 'ownerType' | 'ownerId' | 'accountKey'>,
    ): IOAuthConnection | null {
      return parseConnection(
        db.prepare(`SELECT * FROM ${OAUTH_CONNECTIONS} WHERE appId = ? AND ownerType = ? AND ownerId = ? AND accountKey = ?`)
          .get(key.appId, key.ownerType, key.ownerId, key.accountKey) as SqliteRow | undefined,
      );
    }

    async findOAuthConnection(appId: string, ownerType: OAuthConnectionOwnerType, ownerId: string, accountKey: string): Promise<IOAuthConnection | null> {
      return this.readOAuthConnectionOf(this.oauthDb(), { appId, ownerType, ownerId, accountKey });
    }

    async findOAuthConnectionById(id: string): Promise<IOAuthConnection | null> {
      const db = this.oauthDb();
      return parseConnection(db.prepare(`SELECT * FROM ${OAUTH_CONNECTIONS} WHERE id = ?`).get(id) as SqliteRow | undefined);
    }

    async listOAuthConnections(filter: OAuthConnectionFilter): Promise<IOAuthConnection[]> {
      const db = this.oauthDb();
      const where: string[] = [];
      const params: string[] = [];
      if (filter.appId !== undefined) { where.push('appId = ?'); params.push(filter.appId); }
      if (filter.ownerType !== undefined) { where.push('ownerType = ?'); params.push(filter.ownerType); }
      if (filter.ownerId !== undefined) { where.push('ownerId = ?'); params.push(filter.ownerId); }
      const sql = `SELECT * FROM ${OAUTH_CONNECTIONS}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY rowid ASC`;
      const rows = db.prepare(sql).all(...params) as SqliteRow[];
      return rows.map((row) => parseConnection(row)).filter((c): c is IOAuthConnection => Boolean(c));
    }

    async putOAuthConnectionIfUnchanged(
      input: Omit<IOAuthConnection, '_id' | 'createdAt' | 'updatedAt'>,
      read: { _id: string; revision: string } | null,
    ): Promise<IOAuthConnection | null> {
      const db = this.oauthDb();
      const write = db.transaction((): IOAuthConnection | null => {
        const existing = this.readOAuthConnectionOf(db, input);
        // Another connection than the one read (stored meanwhile, or one where none was read): it is kept.
        if (existing && (!read || String(existing._id) !== read._id || existing.revision !== read.revision)) return null;
        const now = new Date(this.now());
        if (existing) {
          const replaced = { ...definedOnly(input), _id: existing._id, createdAt: existing.createdAt, updatedAt: now } as IOAuthConnection;
          db.prepare(`UPDATE ${OAUTH_CONNECTIONS} SET data = ? WHERE id = ?`).run(toData(replaced), existing._id);
          return replaced;
        }
        const id = this.newId();
        const doc = { ...definedOnly(input), createdAt: now, updatedAt: now } as IOAuthConnection;
        db.prepare(`INSERT INTO ${OAUTH_CONNECTIONS} (id, tenantId, appId, ownerType, ownerId, accountKey, data) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(id, input.tenantId, input.appId, input.ownerType, input.ownerId, input.accountKey, toData(doc));
        return { ...doc, _id: id };
      });
      return write.immediate();
    }

    async updateOAuthConnection(
      id: string,
      patch: Partial<Omit<IOAuthConnection, '_id' | 'tenantId' | 'appId' | 'ownerType' | 'ownerId' | 'accountKey' | 'createdAt'>>,
      unset: OAuthConnectionUnsetKey[] = [],
      fence?: { leaseOwner: string },
    ): Promise<IOAuthConnection | null> {
      const db = this.oauthDb();
      const update = db.transaction((): IOAuthConnection | null => {
        const current = parseConnection(db.prepare(`SELECT * FROM ${OAUTH_CONNECTIONS} WHERE id = ?`).get(id) as SqliteRow | undefined);
        if (!current) return null;
        if (fence && current.refreshLease?.owner !== fence.leaseOwner) return null;
        const changes: Record<string, unknown> = { ...definedOnly(patch) };
        for (const fixed of CONNECTION_FIXED) delete changes[fixed];
        const merged = { ...current, ...changes, updatedAt: new Date(this.now()) } as IOAuthConnection;
        for (const key of unset) delete merged[key];
        db.prepare(`UPDATE ${OAUTH_CONNECTIONS} SET data = ? WHERE id = ?`).run(toData(merged), id);
        return merged;
      });
      return update.immediate();
    }

    async claimOAuthConnectionRefresh(id: string, owner: string, now: Date, until: Date): Promise<boolean> {
      const db = this.oauthDb();
      const claim = db.transaction((): boolean => {
        const current = parseConnection(db.prepare(`SELECT * FROM ${OAUTH_CONNECTIONS} WHERE id = ?`).get(id) as SqliteRow | undefined);
        if (!current) return false;
        const lease = current.refreshLease;
        if (lease && lease.owner !== owner && lease.until.getTime() >= now.getTime()) return false;
        db.prepare(`UPDATE ${OAUTH_CONNECTIONS} SET data = ? WHERE id = ?`).run(toData({ ...current, refreshLease: { owner, until } }), id);
        return true;
      });
      return claim.immediate();
    }

    async releaseOAuthConnectionRefresh(id: string, owner: string): Promise<void> {
      const db = this.oauthDb();
      const release = db.transaction((): void => {
        const current = parseConnection(db.prepare(`SELECT * FROM ${OAUTH_CONNECTIONS} WHERE id = ?`).get(id) as SqliteRow | undefined);
        if (!current || current.refreshLease?.owner !== owner) return;
        const rest: IOAuthConnection = { ...current };
        delete rest.refreshLease;
        db.prepare(`UPDATE ${OAUTH_CONNECTIONS} SET data = ? WHERE id = ?`).run(toData(rest), id);
      });
      release.immediate();
    }

    async deleteOAuthConnection(id: string, fence?: { revision: string }): Promise<boolean> {
      const db = this.oauthDb();
      if (!fence) return db.prepare(`DELETE FROM ${OAUTH_CONNECTIONS} WHERE id = ?`).run(id).changes > 0;
      const remove = db.transaction((): boolean => {
        const current = parseConnection(db.prepare(`SELECT * FROM ${OAUTH_CONNECTIONS} WHERE id = ?`).get(id) as SqliteRow | undefined);
        if (!current || current.revision !== fence.revision) return false;
        return db.prepare(`DELETE FROM ${OAUTH_CONNECTIONS} WHERE id = ?`).run(id).changes > 0;
      });
      return remove.immediate();
    }

    async spendOAuthStateNonce(nonce: string, expiresAt: Date): Promise<boolean> {
      const db = this.oauthDb();
      const spend = db.transaction((): boolean => {
        db.prepare(`DELETE FROM ${OAUTH_STATE_NONCES} WHERE expiresAt < ?`).run(new Date(this.now()).toISOString());
        return db.prepare(`INSERT OR IGNORE INTO ${OAUTH_STATE_NONCES} (nonce, expiresAt) VALUES (?, ?)`).run(nonce, expiresAt.toISOString()).changes === 1;
      });
      return spend.immediate();
    }
  };
}
