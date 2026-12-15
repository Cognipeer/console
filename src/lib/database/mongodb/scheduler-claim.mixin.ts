/**
 * MongoDB Provider – scheduler claims mixin
 *
 * Exactly-once primitive for replicated schedulers: the claim key is the
 * document `_id`, so the DATABASE decides the single winner (no partial
 * index, which Cosmos DB's Mongo API rejects).
 */

import type { Constructor } from './types';
import { MongoDBProviderBase, COLLECTIONS } from './base';
import { isDuplicateKeyError } from './errors';

export function SchedulerClaimMixin<TBase extends Constructor<MongoDBProviderBase>>(Base: TBase) {
  return class SchedulerClaimOps extends Base {
    async claimSchedulerSlot(key: string, expiresAt: Date): Promise<boolean> {
      const db = this.getTenantDb();
      try {
        await db
          .collection<{ _id: string; createdAt: Date; expiresAt: Date }>(COLLECTIONS.schedulerClaims)
          .insertOne({ _id: key, createdAt: new Date(), expiresAt });
        return true;
      } catch (error) {
        if (isDuplicateKeyError(error)) return false;
        throw error;
      }
    }

    async claimSchedulerLease(key: string, now: Date, expiresAt: Date): Promise<boolean> {
      const db = this.getTenantDb();
      try {
        // The filter matches only a key whose holder's lease ended; a held key matches nothing, so the upsert tries to
        // insert the same `_id` and the database refuses it (duplicate key) - one winner, decided by the database.
        await db
          .collection<{ _id: string; createdAt: Date; expiresAt: Date }>(COLLECTIONS.schedulerClaims)
          .findOneAndUpdate(
            { _id: key, expiresAt: { $lte: now } },
            { $set: { createdAt: now, expiresAt } },
            { upsert: true },
          );
        return true;
      } catch (error) {
        if (isDuplicateKeyError(error)) return false;
        throw error;
      }
    }

    async releaseSchedulerLease(key: string, expiresAt: Date): Promise<void> {
      const db = this.getTenantDb();
      await db
        .collection<{ _id: string; createdAt: Date; expiresAt: Date }>(COLLECTIONS.schedulerClaims)
        .deleteOne({ _id: key, expiresAt });
    }

    async cleanupSchedulerClaims(olderThan: Date): Promise<number> {
      const db = this.getTenantDb();
      const res = await db
        .collection(COLLECTIONS.schedulerClaims)
        .deleteMany({ expiresAt: { $lt: olderThan } });
      return res.deletedCount ?? 0;
    }
  };
}
