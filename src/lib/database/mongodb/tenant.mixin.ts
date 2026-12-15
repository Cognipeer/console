/**
 * MongoDB Provider – Tenant operations mixin
 *
 * Includes tenant CRUD (main DB) and cross-tenant user directory.
 */

import { ObjectId } from 'mongodb';
import type { ITenant, ITenantUserDirectoryEntry } from '../provider.interface';
import type { Constructor } from './types';
import { MongoDBProviderBase, COLLECTIONS } from './base';

export function TenantMixin<TBase extends Constructor<MongoDBProviderBase>>(Base: TBase) {
  return class TenantOps extends Base {
    // ── Cross-tenant user directory (main DB) ────────────────────────

    async registerUserInDirectory(
      entry: ITenantUserDirectoryEntry,
    ): Promise<void> {
      const db = this.getMainDb();
      const now = new Date();
      const normalizedEmail = this.normalizeEmail(entry.email);

      await db
        .collection(COLLECTIONS.tenantUserDirectory)
        .updateOne(
          {
            email: normalizedEmail,
            tenantId: entry.tenantId,
          },
          {
            $set: {
              email: normalizedEmail,
              tenantId: entry.tenantId,
              tenantSlug: entry.tenantSlug,
              tenantDbName: entry.tenantDbName,
              tenantCompanyName: entry.tenantCompanyName,
              updatedAt: now,
            },
            $setOnInsert: {
              createdAt: now,
            },
          },
          { upsert: true },
        );
    }

    async unregisterUserFromDirectory(
      email: string,
      tenantId: string,
    ): Promise<void> {
      const db = this.getMainDb();
      const normalizedEmail = this.normalizeEmail(email);

      // Every entry of the (email, tenantId) key.
      await db
        .collection(COLLECTIONS.tenantUserDirectory)
        .deleteMany({
          email: normalizedEmail,
          tenantId,
        });
    }

    async listTenantsForUser(
      email: string,
    ): Promise<ITenantUserDirectoryEntry[]> {
      const db = this.getMainDb();
      const normalizedEmail = this.normalizeEmail(email);

      const entries = await db
        .collection<ITenantUserDirectoryEntry>(COLLECTIONS.tenantUserDirectory)
        .find({ email: normalizedEmail })
        .toArray();

      return entries.map((entry) => ({
        email: entry.email,
        tenantId: entry.tenantId,
        tenantSlug: entry.tenantSlug,
        tenantDbName: entry.tenantDbName,
        tenantCompanyName: entry.tenantCompanyName,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      }));
    }

    // ── Tenant CRUD (main DB) ────────────────────────────────────────

    async createTenant(
      tenantData: Omit<ITenant, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<ITenant> {
      const db = this.getMainDb();

      if (this.singleDatabase) {
        // In single-database mode there is no per-tenant physical database to
        // isolate a second tenant's data — tenant-scoped collections carry no
        // per-row tenant discriminator, so a second tenant would silently
        // share (and corrupt) the first tenant's rows. Refuse instead.
        const existingCount = await db.collection(COLLECTIONS.tenants).countDocuments();
        if (existingCount > 0) {
          throw new Error(
            'Cannot create a second tenant: MONGODB_SINGLE_DATABASE mode supports exactly one tenant per deployment.',
          );
        }
      }

      const now = new Date();

      const result = await db.collection(COLLECTIONS.tenants).insertOne({
        ...tenantData,
        createdAt: now,
        updatedAt: now,
      });

      return {
        ...tenantData,
        _id: result.insertedId.toString(),
        createdAt: now,
        updatedAt: now,
      };
    }

    async findTenantBySlug(slug: string): Promise<ITenant | null> {
      // A slug is matched as a plain value only.
      if (typeof slug !== 'string' || slug.length === 0) return null;
      const db = this.getMainDb();
      const tenant = await db.collection<ITenant>(COLLECTIONS.tenants).findOne({ slug });
      return tenant ? toTenant(tenant) : null;
    }

    async findTenantById(id: string): Promise<ITenant | null> {
      const db = this.getMainDb();
      const tenant = await db
        .collection<ITenant>(COLLECTIONS.tenants)
        .findOne({ _id: new ObjectId(id) });
      return tenant ? toTenant(tenant) : null;
    }

    async listTenants(options?: { includeClosed?: boolean }): Promise<ITenant[]> {
      const db = this.getMainDb();
      // `$nin` also matches a missing or null status (an active tenant).
      const filter = options?.includeClosed ? {} : { lifecycleStatus: { $nin: ['purging', 'deleted'] } };
      const tenants = await db.collection<ITenant>(COLLECTIONS.tenants).find(filter as never).toArray();
      return tenants.map(toTenant);
    }

    /**
     * Offboarding (DatabaseProvider.purgeTenantDatabase): drops the tenant database, or each of its collections but
     * the kept ones. Single-database mode refuses: there the tenant's collections are the main database's.
     */
    async purgeTenantDatabase(
      tenantDbName: string,
      options: { keep: readonly string[]; batchSize: number; maxBatches: number },
    ): Promise<{ done: boolean; removed: Record<string, number> }> {
      if (this.singleDatabase) {
        throw new Error('A tenant cannot be purged in single-database mode: its collections are the main database\'s');
      }
      if (!this.client) throw new Error('Database client not connected. Call connect() first.');
      if (!tenantDbName || tenantDbName === this.mainDbName) throw new Error('Invalid tenant database name');
      const db = this.client.db(tenantDbName);
      const keep = new Set(options.keep);
      const removed: Record<string, number> = {};
      const collections = (await db.listCollections({}, { nameOnly: true }).toArray())
        .map((c) => c.name)
        .filter((name) => !name.startsWith('system.'));
      for (const name of collections) {
        if (keep.has(name)) continue;
        removed[name] = await db.collection(name).countDocuments({});
      }
      if (keep.size === 0) {
        await db.dropDatabase();
      } else {
        for (const name of Object.keys(removed)) await db.collection(name).drop().catch(ignoreMissingNamespace);
      }
      return { done: true, removed };
    }

    async updateTenant(
      id: string,
      data: Partial<ITenant>,
    ): Promise<ITenant | null> {
      const db = this.getMainDb();
      const updateData = { ...data };
      delete updateData._id;

      const result = await db.collection<ITenant>(COLLECTIONS.tenants).findOneAndUpdate(
        { _id: new ObjectId(id) },
        {
          $set: {
            ...updateData,
            updatedAt: new Date(),
          },
        },
        { returnDocument: 'after' },
      );

      return result ? toTenant(result) : null;
    }

    async transitionTenantOffboarding(
      id: string,
      expected: { lifecycleStatus: NonNullable<ITenant['lifecycleStatus']> | null; etag: string | null },
      patch: Partial<Pick<ITenant, 'lifecycleStatus' | 'offboarding' | 'licenseKey' | 'licensePayload'>>,
    ): Promise<ITenant | null> {
      // The expected state: the update matches no document once another writer has moved the tenant on. A null status
      // matches a missing field too (an active tenant); a null etag matches no record, or one without an etag.
      const filter: Record<string, unknown> = {
        _id: new ObjectId(id),
        lifecycleStatus: expected.lifecycleStatus,
        'offboarding.etag': expected.etag,
      };
      const result = await this.getMainDb().collection<ITenant>(COLLECTIONS.tenants).findOneAndUpdate(
        filter as never,
        { $set: { ...patch, updatedAt: new Date() } },
        { returnDocument: 'after' },
      );
      return result ? toTenant(result) : null;
    }

    async deleteTenantMainRows(table: string, field: string, tenantId: string): Promise<number> {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(field)) return 0;
      const key = field === 'id' ? '_id' : field;
      const result = await this.getMainDb().collection(table).deleteMany({ [key]: tenantId } as never);
      return result.deletedCount ?? 0;
    }

    async countTenantMainRows(table: string, field: string, tenantId: string): Promise<number> {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(field)) return 0;
      const key = field === 'id' ? '_id' : field;
      return this.getMainDb().collection(table).countDocuments({ [key]: tenantId } as never);
    }

    async listTenantMainRowKeys(table: string, field: string, tenantId: string, limit: number): Promise<string[]> {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(field)) return [];
      const key = field === 'id' ? '_id' : field;
      const docs = await this.getMainDb().collection(table)
        .find({ [key]: tenantId } as never, { projection: { _id: 1 } })
        .sort({ _id: 1 })
        .limit(Math.max(1, Math.floor(limit)))
        .toArray();
      return docs.map((doc) => String(doc._id));
    }

    async deleteTenantMainRowsByKeys(table: string, field: string, tenantId: string, keys: string[]): Promise<number> {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(field)) return 0;
      if (keys.length === 0) return 0;
      const key = field === 'id' ? '_id' : field;
      // A key was read back as text: the stored _id is that text, or the ObjectId it spells.
      const ids: unknown[] = keys.flatMap((k) => (/^[0-9a-f]{24}$/i.test(k) ? [k, new ObjectId(k)] : [k]));
      const result = await this.getMainDb().collection(table)
        .deleteMany({ $and: [{ [key]: tenantId }, { _id: { $in: ids } }] } as never);
      return result.deletedCount ?? 0;
    }

    /** Offboarding preview (DatabaseProvider.countTenantDatabase). Single-database mode refuses, as the purge does. */
    async countTenantDatabase(tenantDbName: string): Promise<Record<string, number>> {
      if (this.singleDatabase) {
        throw new Error('A tenant cannot be purged in single-database mode: its collections are the main database\'s');
      }
      if (!this.client) throw new Error('Database client not connected. Call connect() first.');
      if (!tenantDbName || tenantDbName === this.mainDbName) throw new Error('Invalid tenant database name');
      const db = this.client.db(tenantDbName);
      const counts: Record<string, number> = {};
      const collections = (await db.listCollections({}, { nameOnly: true }).toArray())
        .map((c) => c.name)
        .filter((name) => !name.startsWith('system.'));
      for (const name of collections) {
        const n = await db.collection(name).countDocuments({});
        if (n > 0) counts[name] = n;
      }
      return counts;
    }
  };
}

/** The stored tenant with a string id; a null offboarding field (cleared by a cancel) reads as absent, as in SQL. */
function toTenant(doc: ITenant): ITenant {
  const tenant: ITenant = { ...doc, _id: doc._id?.toString() };
  if (tenant.lifecycleStatus == null) delete tenant.lifecycleStatus;
  if (tenant.offboarding == null) delete tenant.offboarding;
  return tenant;
}

/** Dropping a collection another call dropped first is no failure (code 26, NamespaceNotFound). */
function ignoreMissingNamespace(error: unknown): void {
  if ((error as { code?: number })?.code === 26) return;
  throw error;
}
