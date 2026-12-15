/**
 * MongoDB Provider – workspace OAuth apps, their connections and the spent sign-in values (lib/services/oauth).
 *
 * Mirrors the SQLite mixin method-for-method. The unique indexes (app key, connection owner) are the guards of create
 * and of the sign-in's compare-and-set, so they are required (built and awaited) before the first read or write
 * (indexManifest.ts requireTenantCollectionIndexes). A spent value's `_id` is the value itself.
 */
import { ObjectId } from 'mongodb';
import type {
  IOAuthApp,
  IOAuthConnection,
  OAuthAppUnsetKey,
  OAuthConnectionFilter,
  OAuthConnectionOwnerType,
  OAuthConnectionUnsetKey,
} from '../provider.interface';
import type { Constructor } from './types';
import { MongoDBProviderBase } from './base';
import { requireTenantCollectionIndexes } from './indexManifest';

export const OAUTH_APPS = 'oauth_apps';
export const OAUTH_CONNECTIONS = 'oauth_connections';
export const OAUTH_STATE_NONCES = 'oauth_state_nonces';

type Doc = Record<string, unknown>;

/** The fields of a patch that are not `undefined` (`undefined` = leave as is; Mongo would store it as null). */
function definedOnly<T extends object>(patch: T): Partial<T> {
  return Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function toEntity<T>(doc: Doc | null | undefined): T | null {
  if (!doc) return null;
  return { ...doc, _id: String(doc._id) } as unknown as T;
}

function objectId(id: string): ObjectId | null {
  return ObjectId.isValid(id) && String(new ObjectId(id)) === id ? new ObjectId(id) : null;
}

const isDuplicateKey = (error: unknown) => (error as { code?: number } | null)?.code === 11000;

const APP_FIXED = ['_id', 'tenantId', 'key', 'createdAt'] as const;
const CONNECTION_FIXED = ['_id', 'tenantId', 'appId', 'ownerType', 'ownerId', 'accountKey', 'createdAt'] as const;

export function OAuthAppsMixin<TBase extends Constructor<MongoDBProviderBase>>(Base: TBase) {
  return class OAuthAppsOps extends Base {
    private oauthCollection(name: typeof OAUTH_APPS | typeof OAUTH_CONNECTIONS | typeof OAUTH_STATE_NONCES) {
      const db = this.getTenantDb();
      return requireTenantCollectionIndexes(db, name).then(() => db.collection(name));
    }

    async createOAuthApp(input: Omit<IOAuthApp, '_id' | 'createdAt' | 'updatedAt'>): Promise<IOAuthApp | null> {
      const collection = await this.oauthCollection(OAUTH_APPS);
      const now = new Date();
      const doc: Doc = { ...definedOnly(input), createdAt: now, updatedAt: now };
      try {
        const inserted = await collection.insertOne(doc);
        return toEntity<IOAuthApp>({ ...doc, _id: inserted.insertedId });
      } catch (error) {
        if (isDuplicateKey(error)) return null;
        throw error;
      }
    }

    async findOAuthAppById(id: string): Promise<IOAuthApp | null> {
      const _id = objectId(id);
      if (!_id) return null;
      const collection = await this.oauthCollection(OAUTH_APPS);
      return toEntity<IOAuthApp>(await collection.findOne({ _id }));
    }

    async findOAuthAppByKey(key: string): Promise<IOAuthApp | null> {
      const collection = await this.oauthCollection(OAUTH_APPS);
      return toEntity<IOAuthApp>(await collection.findOne({ key }));
    }

    async listOAuthApps(): Promise<IOAuthApp[]> {
      const collection = await this.oauthCollection(OAUTH_APPS);
      const docs = await collection.find({}).sort({ _id: 1 }).toArray();
      return docs.map((doc) => toEntity<IOAuthApp>(doc as Doc)).filter((a): a is IOAuthApp => Boolean(a));
    }

    async updateOAuthApp(
      id: string,
      expectedRevision: string,
      patch: Partial<Omit<IOAuthApp, '_id' | 'tenantId' | 'key' | 'createdAt'>> & { revision: string },
      unset: OAuthAppUnsetKey[] = [],
    ): Promise<IOAuthApp | 'conflict' | null> {
      const _id = objectId(id);
      if (!_id) return null;
      const collection = await this.oauthCollection(OAUTH_APPS);
      const set: Doc = { ...definedOnly(patch), updatedAt: new Date() };
      for (const fixed of APP_FIXED) delete set[fixed];
      for (const key of unset) delete set[key];
      const update: Doc = { $set: set };
      if (unset.length) update.$unset = Object.fromEntries(unset.map((key) => [key, '']));
      const result = await collection.findOneAndUpdate({ _id, revision: expectedRevision }, update, { returnDocument: 'after' });
      if (result) return toEntity<IOAuthApp>(result as Doc);
      return (await collection.countDocuments({ _id }, { limit: 1 })) > 0 ? 'conflict' : null;
    }

    async deleteOAuthApp(id: string, expectedRevision?: string): Promise<boolean> {
      const _id = objectId(id);
      if (!_id) return false;
      const collection = await this.oauthCollection(OAUTH_APPS);
      const filter = expectedRevision === undefined ? { _id } : { _id, revision: expectedRevision };
      return (await collection.deleteOne(filter)).deletedCount > 0;
    }

    async findOAuthConnection(appId: string, ownerType: OAuthConnectionOwnerType, ownerId: string, accountKey: string): Promise<IOAuthConnection | null> {
      const collection = await this.oauthCollection(OAUTH_CONNECTIONS);
      return toEntity<IOAuthConnection>(await collection.findOne({ appId, ownerType, ownerId, accountKey }));
    }

    async findOAuthConnectionById(id: string): Promise<IOAuthConnection | null> {
      const _id = objectId(id);
      if (!_id) return null;
      const collection = await this.oauthCollection(OAUTH_CONNECTIONS);
      return toEntity<IOAuthConnection>(await collection.findOne({ _id }));
    }

    async listOAuthConnections(filter: OAuthConnectionFilter): Promise<IOAuthConnection[]> {
      const collection = await this.oauthCollection(OAUTH_CONNECTIONS);
      const query: Doc = {};
      if (filter.appId !== undefined) query.appId = filter.appId;
      if (filter.ownerType !== undefined) query.ownerType = filter.ownerType;
      if (filter.ownerId !== undefined) query.ownerId = filter.ownerId;
      const docs = await collection.find(query).sort({ _id: 1 }).toArray();
      return docs.map((doc) => toEntity<IOAuthConnection>(doc as Doc)).filter((c): c is IOAuthConnection => Boolean(c));
    }

    async putOAuthConnectionIfUnchanged(
      input: Omit<IOAuthConnection, '_id' | 'createdAt' | 'updatedAt'>,
      read: { _id: string; revision: string } | null,
    ): Promise<IOAuthConnection | null> {
      const collection = await this.oauthCollection(OAUTH_CONNECTIONS);
      const now = new Date();
      const filter = { appId: input.appId, ownerType: input.ownerType, ownerId: input.ownerId, accountKey: input.accountKey };
      const readId = read ? objectId(read._id) : null;
      if (read && readId) {
        // The row that was read, while it still has the revision that was read: replaced in one atomic write.
        const existing = await collection.findOne({ _id: readId }, { projection: { createdAt: 1 } });
        const doc = { ...definedOnly(input), updatedAt: now, createdAt: (existing?.createdAt as Date | undefined) ?? now };
        const replaced = await collection.findOneAndReplace({ ...filter, _id: readId, revision: read.revision }, doc, { returnDocument: 'after' });
        if (replaced) return toEntity<IOAuthConnection>(replaced as Doc);
      }
      // Not that row (or none was read): written only while there is no connection at all. The unique owner index
      // refuses the insert when one was stored meanwhile, and it is kept.
      const doc: Doc = { ...definedOnly(input), createdAt: now, updatedAt: now };
      try {
        const inserted = await collection.insertOne(doc);
        return toEntity<IOAuthConnection>({ ...doc, _id: inserted.insertedId });
      } catch (error) {
        if (isDuplicateKey(error)) return null;
        throw error;
      }
    }

    async updateOAuthConnection(
      id: string,
      patch: Partial<Omit<IOAuthConnection, '_id' | 'tenantId' | 'appId' | 'ownerType' | 'ownerId' | 'accountKey' | 'createdAt'>>,
      unset: OAuthConnectionUnsetKey[] = [],
      fence?: { leaseOwner: string },
    ): Promise<IOAuthConnection | null> {
      const _id = objectId(id);
      if (!_id) return null;
      const collection = await this.oauthCollection(OAUTH_CONNECTIONS);
      const set: Doc = { ...definedOnly(patch), updatedAt: new Date() };
      for (const fixed of CONNECTION_FIXED) delete set[fixed];
      for (const key of unset) delete set[key];
      const update: Doc = { $set: set };
      if (unset.length) update.$unset = Object.fromEntries(unset.map((key) => [key, '']));
      const filter = fence ? { _id, 'refreshLease.owner': fence.leaseOwner } : { _id };
      return toEntity<IOAuthConnection>(await collection.findOneAndUpdate(filter, update, { returnDocument: 'after' }) as Doc | null);
    }

    async claimOAuthConnectionRefresh(id: string, owner: string, now: Date, until: Date): Promise<boolean> {
      const _id = objectId(id);
      if (!_id) return false;
      const collection = await this.oauthCollection(OAUTH_CONNECTIONS);
      const result = await collection.updateOne(
        // `refreshLease: null` also matches a missing field.
        { _id, $or: [{ refreshLease: null }, { 'refreshLease.owner': owner }, { 'refreshLease.until': { $lt: now } }] },
        { $set: { refreshLease: { owner, until } } },
      );
      return result.matchedCount > 0;
    }

    async releaseOAuthConnectionRefresh(id: string, owner: string): Promise<void> {
      const _id = objectId(id);
      if (!_id) return;
      const collection = await this.oauthCollection(OAUTH_CONNECTIONS);
      await collection.updateOne({ _id, 'refreshLease.owner': owner }, { $unset: { refreshLease: '' } });
    }

    async deleteOAuthConnection(id: string, fence?: { revision: string }): Promise<boolean> {
      const _id = objectId(id);
      if (!_id) return false;
      const collection = await this.oauthCollection(OAUTH_CONNECTIONS);
      const filter = fence ? { _id, revision: fence.revision } : { _id };
      return (await collection.deleteOne(filter)).deletedCount > 0;
    }

    async spendOAuthStateNonce(nonce: string, expiresAt: Date): Promise<boolean> {
      const collection = await this.oauthCollection(OAUTH_STATE_NONCES);
      await collection.deleteMany({ expiresAt: { $lt: new Date() } });
      try {
        await collection.insertOne({ _id: nonce as unknown as ObjectId, expiresAt });
        return true;
      } catch (error) {
        if (isDuplicateKey(error)) return false;
        throw error;
      }
    }
  };
}
