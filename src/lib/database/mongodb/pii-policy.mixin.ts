/**
 * MongoDB Provider – PII Policy operations mixin
 */

import { ObjectId } from 'mongodb';
import type { IPiiPolicy, IPiiScanLog } from '../provider.interface';
import { clampSkip, sqlLimit } from '../provider/paging';
import type { Constructor } from './types';
import { MongoDBProviderBase, COLLECTIONS } from './base';
import { idMatch } from './docIds';

export function PiiPolicyMixin<TBase extends Constructor<MongoDBProviderBase>>(Base: TBase) {
  return class PiiPolicyOps extends Base {
    async createPiiPolicy(
      policy: Omit<IPiiPolicy, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<IPiiPolicy> {
      const db = this.getTenantDb();
      const now = new Date();
      const doc = { ...policy, createdAt: now, updatedAt: now };
      const result = await db.collection(COLLECTIONS.piiPolicies).insertOne(doc);
      return { ...doc, _id: result.insertedId.toString() };
    }

    async updatePiiPolicy(
      id: string,
      data: Partial<Omit<IPiiPolicy, 'tenantId' | 'key' | 'createdBy'>>,
    ): Promise<IPiiPolicy | null> {
      const db = this.getTenantDb();
      const updateData: Record<string, unknown> = { ...data, updatedAt: new Date() };
      delete updateData._id;
      const result = await db
        .collection<IPiiPolicy>(COLLECTIONS.piiPolicies)
        .findOneAndUpdate(
          { _id: new ObjectId(id) },
          { $set: updateData },
          { returnDocument: 'after' },
        );
      if (!result) return null;
      return { ...result, _id: result._id?.toString() } as IPiiPolicy;
    }

    async deletePiiPolicy(id: string): Promise<boolean> {
      const db = this.getTenantDb();
      const result = await db
        .collection(COLLECTIONS.piiPolicies)
        .deleteOne({ _id: new ObjectId(id) });
      return result.deletedCount === 1;
    }

    async findPiiPolicyById(id: string): Promise<IPiiPolicy | null> {
      const db = this.getTenantDb();
      const doc = await db
        .collection(COLLECTIONS.piiPolicies)
        .findOne({ _id: idMatch(id) });
      return doc as unknown as IPiiPolicy | null;
    }

    async findPiiPolicyByKey(key: string, projectId?: string | null): Promise<IPiiPolicy | null> {
      const db = this.getTenantDb();
      const filter: Record<string, unknown> = { key };
      // Same three-way contract as findGuardrailByKey: null = tenant-wide only
      // (matches a null field and a missing one).
      if (projectId === null) filter.projectId = null;
      else if (projectId !== undefined) filter.projectId = projectId;
      const doc = await db.collection(COLLECTIONS.piiPolicies).findOne(filter);
      return doc as unknown as IPiiPolicy | null;
    }

    async listPiiPolicies(filters?: {
      projectId?: string;
      enabled?: boolean;
      search?: string;
    }): Promise<IPiiPolicy[]> {
      const db = this.getTenantDb();
      const filter: Record<string, unknown> = {};
      if (filters?.projectId !== undefined) filter.projectId = filters.projectId;
      if (filters?.enabled !== undefined) filter.enabled = filters.enabled;
      if (filters?.search) {
        filter.$or = [
          { name: { $regex: this.escapeRegex(filters.search), $options: 'i' } },
          { description: { $regex: this.escapeRegex(filters.search), $options: 'i' } },
          { key: { $regex: this.escapeRegex(filters.search), $options: 'i' } },
        ];
      }
      const docs = await db
        .collection(COLLECTIONS.piiPolicies)
        .find(filter)
        .sort({ createdAt: -1 })
        .toArray();
      return docs as unknown as IPiiPolicy[];
    }

    // ── PII scan logs (metadata only) ────────────────────────────────

    async createPiiScanLog(log: Omit<IPiiScanLog, '_id' | 'createdAt'>): Promise<void> {
      const db = this.getTenantDb();
      // Unset fields stay absent (an insert would store `undefined` as null), as the SQL providers read them back.
      const doc = Object.fromEntries(Object.entries(log).filter(([, value]) => value !== undefined));
      await db.collection(COLLECTIONS.piiScanLogs).insertOne({ ...doc, createdAt: new Date() });
    }

    async listPiiScanLogs(
      policyId: string,
      options?: { limit?: number; skip?: number; from?: Date; to?: Date },
    ): Promise<IPiiScanLog[]> {
      const db = this.getTenantDb();
      const filter: Record<string, unknown> = { policyId };
      if (options?.from || options?.to) {
        filter.createdAt = {
          ...(options.from ? { $gte: options.from } : {}),
          ...(options.to ? { $lte: options.to } : {}),
        };
      }
      const docs = await db
        .collection(COLLECTIONS.piiScanLogs)
        .find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(clampSkip(options?.skip))
        .limit(sqlLimit(options?.limit, 50))
        .toArray();
      return docs.map((doc) => ({ ...doc, _id: doc._id.toString() })) as unknown as IPiiScanLog[];
    }
  };
}
