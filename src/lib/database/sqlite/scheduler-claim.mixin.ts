/**
 * SQLite Provider – scheduler claims mixin
 *
 * Exactly-once primitive for replicated schedulers: the claim key is the
 * PRIMARY KEY, so the DATABASE decides the single winner.
 */

import type { Constructor } from './types';
import { SQLiteProviderBase, TABLES } from './base';

function isUniqueViolation(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || code === 'SQLITE_CONSTRAINT_UNIQUE';
}

export function SchedulerClaimMixin<TBase extends Constructor<SQLiteProviderBase>>(Base: TBase) {
  return class SchedulerClaimOps extends Base {
    async claimSchedulerSlot(key: string, expiresAt: Date): Promise<boolean> {
      const db = this.getTenantDb();
      try {
        db.prepare(
          `INSERT INTO ${TABLES.schedulerClaims} (key, created_at, expires_at) VALUES (@key, @createdAt, @expiresAt)`,
        ).run({ key, createdAt: new Date().toISOString(), expiresAt: expiresAt.toISOString() });
        return true;
      } catch (error) {
        if (isUniqueViolation(error)) return false;
        throw error;
      }
    }

    async claimSchedulerLease(key: string, now: Date, expiresAt: Date): Promise<boolean> {
      const db = this.getTenantDb();
      // One statement: inserts the key, or takes it over only while its holder's lease has ended (a held key matches nothing).
      const res = db
        .prepare(
          `INSERT INTO ${TABLES.schedulerClaims} (key, created_at, expires_at) VALUES (@key, @now, @expiresAt)
           ON CONFLICT(key) DO UPDATE SET created_at = excluded.created_at, expires_at = excluded.expires_at
           WHERE ${TABLES.schedulerClaims}.expires_at <= @now`,
        )
        .run({ key, now: now.toISOString(), expiresAt: expiresAt.toISOString() });
      return res.changes > 0;
    }

    async releaseSchedulerLease(key: string, expiresAt: Date): Promise<void> {
      const db = this.getTenantDb();
      db.prepare(`DELETE FROM ${TABLES.schedulerClaims} WHERE key = @key AND expires_at = @expiresAt`)
        .run({ key, expiresAt: expiresAt.toISOString() });
    }

    async cleanupSchedulerClaims(olderThan: Date): Promise<number> {
      const db = this.getTenantDb();
      const res = db
        .prepare(`DELETE FROM ${TABLES.schedulerClaims} WHERE expires_at < @olderThan`)
        .run({ olderThan: olderThan.toISOString() });
      return res.changes;
    }
  };
}
